// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

// Command tsfabr is TypeScript's compiler as fabr runs it. Run as
// `tsfabr --fabr [-p <tsconfig>]` in a staged step whose working directory holds
// the PnP table (`.pnp.data.json`), it compiles the project as js-tools' tsc
// driver does: package names are resolved through the table. It also takes
// tsc's --pprofDir, --checkers and --singleThreaded. Given `--project-files
// <file>` it writes there the project's root files, rootDir and outDir instead
// (see writeProjectFiles). Any other command line runs as `tsc` does. Either
// way, the options TSC_OPTIONS holds come first.
package main

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"

	"pnp"
	"tsfabr/internal/emit"
	"tsfabr/internal/paths"
	reportpkg "tsfabr/internal/report"
	"tsfabr/internal/resolution"
	"tsfabr/internal/rewrites"
	"tsfabr/internal/virtualfs"
	"tsfabr/internal/wave"

	"github.com/microsoft/TypeScript/tsc/api"
)

// fabrMode is the first argument that asks for fabr's compile.
const fabrMode = "--fabr"

// optionsVariable names the environment variable holding tsc options,
// separated by whitespace, read before the command line's own arguments.
const optionsVariable = "TSC_OPTIONS"

// fabrOptions are the options of fabr's compile, each taking a value: the
// name each is written as, to the name it is read by.
var fabrOptions = map[string]string{
	"-p": "--project", "--project": "--project", "--deps-report": "--deps-report",
	"--emit-extension": "--emit-extension", "--source-paths": "--source-paths",
	"--rewrite-imports": "--rewrite-imports", "--resources": "--resources", "--plan": "--plan",
	"--wave-result": "--wave-result", "--project-files": "--project-files",
}

// runtimeOptions are the options of tsc, by lower-case name, that fabr's
// compile takes as tsc does: those that change how the compiler runs, not what
// it compiles.
var runtimeOptions = map[string]bool{"pprofdir": true, "checkers": true, "singlethreaded": true}

func main() {
	os.Exit(run(os.Args[1:]))
}

// run runs the compiler with the command-line arguments args, cancelling it
// on an interrupt or termination signal, and returns the status to exit with.
func run(args []string) int {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	sys, err := api.NewSystem()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	options := strings.Fields(os.Getenv(optionsVariable))
	if len(args) == 0 || args[0] != fabrMode {
		return int(api.CommandLine(ctx, sys, append(options, args...)))
	}
	status, err := compileForFabr(ctx, sys, append(options, args[1:]...))
	if err != nil {
		fmt.Fprintln(os.Stderr, "tsfabr:", err)
		return 1
	}
	return status
}

