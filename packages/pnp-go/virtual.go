// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

package pnp

import (
	"path"
	"regexp"
	"strconv"
	"strings"
)

// PnP virtual paths (https://yarnpkg.com/advanced/pnp-spec, "Virtual
// Packages"): `<base>/__virtual__/<hash>/<n>/<subpath>` names the file at
// `<base>`, stepped up n times, then `<subpath>`. One real directory can be
// reached under several paths, so a package's content wired several ways has a
// row per wiring, each at its own virtual location.
//
// Treat the virtual path as the file's name, since it says which row the file
// belongs to; map it to the physical path only to read or stat the file.
//
// Each function takes a path as the host or a tool spells it (on Windows
// `C:\x\__virtual__\…`, TypeScript's `C:/x/__virtual__/…`, a share
// `\\server\share\…`) and answers in the spelling it was given.

// VirtualSegment is the path segment marking a virtual path.
const VirtualSegment = "__virtual__"

// Host is a path syntax, POSIX's or Windows'.
type Host struct {
	// Windows is true for Windows paths: a drive or share root, and either
	// separator.
	Windows bool
}

// Hosts' path syntaxes: POSIX's, Windows', and the running host's.
var (
	PosixHost   = Host{Windows: false}
	WindowsHost = Host{Windows: true}
	ThisHost    = Host{Windows: onWindows}
)

// virtualPattern is Yarn's (VirtualFS): the base up to the first virtual
// segment, then an optional hash (hex, optionally `<name>-` prefixed) and
// depth, then the rest.
var virtualPattern = regexp.MustCompile(`^(/(?:[^/]+/)*?(?:\$\$virtual|__virtual__))((?:/((?:[^/]+-)?[a-f0-9]+)(?:/([^/]+))?)?((?:/.*)?))$`)

// windowsRoot matches a path's root as Windows spells it: a drive (`C:`) or a
// share (`\\server\share`), with either separator.
var windowsRoot = regexp.MustCompile(`^(?:[A-Za-z]:|[\\/]{2}[^\\/]+[\\/][^\\/]+)`)

// ResolveVirtual returns the physical path a (possibly) virtual path names: the
// path itself when it has no virtual segment, or when the segment is
// malformed, as Yarn does. Nested virtual segments resolve in turn.
func ResolveVirtual(file string) string {
	return ThisHost.ResolveVirtual(file)
}

// ResolveVirtual resolves file, spelled as host spells paths, as the function
// ResolveVirtual does.
func (host Host) ResolveVirtual(file string) string {
	return host.inPosixForm(file, resolvePosixVirtual)
}

// resolvePosixVirtual resolves file, `/`-separated and absolute with no
// Windows root, as ResolveVirtual does.
func resolvePosixVirtual(file string) string {
	match := virtualPattern.FindStringSubmatch(file)
	if match == nil || (match[3] == "" && match[5] != "") {
		return file
	}
	target := posixDirname(match[1])
	if match[3] == "" || match[4] == "" {
		return target
	}
	if strings.Trim(match[4], "0123456789") != "" {
		return file
	}
	depth, err := strconv.Atoi(match[4])
	if err != nil {
		return file
	}
	rest := match[5]
	if rest == "" {
		rest = "."
	}
	resolved := posixJoin(target, strings.Repeat("../", depth), rest)
	if resolved == file {
		return file
	}
	return resolvePosixVirtual(resolved)
}

// IsVirtual reports whether file is written through a virtual location.
func IsVirtual(file string) bool {
	return ResolveVirtual(file) != file
}

// VirtualLocation returns a virtual location over physical:
// `<pool>/__virtual__/<hash>/0/<name>` for the directory `<pool>/<name>`. hash
// must be hex, as Yarn's pattern requires.
func (host Host) VirtualLocation(physical, hash string) string {
	return host.inPosixForm(physical, func(posix string) string {
		return posixJoin(posixDirname(posix), VirtualSegment, hash, "0", path.Base(posix))
	})
}

// RealpathKeepingVirtual resolves file as realpath does, keeping a virtual path
// virtual: the part before the virtual segment is resolved and the rest kept
// as written. A path with no virtual segment gets an ordinary realpath.
func RealpathKeepingVirtual(file string) (string, error) {
	return ThisHost.RealpathKeepingVirtual(file, nodeRealpath)
}

// RealpathKeepingVirtual resolves file, spelled as host spells paths, as the
// function RealpathKeepingVirtual does, through realpath.
func (host Host) RealpathKeepingVirtual(file string, realpath func(string) (string, error)) (string, error) {
	root, rest := host.splitRoot(file)
	at := strings.Index(rest, "/"+VirtualSegment+"/")
	if at < 0 {
		return realpath(file)
	}
	// rest is as long as the part of file after its root; a drive alone (`C:`)
	// names its current directory, so its root keeps its separator.
	base := file[:len(root)+at]
	if at == 0 {
		base = file[:len(root)+1]
	}
	resolved, err := realpath(base)
	if err != nil {
		return "", err
	}
	return resolved + file[len(base):], nil
}

// splitRoot splits file into its Windows root, where host is Windows and it
// has one, and the rest, `/`-separated.
func (host Host) splitRoot(file string) (root, rest string) {
	if !host.Windows {
		return "", file
	}
	root = windowsRoot.FindString(file)
	return root, strings.ReplaceAll(file[len(root):], `\`, "/")
}

// inPosixForm returns compute of file without its Windows root and
// `/`-separated, put back into the spelling file was written in: its root, and
// `\` where it used that. file itself where compute changes nothing.
func (host Host) inPosixForm(file string, compute func(string) string) string {
	root, rest := host.splitRoot(file)
	computed := compute(rest)
	if computed == rest {
		return file
	}
	if host.Windows && strings.Contains(file, `\`) {
		computed = strings.ReplaceAll(computed, "/", `\`)
	}
	return root + computed
}
