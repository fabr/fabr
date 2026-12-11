// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

package pnp

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

// PnP resolution: a specifier and its issuer to the file or directory it
// names. The PnP table decides which package a name means to the issuer; the
// package's own `exports`/`imports` map (exports.go) decides what a subpath
// within it means. Extensions, `main` and index files are left to the caller,
// or to ResolveUnqualified for a caller of Yarn's PnP API.

// TypesPackageName returns the `@types` package that supplies typings for
// name, in npm's mangled spelling (`@scope/pkg` → `@types/scope__pkg`).
func TypesPackageName(name string) string {
	if strings.HasPrefix(name, "@") {
		return "@types/" + strings.Replace(name[1:], "/", "__", 1)
	}
	return "@types/" + name
}

// TypedPackageName returns the package an `@types` package supplies typings
// for (`@types/scope__pkg` → `@scope/pkg`), or name where it is no `@types`
// package.
func TypedPackageName(name string) string {
	typed, ok := strings.CutPrefix(name, "@types/")
	if !ok {
		return name
	}
	if scope, rest, scoped := strings.Cut(typed, "__"); scoped {
		return "@" + scope + "/" + rest
	}
	return typed
}

// SplitSpecifier splits a bare specifier into the package it names and the
// subpath within it (`three/examples/x` → `three` + `examples/x`, one segment
// deeper for a scoped name), and false for a relative, rooted or `#`
// specifier, which names no package.
func SplitSpecifier(specifier string) (name, subpath string, ok bool) {
	if strings.HasPrefix(specifier, ".") || strings.HasPrefix(specifier, "/") || strings.HasPrefix(specifier, "#") || nodeIsAbsolute(specifier) {
		return "", "", false
	}
	segments := strings.Split(specifier, "/")
	depth := 1
	if strings.HasPrefix(specifier, "@") {
		depth = 2
	}
	if len(segments) < depth || segments[0] == "" {
		return "", "", false
	}
	return strings.Join(segments[:depth], "/"), strings.Join(segments[depth:], "/"), true
}

// locatorKey is a locator as `name\0reference`, the key rows are held by (one
// name may have several references). The top-level row's is `\0`.
type locatorKey string

func keyOf(name *string, reference *string) locatorKey {
	return locatorKey(deref(name) + "\x00" + deref(reference))
}

func deref(text *string) string {
	if text == nil {
		return ""
	}
	return *text
}

// targetKey returns the locator a dependency entry points at, and false for
// nil: a bare reference is of the package name, an alias names the package
// behind it.
func targetKey(name string, target *Target) (locatorKey, bool) {
	if target == nil {
		return "", false
	}
	if target.Alias != "" {
		return locatorKey(target.Alias + "\x00" + target.Reference), true
	}
	return locatorKey(name + "\x00" + target.Reference), true
}

// instanceOfLocator returns a locator key's instance name, `<name>#<reference>`.
func instanceOfLocator(locator locatorKey) string {
	name, reference, _ := strings.Cut(string(locator), "\x00")
	return name + "#" + reference
}

// row is a package's row as lookups read it: where its files are, and each
// name it may resolve, bound to the locator of the row that answers it.
type row struct {
	location     string
	dependencies map[string]locatorKey
	// order is the dependencies' names in table order.
	order []string
}

func (r *row) set(name string, target locatorKey) {
	if _, ok := r.dependencies[name]; !ok {
		r.order = append(r.order, name)
	}
	r.dependencies[name] = target
}

// locationEntry is a row as the location index holds it. prefix is its
// directory with a trailing separator, so a prefix test cannot match a
// sibling whose name starts the same. stored is true for a materialized
// package (`HARD`), false for a source row (`SOFT`).
type locationEntry struct {
	prefix    string
	locator   locatorKey
	name      *string
	stored    bool
	reference *string
}

// PackageInformation is a row as Yarn's API answers it.
type PackageInformation struct {
	PackageLocation     string
	PackageDependencies []Dependency
	PackagePeers        []string
	LinkType            string
	DiscardFromLookup   bool
}

// ResolutionEdge is one package lookup a run made: the requirer's instance
// name ("" for the compilation itself), the name it asked for, and the
// instance name the name bound to. Via is `own` (the requirer declared the
// name), `fallback` (the fallback pool answered) or `absent` (nothing answered,
// and To is empty).
type ResolutionEdge struct {
	From string `json:"from"`
	Name string `json:"name"`
	To   string `json:"to"`
	Via  string `json:"via"`
}

// Options says how a resolver judges what it reads.
type Options struct {
	// Conditions are the export conditions the resolver satisfies, `types` and
	// `import` for a compiler, say. `default` is always satisfied.
	Conditions []string
	// LooseExports reads an invalid `exports`/`imports` map as the TypeScript
	// compiler does, rather than refusing it as node does.
	LooseExports bool
	// Builtins are the runtime's builtin modules, as node's
	// module.builtinModules lists them, `node:`-only ones with the prefix.
	Builtins []string
	// Extensions are the extensions ResolveUnqualified tries where its caller
	// names none, node's `require.extensions` by default.
	Extensions []string
}

// defaultExtensions are node's `require.extensions`.
var defaultExtensions = []string{".js", ".json", ".node"}

// defaultConditions are what ResolveRequest satisfies where its caller names
// none: node's CommonJS world.
var defaultConditions = NewConditions("node", "require")

// packageManifest is the fields of a `package.json` resolution reads, each nil
// where the manifest has none or it is `null`.
type packageManifest struct {
	exports Value
	imports Value
}

// Resolver is a PnP table loaded to answer lookups, through Yarn's PnP runtime
// API and fabr's own queries.
//
// A lookup finds which package is asking from the issuer's path (the row with
// the innermost containing location, else the top level), then reads that
// row's dependencies. A name the row does not declare is answered by the
// fallback pool (the compilation's own direct dependencies), except for a
// source row or a row the table excludes from the pool.
//
// It records the package lookups and manifest reads it makes, for the run's
// report (Edges, ManifestsConsulted, ReadSetOf). It is not safe for concurrent
// use.
type Resolver struct {
	root                string
	registry            map[string]map[string]*PackageInformation
	registryNames       []*string
	registryReferences  map[string][]*string
	dependencyTreeRoots []PhysicalLocator
	topLevelFallback    bool
	ignored             *regexp.Regexp
	rows                map[locatorKey]*row
	rowOrder            []locatorKey
	byLocation          []*locationEntry
	byDirectory         map[string][]*locationEntry
	virtualized         []string
	treeRoots           []string
	instanceNames       map[string]*string
	pathNames           map[string]*string
	routes              map[locatorKey][]string
	fallback            map[string]locatorKey
	topLevelKey         locatorKey
	sources             map[locatorKey]bool
	excluded            map[locatorKey]bool
	locatorByDirectory  map[string]locatorKey
	manifests           map[string]packageManifest
	conditions          Conditions
	validate            bool
	builtins            map[string]bool
	extensions          []string
	consultedManifests  []string
	consulted           map[string]bool
	resolutions         map[string]*ResolutionEdge
	resolutionOrder     []string
}

