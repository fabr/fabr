// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

package emit

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"pnp"
	"tsfabr/internal/paths"
)

// The corrections made to the text of each file the compiler emits, before it
// is written.

// quotedSpecifier matches every quoted specifier a declaration file can carry
// a path in: the `import("…")` type the declaration emitter synthesizes, and
// the written forms (`from`, `require(`, `/// <reference path>`).
var quotedSpecifier = regexp.MustCompile(`(import\s*\(\s*|from\s*|require\s*\(\s*|<reference\s+path\s*=\s*)(["'])([^"']+)["']`)

// moduleExtensions are the extensions the compiler tries, in order, for a
// module path written with none, then under the directory's `index`.
var moduleExtensions = []string{".ts", ".tsx", ".d.ts"}

// moduleExtensionsFor are the extensions the compiler tries for a module path
// written with a JavaScript extension, by that extension.
var moduleExtensionsFor = []struct {
	script     string
	extensions []string
}{
	{".js", moduleExtensions},
	{".mjs", []string{".mts", ".d.mts"}},
	{".cjs", []string{".cts", ".d.cts"}},
}

// moduleExtension matches a TypeScript module's extension: a declaration's or
// a source's.
var moduleExtension = regexp.MustCompile(`(\.d)?\.[cm]?tsx?$`)

// formatTaggedModule matches a module's extension that states its format,
// capturing the format's letter.
var formatTaggedModule = regexp.MustCompile(`\.(?:d\.)?([cm])ts$`)

// moduleFilesFor returns the module files the compiler tries, in order, for
// the absolute module path target.
func moduleFilesFor(target string) []string {
	if moduleExtension.MatchString(target) {
		return []string{target}
	}
	for _, scripted := range moduleExtensionsFor {
		if strings.HasSuffix(target, scripted.script) {
			stem := strings.TrimSuffix(target, scripted.script)
			files := make([]string, len(scripted.extensions))
			for i, extension := range scripted.extensions {
				files[i] = stem + extension
			}
			return files
		}
	}
	var files []string
	for _, extension := range moduleExtensions {
		files = append(files, target+extension)
	}
	for _, extension := range moduleExtensions {
		files = append(files, filepath.Join(target, "index"+extension))
	}
	return files
}

// isFile reports whether file, a virtual path mapped to its physical one, is a
// file on disk.
func isFile(file string) bool {
	info, err := os.Stat(pnp.ResolveVirtual(file))
	return err == nil && info.Mode().IsRegular()
}

// targetsNaming returns the files an `exports` target may name to reach
// module, in the order `tsc` matches them: the JavaScript file it is the
// typings of (`index.js` for `index.d.ts`, `.mjs` for `.d.mts`, `.cjs` for
// `.d.cts`), the module itself, and, for a module under the plain extension,
// the `.cjs` and `.mjs` files beside it (the resolution's typings beside a
// format-tagged file).
func targetsNaming(module string) []string {
	stem := moduleExtension.ReplaceAllString(module, "")
	if tag := formatTaggedModule.FindStringSubmatch(module); tag != nil {
		return []string{stem + "." + tag[1] + "js", module}
	}
	return []string{stem + ".js", module, stem + ".cjs", stem + ".mjs"}
}

// inTreePool reports whether target lies in one of table's tree roots.
func inTreePool(table *pnp.Resolver, target string) bool {
	physical := pnp.ResolveVirtual(target)
	for _, root := range table.TreeRoots() {
		if _, ok := paths.Within(root, physical); ok {
			return true
		}
	}
	return false
}

// sameFile reports whether a and b name one file, each virtual path read as
// its physical one.
func sameFile(a, b string) bool {
	return pnp.ResolveVirtual(filepath.Clean(a)) == pnp.ResolveVirtual(filepath.Clean(b))
}

