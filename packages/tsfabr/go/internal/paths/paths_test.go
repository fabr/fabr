// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

package paths

import (
	"path/filepath"
	"runtime"
	"testing"
)

func TestWithin(t *testing.T) {
	root := filepath.FromSlash("/work/root")
	cases := []struct {
		base, target, relative string
		within                 bool
	}{
		{root, root, ".", true},
		{root, filepath.Join(root, "src", "a.ts"), filepath.Join("src", "a.ts"), true},
		// A root given with its trailing separator, as a table's tree roots are.
		{root + string(filepath.Separator), filepath.Join(root, "a.ts"), "a.ts", true},
		{root, filepath.FromSlash("/work/rooted/a.ts"), "", false},
		{root, filepath.FromSlash("/work/a.ts"), "", false},
	}
	if runtime.GOOS == "windows" {
		cases = append(cases,
			// The compiler spells a path with `/`, and a drive letter in either case.
			struct {
				base, target, relative string
				within                 bool
			}{`C:\work\root\`, "c:/work/root/src/a.ts", `src\a.ts`, true},
			struct {
				base, target, relative string
				within                 bool
			}{`c:\work\root`, `C:\work\other\a.ts`, "", false},
		)
	}
	for _, each := range cases {
		relative, within := Within(each.base, each.target)
		if relative != each.relative || within != each.within {
			t.Errorf("Within(%q, %q) = %q, %v; want %q, %v", each.base, each.target, relative, within, each.relative, each.within)
		}
	}
}

func TestResolve(t *testing.T) {
	from := filepath.FromSlash("/work/root")
	if got, want := Resolve(from, "./build/a.js"), filepath.FromSlash("/work/root/build/a.js"); got != want {
		t.Errorf("Resolve of a relative specifier = %q; want %q", got, want)
	}
	absolute := filepath.FromSlash("/elsewhere/x/../a.json")
	if runtime.GOOS == "windows" {
		absolute = `D:\elsewhere\x\..\a.json`
	}
	if got, want := Resolve(from, absolute), filepath.Clean(absolute); got != want {
		t.Errorf("Resolve of an absolute specifier = %q; want %q", got, want)
	}
	if runtime.GOOS == "windows" {
		// Rooted with no drive: on from's drive, as node's path.resolve puts it.
		for _, rooted := range []string{`\x\a.js`, "/x/a.js"} {
			if !IsPathSpecifier(rooted) {
				t.Errorf("IsPathSpecifier(%q) = false; want true", rooted)
			}
			if got, want := Resolve(`C:\work\root`, rooted), `C:\x\a.js`; got != want {
				t.Errorf("Resolve of %q = %q; want %q", rooted, got, want)
			}
		}
	}
}