// nullable is the registry's map key for a possibly-null name or reference.
func nullable(text *string) string {
	if text == nil {
		return "\x00null"
	}
	return *text
}

// NewResolver loads state, its relative locations resolved against root (the
// staged workspace). It fails where the table's ignore pattern is no regular
// expression Go reads.
func NewResolver(state *State, root string, options Options) (*Resolver, error) {
	r := &Resolver{
		root:               canonicalPath(root),
		registry:           map[string]map[string]*PackageInformation{},
		registryReferences: map[string][]*string{},
		rows:               map[locatorKey]*row{},
		byDirectory:        map[string][]*locationEntry{},
		instanceNames:      map[string]*string{},
		pathNames:          map[string]*string{},
		fallback:           map[string]locatorKey{},
		topLevelKey:        keyOf(nil, nil),
		topLevelFallback:   state.EnableTopLevelFallback,
		sources:            map[locatorKey]bool{},
		excluded:           map[locatorKey]bool{},
		locatorByDirectory: map[string]locatorKey{},
		manifests:          map[string]packageManifest{},
		conditions:         NewConditions(options.Conditions...),
		validate:           !options.LooseExports,
		builtins:           map[string]bool{},
		extensions:         options.Extensions,
		consulted:          map[string]bool{},
		resolutions:        map[string]*ResolutionEdge{},
	}
	if r.extensions == nil {
		r.extensions = defaultExtensions
	}
	for _, builtin := range options.Builtins {
		r.builtins[builtin] = true
	}
	if state.IgnorePatternData != nil {
		ignored, err := regexp.Compile(*state.IgnorePatternData)
		if err != nil {
			return nil, fmt.Errorf("pnp: the table's ignore pattern: %w", err)
		}
		r.ignored = ignored
	}
	r.dependencyTreeRoots = append([]PhysicalLocator{}, state.DependencyTreeRoots...)
	for _, exclusion := range state.FallbackExclusionList {
		for _, reference := range exclusion.References {
			r.excluded[locatorKey(exclusion.Name+"\x00"+reference)] = true
		}
	}
	for _, registry := range state.PackageRegistryData {
		store := r.registry[nullable(registry.Name)]
		if store == nil {
			store = map[string]*PackageInformation{}
			r.registry[nullable(registry.Name)] = store
			r.registryNames = append(r.registryNames, registry.Name)
		}
		for _, each := range registry.Rows {
			info := each.Info
			if _, seen := store[nullable(each.Reference)]; !seen {
				r.registryReferences[nullable(registry.Name)] = append(r.registryReferences[nullable(registry.Name)], each.Reference)
			}
			store[nullable(each.Reference)] = &PackageInformation{
				PackageLocation:     nodeJoin(r.root, info.PackageLocation),
				PackageDependencies: info.PackageDependencies,
				PackagePeers:        info.PackagePeers,
				LinkType:            info.LinkType,
				DiscardFromLookup:   info.DiscardFromLookup,
			}
			key := keyOf(registry.Name, each.Reference)
			location := nodeResolveFrom(r.root, info.PackageLocation)
			own := &row{location: location, dependencies: map[string]locatorKey{}}
			for _, dependency := range info.PackageDependencies {
				if target, ok := targetKey(dependency.Name, dependency.Target); ok {
					own.set(dependency.Name, target)
				}
			}
			if _, seen := r.rows[key]; !seen {
				r.rowOrder = append(r.rowOrder, key)
			}
			r.rows[key] = own
			if info.LinkType == "SOFT" {
				r.sources[key] = true
			}
			if !info.DiscardFromLookup {
				stored := info.LinkType != "SOFT"
				r.byLocation = append(r.byLocation, &locationEntry{withSeparator(location), key, registry.Name, stored, each.Reference})
				// Index the row under its realpath too: a package is reached
				// through the workspace's link to the tree pool, and a compiler
				// that does not preserve symlinks reports files by their real path.
				if real := realpathOf(location); real != location {
					r.byLocation = append(r.byLocation, &locationEntry{withSeparator(real), key, registry.Name, stored, each.Reference})
				}
				if physical := ResolveVirtual(location); physical != location {
					r.virtualized = append(r.virtualized, withSeparator(physical), withSeparator(realpathOf(physical)))
				}
			}
		}
	}
	if state.EnableTopLevelFallback {
		for _, entry := range state.FallbackPool {
			if key, ok := targetKey(entry.Name, entry.Target); ok {
				r.fallback[entry.Name] = key
			}
		}
	}
	// Longest first: a package's location can sit inside another's (bundled
	// content), and the innermost answers.
	slices.SortStableFunc(r.byLocation, func(a, b *locationEntry) int { return utf16Length(b.prefix) - utf16Length(a.prefix) })
	for _, entry := range r.byLocation {
		at := entry.prefix[:len(entry.prefix)-1]
		// Rows sharing a location answer for it last-registered first, as
		// Yarn's runtime does.
		r.byDirectory[at] = append([]*locationEntry{entry}, r.byDirectory[at]...)
	}
	r.mergeSharedLocations()
	return r, nil
}

// LoadResolver loads the table `.pnp.data.json` in root, and returns nil where
// there is none (a `node_modules` layout).
func LoadResolver(root string, options Options) (*Resolver, error) {
	data, err := os.ReadFile(filepath.Join(root, ".pnp.data.json"))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	state, err := ParseState(data)
	if err != nil {
		return nil, err
	}
	return NewResolver(state, root, options)
}