// RewriteDeclaration rewrites each path specifier in an emitted declaration
// file that points into an installed package to the package's name and a
// subpath its `exports` map publishes under conditions for the module the
// compiler reads the path as (moduleFilesFor, targetsNaming), where resolvesTo
// (the file the compile's resolution finds for a package specifier and an
// importing file) leads back to that module; else the rest of the path is the
// subpath. It returns the text, and fails where a specifier still points into
// the tree pool (a package with no row in the PnP table): a fabr bug.
func RewriteDeclaration(fileName, text string, table *pnp.Resolver, conditions pnp.ConditionSet, resolvesTo func(specifier, issuer string) (string, bool)) (string, error) {
	from := filepath.Dir(fileName)
	var failure error
	rewritten := quotedSpecifier.ReplaceAllStringFunc(text, func(match string) string {
		parts := quotedSpecifier.FindStringSubmatch(match)
		prefix, quote, specifier := parts[1], parts[2], parts[3]
		// Only a path can point into the tree pool.
		if !paths.IsPathSpecifier(specifier) || !strings.HasSuffix(match, quote) {
			return match
		}
		target := paths.Resolve(from, specifier)
		// Only a path into the tree pool can name a package; leave the rest
		// unprobed.
		if !inTreePool(table, target) {
			return match
		}
		var module string
		for _, file := range moduleFilesFor(target) {
			if isFile(file) {
				module = file
				break
			}
		}
		var candidates []string
		var accepts func(written, issuer string) bool
		if module != "" {
			candidates = targetsNaming(module)
			accepts = func(written, issuer string) bool {
				found, ok := resolvesTo(written, issuer)
				return ok && sameFile(found, module)
			}
		}
		name, subpath, ok, err := table.PackageOf(target, conditions, candidates, accepts)
		if err != nil && failure == nil {
			failure = err
		}
		if !ok {
			return match
		}
		// A consumer imports the module an `@types` package types, never the
		// `@types` package itself.
		name = pnp.TypedPackageName(name)
		if subpath != "" {
			name += "/" + subpath
		}
		return prefix + quote + name + quote
	})
	if failure != nil {
		return "", failure
	}
	for _, parts := range quotedSpecifier.FindAllStringSubmatch(rewritten, -1) {
		specifier := parts[3]
		if !paths.IsPathSpecifier(specifier) {
			continue
		}
		target := paths.Resolve(from, specifier)
		for _, pool := range table.TreeRoots() {
			if _, ok := paths.Within(pool, target); ok {
				return "", fmt.Errorf("tsfabr: %s would ship a path into this build's tree pool ('%s'), which resolves to nothing outside it. "+
					"This is a fabr bug: the package it names has no row in the dependency manifest", fileName, specifier)
			}
		}
	}
	return rewritten, nil
}

// RelativizeBuildRoot removes the compile's own directory (`root/`) from
// emitted text, leaving root-relative paths, as the source maps use, and
// returns the text: the compiler names a source by the absolute path it was
// given (`_jsxFileName`), which differs on every build.
func RelativizeBuildRoot(text, root string) string {
	prefix := strings.TrimRight(filepath.ToSlash(root), "/") + "/"
	return strings.ReplaceAll(text, prefix, "")
}

// renamedExtensions are the renames each `--emit-extension` applies to the
// compile's `.js` output: the JavaScript, its declaration, and their maps.
var renamedExtensions = map[string][][2]string{
	".mjs": {{".d.ts", ".d.mts"}, {".d.ts.map", ".d.mts.map"}, {".js.map", ".mjs.map"}, {".js", ".mjs"}},
}

// CheckEmitExtension fails where jsExtension is not an extension
// `--emit-extension` accepts.
func CheckEmitExtension(jsExtension string) error {
	if _, ok := renamedExtensions[jsExtension]; ok {
		return nil
	}
	return fmt.Errorf("--emit-extension accepts '.mjs', not '%s'", jsExtension)
}

// RenamedOutput returns the name an emitted file ships under once the
// compile's `.js` family is renamed to jsExtension (`index.js` → `index.mjs`,
// `index.d.ts` → `index.d.mts`, and each one's `.map`), or the name unchanged
// where the rename does not reach it.
func RenamedOutput(fileName, jsExtension string) string {
	for _, rename := range renamedExtensions[jsExtension] {
		if strings.HasSuffix(fileName, rename[0]) {
			return strings.TrimSuffix(fileName, rename[0]) + rename[1]
		}
	}
	return fileName
}

// sourceMappingURL matches the link to a file's map at its end, where the
// emitter puts it.
var sourceMappingURL = regexp.MustCompile(`(//# sourceMappingURL=)([^\n]*?)(\s*)$`)

// RetargetSourceMap renames the references between an emitted file and its
// map to match jsExtension: an emitted file's `//# sourceMappingURL=`
// comment, and a map's `file` field. Returns the text.
func RetargetSourceMap(fileName, text, jsExtension string) (string, error) {
	if strings.HasSuffix(fileName, ".map") {
		return editMap(text, func(fields *orderedObject) {
			if file, ok := fields.get("file"); ok {
				var name string
				if json.Unmarshal(file, &name) == nil {
					fields.set("file", mustMarshal(RenamedOutput(name, jsExtension)))
				}
			}
		})
	}
	return sourceMappingURL.ReplaceAllStringFunc(text, func(match string) string {
		parts := sourceMappingURL.FindStringSubmatch(match)
		return parts[1] + RenamedOutput(parts[2], jsExtension) + parts[3]
	}), nil
}

// fabrScheme is the scheme of a map entry fabr writes.
const fabrScheme = "fabr:"

// absoluteEntry matches a map entry that is an absolute URL (`fabr:…`,
// `webpack://…`); on Windows a one-letter scheme is a drive, a path.
var absoluteEntry = regexp.MustCompile(map[bool]string{false: `^[a-zA-Z][a-zA-Z0-9+.-]*:`, true: `^[a-zA-Z][a-zA-Z0-9+.-]+:`}[filepath.Separator == '\\'])

