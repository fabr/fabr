// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

package wave

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"

	"pnp"
	"tsfabr/internal/emit"
	"tsfabr/internal/paths"

	"github.com/microsoft/TypeScript/tsc/api"
)

// Expansion says why a wave became every project file, and the seed that made
// it.
type Expansion struct {
	Reason string `json:"reason"`
	Cause  string `json:"cause,omitempty"`
}

// Bound is how many project files a run rooted its program at, of how many.
type Bound struct {
	Roots   int `json:"roots"`
	Project int `json:"project"`
}

// Diagnostic is a diagnostic as the run report records it.
type Diagnostic struct {
	File      string `json:"file,omitempty"`
	Code      int32  `json:"code"`
	Category  string `json:"category"`
	Message   string `json:"message"`
	Line      int    `json:"line,omitempty"`
	Character int    `json:"character,omitempty"`
}

// Telemetry is a run's account of its compile, the run report's `compile`
// field.
type Telemetry struct {
	// Wave is every file the wave came to hold, in the order it grew.
	Wave []string `json:"wave"`
	// Expanded is set where the wave became every project file because a
	// file affecting global scope changed.
	Expanded *Expansion `json:"expanded,omitempty"`
	// Emitted are the files written, by the names they were written as.
	Emitted []string `json:"emitted"`
	// FellBack is true where the run was redone rooted at every project file.
	FellBack bool `json:"fellBack,omitempty"`
	// Diagnostics are the wave's files' syntactic and semantic diagnostics.
	Diagnostics []Diagnostic `json:"diagnostics"`
	// Bound is set where the run rooted its program at a subset of the
	// project files.
	Bound *Bound `json:"bound,omitempty"`
}

// Run is one compile of a plan: the program built at the plan's roots, the
// wave checked and emitted, and the memo lines it learned.
type Run struct {
	root  string
	table *pnp.Resolver
	plan  *Plan
	// seeds are the plan's seeds; nil for a compile of every project file.
	seeds    map[string]bool
	declared map[string]string
	moved    map[string]bool

	mutex sync.Mutex
	// failure is the first error a lookup through the table or the resolver
	// met, which the run's callers have no way to return.
	failure error
	// failureMutex guards failure, apart from mutex, so a lookup made with
	// mutex held can record its error.
	failureMutex sync.Mutex
	// resolver is the program's resolver, which answers lookups the program
	// did not make.
	resolver api.Resolver
	// resolutions are the module lookups the program made, by the absolute
	// file making them: what each specifier resolved to, "" for nothing.
	resolutions map[string]map[string]string
	// forwarded are the specifiers each file's emitted declarations import, by
	// the absolute file.
	forwarded map[string]map[string]bool
	// priorShapes are the hashes of what each written name held before this
	// process first wrote it, "" for nothing; kept across the fallback rerun.
	priorShapes map[string]string

	// emitPrefix is the output directory as a node-name prefix (`build/`), ""
	// where output lands beside its sources.
	emitPrefix string
	// onDisk are the project's files, by node name.
	onDisk map[string]bool
	// byName are the files of the program last built that are nodes of the
	// graph, by node name, in the program's order in names.
	byName map[string]*api.SourceFile
	names  []string
	// Per run of the wave.
	emitted    []string
	outputs    map[string][]string
	shapes     map[string]string
	baseShapes map[string]string
	// The checked files' diagnostics: the semantic ones for the report, both
	// for the telemetry.
	syntactic   []*api.Diagnostic
	semantic    []*api.Diagnostic
	emitResults []*api.Diagnostic
	emitSkipped bool
	wave        []string
	expanded    *Expansion
	voided      bool
	fellBack    bool
}

// New returns the run of plan for a compile in root, its packages named
// through table (nil where none is staged).
func New(root string, table *pnp.Resolver, plan *Plan) *Run {
	r := &Run{
		root:        root,
		table:       table,
		plan:        plan,
		declared:    plan.Declared,
		moved:       map[string]bool{},
		resolutions: map[string]map[string]string{},
		forwarded:   map[string]map[string]bool{},
		priorShapes: map[string]string{},
	}
	if r.declared == nil {
		r.declared = map[string]string{}
	}
	if plan.Memo == nil {
		plan.Memo = map[string]MemoFile{}
	}
	if plan.Seeds != nil {
		r.seeds = map[string]bool{}
		for _, seed := range plan.Seeds {
			r.seeds[seed] = true
		}
	}
	for _, name := range plan.Moved {
		r.moved[name] = true
	}
	return r
}