// mergeSharedLocations gives rows that share a location the union of their
// dependencies, each row's own bindings kept, and a name several others bind
// taken from the first in table order.
func (r *Resolver) mergeSharedLocations() {
	byLocation := map[string][]locatorKey{}
	var locations []string
	for _, key := range r.rowOrder {
		location := r.rows[key].location
		if _, seen := byLocation[location]; !seen {
			locations = append(locations, location)
		}
		byLocation[location] = append(byLocation[location], key)
	}
	for _, location := range locations {
		keys := byLocation[location]
		if len(keys) < 2 {
			continue
		}
		// Snapshot before merging, so a row contributes only what it declared.
		type binding struct {
			name   string
			target locatorKey
		}
		var declared []binding
		for _, key := range keys {
			own := r.rows[key]
			for _, name := range own.order {
				declared = append(declared, binding{name, own.dependencies[name]})
			}
		}
		for _, key := range keys {
			own := r.rows[key]
			for _, each := range declared {
				if _, ok := own.dependencies[each.name]; !ok {
					own.set(each.name, each.target)
				}
			}
		}
	}
}

// innermostAt returns the innermost entry whose directory is target or an
// ancestor of it and that admits accepts, or nil if none.
func (r *Resolver) innermostAt(target string, admits func(*locationEntry) bool) *locationEntry {
	at := target
	for {
		for _, entry := range r.byDirectory[at] {
			if admits(entry) {
				return entry
			}
		}
		up := nodeDirname(at)
		if up == at {
			return nil
		}
		at = up
	}
}

// owning returns found, the entry answering for target, and an error where
// target lies in the physical directory of a package the table locates only
// virtually, since no row is located there.
func (r *Resolver) owning(target string, found *locationEntry) (*locationEntry, error) {
	inside := withSeparator(target)
	for _, tree := range r.virtualized {
		if strings.HasPrefix(inside, tree) {
			return nil, fmt.Errorf("pnp: '%s' is the physical path of a package the manifest locates virtually; no package is located there", target)
		}
	}
	return found, nil
}

// anyEntry admits every entry.
func anyEntry(*locationEntry) bool { return true }

// storedEntry admits a materialized package's entry.
func storedEntry(entry *locationEntry) bool { return entry.stored && entry.name != nil }

// locatorOf looks up which row a file belongs to: the one whose location most
// closely contains its directory, else the top level. Of rows sharing a
// location, the last registered; their dependencies are merged.
func (r *Resolver) locatorOf(file string) (locatorKey, error) {
	directory := nodeDirname(canonicalPath(file))
	if known, ok := r.locatorByDirectory[directory]; ok {
		return known, nil
	}
	entry, err := r.owning(directory, r.innermostAt(directory, anyEntry))
	if err != nil {
		return "", err
	}
	locator := r.topLevelKey
	if entry != nil {
		locator = entry.locator
	}
	r.locatorByDirectory[directory] = locator
	return locator, nil
}

// LocatorOf returns an identifier of the row file belongs to (LocationOf's
// issuer), the same for every file of one package.
func (r *Resolver) LocatorOf(file string) (string, error) {
	locator, err := r.locatorOf(file)
	return string(locator), err
}

// PackageOf looks up the package name and subpath a consumer would write to
// reach the file a specifier names, the reverse of LocationOf, and false where
// no materialized package contains it (the source rows never answer).
//
// file is where the specifier points. The name is the first, in code-unit
// order, of the rows located at the directory of the package holding it. The
// subpath is the first name the package's `exports` map publishes under
// conditions (the resolver's own where nil) for any of candidates, keys in the
// map's order, that accepts (where not nil) accepts: a specifier and a file in
// the package to resolve it from. Otherwise it is file's path within the package;
// "" for the package itself. Fails as owning does, or where the `exports` map
// is invalid.
func (r *Resolver) PackageOf(file string, conditions ConditionSet, candidates []string, accepts func(specifier, issuer string) bool) (name, subpath string, ok bool, err error) {
	if conditions == nil {
		conditions = r.conditions
	}
	target := canonicalPath(file)
	innermost, err := r.owning(target, r.innermostAt(target, storedEntry))
	if err != nil || innermost == nil {
		return "", "", false, err
	}
	var names []string
	for _, entry := range r.byDirectory[innermost.prefix[:len(innermost.prefix)-1]] {
		if entry.name != nil {
			names = append(names, *entry.name)
		}
	}
	slices.SortFunc(names, CompareText)
	name = names[0]
	location := r.rows[innermost.locator].location
	issuer := nodeJoin(location, "package.json")
	var resolvable func(string) bool
	if accepts != nil {
		resolvable = func(subpath string) bool {
			if subpath == "." {
				return accepts(name, issuer)
			}
			return accepts(name+subpath[1:], issuer)
		}
	}
	within := make([]string, len(candidates))
	for i, candidate := range candidates {
		within[i] = ExportsSubpath(posixRelative(innermost.prefix, canonicalPath(candidate)))
	}
	published, ok, err := r.publishedAs(location, within, conditions, resolvable)
	if err != nil {
		return "", "", false, err
	}
	if ok {
		return name, published, true, nil
	}
	return name, posixRelative(innermost.prefix, target), true, nil
}

// publishedAs returns the subpath a consumer writes to reach one of files, each
// spelled as an `exports` subpath, and true where the package's `exports` map
// publishes a name for it under conditions that accepts (where not nil)
// accepts ("" for the package itself), otherwise false.
func (r *Resolver) publishedAs(location string, files []string, conditions ConditionSet, accepts func(subpath string) bool) (string, bool, error) {
	manifest := r.manifestAt(location)
	if manifest.exports == nil {
		return "", false, nil
	}
	published, err := ExportedSubpath(manifest.exports, files, conditions, r.validate, accepts)
	if err != nil {
		return "", false, describing(location, err)
	}
	switch published {
	case "":
		return "", false, nil
	case ".":
		return "", true, nil
	}
	return published[2:], true, nil
}

// TreeRoots returns the directories holding this table's materialized
// packages, each with a trailing separator, as located and as realpaths,
// virtual locations mapped to their physical directory.
func (r *Resolver) TreeRoots() []string {
	if r.treeRoots == nil {
		r.treeRoots = []string{}
		seen := map[string]bool{}
		for _, entry := range r.byLocation {
			if !entry.stored {
				continue
			}
			root := withSeparator(nodeDirname(ResolveVirtual(entry.prefix[:len(entry.prefix)-1])))
			if !seen[root] {
				seen[root] = true
				r.treeRoots = append(r.treeRoots, root)
			}
		}
	}
	return r.treeRoots
}

