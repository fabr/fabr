// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

// Package resolution resolves a program's modules through fabr's PnP table, as
// js-tools' tsc driver does.
//
// A module specifier is resolved by its kind:
//   - A relative or rooted path is the compiler's to resolve.
//   - A bare package name or a `#` import is answered through the table: the
//     package the table binds the name to for the importing package (where it
//     binds none, the one the compilation depends on directly), then the files
//     that package's `exports` (or `imports`) map publishes for it under the
//     import's conditions. The compiler then finds each file as a path:
//     extension probing, and `types`/`main` for a package with no `exports`.
//
// Of the files a package publishes for a specifier, the first (the one node
// loads) answers, unless it has no typings and a later one has. A specifier
// still without typings then tries, in order: the declaration under the plain
// name beside a `.cjs`/`.mjs` file, the package's own `types`/`main` (for the
// bare package name only), and the `@types` package for the name. Where
// nothing has typings the untyped file stands.
//
// A type reference looks up `@types/<name>`, then `<name>`, as a dependency of
// the compilation, and only where the compilation has neither, as one of the
// referencing package.
package resolution

import (
	"cmp"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"

	"pnp"
	"tsfabr/internal/rewrites"

	"github.com/microsoft/TypeScript/tsc/api"
)

// untyped matches a file that carries no declarations.
var untyped = regexp.MustCompile(`\.[cm]?jsx?$`)

// formatTagged matches a file whose extension states its module format.
var formatTagged = regexp.MustCompile(`\.[cm]js$`)

// Resolution is a compile's resolution through a PnP table: what makes its
// program's resolvers, and what they share. It is safe for concurrent use.
type Resolution struct {
	root string
	// mutex guards the rest: the PnP resolver records its lookups.
	mutex   sync.Mutex
	table   *pnp.Resolver
	answers map[string]*api.ResolvedModule
	// presentResources are the side-effect imports of files that are present,
	// by importing file then specifier: the imports whose "cannot find module"
	// FinishDiagnostics drops.
	presentResources map[string]map[string]bool
	// missingFiles are the imports that load at runtime and certainly name no
	// file, by importing file then specifier.
	missingFiles map[string]map[string]missingFile
	// completed is the completed spelling of each package specifier whose
	// `exports` target was written without an extension, by importing
	// package and specifier.
	completed map[string]string
	// rules are the import rewrite rules, nil for none.
	rules []rewrites.Rule
	// resourceNames are the target's own resources, relative to `rootDir`;
	// declared is each as a path, once the project's `rootDir` is known.
	resourceNames []string
	declared      map[string]bool
	// sourceRoot is the project's `rootDir`, "" where it states none.
	sourceRoot string
	// program is the latest program's resolver, which holds its file system,
	// its compiler options and the compiler's own resolver; nil until a
	// program is made.
	program *Resolver
	// failure is the first error a lookup met that it had no way to return.
	failure error
}

// fail records err, the error a lookup met where it has no way to return one,
// unless an earlier one is recorded. Called with the mutex held.
func (s *Resolution) fail(err error) {
	s.failure = cmp.Or(s.failure, err)
}

// Err returns the first error a lookup met that it had no way to return: one
// made for a type reference, a diagnostic or the emit.
func (s *Resolution) Err() error {
	s.mutex.Lock()
	defer s.mutex.Unlock()
	return s.failure
}

// Configure gives the resolution the compile's import rewrite rules (nil for
// none) and its own resources, by their names relative to `rootDir`.
func (s *Resolution) Configure(rules []rewrites.Rule, resourceNames []string) {
	s.rules = rules
	s.resourceNames = resourceNames
}

// New returns a compile's resolution through table, its files staged at root.
// With a nil table the program resolves as the compiler does, and only the
// emit's questions of a path are answered.
func New(table *pnp.Resolver, root string) *Resolution {
	return &Resolution{
		root:             root,
		table:            table,
		answers:          map[string]*api.ResolvedModule{},
		presentResources: map[string]map[string]bool{},
		missingFiles:     map[string]map[string]missingFile{},
		completed:        map[string]string{},
	}
}

