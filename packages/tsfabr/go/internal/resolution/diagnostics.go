// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

package resolution

import (
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"pnp"

	"github.com/microsoft/TypeScript/tsc/api"
)

// missingFileError is the code of the report of an import of a missing file:
// outside every range the compiler assigns.
const missingFileError = 79001

// moduleNotFound are the codes of the compiler's "cannot find module" reports.
var moduleNotFound = map[int32]bool{2307: true, 2792: true, 2882: true}

// missingFile is an import that certainly names no file: its specifier and
// where it is written.
type missingFile struct {
	file      *api.SourceFile
	start     int
	end       int
	specifier string
}

// recordUnresolved records what FinishDiagnostics needs of an import the
// compiler could not resolve, written at usage in source for mode: a
// side-effect import of a file that is present, and an import that loads at
// runtime and certainly names no file.
func (r *Resolver) recordUnresolved(specifier, issuer string, mode api.ResolutionMode, source *api.SourceFile, usage *api.Node, loads bool) {
	r.mutex.Lock()
	defer r.mutex.Unlock()
	sideEffect := api.IsSideEffectImport(usage)
	if sideEffect && r.resourceFile(specifier, issuer, mode) {
		present := r.presentResources[issuer]
		if present == nil {
			present = map[string]bool{}
			r.presentResources[issuer] = present
		}
		present[specifier] = true
	}
	// A target that turned the side-effect check off has its side-effect
	// imports left alone here too.
	unchecked := r.options.NoUncheckedSideEffectImports.IsFalse() && sideEffect
	if source != nil && loads && !unchecked && r.certainlyMissing(specifier, issuer, mode) {
		missing := r.missingFiles[issuer]
		if missing == nil {
			missing = map[string]missingFile{}
			r.missingFiles[issuer] = missing
		}
		missing[specifier] = missingFile{file: source, start: api.NodeStart(source, usage), end: usage.End(), specifier: specifier}
	}
}

// runtimeConditionsFor returns the conditions node applies loading an import
// written for mode: the compilation's without `types`.
func (r *Resolver) runtimeConditionsFor(mode api.ResolutionMode) pnp.Conditions {
	conditions := r.plainConditionsFor(mode)
	delete(conditions, "types")
	return conditions
}

// publishedPath returns the first file the package publishes for specifier
// under the runtime conditions of an import written for mode: the one node
// loads.
func (r *Resolver) publishedPath(specifier, issuer string, mode api.ResolutionMode) (string, bool) {
	files, err := r.published(specifier, issuer, r.runtimeConditionsFor(mode))
	if err != nil {
		r.fail(err)
	}
	if len(files) == 0 {
		return "", false
	}
	return files[0], true
}

// exists reports whether a file is present: on disk, or one of the target's
// own resources, which are not staged for the compile.
func (r *Resolver) exists(file string) bool {
	return r.declared[file] || r.fs.FileExists(api.RootedFilePathFromAbsolute(file))
}

// resourceFile reports whether the file an import names is present: for a
// relative import the file beside the importer, for a package specifier the
// file node loads for it when imported for mode.
func (r *Resolver) resourceFile(written, issuer string, mode api.ResolutionMode) bool {
	specifier := r.ownOrWritten(written, issuer)
	_, _, bare := pnp.SplitSpecifier(specifier)
	var file string
	if bare || strings.HasPrefix(specifier, "#") {
		published, ok := r.publishedPath(specifier, issuer, mode)
		if !ok {
			return false
		}
		file = published
	} else {
		file = filepath.Join(filepath.Dir(issuer), filepath.FromSlash(r.rewritten(specifier, issuer)))
	}
	return r.exists(file)
}

// certainlyMissing reports whether an unresolved import certainly names no
// file: a relative path with an extension whose file is absent, or a subpath
// of an installed package that the package publishes nothing for, imported
// for mode, or whose file node loads for it is absent. A relative path without
// an extension, a `#` import and a bare package name are never judged.
func (r *Resolver) certainlyMissing(written, issuer string, mode api.ResolutionMode) bool {
	specifier := r.ownOrWritten(written, issuer)
	name, subpath, bare := pnp.SplitSpecifier(specifier)
	if !bare {
		if strings.HasPrefix(specifier, "#") || filepath.Ext(specifier) == "" {
			return false
		}
		return !r.exists(filepath.Join(filepath.Dir(issuer), filepath.FromSlash(r.rewritten(specifier, issuer))))
	}
	if subpath == "" {
		return false
	}
	location, found, err := r.table.LocationOf(name, issuer)
	if err != nil || !found {
		r.fail(err)
		return false
	}
	if _, installed, err := r.table.InstanceNameOf(filepath.Join(location, "package.json")); err != nil || !installed {
		r.fail(err)
		return false
	}
	file, ok := r.publishedPath(specifier, issuer, mode)
	return !ok || !r.exists(file)
}

// FinishDiagnostics adjusts a compilation's diagnostics: it drops the
// compiler's "cannot find module" at a side-effect import of a file that is
// present, and adds "Cannot find file" (missingFileError) at each import that
// loads at runtime and certainly names no file, where the compiler reported
// nothing at the same position.
func (s *Resolution) FinishDiagnostics(diagnostics []*api.Diagnostic) []*api.Diagnostic {
	s.mutex.Lock()
	defer s.mutex.Unlock()
	var kept []*api.Diagnostic
	reportedAt := map[string]bool{}
	for _, diagnostic := range diagnostics {
		file := diagnostic.File()
		if file != nil && moduleNotFound[diagnostic.Code()] && diagnostic.Len() >= 2 {
			text := file.Text()
			start := diagnostic.Pos()
			if start+diagnostic.Len() <= len(text) && s.presentResources[file.FileName().AsString()][text[start+1:start+diagnostic.Len()-1]] {
				continue
			}
		}
		kept = append(kept, diagnostic)
		if file != nil {
			reportedAt[at(file.FileName().AsString(), diagnostic.Pos())] = true
		}
	}
	files := make([]string, 0, len(s.missingFiles))
	for file := range s.missingFiles {
		files = append(files, file)
	}
	slices.SortFunc(files, pnp.CompareText)
	for _, file := range files {
		specifiers := make([]string, 0, len(s.missingFiles[file]))
		for specifier := range s.missingFiles[file] {
			specifiers = append(specifiers, specifier)
		}
		slices.SortFunc(specifiers, pnp.CompareText)
		for _, specifier := range specifiers {
			missing := s.missingFiles[file][specifier]
			if !reportedAt[at(file, missing.start)] {
				kept = append(kept, api.NewErrorDiagnostic(missing.file, missing.start, missing.end, missingFileError, "Cannot find file '"+missing.specifier+"'."))
			}
		}
	}
	return kept
}

// at returns the key of a position in a file.
func at(file string, position int) string {
	return file + "\x00" + strconv.Itoa(position)
}

// ownOrWritten returns an import of the compile's own package by name as the
// relative specifier it names, and any other specifier as written. Called with
// the mutex held.
func (r *Resolver) ownOrWritten(written, issuer string) string {
	name, subpath, bare := pnp.SplitSpecifier(written)
	if !bare {
		return written
	}
	location, found, err := r.table.SourceLocationOf(name, issuer)
	if err != nil || !found {
		r.fail(err)
		return written
	}
	return relativeSpecifier(issuer, location, subpath)
}