// SourcePaths names a staged source by its fabr reference, from the table the
// step stages (`--source-paths`): a staged file's name to its source path, or
// a staged directory's name, ending in `/`, to the prefix of its files'.
type SourcePaths map[string]string

// ReadSourcePaths reads the table at file.
func ReadSourcePaths(file string) (SourcePaths, error) {
	data, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	var paths SourcePaths
	if err := json.Unmarshal(data, &paths); err != nil {
		return nil, fmt.Errorf("%s: not a table of source paths: %w", file, err)
	}
	return paths, nil
}

// ReferenceOf returns the reference of the staged path staged: by the table's
// row for it or for the innermost directory holding it, and false where
// neither names it.
func (paths SourcePaths) ReferenceOf(staged string) (string, bool) {
	if reference, ok := paths[staged]; ok {
		return reference, true
	}
	for at := strings.LastIndex(staged, "/"); at > 0; at = strings.LastIndex(staged[:at], "/") {
		if prefix, ok := paths[staged[:at+1]]; ok {
			return prefix + staged[at+1:], true
		}
	}
	return "", false
}

// WithReferencedSources rewrites text, the map at mapFile, so every relative
// `sources` entry is a fabr reference: resolved against the map's directory
// and `sourceRoot`, and named by paths from its path relative to root, or left
// as it is where paths does not name it. An absolute entry is kept, and
// `sourceRoot` is dropped. A map with no `sources` array is returned
// unchanged.
func WithReferencedSources(text, mapFile, root string, paths SourcePaths) (string, error) {
	return editMap(text, func(fields *orderedObject) {
		raw, ok := fields.get("sources")
		var sources []any
		if !ok || json.Unmarshal(raw, &sources) != nil {
			return
		}
		sourceRoot := ""
		if rawRoot, ok := fields.get("sourceRoot"); ok {
			_ = json.Unmarshal(rawRoot, &sourceRoot)
		}
		for i, entry := range sources {
			text, isText := entry.(string)
			if !isText || absoluteEntry.MatchString(text) {
				continue
			}
			resolved := filepath.Join(filepath.Dir(mapFile), filepath.FromSlash(sourceRoot), filepath.FromSlash(text))
			staged, err := filepath.Rel(root, resolved)
			if err != nil {
				continue
			}
			if reference, ok := paths.ReferenceOf(filepath.ToSlash(staged)); ok {
				sources[i] = fabrScheme + reference
			}
		}
		fields.set("sources", mustMarshal(sources))
		fields.remove("sourceRoot")
	})
}

// orderedObject is a JSON object's fields, in the order written.
type orderedObject struct {
	keys   []string
	values map[string]json.RawMessage
}

func (o *orderedObject) get(key string) (json.RawMessage, bool) {
	value, ok := o.values[key]
	return value, ok
}

func (o *orderedObject) set(key string, value json.RawMessage) {
	if _, ok := o.values[key]; !ok {
		o.keys = append(o.keys, key)
	}
	o.values[key] = value
}

func (o *orderedObject) remove(key string) {
	if _, ok := o.values[key]; !ok {
		return
	}
	delete(o.values, key)
	for i, each := range o.keys {
		if each == key {
			o.keys = append(o.keys[:i], o.keys[i+1:]...)
			break
		}
	}
}

// editMap applies edit to the JSON object text, a source map, and returns it
// written back compactly in its fields' order, as JavaScript's JSON.stringify
// writes it.
func editMap(text string, edit func(*orderedObject)) (string, error) {
	decoder := json.NewDecoder(strings.NewReader(text))
	if token, err := decoder.Token(); err != nil || token != json.Delim('{') {
		return "", fmt.Errorf("a source map is not a JSON object")
	}
	fields := &orderedObject{values: map[string]json.RawMessage{}}
	for decoder.More() {
		key, err := decoder.Token()
		if err != nil {
			return "", err
		}
		var value json.RawMessage
		if err := decoder.Decode(&value); err != nil {
			return "", err
		}
		fields.set(key.(string), value)
	}
	if _, err := decoder.Token(); err != nil && err != io.EOF {
		return "", err
	}
	edit(fields)
	var out bytes.Buffer
	out.WriteByte('{')
	for i, key := range fields.keys {
		if i > 0 {
			out.WriteByte(',')
		}
		out.Write(mustMarshal(key))
		out.WriteByte(':')
		var compact bytes.Buffer
		if err := json.Compact(&compact, fields.values[key]); err != nil {
			return "", err
		}
		out.Write(compact.Bytes())
	}
	out.WriteByte('}')
	return out.String(), nil
}

// mustMarshal returns value as JSON, as JavaScript's JSON.stringify writes it.
func mustMarshal(value any) json.RawMessage {
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode(value)
	return bytes.TrimRight(out.Bytes(), "\n")
}
