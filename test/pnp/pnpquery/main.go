// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

// Command pnpquery answers queries of a PnP table through package pnp, for a
// test comparing it with fabr's TypeScript resolver. It reads one JSON
// document on stdin:
//
//	{"root": "…", "state": {…table…}, "options": {"conditions": […],
//	 "builtins": […], "looseExports": false},
//	 "queries": [{"api": "resolveRequest", "args": ["pkg", "/root/src/a.js", {…}]}, …]}
//
// and writes a JSON array with one outcome per query, `{"value": …}` or
// `{"error": "<pnpCode, else code, else Error>"}`. Maps and sets in a value are
// written as lists sorted by key, and an absent answer as null. The queries
// run in order against one resolver, so what a query records is seen by later
// ones (`edges`, `readSetOf`).
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"

	"pnp"
)

type request struct {
	Root    string          `json:"root"`
	State   json.RawMessage `json:"state"`
	Options struct {
		Conditions   []string `json:"conditions"`
		Builtins     []string `json:"builtins"`
		LooseExports bool     `json:"looseExports"`
	} `json:"options"`
	Queries []struct {
		API  string            `json:"api"`
		Args []json.RawMessage `json:"args"`
	} `json:"queries"`
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "pnpquery:", err)
		os.Exit(1)
	}
}

func run() error {
	var input request
	if err := json.NewDecoder(os.Stdin).Decode(&input); err != nil {
		return err
	}
	state, err := pnp.ParseState(input.State)
	if err != nil {
		return err
	}
	resolver, err := pnp.NewResolver(state, input.Root, pnp.Options{
		Conditions:   input.Options.Conditions,
		Builtins:     input.Options.Builtins,
		LooseExports: input.Options.LooseExports,
	})
	if err != nil {
		return err
	}
	outcomes := make([]map[string]any, len(input.Queries))
	for i, query := range input.Queries {
		value, err := answer(resolver, query.API, query.Args)
		if err != nil {
			outcomes[i] = map[string]any{"error": codeOf(err)}
		} else {
			outcomes[i] = map[string]any{"value": value}
		}
	}
	return json.NewEncoder(os.Stdout).Encode(outcomes)
}

// codeOf returns what an outcome reports a failure as.
func codeOf(err error) string {
	var failure *pnp.Error
	if errors.As(err, &failure) {
		if failure.PnpCode != "" {
			return failure.PnpCode
		}
		if failure.Code != "" {
			return failure.Code
		}
	}
	return "Error"
}