// Factory returns what makes a program's resolver.
func (s *Resolution) Factory() func(api.ResolverOptions) api.Resolver {
	return func(options api.ResolverOptions) api.Resolver {
		fallback := api.NewDefaultResolver(options)
		program := &Resolver{
			Resolution: s,
			fallback:   fallback,
			fs:         options.Host.FS(),
			options:    options.CompilerOptions,
		}
		s.mutex.Lock()
		defer s.mutex.Unlock()
		s.program = program
		s.sourceRoot = options.CompilerOptions.RootDir.AsString()
		if s.table == nil {
			return fallback
		}
		if s.declared == nil {
			base := s.sourceRoot
			if base == "" {
				base = s.root
			}
			s.declared = map[string]bool{}
			for _, name := range s.resourceNames {
				s.declared[filepath.Join(base, filepath.FromSlash(name))] = true
			}
		}
		return program
	}
}

// Resolver resolves a program's modules through a PnP table, and passes every
// other lookup to the compiler's own resolver. It is safe for concurrent use.
type Resolver struct {
	*Resolution
	fallback api.Resolver
	fs       api.FS
	options  *api.CompilerOptions
}

// BaseDirectory returns the directory the compiler's resolver resolves against.
func (r *Resolver) BaseDirectory() api.RootedDirectoryPath {
	return r.fallback.BaseDirectory()
}

// GetResolutionData returns the compiler's resolver's record of its lookups.
func (r *Resolver) GetResolutionData() *api.ResolutionData {
	return r.fallback.GetResolutionData()
}

// ResolveModuleNameFromDirectory resolves as the compiler's resolver does: only
// the language service asks it.
func (r *Resolver) ResolveModuleNameFromDirectory(name string, directory api.RootedDirectoryPath, mode api.ResolutionMode) (*api.ResolvedModule, []api.DiagAndArgs, error) {
	return r.fallback.ResolveModuleNameFromDirectory(name, directory, mode)
}

// ResolveModuleName resolves the specifier name imported by file for mode, as
// an import that loads at runtime.
func (r *Resolver) ResolveModuleName(name string, file api.RootedFilePath, mode api.ResolutionMode, redirected api.ResolvedProjectReference) (*api.ResolvedModule, []api.DiagAndArgs, error) {
	return r.resolveModule(name, file, mode, redirected, true)
}

// ResolveModuleNameForUsage resolves the specifier name written at usage in
// source for mode: an import that loads nothing at runtime (`import type`, any
// import of a declaration file) is resolved to the first file the package
// publishes for it that has typings.
func (r *Resolver) ResolveModuleNameForUsage(name string, file api.RootedFilePath, mode api.ResolutionMode, redirected api.ResolvedProjectReference, source *api.SourceFile, usage *api.Node) (*api.ResolvedModule, []api.DiagAndArgs, error) {
	loads := api.ImportLoadsAtRuntime(source, usage)
	answer, trace, err := r.resolveModule(name, file, mode, redirected, loads)
	if err == nil && (answer == nil || !answer.IsResolved()) {
		r.recordUnresolved(name, file.AsString(), mode, source, usage, loads)
	}
	return answer, trace, err
}

// resolveModule resolves the specifier name imported by file for mode, by an
// import that loads at runtime or not.
func (r *Resolver) resolveModule(name string, file api.RootedFilePath, mode api.ResolutionMode, redirected api.ResolvedProjectReference, loads bool) (*api.ResolvedModule, []api.DiagAndArgs, error) {
	issuer := file.AsString()
	if own, ok := r.OwnSpecifier(name, issuer); ok {
		return r.fallback.ResolveModuleName(r.rewritten(own, issuer), file, mode, redirected)
	}
	_, _, bare := pnp.SplitSpecifier(name)
	if !bare && !strings.HasPrefix(name, "#") {
		return r.fallback.ResolveModuleName(r.rewritten(name, issuer), file, mode, redirected)
	}
	r.mutex.Lock()
	defer r.mutex.Unlock()
	answer, err := r.answerFor(name, issuer, mode, loads)
	return answer, nil, err
}

