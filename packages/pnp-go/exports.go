// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

// Package pnp resolves JavaScript packages through a Plug'n'Play table, for
// programs written in Go, answering every lookup as fabr's PnP runtime does.
//
// This file is node's PACKAGE_EXPORTS_RESOLVE and PACKAGE_IMPORTS_RESOLVE as
// pure functions of a package's parsed manifest: given the `exports` or
// `imports` value and a subpath, they answer with package-relative paths.
// Finding the manifest, probing extensions and reading files are the
// caller's.
//
// Trailing-slash folder keys (`"./features/": "./src/features/"`), which node
// removed in v17, are not honoured unless the caller passes validate false,
// which honours them as the TypeScript compiler and esbuild do.
//
// It differs from node in one way: an invalid map or target resolves nothing
// rather than failing, except for two shapes, which return an error: subpath
// keys mixed with condition keys, and a numeric condition key. Unvalidated,
// those two are read as the TypeScript compiler reads them instead.
package pnp

import (
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

// ConditionSet is the conditions a resolution satisfies, asked one key at a
// time. A caller with its own rule for some keys (TypeScript's versioned
// `types@<range>` keys) supplies its own Has.
type ConditionSet interface {
	Has(condition string) bool
}

// Conditions is a ConditionSet of the conditions it lists.
type Conditions map[string]bool

// NewConditions returns the ConditionSet of conditions.
func NewConditions(conditions ...string) Conditions {
	set := Conditions{}
	for _, condition := range conditions {
		set[condition] = true
	}
	return set
}

// Has reports whether the set holds condition.
func (c Conditions) Has(condition string) bool {
	return c[condition]
}

// ExportsSubpath returns rest spelled as an `exports` map spells a subpath:
// `.` for the package itself, `./x` for anything below it.
func ExportsSubpath(rest string) string {
	if rest == "" {
		return "."
	}
	return "./" + rest
}

// ResolveExports returns the package-relative path (`./x`) the `exports` map
// gives subpath (`.` or `./x`), or "" where the map does not expose it. A
// package with no `exports` field is the caller's to resolve against the
// file system.
//
// conditions is a set, not a preference order: of the conditions it holds,
// the first a condition map lists wins. `default` always matches. Returns an
// error for the invalid maps the package doc lists.
func ResolveExports(exports Value, subpath string, conditions ConditionSet, validate bool) (string, error) {
	all, err := ResolveExportsAll(exports, subpath, conditions, validate)
	if err != nil || len(all) == 0 {
		return "", err
	}
	return all[0], nil
}

// ResolveExportsAll returns every file the `exports` map gives subpath under
// conditions, in the order the map lists them, without duplicates. The first
// is what ResolveExports answers and what node would load. A compiler looking
// for declarations walks the rest, since a package may list its only `types`
// key after `import`/`require`. Empty where the map does not expose subpath.
func ResolveExportsAll(exports Value, subpath string, conditions ConditionSet, validate bool) ([]string, error) {
	subpaths, err := subpathMap(exports, validate)
	if err != nil {
		return nil, err
	}
	matched, ok := matchSubpath(subpaths, subpath, !validate)
	if !ok {
		return []string{}, nil
	}
	var found []string
	if _, err := collectTargets(matched.target, matched.wildcard, conditions, false, &found, validate, matched.folder); err != nil {
		return nil, err
	}
	return unique(found), nil
}

// ResolveImports returns the target a `#`-prefixed specifier names in the
// issuing package's `imports` map: a package-relative path (`./x`), or a bare
// specifier where the entry redirects to another package, which the caller
// resolves like any other package name; and true where the map gives
// specifier a target, otherwise false. An entry may name the empty string,
// which is returned as a target like any other.
func ResolveImports(imports Value, specifier string, conditions ConditionSet, validate bool) (string, bool, error) {
	all, err := ResolveImportsAll(imports, specifier, conditions, validate)
	if err != nil || len(all) == 0 {
		return "", false, err
	}
	return all[0], true, nil
}

// ResolveImportsAll returns every target the `imports` entry for specifier
// names, in the order the map lists them, as ResolveExportsAll does for
// `exports`.
func ResolveImportsAll(imports Value, specifier string, conditions ConditionSet, validate bool) ([]string, error) {
	// `#` alone names nothing. `#/x` is accepted, as node accepts it, though
	// the written specification refuses it.
	object, isMap := imports.(*Map)
	if !strings.HasPrefix(specifier, "#") || specifier == "#" || !isMap {
		return []string{}, nil
	}
	matched, ok := matchSubpath(entriesOf(object, object.jsOrder()), specifier, false)
	if !ok {
		return []string{}, nil
	}
	var found []string
	if _, err := collectTargets(matched.target, matched.wildcard, conditions, true, &found, validate, false); err != nil {
		return nil, err
	}
	return unique(found), nil
}

// ExportedSubpath looks up, in reverse, the subpath a consumer would write to
// reach one of the package-relative files (`./dist/index.d.ts` → `./client`),
// or "" where the `exports` map gives none of them a name. Node has no such
// step.
//
// Keys are tried in the map's own order, as `tsc` names a file, each target
// under conditions in turn against each of files, and the first candidate name
// whose forward resolution (ResolveExportsAll) includes the file it was made
// for, and which accepts (where not nil) accepts, is the answer. The forward
// check rejects a name a more specific key intercepts (`./aa*` shadowing what
// `./a*` derived), one a narrower `null` blocks, and one a key with two
// wildcards expands to.
func ExportedSubpath(exports Value, files []string, conditions ConditionSet, validate bool, accepts func(subpath string) bool) (string, error) {
	subpaths, err := subpathMap(exports, validate)
	if err != nil {
		return "", err
	}
	for _, subpath := range subpaths {
		key, target := subpath.key, subpath.target
		// Every target the key can name, unexpanded: with no wildcard a
		// pattern's `*` stays in place to match the file against.
		var targets []string
		if _, err := collectTargets(target, nil, conditions, false, &targets, validate, false); err != nil {
			return "", err
		}
		for _, each := range targets {
			for _, file := range files {
				candidate, ok := nameFor(key, each, file)
				if !ok {
					continue
				}
				resolved, err := ResolveExportsAll(exports, candidate, conditions, validate)
				if err != nil {
					return "", err
				}
				if slices.Contains(resolved, file) && (accepts == nil || accepts(candidate)) {
					return candidate, nil
				}
			}
		}
	}
	return "", nil
}

// EncodeTargetPath returns a package-relative file name spelled as a target,
// the inverse of decodeTargetPath: `%`, `#` and `?` are percent-escaped,
// everything else (`*` and `/` included) is written as it is.
func EncodeTargetPath(path string) string {
	var out strings.Builder
	for _, char := range path {
		switch char {
		case '%', '#', '?':
			fmt.Fprintf(&out, "%%%02X", char)
		default:
			out.WriteRune(char)
		}
	}
	return out.String()
}

// entry is one key of a subpath map and its value.
type entry struct {
	key    string
	target Value
}

// entriesOf returns object's entries in the order keys lists them.
func entriesOf(object *Map, keys []string) []entry {
	entries := make([]entry, len(keys))
	for i, key := range keys {
		entries[i] = entry{key, object.Values[key]}
	}
	return entries
}

// lookupEntry returns the target of key among entries, and whether there is one.
func lookupEntry(entries []entry, key string) (Value, bool) {
	for _, each := range entries {
		if each.key == key {
			return each.target, true
		}
	}
	return nil, false
}

// nameFor returns the subpath key would have to be written as for its target
// to name file, and whether it can: a pattern key with what the target's `*`
// matched in file substituted for its `*`, or an ordinary key where its
// target is file.
func nameFor(key, target, file string) (string, bool) {
	if !strings.Contains(key, "*") {
		return key, target == file
	}
	wildcard, ok := matchPattern(target, file)
	if !ok {
		return "", false
	}
	return strings.ReplaceAll(key, "*", wildcard), true
}

// subpathMap returns the `exports` value as a subpath map. A value that is not
// a map, or a map with no keys starting `.`, is the entry for `.` alone:
// `"exports": "./index.js"` and `"exports": { "import": … }` both describe `.`.
//
// A map mixing subpath and condition keys is an error; unvalidated, it is
// read as the TypeScript compiler reads it: its `"."` entry answers for `.`,
// and no other subpath resolves.
func subpathMap(exports Value, validate bool) ([]entry, error) {
	if object, ok := exports.(*Map); ok {
		keys := object.jsOrder()
		var subpaths, conditions []string
		for _, key := range keys {
			if strings.HasPrefix(key, ".") {
				subpaths = append(subpaths, key)
			} else {
				conditions = append(conditions, key)
			}
		}
		if len(keys) > 0 && len(conditions) == 0 {
			return entriesOf(object, keys), nil
		}
		if len(subpaths) > 0 && !validate {
			if main, ok := object.Get("."); ok {
				return []entry{{".", main}}, nil
			}
			return nil, nil
		}
		if len(subpaths) > 0 {
			return nil, fmt.Errorf(
				"invalid 'exports': subpath keys (%s) cannot be mixed with condition keys (%s) in one map",
				strings.Join(subpaths, ", "), strings.Join(conditions, ", "))
		}
	}
	return []entry{{".", exports}}, nil
}

// match is a key matched against a subpath: its entry, and what the key's `*`
// matched, nil where the key is not a pattern (a `*` in its target is then a
// literal character).
type match struct {
	target   Value
	wildcard *string
	// folder is true where a folder key matched: wildcard is the remainder,
	// appended to a target that names a directory rather than substituted for
	// a `*`.
	folder bool
}

// matchSubpath returns the entry that answers subpath: its exact key if there
// is one, else the most specific pattern key that matches it. A trailing-slash
// folder key matches nothing, not even itself, as the specification has it,
// unless folders: then it matches every subpath beneath it, ranked among the
// pattern keys by its length, as the TypeScript compiler ranks it.
func matchSubpath(entries []entry, subpath string, folders bool) (match, bool) {
	if exact, ok := lookupEntry(entries, subpath); ok && !strings.Contains(subpath, "*") && !strings.HasSuffix(subpath, "/") {
		return match{target: exact}, true
	}
	var best match
	bestKey := ""
	found := false
	for _, each := range entries {
		key := each.key
		// A key without a `*` matches only exactly, checked above.
		if !strings.Contains(key, "*") {
			if folders && strings.HasSuffix(key, "/") && len(subpath) > len(key) && strings.HasPrefix(subpath, key) {
				if !found || compareKeys(key, bestKey) < 0 {
					rest := subpath[len(key):]
					best, bestKey, found = match{target: each.target, wildcard: &rest, folder: true}, key, true
				}
			}
			continue
		}
		wildcard, ok := matchPattern(key, subpath)
		if ok && (!found || compareKeys(key, bestKey) < 0) {
			best, bestKey, found = match{target: each.target, wildcard: &wildcard}, key, true
		}
	}
	return best, found
}

// matchPattern returns what `*` matched when pattern matched candidate, "" for
// a pattern with no `*` equal to candidate, and whether it matched. A pattern
// with more than one `*` matches nothing.
func matchPattern(pattern, candidate string) (string, bool) {
	star := strings.Index(pattern, "*")
	if star == -1 {
		return "", pattern == candidate
	}
	base, trailer := pattern[:star], pattern[star+1:]
	if strings.Contains(trailer, "*") || !strings.HasPrefix(candidate, base) || candidate == base {
		return "", false
	}
	if trailer != "" && !(strings.HasSuffix(candidate, trailer) && len(candidate) >= len(pattern)) {
		return "", false
	}
	return candidate[len(base) : len(candidate)-len(trailer)], true
}

// compareKeys compares two keys most specific first, as node's
// PATTERN_KEY_COMPARE does: the longer prefix before the `*` first, then a
// pattern before a plain key, then the longer key, then code-unit order, so
// the order is total.
func compareKeys(key, other string) int {
	base := func(candidate string) int {
		if star := strings.Index(candidate, "*"); star != -1 {
			return utf16Length(candidate[:star]) + 1
		}
		return utf16Length(candidate)
	}
	pattern := func(candidate string) int {
		if strings.Contains(candidate, "*") {
			return 0
		}
		return 1
	}
	if order := base(other) - base(key); order != 0 {
		return order
	}
	if order := pattern(key) - pattern(other); order != 0 {
		return order
	}
	if order := utf16Length(other) - utf16Length(key); order != 0 {
		return order
	}
	return CompareText(key, other)
}

// utf16Length returns the length of text in UTF-16 code units, as JavaScript
// counts a string's length.
func utf16Length(text string) int {
	return len(utf16.Encode([]rune(text)))
}

// CompareText compares two strings in UTF-16 code-unit order, as
// JavaScript's `<` and fabr's `compareText` do: -1 where a comes first, 0
// where they are equal, 1 otherwise.
func CompareText(a, b string) int {
	return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b)))
}

