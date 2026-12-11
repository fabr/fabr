// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

package pnp

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

// shapedTable writes a table holding one package, `shaped`, whose `exports`
// publishes `dist/types/index.js` as the package for `import` alone, and
// returns the resolver over it and the package's directory.
func shapedTable(t *testing.T) (*Resolver, string) {
	t.Helper()
	return tableOf(t, `{"name":"shaped","exports":{".":{"require":"./dist/index.cjs","import":"./dist/types/index.js"}}}`)
}

// tableOf writes a table holding one package, `shaped`, with manifest as its
// `package.json`, and returns the resolver over it and the package's
// directory.
func tableOf(t *testing.T, manifest string) (*Resolver, string) {
	t.Helper()
	root := t.TempDir()
	location := filepath.Join(root, ".fabr-tree", "shaped")
	if err := os.MkdirAll(location, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(location, "package.json"), []byte(manifest), 0o644); err != nil {
		t.Fatal(err)
	}
	state, err := ParseState([]byte(`{
		"__info": [],
		"dependencyTreeRoots": [],
		"enableTopLevelFallback": true,
		"ignorePatternData": null,
		"fallbackExclusionList": [],
		"fallbackPool": [],
		"packageRegistryData": [
			[null, [[null, {"packageLocation": "./", "packageDependencies": [["shaped", "ref"]], "linkType": "SOFT"}]]],
			["shaped", [["ref", {"packageLocation": "./.fabr-tree/shaped/", "packageDependencies": [["shaped", "ref"]], "linkType": "HARD"}]]]
		]
	}`))
	if err != nil {
		t.Fatal(err)
	}
	resolver, err := NewResolver(state, root, Options{Conditions: []string{"require"}})
	if err != nil {
		t.Fatal(err)
	}
	return resolver, location
}

func TestPackageOfNamesTheFirstAcceptedCandidate(t *testing.T) {
	resolver, location := shapedTable(t)
	written := filepath.Join(location, "dist", "types")
	candidates := []string{
		filepath.Join(location, "dist", "types", "index.js"),
		filepath.Join(location, "dist", "types", "index.d.ts"),
	}
	var asked [][2]string
	refusing := func(specifier, issuer string) bool {
		asked = append(asked, [2]string{specifier, issuer})
		return false
	}
	cases := []struct {
		conditions ConditionSet
		accepts    func(specifier, issuer string) bool
		subpath    string
	}{
		// The conditions asked for, not the resolver's own.
		{NewConditions("import"), nil, ""},
		// The resolver's own, which publish none of the candidates: the
		// written path stands.
		{nil, nil, "dist/types"},
		// A name not accepted: the written path stands.
		{NewConditions("import"), refusing, "dist/types"},
	}
	for _, each := range cases {
		name, subpath, ok, err := resolver.PackageOf(written, each.conditions, candidates, each.accepts)
		if err != nil || !ok || name != "shaped" || subpath != each.subpath {
			t.Errorf("PackageOf(%v) = %q, %q, %v, %v; want shaped, %q", each.conditions, name, subpath, ok, err, each.subpath)
		}
	}
	if want := [][2]string{{"shaped", filepath.Join(location, "package.json")}}; !reflect.DeepEqual(asked, want) {
		t.Errorf("asked %v; want %v", asked, want)
	}
}

func TestImportsTargetNamingAnotherImportNamesNothing(t *testing.T) {
	resolver, location := tableOf(t, `{"name":"shaped","imports":{"#self":"#self","#chain":"#state","#state":"./src/state.js"}}`)
	issuer := filepath.Join(location, "src", "app.js")
	cases := map[string][]string{
		// node resolves a bare target as a package, never through the map
		// again, so neither a cycle nor a chain is followed.
		"#self":  {},
		"#chain": {},
		"#state": {filepath.Join(location, "src", "state.js")},
	}
	for specifier, want := range cases {
		got, err := resolver.ResolveAll(specifier, issuer, nil)
		if err != nil || !reflect.DeepEqual(got, want) {
			t.Errorf("ResolveAll(%q) = %v, %v; want %v", specifier, got, err, want)
		}
	}
}