// answerFor resolves a bare name or `#` import as resolvePackageSpecifier
// does, keeping the answer for every file of the issuer's package. Called with
// the mutex held.
func (r *Resolver) answerFor(name, issuer string, mode api.ResolutionMode, loads bool) (*api.ResolvedModule, error) {
	locator, err := r.table.LocatorOf(issuer)
	if err != nil {
		return nil, err
	}
	key := locator + "\x00" + name + "\x00" + strconv.Itoa(int(mode)) + "\x00" + strconv.FormatBool(loads)
	if held, ok := r.answers[key]; ok {
		return held, nil
	}
	answer, err := r.resolvePackageSpecifier(name, issuer, mode, loads)
	if err != nil {
		return nil, err
	}
	r.answers[key] = answer
	return answer, nil
}

// resolvePackageSpecifier resolves a bare name or `#` import through the table:
// the published file where it has typings, else the typings recoveries, else
// the untyped file. Called with the mutex held.
func (r *Resolver) resolvePackageSpecifier(specifier, issuer string, mode api.ResolutionMode, loads bool) (*api.ResolvedModule, error) {
	conditions := r.conditionsFor(mode)
	published, err := r.typesVersionsTarget(specifier, issuer)
	if err != nil {
		return nil, err
	}
	if published == nil {
		if published, err = r.through(specifier, issuer, conditions, loads); err != nil {
			return nil, err
		}
	}
	if isUntyped(published) {
		recovered, err := r.recoverTypings(specifier, published, issuer, conditions, loads)
		if err != nil {
			return nil, err
		}
		if recovered != nil {
			return recovered, nil
		}
	}
	if published == nil {
		return &api.ResolvedModule{}, nil
	}
	return published, nil
}

// conditionsFor returns the `exports` conditions an import written for mode
// satisfies: `types`; `require` for a CommonJS import and `import` otherwise
// (by mode, else the emitted module kind); `module-sync`; the project's
// `customConditions`; and each versioned `types@<range>` key the compiler
// satisfies.
func (r *Resolver) conditionsFor(mode api.ResolutionMode) pnp.ConditionSet {
	return versionedTypes{r.plainConditionsFor(mode)}
}

// versionedTypes is a condition set that also holds each `types@<range>` key
// the compiler satisfies, where it holds `types`.
type versionedTypes struct {
	plain pnp.Conditions
}

// Has reports whether the set holds condition.
func (v versionedTypes) Has(condition string) bool {
	if v.plain.Has(condition) {
		return true
	}
	versionRange, versioned := strings.CutPrefix(condition, "types@")
	return versioned && v.plain.Has("types") && api.CompilerSatisfies(versionRange)
}

// plainConditionsFor returns conditionsFor's conditions but the versioned keys.
func (r *Resolver) plainConditionsFor(mode api.ResolutionMode) pnp.Conditions {
	return plainConditionsOf(r.options, mode)
}

// plainConditionsOf returns the conditions but the versioned keys an import
// written for mode satisfies, compiled with options.
func plainConditionsOf(options *api.CompilerOptions, mode api.ResolutionMode) pnp.Conditions {
	commonjs := mode == api.ResolutionModeCommonJS
	if mode == api.ResolutionModeNone {
		commonjs = options.GetEmitModuleKind() == api.ModuleKindCommonJS
	}
	system := "import"
	if commonjs {
		system = "require"
	}
	return pnp.NewConditions(append([]string{"types", system, "module-sync"}, options.CustomConditions...)...)
}

// runtimeSuffixes are what an extensionless `exports` target is completed
// with, in order: a runtime file beside it, else the `index` of the directory
// it names.
var runtimeSuffixes = []string{".js", ".mjs", ".cjs", "/index.js", "/index.mjs", "/index.cjs"}