// LocationOf returns the directory of the package name binds to from issuer:
// by the issuer's row, else by the fallback pool unless the issuer is a source
// row or excluded from the pool; false where neither answers. Records the
// lookup (Edges).
func (r *Resolver) LocationOf(name, issuer string) (string, bool, error) {
	locator, err := r.locatorOf(issuer)
	if err != nil {
		return "", false, err
	}
	bound, found := r.bind(locator, name, r.sources[locator], r.rowBinding)
	if !found {
		return "", false, nil
	}
	target, ok := r.rows[bound]
	if !ok {
		return "", false, nil
	}
	return target.location, true, nil
}

// bind binds name, looked up from the row locator, through bindingOf (the row
// a row's dependencies bind a name to, "" for none): to the issuer's own
// binding, else, where the table has a top-level fallback and the issuer is
// neither barred, unnamed (the top level's) nor excluded from the pool, to the
// top level's binding and then the fallback pool's. Records the lookup
// (Edges). Returns the row name binds to, and false where nothing answers.
func (r *Resolver) bind(locator locatorKey, name string, barred bool, bindingOf func(locatorKey, string) locatorKey) (locatorKey, bool) {
	own := bindingOf(locator, name)
	bound, found := own, own != ""
	if !found && r.topLevelFallback && !barred && !strings.HasPrefix(string(locator), "\x00") && !r.excluded[locator] {
		bound = bindingOf(r.topLevelKey, name)
		found = bound != ""
		if !found {
			bound, found = r.fallback[name]
		}
	}
	requirer := ""
	if !r.sources[locator] {
		requirer = instanceOfLocator(locator)
	}
	r.recordResolution(requirer, name, bound, own != "")
	return bound, found
}

// rowBinding returns the row the dependencies of the row locator bind name to,
// "" for none: fabr's reading, rows sharing a location sharing their
// dependencies.
func (r *Resolver) rowBinding(locator locatorKey, name string) locatorKey {
	if row := r.rows[locator]; row != nil {
		return row.dependencies[name]
	}
	return ""
}

// registryBinding returns the row the table's own entry for locator binds name
// to, "" for none: Yarn's reading.
func (r *Resolver) registryBinding(locator locatorKey, name string) locatorKey {
	packageName, reference, _ := strings.Cut(string(locator), "\x00")
	information := r.registry[registryKeyOf(packageName)][registryKeyOf(reference)]
	if information == nil {
		return ""
	}
	target, _ := lookupDependency(information.PackageDependencies, name)
	bound, _ := targetKey(name, target)
	return bound
}

// registryKeyOf returns the registry's key for part of a locator key, "" being
// null.
func registryKeyOf(part string) string {
	if part == "" {
		return nullable(nil)
	}
	return part
}

// recordResolution records that requirer (an instance name, "" for the
// compilation) looked name up and got the row bound ("" for none), by its own
// row or not. A lookup a source row answered is not recorded.
func (r *Resolver) recordResolution(requirer, name string, bound locatorKey, own bool) {
	key := requirer + "\x00" + name
	var edge *ResolutionEdge
	switch {
	case bound == "":
		edge = &ResolutionEdge{From: requirer, Name: name, To: "", Via: "absent"}
	case !r.sources[bound]:
		via := "fallback"
		if own {
			via = "own"
		}
		edge = &ResolutionEdge{From: requirer, Name: name, To: instanceOfLocator(bound), Via: via}
	default:
		return
	}
	if _, seen := r.resolutions[key]; !seen {
		r.resolutionOrder = append(r.resolutionOrder, key)
	}
	r.resolutions[key] = edge
}

// SourceLocationOf returns the location of the source row name binds to by
// issuer's row (the self row, naming the build's sources as a package), and
// false where it binds to anything else or nothing. Records nothing.
func (r *Resolver) SourceLocationOf(name, issuer string) (string, bool, error) {
	locator, err := r.locatorOf(issuer)
	if err != nil {
		return "", false, err
	}
	from := r.rows[locator]
	if from == nil {
		return "", false, nil
	}
	bound, ok := from.dependencies[name]
	if !ok || !r.sources[bound] {
		return "", false, nil
	}
	target, ok := r.rows[bound]
	if !ok {
		return "", false, nil
	}
	return target.location, true, nil
}

// Edges returns every package lookup this resolver has made, except those a
// source row answered, in the order first made.
func (r *Resolver) Edges() []ResolutionEdge {
	edges := []ResolutionEdge{}
	for _, key := range r.resolutionOrder {
		edges = append(edges, *r.resolutions[key])
	}
	return edges
}

// ManifestsConsulted returns the package locations whose `package.json` this
// resolver has consulted for its `exports` or `imports`.
func (r *Resolver) ManifestsConsulted() []string {
	return append([]string{}, r.consultedManifests...)
}

// ReadSetOf returns the path names (PathNameOf) of what a run read of the
// materialized packages, for its report: each of files (files outside every
// package are left out), the `package.json` of each package whose manifest
// this resolver consulted, and for each package lookup it made, the
// requirer's route, the name, then `package.json`. A lookup the requirer's own
// row did not answer adds `<name> package.json` too.
func (r *Resolver) ReadSetOf(files []string) ([]string, error) {
	names := []string{}
	seen := map[string]bool{}
	add := func(name string) {
		if !seen[name] {
			seen[name] = true
			names = append(names, name)
		}
	}
	addFile := func(file string) error {
		name, ok, err := r.PathNameOf(file)
		if err == nil && ok {
			add(name)
		}
		return err
	}
	for _, file := range files {
		if err := addFile(file); err != nil {
			return nil, err
		}
	}
	for _, location := range r.consultedManifests {
		if err := addFile(nodeJoin(location, "package.json")); err != nil {
			return nil, err
		}
	}
	for _, key := range r.resolutionOrder {
		edge := r.resolutions[key]
		if at, ok := r.RouteOf(edge.From); ok {
			add(JoinDepsPath(append(append(append([]string{}, at...), edge.Name), "package.json")))
		}
		if edge.Via != "own" {
			add(JoinDepsPath([]string{edge.Name, "package.json"}))
		}
	}
	return names, nil
}

// InstanceNameOf returns the instance name of a resolved file:
// `<name>#<reference>`, then `/<path within the package>` unless it is the
// package's own directory; false for anything outside a materialized package.
func (r *Resolver) InstanceNameOf(file string) (string, bool, error) {
	target := canonicalPath(file)
	if known, ok := r.instanceNames[target]; ok {
		return deref(known), known != nil, nil
	}
	innermost, err := r.owning(target, r.innermostAt(target, storedEntry))
	if err != nil {
		return "", false, err
	}
	var name *string
	if innermost != nil && innermost.reference != nil {
		relative := posixRelative(innermost.prefix, target)
		at := deref(innermost.name) + "#" + *innermost.reference
		if relative != "" {
			at += "/" + relative
		}
		name = &at
	}
	r.instanceNames[target] = name
	return deref(name), name != nil, nil
}

