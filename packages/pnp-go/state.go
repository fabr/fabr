// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

package pnp

import (
	"encoding/json"
	"fmt"
)

// The serialized PnP table (`.pnp.data.json`): what fabr's js plugin writes for
// a consumer and the resolver reads. The subset of Yarn's state that resolution
// reads.

// Target is a dependency's target as PnP spells it: a bare reference when the
// name the requirer uses is the depended-on package's own, a `[name,
// reference]` pair when it is an alias. A nil *Target is `null`, a peer
// nothing satisfied.
type Target struct {
	// Alias is the package's own name where the entry is an alias, else "".
	Alias     string
	Reference string
}

// MarshalJSON writes the target as the table spells it.
func (t *Target) MarshalJSON() ([]byte, error) {
	if t == nil {
		return []byte("null"), nil
	}
	if t.Alias != "" {
		return json.Marshal([]string{t.Alias, t.Reference})
	}
	return json.Marshal(t.Reference)
}

// UnmarshalJSON reads a target as the table spells it.
func (t *Target) UnmarshalJSON(data []byte) error {
	var reference string
	if json.Unmarshal(data, &reference) == nil {
		*t = Target{Reference: reference}
		return nil
	}
	var pair []string
	if err := json.Unmarshal(data, &pair); err != nil || len(pair) != 2 {
		return fmt.Errorf("pnp: a dependency target is a reference or a [name, reference] pair, not %s", data)
	}
	*t = Target{Alias: pair[0], Reference: pair[1]}
	return nil
}

// Dependency is one entry of a row's dependencies.
type Dependency struct {
	Name   string
	Target *Target
}

// UnmarshalJSON reads a `[name, target]` entry.
func (d *Dependency) UnmarshalJSON(data []byte) error {
	var pair []json.RawMessage
	if err := json.Unmarshal(data, &pair); err != nil || len(pair) != 2 {
		return fmt.Errorf("pnp: a dependency is a [name, target] pair, not %s", data)
	}
	if err := json.Unmarshal(pair[0], &d.Name); err != nil {
		return err
	}
	if string(pair[1]) == "null" {
		d.Target = nil
		return nil
	}
	d.Target = &Target{}
	return json.Unmarshal(pair[1], d.Target)
}

// PackageInfo is one package's row. LinkType is `SOFT` for the build's own
// sources (the top-level row and the self row naming them as a package) and
// `HARD` for a materialized package.
type PackageInfo struct {
	PackageLocation     string       `json:"packageLocation"`
	PackageDependencies []Dependency `json:"packageDependencies"`
	LinkType            string       `json:"linkType"`
	PackagePeers        []string     `json:"packagePeers"`
	DiscardFromLookup   bool         `json:"discardFromLookup"`
}

// Locator names a package's row: its name and reference. The top-level row's
// are both nil.
type Locator struct {
	Name      *string
	Reference *string
}

// PhysicalLocator names a materialized package's row.
type PhysicalLocator struct {
	Name      string `json:"name"`
	Reference string `json:"reference"`
}

// Row is a reference and its row, as the registry lists them.
type Row struct {
	Reference *string
	Info      PackageInfo
}

// UnmarshalJSON reads a `[reference, info]` entry.
func (r *Row) UnmarshalJSON(data []byte) error {
	var pair []json.RawMessage
	if err := json.Unmarshal(data, &pair); err != nil || len(pair) != 2 {
		return fmt.Errorf("pnp: a registry row is a [reference, info] pair, not %s", data)
	}
	if err := json.Unmarshal(pair[0], &r.Reference); err != nil {
		return err
	}
	return json.Unmarshal(pair[1], &r.Info)
}

// Registry is one name's rows.
type Registry struct {
	Name *string
	Rows []Row
}

// UnmarshalJSON reads a `[name, rows]` entry.
func (r *Registry) UnmarshalJSON(data []byte) error {
	var pair []json.RawMessage
	if err := json.Unmarshal(data, &pair); err != nil || len(pair) != 2 {
		return fmt.Errorf("pnp: a registry entry is a [name, rows] pair, not %s", data)
	}
	if err := json.Unmarshal(pair[0], &r.Name); err != nil {
		return err
	}
	return json.Unmarshal(pair[1], &r.Rows)
}

// Exclusion is a name and the references of it excluded from the fallback pool.
type Exclusion struct {
	Name       string
	References []string
}

// UnmarshalJSON reads a `[name, references]` entry.
func (e *Exclusion) UnmarshalJSON(data []byte) error {
	var pair []json.RawMessage
	if err := json.Unmarshal(data, &pair); err != nil || len(pair) != 2 {
		return fmt.Errorf("pnp: a fallback exclusion is a [name, references] pair, not %s", data)
	}
	if err := json.Unmarshal(pair[0], &e.Name); err != nil {
		return err
	}
	return json.Unmarshal(pair[1], &e.References)
}

// State is the serialized table. PackageRegistryData is a nested association
// list, name → reference → row, with the top-level package under a nil name
// and reference, as Yarn writes it.
type State struct {
	DependencyTreeRoots    []PhysicalLocator `json:"dependencyTreeRoots"`
	EnableTopLevelFallback bool              `json:"enableTopLevelFallback"`
	IgnorePatternData      *string           `json:"ignorePatternData"`
	FallbackExclusionList  []Exclusion       `json:"fallbackExclusionList"`
	FallbackPool           []Dependency      `json:"fallbackPool"`
	PackageRegistryData    []Registry        `json:"packageRegistryData"`
}

// ParseState reads a serialized table.
func ParseState(data []byte) (*State, error) {
	var state State
	if err := json.Unmarshal(data, &state); err != nil {
		return nil, fmt.Errorf("pnp: reading the table: %w", err)
	}
	return &state, nil
}