// published returns the files the package publishes for specifier under
// conditions, in the package's own order.
//
// An `exports` target names a file exactly, so a target with no extension
// that names no file is completed to the file beside it with a runtime
// extension, or the `index` of the directory it names, where the specifier
// spelled that way resolves through the same map to that file. The spelling
// is recorded for the emit (PackageSpecifier); a target no spelling reaches is
// dropped.
func (r *Resolver) published(specifier, issuer string, conditions pnp.ConditionSet) ([]string, error) {
	candidates, err := r.table.ResolveAll(specifier, issuer, conditions)
	if err != nil {
		return nil, err
	}
	name, _, bare := pnp.SplitSpecifier(specifier)
	if !bare {
		return candidates, nil
	}
	if hasExports, err := r.table.HasExportsMap(name, issuer); err != nil || !hasExports {
		return candidates, err
	}
	var files []string
	for _, candidate := range candidates {
		if filepath.Ext(candidate) != "" || r.exists(candidate) {
			files = append(files, candidate)
			continue
		}
		for _, suffix := range runtimeSuffixes {
			file := candidate + filepath.FromSlash(suffix)
			if !r.exists(file) {
				continue
			}
			spelled := specifier + suffix
			through, err := r.table.ResolveAll(spelled, issuer, conditions)
			if err != nil {
				return nil, err
			}
			if slices.Contains(through, file) {
				locator, err := r.table.LocatorOf(issuer)
				if err != nil {
					return nil, err
				}
				r.completed[locator+"\x00"+specifier] = spelled
				files = append(files, file)
			}
			break
		}
	}
	return files, nil
}

// asModule returns the compiler's resolution of a path the table produced,
// marked an external library import, or nil where it finds no file.
func (r *Resolver) asModule(target, issuer string) (*api.ResolvedModule, error) {
	resolved, _, err := r.fallback.ResolveModuleName(target, api.RootedFilePathFromAbsolute(issuer), api.ResolutionModeNone, nil)
	if err != nil || resolved == nil || !resolved.IsResolved() {
		return nil, err
	}
	module := *resolved
	module.IsExternalLibraryImport = true
	// It describes the path handed to the compiler, not the specifier written.
	module.ResolvedUsingTsExtension = false
	// The compiler redirects every file of a `name@version` it has loaded to
	// the first copy, and a package's virtual locations share its name and
	// version.
	if pnp.IsVirtual(module.ResolvedFileName.AsString()) {
		module.PackageId = api.ResolvedModule{}.PackageId
	}
	return &module, nil
}

// isUntyped reports whether a resolution is missing or carries no typings.
func isUntyped(module *api.ResolvedModule) bool {
	return module == nil || untyped.MatchString(module.ResolvedFileName.AsString())
}

// through resolves a package specifier to one of the files the package
// publishes for it, in the package's own order, preferring one that carries
// declarations. Where the import loads at runtime the first decides: where it
// is absent the specifier is unresolved, and where it has no typings a later
// file with typings answers, else the first stands. Where it loads nothing,
// the first file with typings answers, else the first that resolves.
func (r *Resolver) through(specifier, issuer string, conditions pnp.ConditionSet, loads bool) (*api.ResolvedModule, error) {
	candidates, err := r.published(specifier, issuer, conditions)
	if err != nil || len(candidates) == 0 {
		return nil, err
	}
	if !loads {
		var first *api.ResolvedModule
		for _, candidate := range candidates {
			found, err := r.asModule(candidate, issuer)
			if err != nil {
				return nil, err
			}
			if found != nil && !isUntyped(found) {
				return found, nil
			}
			if first == nil {
				first = found
			}
		}
		return first, nil
	}
	primary, err := r.asModule(candidates[0], issuer)
	if err != nil || !isUntyped(primary) || primary == nil {
		return primary, err
	}
	for _, candidate := range candidates[1:] {
		found, err := r.asModule(candidate, issuer)
		if err != nil {
			return nil, err
		}
		if !isUntyped(found) {
			return found, nil
		}
	}
	return primary, nil
}

