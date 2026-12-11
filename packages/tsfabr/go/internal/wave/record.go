// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

package wave

import (
	"tsfabr/internal/emit"

	"github.com/microsoft/TypeScript/tsc/api"
)

// recordingResolver resolves as the resolver it wraps does, recording each
// module lookup a program makes and what it found.
type recordingResolver struct {
	inner api.Resolver
	run   *Run
}

func (r *recordingResolver) BaseDirectory() api.RootedDirectoryPath {
	return r.inner.BaseDirectory()
}

func (r *recordingResolver) GetResolutionData() *api.ResolutionData {
	return r.inner.GetResolutionData()
}

func (r *recordingResolver) ResolveModuleNameFromDirectory(name string, directory api.RootedDirectoryPath, mode api.ResolutionMode) (*api.ResolvedModule, []api.DiagAndArgs, error) {
	return r.inner.ResolveModuleNameFromDirectory(name, directory, mode)
}

func (r *recordingResolver) ResolveTypeReferenceDirective(name string, file api.RootedFilePath, mode api.ResolutionMode, redirected api.ResolvedProjectReference) (*api.ResolvedTypeReferenceDirective, []api.DiagAndArgs) {
	return r.inner.ResolveTypeReferenceDirective(name, file, mode, redirected)
}

func (r *recordingResolver) ResolveModuleName(name string, file api.RootedFilePath, mode api.ResolutionMode, redirected api.ResolvedProjectReference) (*api.ResolvedModule, []api.DiagAndArgs, error) {
	answer, trace, err := r.inner.ResolveModuleName(name, file, mode, redirected)
	if err == nil {
		r.run.recordResolution(file.AsString(), name, answer)
	}
	return answer, trace, err
}

func (r *recordingResolver) ResolveModuleNameForUsage(name string, file api.RootedFilePath, mode api.ResolutionMode, redirected api.ResolvedProjectReference, source *api.SourceFile, usage *api.Node) (*api.ResolvedModule, []api.DiagAndArgs, error) {
	usageResolver, ok := r.inner.(api.UsageResolver)
	if !ok {
		return r.ResolveModuleName(name, file, mode, redirected)
	}
	answer, trace, err := usageResolver.ResolveModuleNameForUsage(name, file, mode, redirected, source, usage)
	if err == nil {
		r.run.recordResolution(file.AsString(), name, answer)
	}
	return answer, trace, err
}

// resolvedFileOf returns the file answer names, "" where it names none.
func resolvedFileOf(answer *api.ResolvedModule) string {
	if answer == nil || !answer.IsResolved() {
		return ""
	}
	return answer.ResolvedFileName.AsString()
}

// ForwardingObserver returns the declaration transform that records, for each
// file, the specifiers its emitted declarations import as the source wrote
// them: its forwarding edges. It changes nothing, so it runs before the
// specifier rewrite.
func (r *Run) ForwardingObserver() api.CustomTransform {
	return func(resolver api.EmitResolver, file *api.SourceFile) *api.SourceFile {
		fileName := file.FileName().AsString()
		for _, specifier := range importedSpecifiers(file) {
			r.forwards(fileName, specifier)
		}
		return file
	}
}

// importedSpecifiers returns each module specifier file imports or re-exports,
// in any of the forms emit.ModuleSpecifierOf reads, in order.
func importedSpecifiers(file *api.SourceFile) []string {
	var specifiers []string
	var visit func(node *api.Node) bool
	visit = func(node *api.Node) bool {
		if specifier := emit.ModuleSpecifierOf(node); specifier != nil && specifier.Kind == api.KindStringLiteral {
			specifiers = append(specifiers, specifier.Text())
		}
		node.ForEachChild(visit)
		return false
	}
	file.AsNode().ForEachChild(visit)
	return specifiers
}