// Factory returns the program's resolver factory: inner's resolver (the
// compiler's own where inner is nil), its module lookups recorded.
func (r *Run) Factory(inner func(api.ResolverOptions) api.Resolver) func(api.ResolverOptions) api.Resolver {
	return func(options api.ResolverOptions) api.Resolver {
		var made api.Resolver
		if inner != nil {
			made = inner(options)
		} else {
			made = api.NewDefaultResolver(options)
		}
		r.mutex.Lock()
		r.resolver = made
		r.mutex.Unlock()
		return &recordingResolver{inner: made, run: r}
	}
}

// fail records err as the run's failure, where it is the first.
func (r *Run) fail(err error) {
	r.failureMutex.Lock()
	defer r.failureMutex.Unlock()
	r.failure = cmp.Or(r.failure, err)
}

// Err returns the first error a lookup through the table or the resolver met:
// what the run learned is wrong where there is one.
func (r *Run) Err() error {
	r.failureMutex.Lock()
	defer r.failureMutex.Unlock()
	return r.failure
}

// recordResolution records that file looked specifier up and found answer.
func (r *Run) recordResolution(file, specifier string, answer *api.ResolvedModule) {
	r.mutex.Lock()
	defer r.mutex.Unlock()
	held := r.resolutions[file]
	if held == nil {
		held = map[string]string{}
		r.resolutions[file] = held
	}
	held[specifier] = resolvedFileOf(answer)
}

// forwards records that file's emitted declarations import specifier.
func (r *Run) forwards(file, specifier string) {
	r.mutex.Lock()
	defer r.mutex.Unlock()
	held := r.forwarded[file]
	if held == nil {
		held = map[string]bool{}
		r.forwarded[file] = held
	}
	held[specifier] = true
}

// resolve returns the file specifier, imported by file, resolves to in this
// compile, "" for none: the program's own lookup where it made one.
func (r *Run) resolve(specifier, file string) string {
	r.mutex.Lock()
	if held, ok := r.resolutions[file][specifier]; ok {
		r.mutex.Unlock()
		return held
	}
	resolver := r.resolver
	r.mutex.Unlock()
	if resolver == nil {
		return ""
	}
	var mode api.ResolutionMode
	answer, _, err := resolver.ResolveModuleName(specifier, api.RootedFilePathFromAbsolute(file), mode, nil)
	if err != nil {
		r.fail(err)
		return ""
	}
	return resolvedFileOf(answer)
}

// nodeName returns the name file has in the graph: a dependency's file by the
// path it is reached by, a file of the workspace by its path relative to the
// root; "" for any other file.
func (r *Run) nodeName(file string) string {
	if r.table != nil {
		reached, ok, err := r.table.PathNameOf(file)
		if err != nil {
			r.fail(err)
			return ""
		}
		if ok {
			return reached
		}
	}
	relative, ok := paths.Within(r.root, file)
	if !ok {
		return ""
	}
	return filepath.ToSlash(relative)
}

// isDependency reports whether file is a file of an installed package.
func (r *Run) isDependency(file string) bool {
	if r.table == nil {
		return false
	}
	_, ok, err := r.table.InstanceNameOf(file)
	if err != nil {
		r.fail(err)
		return false
	}
	return ok
}

// Emitted records a file the emit is about to write under written, in its
// final form text, for source; called before it is written.
func (r *Run) Emitted(written, text string, source *api.SourceFile) {
	r.mutex.Lock()
	defer r.mutex.Unlock()
	name := r.nodeName(written)
	if name == "" || source == nil {
		return
	}
	r.emitted = append(r.emitted, name)
	from := r.nodeName(source.FileName().AsString())
	if from == "" {
		return
	}
	r.outputs[from] = append(r.outputs[from], strings.TrimPrefix(name, r.emitPrefix))
	if emit.IsDeclaration(written) {
		r.baseShapes[from] = r.priorShapeOf(written)
		r.shapes[from] = shapeOf([]byte(text))
	}
}

// priorShapeOf returns the hash of what written held before this process first
// wrote it, "" where nothing was there. Called with the mutex held.
func (r *Run) priorShapeOf(written string) string {
	if held, ok := r.priorShapes[written]; ok {
		return held
	}
	shape := ""
	if data, err := os.ReadFile(written); err == nil {
		shape = shapeOf(data)
	}
	r.priorShapes[written] = shape
	return shape
}

