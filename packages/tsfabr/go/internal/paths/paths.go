// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

// Package paths answers questions about host paths.
package paths

import (
	"path/filepath"
	"runtime"
	"strings"
)

// Within returns target relative to base, and true where target is base or
// lies under it; false where it lies elsewhere.
func Within(base, target string) (string, bool) {
	relative, err := filepath.Rel(base, target)
	if err != nil || filepath.IsAbs(relative) || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		return "", false
	}
	return relative, true
}

// IsPathSpecifier reports whether a module specifier names a location, relative
// or absolute, rather than a package.
func IsPathSpecifier(specifier string) bool {
	return strings.HasPrefix(specifier, ".") || isAbsolute(specifier)
}

// isAbsolute reports whether p is absolute as node's path.isAbsolute reads it:
// on Windows a path rooted with no drive (`\x`, `/x`) is too.
func isAbsolute(p string) bool {
	if filepath.IsAbs(p) {
		return true
	}
	rest := p[len(filepath.VolumeName(p)):]
	return runtime.GOOS == "windows" && rest != "" && (rest[0] == '/' || rest[0] == '\\')
}

// Resolve returns where specifier, a path specifier, leads from the directory
// from, as node's path.resolve does: an absolute specifier as it is, on from's
// drive where it is rooted and names none, a relative one joined to from.
func Resolve(from, specifier string) string {
	if !isAbsolute(specifier) {
		return filepath.Join(from, filepath.FromSlash(specifier))
	}
	if filepath.VolumeName(specifier) == "" {
		return filepath.Join(filepath.VolumeName(from), filepath.FromSlash(specifier))
	}
	return filepath.Clean(specifier)
}
