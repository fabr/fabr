// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

package pnp

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// virtualCases is the repository's test/pnp/virtual-paths.json, staged as
// testdata/virtual-paths.json; its `about` describes the format.
type virtualCases struct {
	Groups []struct {
		It    string `json:"it"`
		Cases []struct {
			Host   string `json:"host"`
			Path   string `json:"path"`
			Expect string `json:"expect"`
		} `json:"cases"`
	} `json:"groups"`
}

func TestResolveVirtual(t *testing.T) {
	data, err := os.ReadFile("testdata/virtual-paths.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases virtualCases
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases.Groups) == 0 {
		t.Fatal("the fixture holds no groups")
	}
	hosts := map[string]Host{"posix": PosixHost, "win32": WindowsHost}
	for _, group := range cases.Groups {
		t.Run(group.It, func(t *testing.T) {
			for _, each := range group.Cases {
				host, ok := hosts[each.Host]
				if !ok {
					t.Fatalf("no host %q", each.Host)
				}
				if got := host.ResolveVirtual(each.Path); got != each.Expect {
					t.Errorf("ResolveVirtual(%q) = %q, want %q", each.Path, got, each.Expect)
				}
			}
		})
	}
}

func TestVirtualLocation(t *testing.T) {
	at := PosixHost.VirtualLocation("/w/.fabr-tree/abc123", "0123456789abcdef")
	if at != "/w/.fabr-tree/__virtual__/0123456789abcdef/0/abc123" {
		t.Errorf("VirtualLocation = %q", at)
	}
	if got := PosixHost.ResolveVirtual(at + "/lib/x.js"); got != "/w/.fabr-tree/abc123/lib/x.js" {
		t.Errorf("ResolveVirtual of the location = %q", got)
	}
	if got := WindowsHost.VirtualLocation(`C:\w\.fabr-tree\abc`, "ff"); got != `C:\w\.fabr-tree\__virtual__\ff\0\abc` {
		t.Errorf("VirtualLocation on Windows = %q", got)
	}
}

func TestRealpathKeepingVirtualSpelling(t *testing.T) {
	got, _ := WindowsHost.RealpathKeepingVirtual(`C:\w\link\__virtual__\ff\0\abc`, func(base string) (string, error) { return base + "-real", nil })
	if got != `C:\w\link-real\__virtual__\ff\0\abc` {
		t.Errorf("RealpathKeepingVirtual = %q", got)
	}
	// A drive's root, not its current directory, where the segment follows it.
	var asked []string
	_, _ = WindowsHost.RealpathKeepingVirtual(`C:\__virtual__\ff\0\abc`, func(base string) (string, error) {
		asked = append(asked, base)
		return base, nil
	})
	if len(asked) != 1 || asked[0] != `C:\` {
		t.Errorf("asked %q, want [C:\\]", asked)
	}
}

func TestRealpathKeepingVirtual(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "pool", "tree"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, "pool"), filepath.Join(root, "link")); err != nil {
		t.Skip("symbolic links are not available:", err)
	}
	real, err := nodeRealpath(filepath.Join(root, "pool"))
	if err != nil {
		t.Fatal(err)
	}
	// The part before the virtual segment is resolved, and the rest kept.
	got, err := RealpathKeepingVirtual(filepath.Join(root, "link", "__virtual__", "ff", "0", "tree", "x.js"))
	if want := filepath.Join(real, "__virtual__", "ff", "0", "tree", "x.js"); err != nil || got != want {
		t.Errorf("RealpathKeepingVirtual = %q, %v, want %q", got, err, want)
	}
	// An ordinary realpath for a plain path.
	if got, err := RealpathKeepingVirtual(filepath.Join(root, "link")); err != nil || got != real {
		t.Errorf("RealpathKeepingVirtual of the link = %q, %v, want %q", got, err, real)
	}
}