// shapeOf returns the hash a declaration's shape is compared by.
func shapeOf(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// affectsGlobalScope reports whether a file's declarations may affect the whole
// program: a script, or a module with any `declare module` or `declare global`
// block. A JSON file never does.
func affectsGlobalScope(file *api.SourceFile) bool {
	if strings.HasSuffix(file.FileName().AsString(), ".json") {
		return false
	}
	return file.ExternalModuleIndicator == nil || len(file.ModuleAugmentations) > 0
}

// Compile checks and emits the plan's wave, for CompileOptions.Run: the program
// rooted at the plan's roots, redone rooted at every project file where the
// wave needed a file it did not hold.
func (r *Run) Compile(ctx context.Context, compile api.CompileRun) ([]*api.Diagnostic, bool, error) {
	r.emitPrefix = emitPrefixOf(r.root, compile.Options.OutDir.AsString())
	r.onDisk = map[string]bool{}
	for _, file := range compile.FileNames {
		if name := r.nodeName(file.AsString()); name != "" {
			r.onDisk[name] = true
		}
	}
	program, err := compile.Build(r.programRoots(compile.FileNames))
	if err != nil {
		return nil, false, err
	}
	// Read before anything is checked, as tsc reads them.
	global := program.GetGlobalDiagnostics(ctx)
	r.runOver(ctx, program, compile.Emit, r.plan.Roots != nil, false)
	if r.voided {
		if program, err = compile.Build(nil); err != nil {
			return nil, false, err
		}
		global = program.GetGlobalDiagnostics(ctx)
		r.runOver(ctx, program, compile.Emit, false, true)
		r.fellBack = true
	}
	diagnostics := slices.Clone(program.GetConfigFileParsingDiagnostics())
	diagnostics = append(diagnostics, r.reported(ctx, program, global)...)
	diagnostics = append(diagnostics, r.emitResults...)
	return diagnostics, r.emitSkipped, nil
}

// reported returns the diagnostics the wave reports before its emit's own,
// gathered as tsc gathers them (GetDiagnosticsOfAnyProgram): the syntactic
// diagnostics of every file program holds, alone where there are any;
// otherwise program's own diagnostics with global, the global diagnostics read
// before the check; and only where there are none of those, the checked files'
// semantic diagnostics with the global diagnostics as they are after the check.
func (r *Run) reported(ctx context.Context, program *api.Program, global []*api.Diagnostic) []*api.Diagnostic {
	if syntactic := program.GetSyntacticDiagnostics(ctx, nil); len(syntactic) > 0 {
		return syntactic
	}
	compilation := append(slices.Clone(program.GetProgramDiagnostics()), global...)
	if len(compilation) > 0 {
		return compilation
	}
	return append(slices.Clone(r.semantic), program.GetGlobalDiagnostics(ctx)...)
}

// emitPrefixOf returns the output directory outDir as a node-name prefix
// (`build/`), "" where there is none or it lies outside root.
func emitPrefixOf(root, outDir string) string {
	if outDir == "" {
		return ""
	}
	relative, ok := paths.Within(root, outDir)
	if !ok || relative == "." {
		return ""
	}
	return filepath.ToSlash(relative) + "/"
}

// programRoots returns the project files among the plan's roots, nil where the
// plan roots the program at every project file. A root that is no project file
// of this compile is no root.
func (r *Run) programRoots(fileNames []api.RootedFilePath) []api.RootedFilePath {
	if r.plan.Roots == nil {
		return nil
	}
	rooted := map[string]bool{}
	for _, name := range r.plan.Roots {
		rooted[name] = true
	}
	roots := []api.RootedFilePath{}
	for _, file := range fileNames {
		if rooted[r.nodeName(file.AsString())] {
			roots = append(roots, file)
		}
	}
	return roots
}

// wipeEmitTree removes the output directory; nothing where output lands beside
// its sources.
func (r *Run) wipeEmitTree() {
	if r.emitPrefix == "" {
		return
	}
	directory := filepath.Join(r.root, filepath.FromSlash(r.emitPrefix))
	if relative, ok := paths.Within(r.root, directory); ok && relative != "." {
		_ = os.RemoveAll(directory)
	}
}

// runOver runs the wave over program. boundRooted is true where program is
// rooted at a subset of the project files; full (the fallback rerun) wipes the
// output and waves every project file.
func (r *Run) runOver(ctx context.Context, program *api.Program, emit api.EmitOptions, boundRooted, full bool) {
	r.mutex.Lock()
	r.emitted = nil
	r.outputs = map[string][]string{}
	r.shapes = map[string]string{}
	r.baseShapes = map[string]string{}
	r.mutex.Unlock()
	r.syntactic = nil
	r.semantic = nil
	r.emitResults = nil
	r.emitSkipped = false
	r.wave = []string{}
	r.expanded = nil
	r.voided = false
	r.byName = map[string]*api.SourceFile{}
	r.names = nil
	if full {
		r.wipeEmitTree()
	}
	seeds := r.seeds
	if full {
		seeds = nil
	}
	for _, file := range program.GetSourceFiles() {
		if program.IsSourceFileDefaultLibrary(file.PathKey()) {
			continue
		}
		if name := r.nodeName(file.FileName().AsString()); name != "" {
			if _, held := r.byName[name]; !held {
				r.names = append(r.names, name)
			}
			r.byName[name] = file
		}
	}
	if seeds != nil {
		r.expanded = r.globalExpansion()
	}
	if r.expanded != nil && boundRooted {
		// A program rooted at the bound cannot check a change to global scope:
		// emit nothing, for the run to be redone rooted at every file.
		r.voided = true
		return
	}
	if r.expanded != nil {
		r.wipeEmitTree()
	}
	if seeds == nil || r.expanded != nil {
		r.compileWhole(ctx, program, emit)
		return
	}
	r.compileWave(ctx, program, emit, seeds)
}

// globalExpansion returns why the wave must be every project file, or nil where
// it need not: a seed that affected global scope in the base build or does now.
func (r *Run) globalExpansion() *Expansion {
	for _, name := range r.plan.Seeds {
		if r.plan.Memo[name].Global {
			return &Expansion{Reason: "a file that affected global scope changed", Cause: name}
		}
		if file := r.byName[name]; file != nil && affectsGlobalScope(file) {
			return &Expansion{Reason: "a changed file affects global scope", Cause: name}
		}
	}
	return nil
}

// isProject reports whether name is a file of the program that is the
// project's own, not an installed package's.
func (r *Run) isProject(name string) bool {
	file := r.byName[name]
	return file != nil && !r.isDependency(file.FileName().AsString())
}

// projectFiles returns the project's files the program holds, in its order.
func (r *Run) projectFiles() []string {
	var files []string
	for _, name := range r.names {
		if r.isProject(name) {
			files = append(files, name)
		}
	}
	return files
}

// recordDeclared records the forwarding edges of name, a source another
// compile declared: what its declaration imports.
func (r *Run) recordDeclared(name string) {
	declaration := paths.Resolve(r.root, r.declared[name])
	data, err := os.ReadFile(declaration)
	if err != nil {
		return
	}
	file := r.byName[name].FileName().AsString()
	for _, specifier := range importedSpecifiers(api.ParseDeclarationFile(declaration, string(data))) {
		r.forwards(file, specifier)
	}
}

// compileWhole checks and emits every project file at once.
func (r *Run) compileWhole(ctx context.Context, program *api.Program, emit api.EmitOptions) {
	files := r.projectFiles()
	r.wave = append(r.wave, files...)
	var targets []*api.SourceFile
	for _, name := range files {
		if _, ok := r.declared[name]; ok {
			r.recordDeclared(name)
		} else {
			targets = append(targets, r.byName[name])
		}
	}
	// Checked first, as the whole program is checked, so emit reuses the types
	// the check resolved; gathered in the program's order.
	semantic := program.GetSemanticDiagnosticsOfFiles(ctx, targets)
	for index, file := range targets {
		r.syntactic = append(r.syntactic, program.GetSyntacticDiagnostics(ctx, file)...)
		r.semantic = append(r.semantic, semantic[index]...)
	}
	if len(targets) > 0 {
		emit.TargetSourceFiles = targets
		result := program.Emit(ctx, emit)
		r.emitResults = append(r.emitResults, result.Diagnostics...)
		r.emitSkipped = r.emitSkipped || result.EmitSkipped
	}
}

// compileWave checks and emits each member of the wave from seeds, adding the
// files each member's interface change reaches, until no new file is reached.
func (r *Run) compileWave(ctx context.Context, program *api.Program, emit api.EmitOptions, seeds map[string]bool) {
	forwarders := r.reverseEdges(func(file MemoFile) []Edge { return file.Forwarding })
	users := r.reverseEdges(func(file MemoFile) []Edge { return file.Use })
	pending := slices.Clone(r.plan.Seeds)
	seen := map[string]bool{}
	for at := 0; at < len(pending); at++ {
		name := pending[at]
		if seen[name] {
			continue
		}
		seen[name] = true
		r.wave = append(r.wave, name)
		changesInterface := r.compileMember(ctx, program, emit, name, seeds)
		if r.voided {
			// What was emitted came from an incomplete program.
			return
		}
		if !changesInterface {
			continue
		}
		for _, conduit := range closure(name, forwarders) {
			for _, affected := range append([]string{conduit}, users[conduit]...) {
				if !seen[affected] {
					pending = append(pending, affected)
				}
			}
		}
	}
}

// compileMember checks and emits the wave's member name, and reports whether
// its interface changed: its emitted declaration differs from the base build's
// (or the base emitted none), or, for a file that emits no declaration, it is a
// seed. A deleted file and a dependency's declaration count as changed; a file
// the program does not hold but that exists voids the run.
func (r *Run) compileMember(ctx context.Context, program *api.Program, emit api.EmitOptions, name string, seeds map[string]bool) bool {
	file := r.byName[name]
	if file == nil {
		if r.onDisk[name] {
			r.voided = true
		}
		return true
	}
	if !r.isProject(name) {
		return true
	}
	if _, ok := r.declared[name]; ok {
		r.recordDeclared(name)
		_, known := r.plan.Memo[name]
		return r.moved[name] || !known
	}
	emit.TargetSourceFiles = []*api.SourceFile{file}
	result := program.Emit(ctx, emit)
	r.emitResults = append(r.emitResults, result.Diagnostics...)
	r.emitSkipped = r.emitSkipped || result.EmitSkipped
	r.syntactic = append(r.syntactic, program.GetSyntacticDiagnostics(ctx, file)...)
	r.semantic = append(r.semantic, program.GetSemanticDiagnostics(ctx, file)...)
	r.mutex.Lock()
	shape, emittedOne := r.shapes[name]
	base := r.baseShapes[name]
	r.mutex.Unlock()
	if emittedOne {
		return shape != base
	}
	return seeds[name]
}

// reverseEdges returns, for each node name, the files of the memo with an edge
// of the kind edges gives to it.
func (r *Run) reverseEdges(edges func(MemoFile) []Edge) map[string][]string {
	reverse := map[string][]string{}
	for _, name := range sortedKeys(r.plan.Memo) {
		for _, edge := range edges(r.plan.Memo[name]) {
			if target := r.targetOf(name, edge); target != "" {
				reverse[target] = append(reverse[target], name)
			}
		}
	}
	return reverse
}

// targetOf returns the node name an edge of from resolves to in this compile,
// "" for none: its recorded target, else what its specifier resolves to, else,
// where that file is gone, what the memo's names give it.
func (r *Run) targetOf(from string, edge Edge) string {
	if edge.Target != "" {
		return edge.Target
	}
	if resolved := r.resolve(edge.Specifier, filepath.Join(r.root, filepath.FromSlash(from))); resolved != "" {
		if live := r.nodeName(resolved); live != "" {
			return live
		}
	}
	return membershipTarget(from, edge.Specifier, func(name string) bool {
		_, ok := r.plan.Memo[name]
		return ok
	})
}

// closure returns name and every file importing it through forwarding edges,
// directly or through other files.
func closure(name string, forwarders map[string][]string) []string {
	found := map[string]bool{}
	var order []string
	pending := []string{name}
	for len(pending) > 0 {
		next := pending[len(pending)-1]
		pending = pending[:len(pending)-1]
		if found[next] {
			continue
		}
		found[next] = true
		order = append(order, next)
		pending = append(pending, forwarders[next]...)
	}
	return order
}

// sortedKeys returns m's keys, in code-unit order.
func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for key := range m {
		keys = append(keys, key)
	}
	slices.SortFunc(keys, pnp.CompareText)
	return keys
}

