// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

package emit

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"tsfabr/internal/rewrites"
)

// The cases are the repository's test/tsfabr/emit-corrections.json, staged as
// testdata/, which js-tools' tsc driver runs too; its `about` describes the
// format.

type correctionCheck struct {
	Call      string          `json:"call"`
	Text      string          `json:"text,omitempty"`
	Root      string          `json:"root,omitempty"`
	Source    string          `json:"source,omitempty"`
	Layout    *checkLayout    `json:"layout,omitempty"`
	Specifier string          `json:"specifier,omitempty"`
	Issuer    string          `json:"issuer,omitempty"`
	RootDir   *string         `json:"rootDir,omitempty"`
	From      string          `json:"from,omitempty"`
	Target    string          `json:"target,omitempty"`
	Expect    json.RawMessage `json:"expect"`
}

type checkLayout struct {
	RootDir     string `json:"rootDir,omitempty"`
	OutDir      string `json:"outDir"`
	PreserveJSX bool   `json:"preserveJsx"`
}

func TestEmitCorrections(t *testing.T) {
	data, err := os.ReadFile("testdata/emit-corrections.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases struct {
		Groups []struct {
			Describe string            `json:"describe"`
			It       string            `json:"it"`
			Checks   []correctionCheck `json:"checks"`
		} `json:"groups"`
	}
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases.Groups) == 0 {
		t.Fatal("the fixture holds no groups")
	}
	for _, group := range cases.Groups {
		t.Run(group.Describe+"/"+group.It, func(t *testing.T) {
			for _, check := range group.Checks {
				got, err := json.Marshal(correctionOf(t, check))
				if err != nil {
					t.Fatal(err)
				}
				var want, answered any
				if err := json.Unmarshal(check.Expect, &want); err != nil {
					t.Fatal(err)
				}
				if err := json.Unmarshal(got, &answered); err != nil {
					t.Fatal(err)
				}
				if !reflect.DeepEqual(answered, want) {
					t.Errorf("%s of %s = %#v, want %#v", check.Call, check.describe(), answered, want)
				}
			}
		})
	}
}

// correctionOf returns what the port of the function check names answers for
// it, paths in forward slashes, nil for none.
func correctionOf(t *testing.T, check correctionCheck) any {
	t.Helper()
	switch check.Call {
	case "canonicalizeUnions":
		return CanonicalizeUnions("/a.d.ts", check.Text)
	case "relativizeBuildRoot":
		return RelativizeBuildRoot(check.Text, check.Root)
	case "emittedPathOf":
		layout := Layout{
			RootDir:           filepath.FromSlash(check.Layout.RootDir),
			OutDir:            filepath.FromSlash(check.Layout.OutDir),
			PreserveJSX:       check.Layout.PreserveJSX,
			RewriteExtensions: true,
		}
		if emitted, ok := layout.EmittedPathOf(filepath.FromSlash(check.Source)); ok {
			return filepath.ToSlash(emitted)
		}
		return nil
	case "withinSourceRoot":
		rootDir := ""
		if check.RootDir != nil {
			rootDir = filepath.FromSlash(*check.RootDir)
		}
		return rewrites.WithinSourceRoot(check.Specifier, filepath.FromSlash(check.Issuer), rootDir)
	case "emittedSpecifier":
		return EmittedSpecifier(filepath.FromSlash(check.From), filepath.FromSlash(check.Target))
	}
	t.Fatalf("unknown call %q", check.Call)
	return nil
}

// describe returns the check as the case file states it.
func (check correctionCheck) describe() string {
	text, err := json.Marshal(check)
	if err != nil {
		return check.Call
	}
	return string(text)
}