// collectTargets appends to found every file the matched entry target names
// under conditions, in the order the entry lists them, with wildcard
// substituted (expandTarget). It returns false if the entry refuses the
// subpath, otherwise true. The first file found is node's answer.
//
//   - A nil, or a target that may not be named (one leaving the package), is a
//     refusal. Node returns null for the first and throws for the second.
//   - A fallback list skips an entry that refuses and tries the next, so
//     `[null, "./b.js"]` resolves to `./b.js`. The list refuses where it is
//     empty, or an entry refused and none answered; one whose entries matched
//     no condition does not refuse.
//   - A condition map stops at the first matching condition that refuses, and
//     refuses itself, so a `null` under one condition is not undone by a
//     `default` listed after it. Files found under earlier conditions stay in
//     found.
//
// external is true if a target may name another package (`imports`), false
// where it may name only the package's own files (`exports`). folder is true
// if the entry was matched by a folder key: wildcard is appended to a target
// ending in `/`.
func collectTargets(target Value, wildcard *string, conditions ConditionSet, external bool, found *[]string, validate bool, folder bool) (bool, error) {
	switch target := target.(type) {
	case nil:
		return false, nil
	case string:
		expanded, ok := expandTarget(target, wildcard, external, folder)
		if !ok {
			return false, nil
		}
		*found = append(*found, expanded)
		return true, nil
	case []Value:
		before := len(*found)
		refused := len(target) == 0
		for _, each := range target {
			answered, err := collectTargets(each, wildcard, conditions, external, found, validate, folder)
			if err != nil {
				return false, err
			}
			refused = !answered || refused
		}
		return len(*found) > before || !refused, nil
	case *Map:
		values, err := matchingConditions(target, conditions, validate)
		if err != nil {
			return false, err
		}
		for _, value := range values {
			answered, err := collectTargets(value, wildcard, conditions, external, found, validate, folder)
			if err != nil {
				return false, err
			}
			if !answered {
				return false, nil
			}
		}
		return true, nil
	}
	return false, nil
}

