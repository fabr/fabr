// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

package pnp

import (
	"encoding/json"
	"os"
	"reflect"
	"regexp"
	"testing"
)

// The cases are the repository's test/pnp/package-exports.json, staged as
// testdata/, which the TypeScript implementation runs too; its `about`
// describes the format.

type exportsCheck struct {
	Call       string          `json:"call"`
	Map        json.RawMessage `json:"map"`
	Subpath    string          `json:"subpath"`
	File       string          `json:"file"`
	Files      []string        `json:"files"`
	Name       string          `json:"name"`
	JSON       json.RawMessage `json:"json"`
	Conditions json.RawMessage `json:"conditions"`
	Validate   *bool           `json:"validate"`
	Expect     json.RawMessage `json:"expect"`
	Throws     string          `json:"throws"`
}

type exportsCases struct {
	ConditionSets map[string][]string `json:"conditionSets"`
	Groups        []struct {
		Describe string         `json:"describe"`
		It       string         `json:"it"`
		Checks   []exportsCheck `json:"checks"`
	} `json:"groups"`
}

func TestPackageExports(t *testing.T) {
	data, err := os.ReadFile("testdata/package-exports.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases exportsCases
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases.Groups) == 0 {
		t.Fatal("the fixture holds no groups")
	}
	for _, group := range cases.Groups {
		t.Run(group.Describe+"/"+group.It, func(t *testing.T) {
			for _, check := range group.Checks {
				runExportsCheck(t, cases.ConditionSets, check)
			}
		})
	}
}

func TestImportsTellsAnEmptyTargetFromNone(t *testing.T) {
	imports := &Map{Keys: []string{"#empty"}, Values: map[string]Value{"#empty": ""}}
	conditions := NewConditions("node")
	if target, ok, err := ResolveImports(imports, "#empty", conditions, true); err != nil || !ok || target != "" {
		t.Errorf("#empty: got %q, %v, %v; want \"\", true", target, ok, err)
	}
	if target, ok, err := ResolveImports(imports, "#missing", conditions, true); err != nil || ok {
		t.Errorf("#missing: got %q, %v, %v; want false", target, ok, err)
	}
}

// runExportsCheck fails t where check's call does not answer as it expects.
func runExportsCheck(t *testing.T, sets map[string][]string, check exportsCheck) {
	t.Helper()
	label, _ := json.Marshal(check)
	got, err := callExports(t, sets, check)
	if check.Throws != "" {
		if err == nil || !regexp.MustCompile(check.Throws).MatchString(err.Error()) {
			t.Errorf("%s: want an error matching %q, got %v, %v", label, check.Throws, got, err)
		}
		return
	}
	if err != nil {
		t.Errorf("%s: %v", label, err)
		return
	}
	want := expectedOf(t, check)
	if !reflect.DeepEqual(got, want) {
		t.Errorf("%s: got %#v, want %#v", label, got, want)
	}
}

// callExports returns what check's call answers: a string ("" for none, or
// nil for none where the call is "imports", whose answer may be ""), a list of
// strings, or a Value.
func callExports(t *testing.T, sets map[string][]string, check exportsCheck) (any, error) {
	t.Helper()
	exports := parseRaw(t, check.Map)
	conditions := conditionsOf(t, sets, check.Conditions)
	validate := check.Validate == nil || *check.Validate
	switch check.Call {
	case "exports":
		return ResolveExports(exports, check.Subpath, conditions, validate)
	case "exportsAll":
		return ResolveExportsAll(exports, check.Subpath, conditions, validate)
	case "imports":
		target, ok, err := ResolveImports(exports, check.Subpath, conditions, validate)
		if !ok {
			return nil, err
		}
		return target, err
	case "importsAll":
		return ResolveImportsAll(exports, check.Subpath, conditions, validate)
	case "exportedSubpath":
		files := check.Files
		if files == nil {
			files = []string{check.File}
		}
		return ExportedSubpath(exports, files, conditions, validate, nil)
	case "encode":
		return EncodeTargetPath(check.Name), nil
	case "encodeRoundTrip":
		target := &Map{Keys: []string{"./x"}, Values: map[string]Value{"./x": "./" + EncodeTargetPath(check.Name)}}
		return ResolveExports(target, "./x", conditions, true)
	case "value":
		return parseRaw(t, check.JSON), nil
	}
	t.Fatalf("unknown call %q", check.Call)
	return nil, nil
}

// expectedOf returns what check must answer, in callExports' terms.
func expectedOf(t *testing.T, check exportsCheck) any {
	t.Helper()
	switch check.Call {
	case "encodeRoundTrip":
		return "./" + check.Name
	case "value":
		return parseRaw(t, check.Expect)
	case "exportsAll", "importsAll":
		list := []string{}
		if err := json.Unmarshal(check.Expect, &list); err != nil {
			t.Fatal(err)
		}
		return list
	}
	var text *string
	if err := json.Unmarshal(check.Expect, &text); err != nil {
		t.Fatal(err)
	}
	if text == nil {
		if check.Call == "imports" {
			return nil
		}
		return ""
	}
	return *text
}

// parseRaw returns the Value of raw, nil where it is absent.
func parseRaw(t *testing.T, raw json.RawMessage) Value {
	t.Helper()
	if len(raw) == 0 {
		return nil
	}
	value, err := ParseValue(raw)
	if err != nil {
		t.Fatal(err)
	}
	return value
}

// conditionsOf returns the condition set raw names: a set's name in sets, or a list.
func conditionsOf(t *testing.T, sets map[string][]string, raw json.RawMessage) Conditions {
	t.Helper()
	if len(raw) == 0 {
		return NewConditions()
	}
	var name string
	if json.Unmarshal(raw, &name) == nil {
		return NewConditions(sets[name]...)
	}
	var list []string
	if err := json.Unmarshal(raw, &list); err != nil {
		t.Fatal(err)
	}
	return NewConditions(list...)
}