// PathNameOf returns the path name of a resolved file: its package's canonical
// route (routes), then the file within the package, in the flat spelling
// (`@types/jest expect index.d.ts`); false for anything outside a
// materialized package, or in a package no route reaches.
func (r *Resolver) PathNameOf(file string) (string, bool, error) {
	target := canonicalPath(file)
	if known, ok := r.pathNames[target]; ok {
		return deref(known), known != nil, nil
	}
	innermost, err := r.owning(target, r.innermostAt(target, storedEntry))
	if err != nil {
		return "", false, err
	}
	var name *string
	if innermost != nil {
		if route, ok := r.routesByLocator()[innermost.locator]; ok {
			parts := append([]string{}, route...)
			if relative := posixRelative(innermost.prefix, target); relative != "" {
				parts = append(parts, relative)
			}
			joined := JoinDepsPath(parts)
			name = &joined
		}
	}
	r.pathNames[target] = name
	return deref(name), name != nil, nil
}

// FailedLookupOf returns the path name ReadSetOf reports a bare specifier's
// failed package lookup from issuer under: the issuer's route, the package
// name, then `package.json`. False where that lookup succeeded, was never
// made, or the specifier names no package. Makes no lookup.
func (r *Resolver) FailedLookupOf(specifier, issuer string) (string, bool, error) {
	name, _, ok := SplitSpecifier(specifier)
	if !ok {
		return "", false, nil
	}
	locator, err := r.locatorOf(issuer)
	if err != nil {
		return "", false, err
	}
	requirer := ""
	if !r.sources[locator] {
		requirer = instanceOfLocator(locator)
	}
	recorded, ok := r.resolutions[requirer+"\x00"+name]
	if !ok || recorded.Via != "absent" {
		return "", false, nil
	}
	route, ok := r.RouteOf(requirer)
	if !ok {
		return "", false, nil
	}
	return JoinDepsPath(append(append(append([]string{}, route...), name), "package.json")), true, nil
}

// RouteOf returns the canonical route to the package with instance name
// instance, [] for "" (the top level), and false where no route reaches it.
func (r *Resolver) RouteOf(instance string) ([]string, bool) {
	if instance == "" {
		return []string{}, true
	}
	split := strings.LastIndex(instance, "#")
	if split < 0 {
		return nil, false
	}
	route, ok := r.routesByLocator()[locatorKey(instance[:split]+"\x00"+instance[split+1:])]
	return route, ok
}

// routesByLocator returns each package's canonical route: the names along the
// shortest chain of dependencies from the top-level row, breadth-first, the
// first found in table order winning a tie. Source rows get no route and are
// not walked through.
func (r *Resolver) routesByLocator() map[locatorKey][]string {
	if r.routes != nil {
		return r.routes
	}
	type step struct {
		locator locatorKey
		route   []string
	}
	routes := map[locatorKey][]string{}
	var frontier []step
	if top := r.rows[r.topLevelKey]; top != nil {
		for _, name := range top.order {
			frontier = append(frontier, step{top.dependencies[name], []string{name}})
		}
	}
	for len(frontier) > 0 {
		var next []step
		for _, each := range frontier {
			if _, done := routes[each.locator]; done || r.sources[each.locator] {
				continue
			}
			routes[each.locator] = each.route
			if own := r.rows[each.locator]; own != nil {
				for _, name := range own.order {
					next = append(next, step{own.dependencies[name], append(append([]string{}, each.route...), name)})
				}
			}
		}
		frontier = next
	}
	r.routes = routes
	return routes
}

// ResolveSpecifier resolves a bare or `#` specifier from issuer: to the file
// the package's `exports` map gives the subpath, or, for a package with no
// `exports`, to its directory joined with the subpath, for the caller to
// probe. False where no row answers the package name, or where the package's
// map does not expose the subpath. Fails where the map is invalid. Records the
// lookup.
func (r *Resolver) ResolveSpecifier(specifier, issuer string) (string, bool, error) {
	all, err := r.ResolveAll(specifier, issuer, nil)
	if err != nil || len(all) == 0 {
		return "", false, err
	}
	return all[0], true, nil
}

// ResolveAll returns every file the specifier may name, in the order the map
// lists them: ResolveSpecifier's answer first, then the rest, which a
// compiler looking for declarations walks. conditions, where not nil, replaces
// the resolver's own for this lookup.
func (r *Resolver) ResolveAll(specifier, issuer string, conditions ConditionSet) ([]string, error) {
	if conditions == nil {
		conditions = r.conditions
	}
	if strings.HasPrefix(specifier, "#") {
		return r.resolveSubpathImport(specifier, issuer, conditions)
	}
	return r.resolvePackageAll(specifier, issuer, conditions)
}

// resolvePackageAll returns every file specifier, a bare package specifier,
// may name from issuer, as ResolveAll gives them; a `#` specifier names
// nothing, as node's PACKAGE_RESOLVE finds nothing for an `imports` target
// naming another `#` import.
func (r *Resolver) resolvePackageAll(specifier, issuer string, conditions ConditionSet) ([]string, error) {
	name, subpath, ok := SplitSpecifier(specifier)
	if !ok {
		return []string{}, nil
	}
	location, found, err := r.LocationOf(name, issuer)
	if err != nil || !found {
		return []string{}, err
	}
	// A subpath with a trailing slash names a directory, which a package with
	// `exports` does not publish. `pkg/` names the package itself.
	if strings.HasSuffix(specifier, "/") && subpath != "" {
		if manifest := r.manifestAt(location); manifest.exports != nil {
			return []string{}, nil
		}
	}
	return r.within(location, ExportsSubpath(subpath), conditions)
}

// within returns the files the package at location gives subpath by its
// `exports` map, or, with no map, the one path for the caller to probe.
func (r *Resolver) within(location, subpath string, conditions ConditionSet) ([]string, error) {
	manifest := r.manifestAt(location)
	// Node reads `"exports": null` as no map, falling back to `main`.
	if manifest.exports == nil {
		if subpath == "." {
			return []string{location}, nil
		}
		return []string{nodeJoin(location, subpath[2:])}, nil
	}
	targets, err := ResolveExportsAll(manifest.exports, subpath, conditions, r.validate)
	if err != nil {
		return nil, describing(location, err)
	}
	files := make([]string, len(targets))
	for i, target := range targets {
		files[i] = nodeJoin(location, target[2:])
	}
	return files, nil
}