// recoverTypings looks up typings for a specifier whose published file has
// none, trying in turn the declaration beside a `.cjs`/`.mjs` file, the
// package's own `types`/`main` for the bare package name, and the `@types`
// package. The first two are tried only where the package published a file.
// Nil where none has typings.
func (r *Resolver) recoverTypings(specifier string, published *api.ResolvedModule, issuer string, conditions pnp.ConditionSet, loads bool) (*api.ResolvedModule, error) {
	name, subpath, bare := pnp.SplitSpecifier(specifier)
	var probes []func() (*api.ResolvedModule, error)
	if published != nil {
		probes = append(probes, func() (*api.ResolvedModule, error) { return r.siblingTypings(specifier, issuer, conditions) })
		if bare && subpath == "" {
			probes = append(probes, func() (*api.ResolvedModule, error) { return r.legacyTypings(name, issuer) })
		}
	}
	if bare {
		_, declared, err := r.table.LocationOf(name, issuer)
		if err != nil {
			return nil, err
		}
		// Not where the package is in the compile, published nothing for the
		// specifier, and the import loads at runtime (node would refuse it).
		if published != nil || !declared || !loads {
			sidecar := pnp.TypesPackageName(name)
			if subpath != "" {
				sidecar += "/" + subpath
			}
			probes = append(probes, func() (*api.ResolvedModule, error) { return r.through(sidecar, issuer, conditions, loads) })
		}
	}
	for _, probe := range probes {
		found, err := probe()
		if err != nil {
			return nil, err
		}
		if !isUntyped(found) {
			return found, nil
		}
	}
	return nil, nil
}

// siblingTypings returns the declaration file under the plain name beside the
// `.cjs`/`.mjs` file a package publishes, found by asking the compiler for the
// `.js` spelling.
func (r *Resolver) siblingTypings(specifier, issuer string, conditions pnp.ConditionSet) (*api.ResolvedModule, error) {
	candidates, err := r.published(specifier, issuer, conditions)
	if err != nil || len(candidates) == 0 || !formatTagged.MatchString(candidates[0]) {
		return nil, err
	}
	return r.asModule(formatTagged.ReplaceAllString(candidates[0], ".js"), issuer)
}

// legacyTypings returns the package's own `types`/`main`, found by handing the
// compiler the package's directory.
func (r *Resolver) legacyTypings(name, issuer string) (*api.ResolvedModule, error) {
	location, found, err := r.table.LocationOf(name, issuer)
	if err != nil || !found {
		return nil, err
	}
	return r.asModule(location, issuer)
}

// typedAmong returns the compiler's resolution of the first of targets that
// carries declarations, or nil where none does.
func (r *Resolver) typedAmong(targets []string, issuer string) (*api.ResolvedModule, error) {
	for _, target := range targets {
		found, err := r.asModule(target, issuer)
		if err != nil {
			return nil, err
		}
		if !isUntyped(found) {
			return found, nil
		}
	}
	return nil, nil
}

// ResolveTypeReferenceDirective resolves a type reference (`types` in the
// tsconfig, `/// <reference types>`): `@types/<name>`, then `<name>`, each
// looked up from the compile root first and from the referencing file's
// package only where the root binds nothing.
func (r *Resolver) ResolveTypeReferenceDirective(name string, file api.RootedFilePath, mode api.ResolutionMode, redirected api.ResolvedProjectReference) (*api.ResolvedTypeReferenceDirective, []api.DiagAndArgs) {
	r.mutex.Lock()
	defer r.mutex.Unlock()
	issuer := file.AsString()
	if issuer == "" {
		issuer = r.root
	}
	conditions := r.conditionsFor(mode)
	for _, candidate := range []string{pnp.TypesPackageName(name), name} {
		targets, err := r.published(candidate, r.root, conditions)
		if err == nil && len(targets) == 0 {
			targets, err = r.published(candidate, issuer, conditions)
		}
		if err != nil {
			r.fail(err)
			break
		}
		resolved, err := r.typedAmong(targets, issuer)
		if err != nil {
			r.fail(err)
			break
		}
		if resolved != nil {
			return &api.ResolvedTypeReferenceDirective{
				Primary:                 true,
				ResolvedFileName:        resolved.ResolvedFileName,
				ResolvedPath:            resolved.ResolvedPath,
				IsExternalLibraryImport: true,
			}, nil
		}
	}
	return &api.ResolvedTypeReferenceDirective{}, nil
}

