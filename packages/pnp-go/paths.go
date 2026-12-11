// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

package pnp

import (
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
)

// Node's path functions, which the resolver's answers are spelled by, for the
// host's paths (node's `path`): unlike Go's, join and normalize keep a
// trailing separator, relative answers "" for a path to itself, and on
// Windows a path rooted without a drive (`\x`) is absolute.

// onWindows is true where the host's paths are Windows paths.
var onWindows = runtime.GOOS == "windows"

// separator is the host's path separator.
const separator = string(filepath.Separator)

// isSeparator reports whether char separates the host's path segments.
func isSeparator(char byte) bool {
	return char == '/' || (onWindows && char == '\\')
}

// endsWithSeparator reports whether p ends with a separator of the host's.
func endsWithSeparator(p string) bool {
	return p != "" && isSeparator(p[len(p)-1])
}

// nodeNormalize normalizes p as node's path.normalize does.
func nodeNormalize(p string) string {
	if p == "" {
		return "."
	}
	cleaned := filepath.Clean(p)
	if endsWithSeparator(p) && !endsWithSeparator(cleaned) {
		return cleaned + separator
	}
	return cleaned
}

// nodeJoin joins parts as node's path.join does, leaving out empty ones.
func nodeJoin(parts ...string) string {
	var kept []string
	for _, part := range parts {
		if part != "" {
			kept = append(kept, part)
		}
	}
	if len(kept) == 0 {
		return "."
	}
	return nodeNormalize(strings.Join(kept, separator))
}

// nodeDirname returns p's directory as node's path.dirname does, a trailing
// separator ignored.
func nodeDirname(p string) string {
	if p == "" {
		return "."
	}
	volume := filepath.VolumeName(p)
	rest := p[len(volume):]
	trimmed := strings.TrimRightFunc(rest, func(char rune) bool { return char < 128 && isSeparator(byte(char)) })
	switch {
	case rest == "":
		return p
	case trimmed == "":
		return volume + rest[:1]
	}
	return filepath.Dir(volume + trimmed)
}

// nodeIsAbsolute reports whether p is absolute as node's path.isAbsolute
// says: rooted, with or without a Windows drive.
func nodeIsAbsolute(p string) bool {
	if filepath.IsAbs(p) {
		return true
	}
	rest := p[len(filepath.VolumeName(p)):]
	return onWindows && rest != "" && isSeparator(rest[0])
}

// nodeResolve resolves p against the working directory as node's
// path.resolve does, with no trailing separator.
func nodeResolve(p string) string {
	resolved, err := filepath.Abs(p)
	if err != nil {
		return filepath.Clean(p)
	}
	return resolved
}

// nodeResolveFrom resolves p against base, an absolute directory, as node's
// path.resolve(base, p) does: p where it is absolute, on base's drive where it
// is rooted and names none (Windows' `\x`).
func nodeResolveFrom(base, p string) string {
	if !nodeIsAbsolute(p) {
		return filepath.Join(base, p)
	}
	if filepath.VolumeName(p) == "" {
		return filepath.Join(filepath.VolumeName(base), p)
	}
	return filepath.Clean(p)
}

// canonicalPath resolves file, a path as the host or a tool spells it, as the
// resolver compares paths: absolute, with a Windows drive letter in upper
// case, since Windows reads `c:\x` and `C:\x` as one path.
func canonicalPath(file string) string {
	resolved := nodeResolve(file)
	if onWindows && len(resolved) >= 2 && resolved[1] == ':' {
		return strings.ToUpper(resolved[:1]) + resolved[1:]
	}
	return resolved
}

// nodeRelative returns the path from `from` to `to` as node's path.relative
// does: "" where they are the same.
func nodeRelative(from, to string) string {
	relative, err := filepath.Rel(nodeResolve(from), nodeResolve(to))
	if err != nil || relative == "." {
		return ""
	}
	return relative
}

// posixRelative returns the path from `from` to `to`, `/`-separated.
func posixRelative(from, to string) string {
	return filepath.ToSlash(nodeRelative(from, to))
}

// withSeparator returns location with a trailing separator.
func withSeparator(location string) string {
	if endsWithSeparator(location) {
		return location
	}
	return location + separator
}

// isDirectoryPath reports whether file names a directory, by ending in a separator.
func isDirectoryPath(file string) bool {
	return endsWithSeparator(file)
}

// nodeRealpath resolves every link in file, as node's fs.realpathSync does:
// symbolic links and, on Windows, junctions, and nothing else (a Windows short
// name is kept as written).
func nodeRealpath(file string) (string, error) {
	resolved := nodeResolve(file)
	volume := filepath.VolumeName(resolved)
	rest := resolved[len(volume):]
	current := volume + separator
	separators := "/"
	if onWindows {
		separators = `/\`
	}
	for followed := 0; ; {
		rest = strings.TrimLeft(rest, separators)
		if rest == "" {
			return current, nil
		}
		next := strings.IndexAny(rest, separators)
		component := rest
		if next >= 0 {
			component, rest = rest[:next], rest[next:]
		} else {
			rest = ""
		}
		candidate := filepath.Join(current, component)
		info, err := os.Lstat(candidate)
		if err != nil {
			return "", err
		}
		if info.Mode()&(fs.ModeSymlink|fs.ModeIrregular) == 0 {
			current = candidate
			continue
		}
		target, err := os.Readlink(candidate)
		if err != nil {
			if info.Mode()&fs.ModeSymlink == 0 {
				current = candidate
				continue
			}
			return "", err
		}
		if followed++; followed > 255 {
			return "", &fs.PathError{Op: "realpath", Path: file, Err: fs.ErrInvalid}
		}
		if !nodeIsAbsolute(target) {
			target = filepath.Join(current, target)
		}
		target = nodeResolve(target)
		volume = filepath.VolumeName(target)
		current = volume + separator
		rest = target[len(volume):] + rest
	}
}

// posixNormalize normalizes a `/`-separated path as node's path.posix.normalize
// does, a trailing `/` kept.
func posixNormalize(p string) string {
	if p == "" {
		return "."
	}
	cleaned := path.Clean(p)
	if strings.HasSuffix(p, "/") && cleaned != "/" {
		return cleaned + "/"
	}
	return cleaned
}

// posixJoin joins `/`-separated parts as node's path.posix.join does.
func posixJoin(parts ...string) string {
	var kept []string
	for _, part := range parts {
		if part != "" {
			kept = append(kept, part)
		}
	}
	if len(kept) == 0 {
		return "."
	}
	return posixNormalize(strings.Join(kept, "/"))
}

// posixDirname returns a `/`-separated path's directory as node's
// path.posix.dirname does.
func posixDirname(p string) string {
	if p == "" {
		return "."
	}
	trimmed := strings.TrimRight(p, "/")
	if trimmed == "" {
		return "/"
	}
	return path.Dir(trimmed)
}