// HasExportsMap reports whether the package name binds to from issuer has an
// `exports` map. Records the lookup.
func (r *Resolver) HasExportsMap(name, issuer string) (bool, error) {
	location, found, err := r.LocationOf(name, issuer)
	if err != nil || !found {
		return false, err
	}
	manifest := r.manifestAt(location)
	return manifest.exports != nil, nil
}

// resolveSubpathImport resolves a `#name` specifier through the `imports` map
// of issuer's package scope, to a file of that package, or to a package
// specifier resolved from issuer (never another `#` import).
func (r *Resolver) resolveSubpathImport(specifier, issuer string, conditions ConditionSet) ([]string, error) {
	scope, ok := r.scopeOf(issuer)
	if !ok {
		return []string{}, nil
	}
	manifest := r.manifestAt(scope)
	if manifest.imports == nil {
		return []string{}, nil
	}
	targets, err := ResolveImportsAll(manifest.imports, specifier, conditions, r.validate)
	if err != nil {
		return nil, describing(scope, err)
	}
	found := []string{}
	for _, target := range targets {
		if strings.HasPrefix(target, "./") {
			found = append(found, nodeJoin(scope, target[2:]))
			continue
		}
		resolved, err := r.resolvePackageAll(target, issuer, conditions)
		if err != nil {
			return nil, err
		}
		found = append(found, resolved...)
	}
	return unique(found), nil
}

// scopeOf returns the package scope of file, as node, Yarn and the compiler
// find it: the nearest directory holding a `package.json`, at or above the
// file's directory and no higher than the workspace root; false where there is
// none. A file ending in `/` is a directory, and its own `package.json` counts.
func (r *Resolver) scopeOf(file string) (string, bool) {
	dir := nodeDirname(canonicalPath(file))
	if isDirectoryPath(file) {
		dir = canonicalPath(file)
	}
	for ; ; dir = nodeDirname(dir) {
		if exists(nodeJoin(ResolveVirtual(dir), "package.json")) {
			return dir, true
		}
		if dir == r.root || !strings.HasPrefix(dir, r.root+separator) {
			return "", false
		}
	}
}

// manifestAt returns the `exports`/`imports` of the package at location, empty
// where it declares neither or has no readable manifest. Records location in
// ManifestsConsulted.
func (r *Resolver) manifestAt(location string) packageManifest {
	if !r.consulted[location] {
		r.consulted[location] = true
		r.consultedManifests = append(r.consultedManifests, location)
	}
	if held, ok := r.manifests[location]; ok {
		return held
	}
	read := readExportMaps(location)
	r.manifests[location] = read
	return read
}

// The PnP runtime API, answered as Yarn's runtime answers it. Its lookups are
// recorded as the methods above record theirs.

// GetLocator returns the locator a dependency target names for name.
func (r *Resolver) GetLocator(name string, target *Target) PhysicalLocator {
	if target.Alias != "" {
		return PhysicalLocator{Name: target.Alias, Reference: target.Reference}
	}
	return PhysicalLocator{Name: name, Reference: target.Reference}
}

// GetDependencyTreeRoots returns the table's dependency tree roots.
func (r *Resolver) GetDependencyTreeRoots() []PhysicalLocator {
	return append([]PhysicalLocator{}, r.dependencyTreeRoots...)
}

// GetAllLocators returns every materialized package's locator: by name in the
// order the table first names each, then by reference likewise.
func (r *Resolver) GetAllLocators() []PhysicalLocator {
	locators := []PhysicalLocator{}
	for _, name := range r.registryNames {
		if name == nil {
			continue
		}
		for _, reference := range r.registryReferences[*name] {
			if reference != nil {
				locators = append(locators, PhysicalLocator{Name: *name, Reference: *reference})
			}
		}
	}
	return locators
}

// GetPackageInformation returns the row of locator, or nil where the table has
// none.
func (r *Resolver) GetPackageInformation(locator Locator) *PackageInformation {
	return r.registry[nullable(locator.Name)][nullable(locator.Reference)]
}

// FindPackageLocator returns the package whose location most closely contains
// location (or its realpath), or nil for a path the table's ignore pattern
// matches or no row contains.
func (r *Resolver) FindPackageLocator(location string) (*Locator, error) {
	target := canonicalPath(location)
	if r.ignored != nil && r.ignored.MatchString(posixRelative(r.root, target)) {
		return nil, nil
	}
	entry, err := r.owning(target, r.innermostAt(target, anyEntry))
	if err != nil || entry == nil {
		return nil, err
	}
	if entry.name == nil {
		return &Locator{}, nil
	}
	name, reference, _ := strings.Cut(string(entry.locator), "\x00")
	return &Locator{Name: &name, Reference: &reference}, nil
}

// ResolveVirtual returns the physical path of a virtual file, and false for a
// path with no virtual segment.
func (r *Resolver) ResolveVirtual(file string) (string, bool) {
	physical := ResolveVirtual(file)
	return physical, physical != file
}

// ResolveRequestOptions are the options of ResolveToUnqualified,
// ResolveUnqualified and ResolveRequest. A nil field takes its default.
type ResolveRequestOptions struct {
	// ConsiderBuiltins, true by default, answers a builtin module's request
	// with nothing.
	ConsiderBuiltins *bool
	// Extensions are those to try, the resolver's by default.
	Extensions []string
	// Conditions are those satisfied, node's CommonJS world by default.
	Conditions ConditionSet
}

// isBuiltin reports whether request names a builtin module, as node's
// module.isBuiltin does.
func (r *Resolver) isBuiltin(request string) bool {
	name, prefixed := strings.CutPrefix(request, "node:")
	return r.builtins[request] || (prefixed && !strings.HasPrefix(name, "node:") && r.builtins[name])
}