// matchingConditions returns a condition map's values in the order it lists
// them, keeping those whose condition is in conditions or is `default`. A key
// that is an array index is an error (JavaScript enumerates such keys first,
// whatever order the manifest wrote them in); unvalidated, the keys are taken
// in JavaScript's order, as the TypeScript compiler takes them.
func matchingConditions(target *Map, conditions ConditionSet, validate bool) ([]Value, error) {
	if validate {
		for _, key := range target.Keys {
			if isArrayIndex(key) {
				return nil, fmt.Errorf("invalid \"exports\"/\"imports\": condition key '%s' is a numeric property key", key)
			}
		}
	}
	var values []Value
	for _, key := range target.jsOrder() {
		if key == "default" || conditions.Has(key) {
			values = append(values, target.Values[key])
		}
	}
	return values, nil
}

// expandTarget returns a target string with its wildcard filled in and
// decoded (decodeTargetPath), and false if the result is not something the
// entry may name: a path with an invalid segment (hasInvalidSegment), or,
// unless external, anything not starting `./`. A rooted or `../` path is
// refused even when external.
//
// wildcard is nil for a key that is not a pattern, and then nothing is
// substituted: `{".": "./a*b.js"}` names the file `a*b.js`.
func expandTarget(target string, wildcard *string, external bool, folder bool) (string, bool) {
	// Check the wildcard on its own too: a target that does not use it would
	// otherwise let any subpath through unchecked.
	if wildcard != nil {
		if decoded, ok := decodeTargetPath(*wildcard); !ok || hasInvalidSegment(decoded) {
			return "", false
		}
	}
	if folder && !strings.HasSuffix(target, "/") {
		return "", false
	}
	expanded := target
	if wildcard != nil {
		if folder {
			expanded = target + *wildcard
		} else {
			expanded = strings.ReplaceAll(target, "*", *wildcard)
		}
	}
	if strings.HasPrefix(expanded, "./") {
		// Past the leading `./`, which is the one `.` segment every target has.
		file, ok := decodeTargetPath(expanded[2:])
		if !ok || hasInvalidSegment(file) {
			return "", false
		}
		return "./" + file, true
	}
	// A bare specifier redirects to another package, which only `imports` may do.
	if external && !strings.HasPrefix(expanded, "/") && !strings.HasPrefix(expanded, "../") {
		return expanded, true
	}
	return "", false
}

