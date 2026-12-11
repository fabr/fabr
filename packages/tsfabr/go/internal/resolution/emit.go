// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

package resolution

import (
	"cmp"
	"errors"
	"path/filepath"
	"strings"

	"pnp"
	"tsfabr/internal/rewrites"

	"github.com/microsoft/TypeScript/tsc/api"
)

// What the emit asks of the compile's resolution.

// PackageSpecifier returns the completed spelling of a package specifier,
// imported by file, whose `exports` target was written without an extension,
// and false for any other.
func (s *Resolution) PackageSpecifier(specifier, file string) (string, bool) {
	s.mutex.Lock()
	defer s.mutex.Unlock()
	if s.table == nil {
		return "", false
	}
	locator, err := s.table.LocatorOf(file)
	if err != nil {
		s.fail(err)
		return "", false
	}
	completed, ok := s.completed[locator+"\x00"+specifier]
	return completed, ok
}

// OwnSpecifier returns an import of the compile's own package by name, from
// file, as the relative specifier naming the same path (`mylib/a/x` from
// `b/c.ts` is `../a/x`), and false for any other specifier. A bare own name
// names the source directory itself.
func (s *Resolution) OwnSpecifier(specifier, file string) (string, bool) {
	name, subpath, bare := pnp.SplitSpecifier(specifier)
	if !bare || s.table == nil {
		return "", false
	}
	s.mutex.Lock()
	location, found, err := s.table.SourceLocationOf(name, file)
	if err != nil {
		s.fail(err)
	}
	s.mutex.Unlock()
	if err != nil || !found {
		return "", false
	}
	return relativeSpecifier(file, location, subpath), true
}

// relativeSpecifier returns the relative specifier, from file, naming subpath
// of the directory location: a bare own name (subpath "") names the directory
// itself, with a trailing `/`.
func relativeSpecifier(file, location, subpath string) string {
	relative, err := filepath.Rel(filepath.Dir(file), filepath.Join(location, filepath.FromSlash(subpath)))
	if err != nil {
		return subpath
	}
	relative = filepath.ToSlash(relative)
	spelled := relative
	switch {
	case relative == ".":
		spelled = "."
	case relative == ".." || strings.HasPrefix(relative, "../"):
	default:
		spelled = "./" + relative
	}
	if subpath == "" || strings.HasSuffix(subpath, "/") {
		return spelled + "/"
	}
	return spelled
}

// ResolvePath returns the file the compiler's own resolution finds for
// specifier imported by file, and false where it finds none.
func (s *Resolution) ResolvePath(specifier, file string) (string, bool) {
	s.mutex.Lock()
	program := s.program
	s.mutex.Unlock()
	if program == nil {
		return "", false
	}
	resolved, _, err := program.fallback.ResolveModuleName(specifier, api.RootedFilePathFromAbsolute(file), api.ResolutionModeNone, nil)
	if err != nil || resolved == nil || !resolved.IsResolved() {
		return "", false
	}
	return resolved.ResolvedFileName.AsString(), true
}

// WithTable calls use with the PnP table, which nothing else uses meanwhile,
// the conditions an import in an emitted file satisfies, and resolvesTo: the
// file the program's resolution finds for a package specifier imported by
// issuer in a declaration (an import that loads nothing), and false where it
// finds none. Calls nothing where there is no table. Fails where no program
// has been made, which is what states them, or where resolvesTo failed.
func (s *Resolution) WithTable(use func(table *pnp.Resolver, conditions pnp.ConditionSet, resolvesTo func(specifier, issuer string) (string, bool)) error) error {
	s.mutex.Lock()
	defer s.mutex.Unlock()
	if s.table == nil {
		return nil
	}
	if s.program == nil {
		return errors.New("tsfabr: an emitted file was corrected before the program was made")
	}
	var failure error
	resolvesTo := func(specifier, issuer string) (string, bool) {
		module, err := s.program.answerFor(specifier, issuer, api.ResolutionModeNone, false)
		if err != nil {
			failure = cmp.Or(failure, err)
			return "", false
		}
		if module == nil || !module.IsResolved() {
			return "", false
		}
		return module.ResolvedFileName.AsString(), true
	}
	err := use(s.table, versionedTypes{plainConditionsOf(s.program.options, api.ResolutionModeNone)}, resolvesTo)
	return cmp.Or(err, failure)
}

// Rules returns the compile's import rewrite rules, nil for none.
func (s *Resolution) Rules() []rewrites.Rule {
	return s.rules
}

// Exists reports whether a file is present: on disk, or one of the target's
// own resources.
func (s *Resolution) Exists(file string) bool {
	s.mutex.Lock()
	declared, program := s.declared[file], s.program
	s.mutex.Unlock()
	return declared || (program != nil && program.fs.FileExists(api.RootedFilePathFromAbsolute(file)))
}