// ResolveToUnqualified resolves request from issuer to the path it names,
// before extensions, `main` and `exports` are applied: "" and false for a
// builtin.
func (r *Resolver) ResolveToUnqualified(request string, issuer *string, options ResolveRequestOptions) (string, bool, error) {
	considerBuiltins := options.ConsiderBuiltins == nil || *options.ConsiderBuiltins
	if strings.HasPrefix(request, "#") {
		return "", false, errors.New("resolveToUnqualified can not handle private import mappings")
	}
	if request == "pnpapi" {
		return "", false, pnpError("UNSUPPORTED", "pnp: fabr's manifests have no runtime module to resolve 'pnpapi' to")
	}
	if considerBuiltins && r.isBuiltin(request) {
		return "", false, nil
	}
	dependencyName, subpath, named := splitPackageRequest(request)
	if !named {
		if nodeIsAbsolute(request) {
			return nodeNormalize(request), true, nil
		}
		from, err := requireIssuer(issuer)
		if err != nil {
			return "", false, err
		}
		base := nodeDirname(canonicalPath(from))
		if isDirectoryPath(from) {
			base = canonicalPath(from)
		}
		return nodeNormalize(nodeJoin(base, request)), true, nil
	}
	from, err := requireIssuer(issuer)
	if err != nil {
		return "", false, err
	}
	issuerLocator, err := r.FindPackageLocator(from)
	if err != nil {
		return "", false, err
	}
	if issuerLocator == nil {
		return "", false, pnpError("BUILTIN_NODE_RESOLUTION_FAILED", fmt.Sprintf("pnp: '%s' is outside the dependency tree", from))
	}
	issuerInformation, err := r.informationOf(*issuerLocator)
	if err != nil {
		return "", false, err
	}
	target, declared := lookupDependency(issuerInformation.PackageDependencies, dependencyName)
	bound, found := r.bind(keyOf(issuerLocator.Name, issuerLocator.Reference), dependencyName, false, r.registryBinding)
	if !found {
		who := "your application"
		if issuerLocator.Name != nil {
			who = *issuerLocator.Name
		}
		if declared && target == nil {
			return "", false, pnpError("MISSING_PEER_DEPENDENCY", fmt.Sprintf("pnp: %s tried to access %s (a peer dependency), which nothing provides", who, dependencyName))
		}
		return "", false, pnpError("UNDECLARED_DEPENDENCY", fmt.Sprintf("pnp: %s tried to access %s, but it isn't declared in its dependencies", who, dependencyName))
	}
	name, reference, _ := strings.Cut(string(bound), "\x00")
	dependency := PhysicalLocator{Name: name, Reference: reference}
	information, err := r.informationOf(Locator{Name: &dependency.Name, Reference: &dependency.Reference})
	if err != nil {
		return "", false, err
	}
	if information.PackageLocation == "" {
		return "", false, pnpError("MISSING_DEPENDENCY", fmt.Sprintf("pnp: %s@%s has no location", dependency.Name, dependency.Reference))
	}
	if subpath != "" {
		return nodeNormalize(nodeJoin(information.PackageLocation, subpath)), true, nil
	}
	return nodeNormalize(information.PackageLocation), true, nil
}

// lookupDependency returns the target a row's dependencies give name, and
// whether they list it at all (a nil target being a peer nothing satisfied).
func lookupDependency(dependencies []Dependency, name string) (*Target, bool) {
	var found *Target
	listed := false
	for _, dependency := range dependencies {
		if dependency.Name == name {
			found, listed = dependency.Target, true
		}
	}
	return found, listed
}

// ResolveUnqualified resolves an unqualified path as node resolves a file:
// the file itself, a directory's `main`, the path with each extension, a
// directory's `index` with each.
func (r *Resolver) ResolveUnqualified(unqualified string, options ResolveRequestOptions) (string, error) {
	extensions := options.Extensions
	if extensions == nil {
		extensions = r.extensions
	}
	var candidates []string
	found, ok := qualify(unqualified, &candidates, extensions)
	if !ok {
		return "", pnpError("QUALIFIED_PATH_RESOLUTION_FAILED", "pnp: none of these could be accessed: "+strings.Join(candidates, ", "))
	}
	return nodeNormalize(found), nil
}

// ResolveRequest resolves request from issuer to the file node would load, ""
// and false for a builtin.
func (r *Resolver) ResolveRequest(request string, issuer *string, options ResolveRequestOptions) (string, bool, error) {
	conditions := options.Conditions
	if conditions == nil {
		conditions = defaultConditions
	}
	if strings.HasPrefix(request, "#") {
		from, err := requireIssuer(issuer)
		if err != nil {
			return "", false, err
		}
		return r.resolvePrivateRequest(request, from, conditions, options)
	}
	unqualified, found, err := r.ResolveToUnqualified(request, issuer, options)
	if err != nil || !found {
		return "", false, err
	}
	remapped := unqualified
	if (options.ConsiderBuiltins != nil && !*options.ConsiderBuiltins) || !r.isBuiltin(request) {
		if remapped, err = r.applyExports(request, unqualified, conditions); err != nil {
			return "", false, err
		}
	}
	resolved, err := r.ResolveUnqualified(remapped, ResolveRequestOptions{Extensions: options.Extensions})
	if err != nil {
		return "", false, err
	}
	return resolved, true, nil
}

// informationOf returns a locator's row, which the table must hold.
func (r *Resolver) informationOf(locator Locator) (*PackageInformation, error) {
	information := r.GetPackageInformation(locator)
	if information == nil {
		return nil, pnpError("INTERNAL", fmt.Sprintf("pnp: no entry for %s@%s", deref(locator.Name), deref(locator.Reference)))
	}
	return information, nil
}

// applyExports maps unqualified through its package's `exports` map, where the
// request is not a path and the package has a map; anything else unchanged.
// Fails with EXPORTS_RESOLUTION_FAILED where the map is invalid or does not
// export the subpath.
func (r *Resolver) applyExports(request, unqualified string, conditions ConditionSet) (string, error) {
	if strictRequest.MatchString(request) || nodeIsAbsolute(request) {
		return unqualified, nil
	}
	owner, err := r.FindPackageLocator(nodeJoin(unqualified, "internal.js"))
	if err != nil {
		return "", err
	}
	if owner == nil {
		return "", pnpError("INTERNAL", fmt.Sprintf("pnp: no package holds '%s'", unqualified))
	}
	information, err := r.informationOf(*owner)
	if err != nil {
		return "", err
	}
	location := information.PackageLocation
	manifest := r.manifestAt(location)
	if manifest.exports == nil {
		return unqualified, nil
	}
	relative := posixRelative(location, unqualified)
	subpath := "."
	if relative != "" {
		subpath = "./" + relative
	}
	targets, err := ResolveExportsAll(manifest.exports, subpath, conditions, r.validate)
	if err != nil {
		return "", &Error{PnpCode: "EXPORTS_RESOLUTION_FAILED", Code: "ERR_INVALID_PACKAGE_CONFIG", Message: err.Error()}
	}
	if len(targets) == 0 {
		return "", &Error{
			PnpCode: "EXPORTS_RESOLUTION_FAILED",
			Code:    "ERR_PACKAGE_PATH_NOT_EXPORTED",
			Message: fmt.Sprintf("pnp: %s is not exported by %s", subpath, nodeJoin(location, "package.json")),
		}
	}
	return nodeJoin(location, targets[0][2:]), nil
}

