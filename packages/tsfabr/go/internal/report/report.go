// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

// Package report writes a compile's run report (`--deps-report`): the path
// names of what it read of the materialized packages, and the package lookups
// it made, in the run report format js-tools' drivers write.
package report

import (
	"encoding/json"
	"os"
	"slices"

	"pnp"
)

// runReport is the report's document.
type runReport struct {
	Reads   []string             `json:"reads"`
	Edges   []pnp.ResolutionEdge `json:"edges"`
	Compile any                  `json:"compile,omitempty"`
}

// Write writes to file the run report of a compile over table that read, or
// probed and found absent, files (the compiler's own names for them), with
// compile, the compile's own account of itself, where it is not nil.
func Write(file string, table *pnp.Resolver, files []string, compile any) error {
	reads, err := table.ReadSetOf(files)
	if err != nil {
		return err
	}
	slices.SortFunc(reads, pnp.CompareText)
	reads = slices.Compact(reads)
	edges := table.Edges()
	slices.SortStableFunc(edges, func(a, b pnp.ResolutionEdge) int {
		return pnp.CompareText(a.From+"\x00"+a.Name, b.From+"\x00"+b.Name)
	})
	text, err := json.MarshalIndent(runReport{Reads: reads, Edges: edges, Compile: compile}, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(file, append(text, '\n'), 0o644)
}