// compileForFabr runs fabr's compile with its arguments args, and returns the
// status to exit with, or an error where the compile could not be run or a
// correction, lookup or record of it failed.
func compileForFabr(ctx context.Context, sys api.System, args []string) (int, error) {
	own, commandLine, err := splitArgs(args)
	if err != nil {
		return 0, err
	}
	project := cmp.Or(own["--project"], "tsconfig.json")
	report := own["--deps-report"]
	jsExtension := own["--emit-extension"]
	sourcePathsFile := own["--source-paths"]
	rulesFile := own["--rewrite-imports"]
	resourcesFile := own["--resources"]
	planFile := own["--plan"]
	resultFile := own["--wave-result"]
	projectFilesFile := own["--project-files"]
	// Files are named by their virtual paths, and read at their physical ones.
	files := virtualfs.New(sys.FS())
	sys = api.WithFS(sys, files)
	root, err := os.Getwd()
	if err != nil {
		return 0, err
	}
	if projectFilesFile != "" {
		return writeProjectFiles(sys, project, commandLine, paths.Resolve(root, projectFilesFile))
	}
	// A dependency's invalid `exports` map is read as the compiler reads it.
	table, err := pnp.LoadResolver(root, pnp.Options{LooseExports: true})
	if err != nil {
		return 0, err
	}
	if jsExtension != "" {
		if err := emit.CheckEmitExtension(jsExtension); err != nil {
			return 0, err
		}
	}
	var sourcePaths emit.SourcePaths
	if sourcePathsFile != "" {
		if sourcePaths, err = emit.ReadSourcePaths(paths.Resolve(root, sourcePathsFile)); err != nil {
			return 0, err
		}
	}
	compile := api.CompileOptions{CommandLine: commandLine}
	// With no table, resolution is the compiler's, with no resource handling.
	resolved := resolution.New(table, root)
	var rules []rewrites.Rule
	var resources []string
	if rulesFile != "" {
		if rules, err = rewrites.Read(root, rulesFile); err != nil {
			return 0, err
		}
	}
	if resourcesFile != "" && table != nil {
		if resources, err = rewrites.ReadResources(root, resourcesFile); err != nil {
			return 0, err
		}
	}
	resolved.Configure(rules, resources)
	compile.CreateResolver = resolved.Factory()
	// With a plan, the driver planned an incremental compile: the run checks
	// and emits the plan's wave.
	var run *wave.Run
	if planFile != "" {
		plan, err := wave.ReadPlan(paths.Resolve(root, planFile))
		if err != nil {
			return 0, err
		}
		run = wave.New(root, table, plan)
		compile.CreateResolver = run.Factory(compile.CreateResolver)
		compile.Run = run.Compile
	}
	globals := emit.NewCrossFormatGlobals()
	// The specifier rewrite names the emitted file for an import written with a
	// TypeScript extension.
	compile.RewritesTsExtensions = true
	compile.FinishDiagnostics = func(diagnostics []*api.Diagnostic) []*api.Diagnostic {
		return globals.FinishDiagnostics(resolved.FinishDiagnostics(diagnostics))
	}
	compile.CustomTransformers = func(options *api.CompilerOptions) (*api.CustomTransformers, error) {
		transformers := &api.CustomTransformers{}
		// First among the transforms before the compiler's own, so it visits the
		// parse tree the checker answers for.
		if bridge := globals.Transform(options); bridge != nil {
			transformers.Before = append(transformers.Before, bridge)
		}
		if run != nil {
			transformers.AfterDeclarations = append(transformers.AfterDeclarations, run.ForwardingObserver())
		}
		layout, err := emit.LayoutOf(options, jsExtension, resolved)
		if err != nil {
			return nil, err
		}
		rewriter := emit.SpecifierRewriter(layout)
		transformers.Before = append(transformers.Before, rewriter)
		transformers.AfterDeclarations = append(transformers.AfterDeclarations, rewriter)
		if emit.EmitsESModules(options) {
			transformers.After = append(transformers.After, emit.DefaultImportInterop())
		}
		return transformers, nil
	}
	output := sys.FS()
	// The first correction that failed: fabr's own failure, which the compiler
	// would report as a file it could not write. Guarded by correctionMutex, as
	// the compiler may write files concurrently.
	var correctionFailure error
	var correctionMutex sync.Mutex
	compile.WriteFile = func(fileName api.RootedFilePath, text string, data *api.WriteFileData) error {
		corrected, written, err := correctOutput(fileName.AsString(), text, root, resolved, jsExtension, sourcePaths)
		if err != nil {
			correctionMutex.Lock()
			correctionFailure = cmp.Or(correctionFailure, err)
			correctionMutex.Unlock()
			return err
		}
		if run != nil && data != nil {
			run.Emitted(written, corrected, data.SourceFile)
		}
		return output.WriteFile(api.RootedFilePathFromAbsolute(written), corrected)
	}
	status, err := api.CompileProject(ctx, sys, project, compile)
	var runFailure error
	if run != nil {
		runFailure = run.Err()
	}
	if err = cmp.Or(err, correctionFailure, resolved.Err(), runFailure); err != nil {
		return 0, err
	}
	// Written whether or not the compile succeeded: the result first, as what
	// it learns is looked up through the table, and the report holds every
	// lookup.
	if run != nil && resultFile != "" {
		if err := run.WriteResult(paths.Resolve(root, resultFile)); err != nil {
			return 0, err
		}
	}
	if report != "" && table != nil {
		var compiled any
		if run != nil {
			compiled = run.Telemetry()
			if err := run.Err(); err != nil {
				return 0, err
			}
		}
		if err := reportpkg.Write(paths.Resolve(root, report), table, files.Reads(), compiled); err != nil {
			return 0, err
		}
	}
	return int(status), nil
}