// resolvePrivateRequest resolves a `#name` request through the `imports` map
// of the issuer's package scope. Fails with code ERR_PACKAGE_IMPORT_NOT_DEFINED
// where the map does not define it, and where it maps to another `#` import.
func (r *Resolver) resolvePrivateRequest(request, issuer string, conditions ConditionSet, options ResolveRequestOptions) (string, bool, error) {
	location, ok := r.scopeOf(issuer)
	target, defined := "", false
	if ok {
		manifest := r.manifestAt(location)
		if manifest.imports != nil {
			var err error
			if target, defined, err = ResolveImports(manifest.imports, request, conditions, r.validate); err != nil {
				return "", false, err
			}
		}
	}
	if !defined {
		return "", false, &Error{
			Code:    "ERR_PACKAGE_IMPORT_NOT_DEFINED",
			Message: fmt.Sprintf("pnp: '%s' is not defined by the imports of the package holding '%s'", request, issuer),
		}
	}
	if strings.HasPrefix(target, "./") {
		resolved, err := r.ResolveUnqualified(nodeJoin(location, target[2:]), ResolveRequestOptions{Extensions: options.Extensions})
		if err != nil {
			return "", false, err
		}
		return resolved, true, nil
	}
	if strings.HasPrefix(target, "#") {
		return "", false, errors.New("Mapping from one private import to another isn't allowed")
	}
	return r.ResolveRequest(target, &issuer, options)
}

// strictRequest matches a request that is a path: rooted, or `.`/`..` relative.
var strictRequest = regexp.MustCompile(`^(/|\.{1,2}(/|$))`)

// packageRequest matches a request naming a package, after splitPackageRequest
// has ruled out paths: its name (optionally `node:`-prefixed, scoped), then
// any subpath.
var packageRequest = regexp.MustCompile(`^((?:node:)?(?:@[^/]+/)?[^/]+)/*(.*|)$`)

// splitPackageRequest splits a request naming a package into its name and
// subpath, and false for a path: a Windows drive or share, or `.`, `..` or
// nothing before a `/` or the end.
func splitPackageRequest(request string) (name, subpath string, ok bool) {
	if len(request) >= 3 && isASCIILetter(request[0]) && request[1] == ':' && (request[2] == '\\' || request[2] == '/') {
		return "", "", false
	}
	if strings.HasPrefix(request, `\\`) {
		return "", "", false
	}
	dots := len(request) - len(strings.TrimLeft(request, "."))
	if dots <= 2 && (dots == len(request) || request[dots] == '/') {
		return "", "", false
	}
	match := packageRequest.FindStringSubmatch(request)
	if match == nil {
		return "", "", false
	}
	return match[1], match[2], true
}

func isASCIILetter(char byte) bool {
	return (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z')
}

// requireIssuer returns the issuer a non-absolute request needs, failing where
// there is none.
func requireIssuer(issuer *string) (string, error) {
	if issuer == nil || *issuer == "" {
		return "", pnpError("API_ERROR", "pnp: an issuer is required when the request is neither a builtin nor absolute")
	}
	return *issuer, nil
}

// qualify resolves an unqualified path as node resolves a file: the file
// itself, a directory's `main`, the path with each extension, a directory's
// `index` with each; false where none exists. Each candidate tried is appended
// to candidates. The file system is asked by physical path; the answer keeps
// the virtual path it was asked by.
func qualify(unqualified string, candidates *[]string, extensions []string) (string, bool) {
	*candidates = append(*candidates, unqualified)
	stat, err := os.Stat(ResolveVirtual(unqualified))
	if err == nil && !stat.IsDir() {
		resolved, err := RealpathKeepingVirtual(unqualified)
		if err != nil {
			return unqualified, true
		}
		return resolved, true
	}
	directory := err == nil && stat.IsDir()
	if directory {
		if manifest := readManifest(unqualified); manifest != nil {
			if main, ok := manifest.Get("main"); ok {
				if text, ok := main.(string); ok && text != "" {
					next := nodeResolveFrom(nodeResolve(unqualified), text)
					if next != unqualified {
						if found, ok := qualify(next, candidates, extensions); ok {
							return found, true
						}
					}
				}
			}
		}
	}
	for _, extension := range extensions {
		candidate := unqualified + extension
		*candidates = append(*candidates, candidate)
		if exists(ResolveVirtual(candidate)) {
			return candidate, true
		}
	}
	if directory {
		for _, extension := range extensions {
			candidate := nodeJoin(unqualified, "index"+extension)
			*candidates = append(*candidates, candidate)
			if exists(ResolveVirtual(candidate)) {
				return candidate, true
			}
		}
	}
	return "", false
}

// exists reports whether a file or directory is at path, as node's
// fs.existsSync does.
func exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

// readManifest returns the `package.json` of the package directory location
// (virtual or physical), or nil where there is none, it cannot be read, or it
// is not a JSON object.
func readManifest(location string) *Map {
	data, err := os.ReadFile(nodeJoin(ResolveVirtual(location), "package.json"))
	if err != nil {
		return nil
	}
	value, err := ParseValue(data)
	if err != nil {
		return nil
	}
	manifest, _ := value.(*Map)
	return manifest
}

// readExportMaps returns the `exports` and `imports` of the package at
// location, empty where it declares neither or has no manifest to read.
func readExportMaps(location string) packageManifest {
	manifest := readManifest(location)
	if manifest == nil {
		return packageManifest{}
	}
	exports, _ := manifest.Get("exports")
	imports, _ := manifest.Get("imports")
	return packageManifest{exports: exports, imports: imports}
}

// describing returns err prefixed with the path of the manifest at location.
func describing(location string, err error) error {
	return fmt.Errorf("%s: %s", nodeJoin(location, "package.json"), err.Error())
}

// realpathOf returns location with every symlink in it resolved, a virtual
// location staying virtual, or location itself where it cannot be read.
func realpathOf(location string) string {
	resolved, err := RealpathKeepingVirtual(location)
	if err != nil {
		return location
	}
	return resolved
}