// edgeFor returns the edge for specifier resolving to the file target ("" for
// nothing), its target recorded only where a later build could not derive it:
// a bare name, and a path into an installed package.
func (r *Run) edgeFor(specifier, target string) Edge {
	named := ""
	if target != "" {
		named = r.nodeName(target)
	}
	derivable := paths.IsPathSpecifier(specifier) && (named == "" || !r.isDependency(target))
	if derivable || named == "" {
		return Edge{Specifier: specifier}
	}
	return Edge{Specifier: specifier, Target: named}
}

// Learned returns the memo lines this run learned: each file the wave held,
// each dependency's declaration the program read, and each project file the
// program holds that the base memo has no line for. A deleted file has none.
func (r *Run) Learned() map[string]MemoFile {
	known := map[string]bool{}
	for _, name := range r.wave {
		known[name] = true
	}
	for name, file := range r.byName {
		if _, inMemo := r.plan.Memo[name]; r.isDependency(file.FileName().AsString()) || !inMemo {
			known[name] = true
		}
	}
	learned := map[string]MemoFile{}
	for name := range known {
		source := r.byName[name]
		if source == nil {
			continue
		}
		fileName := source.FileName().AsString()
		use, forwarding := map[string]Edge{}, map[string]Edge{}
		r.mutex.Lock()
		resolved := r.resolutions[fileName]
		forwarded := r.forwarded[fileName]
		r.mutex.Unlock()
		into := use
		if emit.IsDeclaration(fileName) {
			into = forwarding
		}
		for specifier, target := range resolved {
			into[specifier] = r.edgeFor(specifier, target)
		}
		for specifier := range forwarded {
			forwarding[specifier] = r.edgeFor(specifier, r.resolve(specifier, fileName))
		}
		line := MemoFile{
			Global:     affectsGlobalScope(source),
			Use:        edgeList(use),
			Forwarding: edgeList(forwarding),
			Failed:     r.failedLookups(fileName, use, forwarding),
		}
		if outputs := r.outputs[name]; len(outputs) > 0 {
			line.Outputs = slices.Compact(slices.SortedFunc(slices.Values(outputs), pnp.CompareText))
		}
		learned[name] = line
	}
	return learned
}