// splitArgs returns the arguments of fabr's compile, args, as its own options,
// each value by the name it is read by (the first given, where one is given
// twice), and tsc's runtime options, as tsc takes them. Returns
// an error naming an argument that is neither.
func splitArgs(args []string) (own map[string]string, commandLine []string, err error) {
	own = map[string]string{}
	for i := 0; i < len(args); i++ {
		arg := args[i]
		name, isOwn := fabrOptions[arg]
		switch {
		case isOwn:
			if i+1 == len(args) {
				return nil, nil, fmt.Errorf("%s takes a value", arg)
			}
			if _, given := own[name]; !given {
				own[name] = args[i+1]
			}
			i++
		case strings.HasPrefix(arg, "-") && runtimeOptions[strings.ToLower(strings.TrimLeft(arg, "-"))]:
			commandLine = append(commandLine, arg)
			// A value, which tsc's parser judges; a boolean option's may be none.
			if i+1 < len(args) && !strings.HasPrefix(args[i+1], "-") {
				commandLine = append(commandLine, args[i+1])
				i++
			}
		default:
			return nil, nil, fmt.Errorf("'%s' is no option of fabr's compile, which takes tsc's --pprofDir, --checkers and --singleThreaded alone", arg)
		}
	}
	return own, commandLine, nil
}

// correctOutput corrects a file the compiler emits before it is written, and
// returns its text and the name it is written under: a declaration's paths
// into the tree pool named as packages, the build root removed, a
// declaration's unions and type literals in canonical order, renamed to
// jsExtension where one is given, and a map's sources named by their fabr
// references.
func correctOutput(fileName, text, root string, resolved *resolution.Resolution, jsExtension string, sourcePaths emit.SourcePaths) (string, string, error) {
	if emit.IsDeclaration(fileName) {
		if err := resolved.WithTable(func(table *pnp.Resolver, conditions pnp.ConditionSet, resolvesTo func(specifier, issuer string) (string, bool)) error {
			rewritten, err := emit.RewriteDeclaration(fileName, text, table, conditions, resolvesTo)
			text = rewritten
			return err
		}); err != nil {
			return "", "", err
		}
	}
	text = emit.RelativizeBuildRoot(text, root)
	// Last of the text corrections, so it sorts the text that ships, and
	// before a wave hashes what was emitted.
	if emit.IsDeclaration(fileName) {
		text = emit.CanonicalizeUnions(fileName, text)
	}
	if jsExtension != "" {
		retargeted, err := emit.RetargetSourceMap(fileName, text, jsExtension)
		if err != nil {
			return "", "", err
		}
		text = retargeted
	}
	if sourcePaths != nil && strings.HasSuffix(fileName, ".map") {
		referenced, err := emit.WithReferencedSources(text, fileName, root, sourcePaths)
		if err != nil {
			return "", "", err
		}
		text = referenced
	}
	return text, emit.RenamedOutput(fileName, jsExtension), nil
}

// writeProjectFiles writes to file what the project whose tsconfig is
// configFile compiles, with commandLine laid over it: its root files, and its
// rootDir and outDir (null where it states none), as absolute paths. Returns
// the status to exit with: where the tsconfig or commandLine has errors they
// are reported and nothing is written. Returns an error where the file could
// not be written.
func writeProjectFiles(sys api.System, configFile string, commandLine []string, file string) (int, error) {
	fileNames, options, status := api.ReadProject(sys, configFile, commandLine)
	if options == nil {
		return int(status), nil
	}
	orNull := func(directory string) *string {
		if directory == "" {
			return nil
		}
		return &directory
	}
	document, err := json.Marshal(struct {
		FileNames []string `json:"fileNames"`
		RootDir   *string  `json:"rootDir"`
		OutDir    *string  `json:"outDir"`
	}{fileNames, orNull(options.RootDir.AsString()), orNull(options.OutDir.AsString())})
	if err == nil {
		err = os.WriteFile(file, document, 0o644)
	}
	return 0, err
}
