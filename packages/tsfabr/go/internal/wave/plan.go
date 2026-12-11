// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

// Package wave checks and emits the files a change reaches, from the plan
// js-tools' tsc driver makes, as the driver's own incremental compile does,
// and reports what the run learned for the driver's memo.
package wave

import (
	"encoding/json"
	"fmt"
	"os"
	"regexp"
	"strings"
)

// Edge is one edge of the memo's graph: an import a file makes, as the source
// wrote it, with the node name it resolved to where a later build could not
// derive that from the specifier (membershipTarget).
type Edge struct {
	Specifier string `json:"specifier"`
	Target    string `json:"target,omitempty"`
}

// MemoFile is what the memo records of one file.
type MemoFile struct {
	// Global is true where the file's declarations affect global scope.
	Global bool `json:"global"`
	// Use are the imports of the file's body.
	Use []Edge `json:"use"`
	// Forwarding are the imports its emitted declarations make; a declaration
	// file's imports are all forwarding edges.
	Forwarding []Edge `json:"forwarding"`
	// Outputs are the outputs the build wrote for the file, named relative to
	// the output directory.
	Outputs []string `json:"outputs,omitempty"`
	// Failed are the package lookups the file made that found nothing, named
	// by the path each took.
	Failed []string `json:"failed,omitempty"`
}

// Plan is what to compile, as the driver planned it.
type Plan struct {
	// Seeds are the node names the wave grows from; nil for a compile of every
	// project file.
	Seeds []string `json:"seeds"`
	// Roots are the project files the program is rooted at; nil for every
	// project file. Empty roots the program at none.
	Roots []string `json:"roots"`
	// Memo is the base build's memo, by node name; empty for a cold compile.
	Memo map[string]MemoFile `json:"memo"`
	// Declared are the sources another compile checked and emitted, by node
	// name, each with the absolute path of the declaration it emitted.
	Declared map[string]string `json:"declared"`
	// Moved are the declared sources whose declaration changed since the base
	// build.
	Moved []string `json:"moved"`
}

// ReadPlan reads the plan at file.
func ReadPlan(file string) (*Plan, error) {
	data, err := os.ReadFile(file)
	if err != nil {
		return nil, fmt.Errorf("cannot read the plan at '%s': %w", file, err)
	}
	var plan Plan
	if err := json.Unmarshal(data, &plan); err != nil {
		return nil, fmt.Errorf("the plan at '%s' is not a plan: %w", file, err)
	}
	return &plan, nil
}

// probedExtensions are the extensions resolution tries after a relative
// specifier, in the order it tries them.
var probedExtensions = []string{".ts", ".tsx", ".d.ts", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"}

// normalizeName returns name with its `.` and empty segments dropped and each
// `..` applied (a leading `..` is kept).
func normalizeName(name string) string {
	var segments []string
	for _, segment := range strings.Split(name, "/") {
		switch {
		case segment == "." || segment == "":
		case segment == ".." && len(segments) > 0 && segments[len(segments)-1] != "..":
			segments = segments[:len(segments)-1]
		default:
			segments = append(segments, segment)
		}
	}
	return strings.Join(segments, "/")
}

// emittedScript matches the extension an ES-module specifier names an emitted
// file by.
var emittedScript = regexp.MustCompile(`\.[cm]?js$`)

// membershipTarget resolves a relative specifier written in from against the
// names isMember accepts, trying candidates in resolution's order: the path as
// written, then with each of probedExtensions (after dropping a `.js`, `.mjs`
// or `.cjs` extension), then as a directory's `index` file with each. Returns
// "" for a bare specifier or where no candidate is a member.
func membershipTarget(from, specifier string, isMember func(string) bool) string {
	if !strings.HasPrefix(specifier, ".") {
		return ""
	}
	base := specifier
	if at := strings.LastIndex(from, "/"); at >= 0 {
		base = from[:at] + "/" + specifier
	}
	base = normalizeName(base)
	written := emittedScript.ReplaceAllString(base, "")
	candidates := []string{base}
	for _, extension := range probedExtensions {
		candidates = append(candidates, written+extension)
	}
	for _, extension := range probedExtensions {
		candidates = append(candidates, written+"/index"+extension)
	}
	for _, candidate := range candidates {
		if isMember(candidate) {
			return candidate
		}
	}
	return ""
}
