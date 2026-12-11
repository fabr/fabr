// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

// Package rewrites reads and applies a compile's import rewrite rules
// (`--rewrite-imports`, written by fabr's js_compile) and its resources
// (`--resources`), as js-tools' tsc driver does.
package rewrites

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"tsfabr/internal/paths"

	"github.com/dlclark/regexp2"
)

// Rule is one rewrite rule: a regular expression over import specifiers as
// written, in JavaScript's syntax, and the `$n` replacement producing the
// specifier to emit in its place.
type Rule struct {
	pattern     *regexp2.Regexp
	replacement string
}

// Read reads the rules in file, named on the command line as named and
// resolved against root. Fails where the file cannot be read, is not a list of
// pattern/replacement pairs, or holds a pattern that is not a valid
// expression.
func Read(root, named string) ([]Rule, error) {
	data, err := os.ReadFile(paths.Resolve(root, named))
	if err != nil {
		return nil, fmt.Errorf("cannot read the --rewrite-imports rules at '%s': %w", named, err)
	}
	var entries []json.RawMessage
	if err := json.Unmarshal(data, &entries); err != nil {
		return nil, fmt.Errorf("the --rewrite-imports rules at '%s' are not a list", named)
	}
	rules := make([]Rule, len(entries))
	for index, entry := range entries {
		var rule struct {
			Pattern     *string `json:"pattern"`
			Replacement *string `json:"replacement"`
		}
		if json.Unmarshal(entry, &rule) != nil || rule.Pattern == nil || rule.Replacement == nil {
			return nil, fmt.Errorf("the --rewrite-imports rule at index %d is not a pattern/replacement pair", index)
		}
		pattern, err := regexp2.Compile(*rule.Pattern, regexp2.ECMAScript)
		if err != nil {
			return nil, fmt.Errorf("the --rewrite-imports rule at index %d is not a valid expression: %w", index, err)
		}
		rules[index] = Rule{pattern: pattern, replacement: *rule.Replacement}
	}
	return rules, nil
}

// ReadResources reads the resource names in file, named on the command line
// as named and resolved against root: the target's own files no step
// compiles, named relative to `rootDir`. Fails where the file cannot be read
// or is not a list of strings.
func ReadResources(root, named string) ([]string, error) {
	data, err := os.ReadFile(paths.Resolve(root, named))
	if err != nil {
		return nil, fmt.Errorf("cannot read the --resources names at '%s': %w", named, err)
	}
	var names []string
	if err := json.Unmarshal(data, &names); err != nil {
		return nil, fmt.Errorf("the --resources names at '%s' are not a list of strings", named)
	}
	return names, nil
}

// doubledSlashes matches a run of slashes.
var doubledSlashes = regexp.MustCompile(`/{2,}`)

// Apply returns the name the first of rules that matches relative gives it,
// and false where none matches. Doubled slashes are collapsed and leading and
// trailing ones removed: an unmatched recursive group substitutes as empty.
func Apply(relative string, rules []Rule) (string, bool) {
	for _, rule := range rules {
		matched, err := rule.pattern.MatchString(relative)
		if err != nil || !matched {
			continue
		}
		replaced, err := rule.pattern.Replace(relative, rule.replacement, -1, 1)
		if err != nil {
			continue
		}
		return strings.Trim(doubledSlashes.ReplaceAllString(replaced, "/"), "/"), true
	}
	return "", false
}

// climb matches the leading `./` and `../` segments of a relative specifier.
var climb = regexp.MustCompile(`^(?:\.\.?/)+`)

// SplitRelativePrefix splits a relative specifier into its leading climb
// (`./`, `../../`) and the rest, which rules select on.
func SplitRelativePrefix(specifier string) (string, string) {
	prefix := climb.FindString(specifier)
	return prefix, specifier[len(prefix):]
}

// WithinSourceRoot reports whether a relative specifier, imported by issuer,
// names a path strictly inside rootDir: where a rewrite rule applies to it.
// Always false with no rootDir.
func WithinSourceRoot(specifier, issuer, rootDir string) bool {
	if rootDir == "" {
		return false
	}
	relative, ok := paths.Within(rootDir, filepath.Join(filepath.Dir(issuer), filepath.FromSlash(specifier)))
	return ok && relative != "."
}

// Rewritten returns a relative specifier as resolution must look for it:
// renamed by the first matching rule, where it names a path inside rootDir,
// else as written.
func Rewritten(specifier, issuer, rootDir string, rules []Rule) string {
	if rules == nil || !WithinSourceRoot(specifier, issuer, rootDir) {
		return specifier
	}
	prefix, selected := SplitRelativePrefix(specifier)
	if renamed, ok := Apply(selected, rules); ok {
		return prefix + renamed
	}
	return specifier
}