// answer asks resolver the query api with args.
func answer(resolver *pnp.Resolver, api string, args []json.RawMessage) (any, error) {
	// A query's missing or malformed argument is the harness's bug: it ends
	// the program.
	arg := func(i int) json.RawMessage {
		if i >= len(args) {
			panic(fmt.Sprintf("%s: argument %d is missing", api, i))
		}
		return args[i]
	}
	text := func(i int) string {
		var value string
		if err := json.Unmarshal(arg(i), &value); err != nil {
			panic(fmt.Sprintf("%s: argument %d: %v", api, i, err))
		}
		return value
	}
	// An argument that may be null may be left out, as JavaScript reads it.
	nullableText := func(i int) *string {
		var value *string
		if i < len(args) {
			if err := json.Unmarshal(args[i], &value); err != nil {
				panic(fmt.Sprintf("%s: argument %d: %v", api, i, err))
			}
		}
		return value
	}
	switch api {
	case "getDependencyTreeRoots":
		return resolver.GetDependencyTreeRoots(), nil
	case "getAllLocators":
		return resolver.GetAllLocators(), nil
	case "getPackageInformation":
		var locator struct {
			Name      *string `json:"name"`
			Reference *string `json:"reference"`
		}
		if err := json.Unmarshal(arg(0), &locator); err != nil {
			return nil, err
		}
		return information(resolver.GetPackageInformation(pnp.Locator{Name: locator.Name, Reference: locator.Reference})), nil
	case "findPackageLocator":
		locator, err := resolver.FindPackageLocator(text(0))
		if err != nil || locator == nil {
			return nil, err
		}
		return map[string]any{"name": locator.Name, "reference": locator.Reference}, nil
	case "resolveVirtual":
		return orNull(resolver.ResolveVirtual(text(0))), nil
	case "resolveToUnqualified":
		options, err := requestOptions(args, 2)
		if err != nil {
			return nil, err
		}
		value, found, err := resolver.ResolveToUnqualified(text(0), nullableText(1), options)
		return orNullErr(value, found, err)
	case "resolveRequest":
		options, err := requestOptions(args, 2)
		if err != nil {
			return nil, err
		}
		value, found, err := resolver.ResolveRequest(text(0), nullableText(1), options)
		return orNullErr(value, found, err)
	case "resolveUnqualified":
		options, err := requestOptions(args, 1)
		if err != nil {
			return nil, err
		}
		return resolver.ResolveUnqualified(text(0), options)
	case "locationOf":
		return orNullErr(resolver.LocationOf(text(0), text(1)))
	case "sourceLocationOf":
		return orNullErr(resolver.SourceLocationOf(text(0), text(1)))
	case "packageOf":
		name, subpath, found, err := resolver.PackageOf(text(0), nil, []string{text(0)}, nil)
		if err != nil || !found {
			return nil, err
		}
		return map[string]any{"name": name, "subpath": subpath}, nil
	case "instanceNameOf":
		return orNullErr(resolver.InstanceNameOf(text(0)))
	case "pathNameOf":
		return orNullErr(resolver.PathNameOf(text(0)))
	case "failedLookupOf":
		return orNullErr(resolver.FailedLookupOf(text(0), text(1)))
	case "routeOf":
		route, found := resolver.RouteOf(text(0))
		if !found {
			return nil, nil
		}
		return route, nil
	case "resolveAll":
		var conditions pnp.ConditionSet
		if len(args) > 2 && string(args[2]) != "null" {
			var list []string
			if err := json.Unmarshal(args[2], &list); err != nil {
				return nil, err
			}
			conditions = pnp.NewConditions(list...)
		}
		return resolver.ResolveAll(text(0), text(1), conditions)
	case "hasExportsMap":
		return resolver.HasExportsMap(text(0), text(1))
	case "treeRoots":
		return resolver.TreeRoots(), nil
	case "edges":
		return resolver.Edges(), nil
	case "manifestsConsulted":
		return resolver.ManifestsConsulted(), nil
	case "readSetOf":
		var files []string
		if err := json.Unmarshal(arg(0), &files); err != nil {
			return nil, err
		}
		return resolver.ReadSetOf(files)
	}
	return nil, fmt.Errorf("unknown query %q", api)
}

// requestOptions reads the options argument at index i, where there is one.
func requestOptions(args []json.RawMessage, i int) (pnp.ResolveRequestOptions, error) {
	var options pnp.ResolveRequestOptions
	if i >= len(args) {
		return options, nil
	}
	var written struct {
		ConsiderBuiltins *bool    `json:"considerBuiltins"`
		Extensions       []string `json:"extensions"`
		Conditions       []string `json:"conditions"`
	}
	if err := json.Unmarshal(args[i], &written); err != nil {
		return options, err
	}
	options.ConsiderBuiltins = written.ConsiderBuiltins
	options.Extensions = written.Extensions
	if written.Conditions != nil {
		options.Conditions = pnp.NewConditions(written.Conditions...)
	}
	return options, nil
}

// information returns a row as the comparison writes it: its dependencies as
// [name, target] pairs sorted by name, the last of a name winning, and its
// peers sorted, each in code-unit order, as the TypeScript side sorts them.
func information(info *pnp.PackageInformation) any {
	if info == nil {
		return nil
	}
	byName := map[string]*pnp.Target{}
	var names []string
	for _, dependency := range info.PackageDependencies {
		if _, seen := byName[dependency.Name]; !seen {
			names = append(names, dependency.Name)
		}
		byName[dependency.Name] = dependency.Target
	}
	slices.SortFunc(names, pnp.CompareText)
	dependencies := [][]any{}
	for _, name := range names {
		dependencies = append(dependencies, []any{name, byName[name]})
	}
	peers := append([]string{}, info.PackagePeers...)
	slices.SortFunc(peers, pnp.CompareText)
	peers = slices.Compact(peers)
	return map[string]any{
		"packageLocation":     info.PackageLocation,
		"packageDependencies": dependencies,
		"packagePeers":        peers,
		"linkType":            info.LinkType,
		"discardFromLookup":   info.DiscardFromLookup,
	}
}

// orNull returns value, or nil where found is false.
func orNull(value string, found bool) any {
	if !found {
		return nil
	}
	return value
}

// orNullErr returns value, or nil where found is false, and err.
func orNullErr(value string, found bool, err error) (any, error) {
	if err != nil {
		return nil, err
	}
	return orNull(value, found), nil
}