// typesVersionsTarget returns the compiler's resolution of where a package's
// `typesVersions` maps a subpath import, for a package with no `exports` map,
// or nil where it maps none to a file with typings. The compiler applies
// `typesVersions` to a package it finds in `node_modules`, never to a path it
// is handed, which is how a subpath reaches it here.
func (r *Resolver) typesVersionsTarget(specifier, issuer string) (*api.ResolvedModule, error) {
	name, subpath, bare := pnp.SplitSpecifier(specifier)
	if !bare || subpath == "" {
		return nil, nil
	}
	location, found, err := r.table.LocationOf(name, issuer)
	if err != nil || !found {
		return nil, err
	}
	text, ok := r.fs.ReadFile(api.RootedFilePathFromAbsolute(filepath.Join(location, "package.json")))
	if !ok {
		return nil, nil
	}
	value, err := pnp.ParseValue([]byte(text))
	manifest, isMap := value.(*pnp.Map)
	if err != nil || !isMap {
		return nil, nil
	}
	if exports, has := manifest.Get("exports"); has && exports != nil {
		return nil, nil
	}
	versions, _ := manifest.Get("typesVersions")
	paths := selectedTypesVersion(versions)
	if paths == nil {
		return nil, nil
	}
	var targets []string
	for _, target := range typesVersionsSubstitutions(paths, subpath) {
		targets = append(targets, filepath.Join(location, filepath.FromSlash(target)))
	}
	return r.typedAmong(targets, issuer)
}

// selectedTypesVersion returns the `typesVersions` path map the compiler
// selects, the first entry whose version range it satisfies, or nil where
// none applies or the field is not a map.
func selectedTypesVersion(typesVersions pnp.Value) *pnp.Map {
	versions, ok := typesVersions.(*pnp.Map)
	if !ok {
		return nil
	}
	for _, versionRange := range versions.Keys {
		if api.CompilerSatisfies(versionRange) {
			paths, _ := versions.Values[versionRange].(*pnp.Map)
			return paths
		}
	}
	return nil
}

// typesVersionsSubstitutions returns the substitutions a `typesVersions` path
// map gives subpath, matched as the compiler matches `paths`: an exact key,
// else the single-`*` pattern with the longest prefix, its capture filling
// each substitution's `*`.
func typesVersionsSubstitutions(paths *pnp.Map, subpath string) []string {
	if exact, ok := paths.Get(subpath); ok {
		return stringsOf(exact)
	}
	bestPrefix := -1
	var captured string
	var substitutions []string
	for _, pattern := range paths.Keys {
		star := strings.Index(pattern, "*")
		if star < 0 || strings.Contains(pattern[star+1:], "*") {
			continue
		}
		prefix, suffix := pattern[:star], pattern[star+1:]
		fits := len(subpath) >= len(prefix)+len(suffix) && strings.HasPrefix(subpath, prefix) && strings.HasSuffix(subpath, suffix)
		if fits && len(prefix) > bestPrefix {
			bestPrefix = len(prefix)
			captured = subpath[len(prefix) : len(subpath)-len(suffix)]
			substitutions = stringsOf(paths.Values[pattern])
		}
	}
	var result []string
	for _, substitution := range substitutions {
		result = append(result, strings.Replace(substitution, "*", captured, 1))
	}
	return result
}

// stringsOf returns the strings a JSON array value holds.
func stringsOf(value pnp.Value) []string {
	list, _ := value.([]pnp.Value)
	var texts []string
	for _, entry := range list {
		if text, ok := entry.(string); ok {
			texts = append(texts, text)
		}
	}
	return texts
}

// rewritten returns a relative specifier imported by issuer as resolution must
// look for it: renamed by the first matching rewrite rule, else as written.
func (s *Resolution) rewritten(specifier, issuer string) string {
	return rewrites.Rewritten(specifier, issuer, s.sourceRoot, s.rules)
}