// edgeList returns edges sorted by specifier.
func edgeList(edges map[string]Edge) []Edge {
	list := []Edge{}
	for _, specifier := range sortedKeys(edges) {
		list = append(list, edges[specifier])
	}
	return list
}

// failedLookups returns each lookup of a bare name file's edges make, and of
// its `@types` package, that found nothing, as the path it took; nil for none.
func (r *Run) failedLookups(file string, edges ...map[string]Edge) []string {
	if r.table == nil {
		return nil
	}
	failed := map[string]bool{}
	for _, held := range edges {
		for specifier := range held {
			if paths.IsPathSpecifier(specifier) {
				continue
			}
			tried := []string{specifier}
			if name, _, ok := pnp.SplitSpecifier(specifier); ok {
				tried = append(tried, pnp.TypesPackageName(name))
			}
			for _, each := range tried {
				absent, ok, err := r.table.FailedLookupOf(each, file)
				if err != nil {
					r.fail(err)
				} else if ok {
					failed[absent] = true
				}
			}
		}
	}
	if len(failed) == 0 {
		return nil
	}
	return sortedKeys(failed)
}

// Telemetry returns the run's account of its compile.
func (r *Run) Telemetry() *Telemetry {
	telemetry := &Telemetry{
		Wave:        r.wave,
		Expanded:    r.expanded,
		Emitted:     slices.Compact(slices.SortedFunc(slices.Values(r.emitted), pnp.CompareText)),
		FellBack:    r.fellBack,
		Diagnostics: []Diagnostic{},
	}
	if telemetry.Emitted == nil {
		telemetry.Emitted = []string{}
	}
	for _, diagnostic := range slices.Concat(r.syntactic, r.semantic) {
		structured := Diagnostic{
			Code:     diagnostic.Code(),
			Category: diagnostic.Category().Name(),
			Message:  api.FlattenedMessage(diagnostic, " "),
		}
		if file := diagnostic.File(); file != nil {
			structured.File = r.nodeName(file.FileName().AsString())
			if structured.File == "" {
				structured.File = file.FileName().AsString()
			}
			line, character := api.LineAndCharacterOf(file, diagnostic.Pos())
			structured.Line, structured.Character = line+1, character+1
		}
		telemetry.Diagnostics = append(telemetry.Diagnostics, structured)
	}
	if r.plan.Roots != nil {
		telemetry.Bound = &Bound{Roots: len(r.plan.Roots), Project: len(r.onDisk)}
	}
	return telemetry
}

// WriteResult writes to file what the run learned, for the driver to merge
// into its memo; fails, writing nothing, where a lookup failed (Err).
func (r *Run) WriteResult(file string) error {
	learned := r.Learned()
	if err := r.Err(); err != nil {
		return err
	}
	text, err := json.Marshal(struct {
		Memo map[string]MemoFile `json:"memo"`
	}{learned})
	if err != nil {
		return err
	}
	return os.WriteFile(file, text, 0o644)
}