// hasInvalidSegment reports whether a decoded path holds a segment no target
// may contain: `.`, `..` or `node_modules`, in any case, split at `/` or `\`.
func hasInvalidSegment(path string) bool {
	for _, segment := range strings.Split(strings.ReplaceAll(path, "\\", "/"), "/") {
		plain := strings.ToLower(segment)
		if plain == "." || plain == ".." || plain == "node_modules" {
			return true
		}
	}
	return false
}

// encodedSeparator matches a percent-encoded `/` or `\`.
var encodedSeparator = regexp.MustCompile(`(?i)%2f|%5c`)

// decodeTargetPath returns a target path as the file it names, percent-decoded
// as node decodes a target resolved against the package's URL (`a%20b.js`
// names `a b.js`), and false for what node refuses: a malformed escape, an
// escape decoding to invalid UTF-8, or an encoded separator (`%2F`, `%5C`).
func decodeTargetPath(path string) (string, bool) {
	if encodedSeparator.MatchString(path) {
		return "", false
	}
	decoded, err := url.PathUnescape(path)
	if err != nil || !utf8.ValidString(decoded) {
		return "", false
	}
	return decoded, true
}

// isArrayIndex reports whether a key is an array index (ECMA-262 §6.1.7): a
// canonical non-negative integer below 2³² − 1.
func isArrayIndex(key string) bool {
	if key == "" || (len(key) > 1 && key[0] == '0') {
		return false
	}
	for _, char := range key {
		if char < '0' || char > '9' {
			return false
		}
	}
	number, err := strconv.ParseUint(key, 10, 64)
	return err == nil && number < 4294967295
}

// unique returns found without duplicates, in first-seen order, never nil.
func unique(found []string) []string {
	result := []string{}
	for _, each := range found {
		if !slices.Contains(result, each) {
			result = append(result, each)
		}
	}
	return result
}
