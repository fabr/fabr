// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

// Package emit corrects what the compiler emits, as js-tools' tsc driver
// does: transforms of the emit, and corrections to each file's text before it
// is written.
package emit

import (
	"fmt"
	"path/filepath"
	"regexp"
	"strings"

	"tsfabr/internal/paths"
	"tsfabr/internal/rewrites"

	"github.com/microsoft/TypeScript/tsc/api"
)

// Layout is where a compile's output lands, and what the specifier rewrite
// asks of the compile's resolution.
type Layout struct {
	// RootDir and OutDir are the project's, "" where it states none.
	RootDir string
	OutDir  string
	// PreserveJSX is true where `.tsx` emits as `.jsx`.
	PreserveJSX bool
	// JSExtension is what `.js` output is renamed to (`--emit-extension`), ""
	// for none.
	JSExtension string
	// RewriteExtensions is true where relative specifiers are rewritten to
	// name the file this compile emits: under an ES-module emit.
	RewriteExtensions bool
	// RewriteTsExtensions is true where a relative specifier written with a
	// TypeScript extension (`./x.ts`) is rewritten to name the file this
	// compile emits, under any module system: where the compile accepts such
	// imports.
	RewriteTsExtensions bool
	// Resolution answers what a specifier names.
	Resolution Resolution
}

// Resolution is what the specifier rewrite asks of the compile's resolution.
type Resolution interface {
	PackageSpecifier(specifier, file string) (string, bool)
	OwnSpecifier(specifier, file string) (string, bool)
	ResolvePath(specifier, file string) (string, bool)
	Exists(file string) bool
	Rules() []rewrites.Rule
}

// LayoutOf returns the layout of a compile under options, its `.js` output
// renamed to jsExtension where that is not "", with resolution. Fails where
// jsExtension is given and the compile emits no ES modules: CommonJS renamed
// to `.mjs` would load as an ES module, its extensionless `require`s naming
// files that are not there.
func LayoutOf(options *api.CompilerOptions, jsExtension string, resolution Resolution) (Layout, error) {
	esModules := EmitsESModules(options)
	if jsExtension != "" && !esModules {
		return Layout{}, fmt.Errorf("--emit-extension needs an ES-module emit; this project's 'module' produces CommonJS")
	}
	return Layout{
		RootDir:             options.RootDir.AsString(),
		OutDir:              options.OutDir.AsString(),
		PreserveJSX:         options.Jsx == api.JsxEmitPreserve,
		JSExtension:         jsExtension,
		RewriteExtensions:   esModules,
		RewriteTsExtensions: options.AllowImportingTsExtensions.IsTrue(),
		Resolution:          resolution,
	}, nil
}

// IsDeclaration reports whether a file's name is a declaration file's.
func IsDeclaration(fileName string) bool {
	return declarationFile.MatchString(fileName)
}

// declarationFile matches a declaration file's name.
var declarationFile = regexp.MustCompile(`\.d\.(?:[cm]?ts|[^./]+\.ts)$`)

// tsExtensionSpecifier matches a relative specifier written with a TypeScript
// extension (`./x.ts`, `./x.mts`, `./x.tsx`).
var tsExtensionSpecifier = regexp.MustCompile(`\.[cm]?tsx?$`)

// emittedExtension is the runtime extension each source extension emits as;
// absent, the compiler emits nothing for it.
var emittedExtension = map[string]string{
	".ts": ".js", ".tsx": ".js", ".mts": ".mjs", ".cts": ".cjs",
	".js": ".js", ".jsx": ".js", ".mjs": ".mjs", ".cjs": ".cjs", ".json": ".json",
}

// EmittedPathOf returns where this compile's output for source lands, and
// false where it has none to name: a declaration, an extension the compiler
// emits nothing for, a source outside `rootDir`, or an `outDir` with no
// stated `rootDir`. With no `outDir` the output sits beside its source.
func (layout Layout) EmittedPathOf(source string) (string, bool) {
	if declarationFile.MatchString(source) {
		return "", false
	}
	extension := filepath.Ext(source)
	mapped, ok := emittedExtension[extension]
	if extension == ".tsx" && layout.PreserveJSX {
		mapped, ok = ".jsx", true
	}
	if !ok {
		return "", false
	}
	// The rename applies to `.js` alone: `.mjs`/`.cjs` output is from a source
	// that pinned its own format.
	if mapped == ".js" && layout.JSExtension != "" {
		mapped = layout.JSExtension
	}
	renamed := func(name string) string { return name[:len(name)-len(extension)] + mapped }
	if layout.OutDir == "" {
		return renamed(source), true
	}
	if layout.RootDir == "" {
		return "", false
	}
	relative, ok := paths.Within(layout.RootDir, source)
	if !ok {
		return "", false
	}
	return filepath.Join(layout.OutDir, renamed(relative)), true
}

// EmittedSpecifier returns the specifier naming target from a file emitted
// into the directory from: relative, said explicitly (a bare `bar.js` would
// name a package), in forward slashes.
func EmittedSpecifier(from, target string) string {
	relative, err := filepath.Rel(from, target)
	if err != nil {
		return filepath.ToSlash(target)
	}
	relative = filepath.ToSlash(relative)
	if strings.HasPrefix(relative, ".") {
		return relative
	}
	return "./" + relative
}

// SpecifierRewriter returns the transform that rewrites module specifiers in
// five forms (`import … from`, `export … from`, `import x = require("…")`,
// `import("…")` calls and `import("…").T` types):
//   - An import of the compile's own package by name becomes the relative
//     specifier for the same file, then is rewritten as any relative specifier.
//   - A package specifier whose `exports` target the resolution completed is
//     written completed.
//   - A relative specifier inside `rootDir` that a rewrite rule matches takes
//     the rule's replacement, its extension renamed as this compile emits it.
//   - Where RewriteExtensions is set, a relative specifier is rewritten to name
//     the file this compile emits for what it resolves to (`./bar` →
//     `./bar.js`, `./dir` → `./dir/index.js`); where RewriteTsExtensions is
//     set, so is one written with a TypeScript extension (`./bar.ts` →
//     `./bar.js`), under any module system. One that resolves nowhere, or
//     to a file this compile does not emit, or that names an existing file
//     exactly other than the one it resolves to, is left as written.
//
// For a file this compile emits nothing for, nothing is rewritten.
func SpecifierRewriter(layout Layout) api.CustomTransform {
	return func(resolver api.EmitResolver, file *api.SourceFile) *api.SourceFile {
		context := resolver.EmitContext()
		fileName := file.FileName().AsString()
		emitted, ok := layout.EmittedPathOf(fileName)
		if !ok {
			return file
		}
		from := filepath.Dir(emitted)
		factory := context.Factory
		// rewrite returns the replacement for a specifier node, or nil to leave
		// it be.
		rewrite := func(node *api.Node) *api.Node {
			if node == nil || node.Kind != api.KindStringLiteral {
				return nil
			}
			written := node.Text()
			specifier := written
			if own, ok := layout.Resolution.OwnSpecifier(written, fileName); ok {
				specifier = own
			}
			if !strings.HasPrefix(specifier, ".") {
				if completed, ok := layout.Resolution.PackageSpecifier(specifier, fileName); ok {
					return factory.NewStringLiteral(completed, 0)
				}
				return nil
			}
			next := layout.relativeSpecifier(specifier, fileName, from)
			if next == written {
				return nil
			}
			return factory.NewStringLiteral(next, 0)
		}
		var visitor *api.NodeVisitor
		visit := func(node *api.Node) *api.Node {
			if next := rewrite(ModuleSpecifierOf(node)); next != nil {
				return withModuleSpecifier(factory, node, next)
			}
			return visitor.VisitEachChild(node)
		}
		visitor = context.NewNodeVisitor(visit)
		return visitor.VisitSourceFile(file)
	}
}

// ModuleSpecifierOf returns the module specifier node holds in one of the five
// forms SpecifierRewriter rewrites, or nil where node is none of them.
func ModuleSpecifierOf(node *api.Node) *api.Node {
	switch node.Kind {
	case api.KindImportDeclaration:
		return node.AsImportDeclaration().ModuleSpecifier
	case api.KindExportDeclaration:
		return node.AsExportDeclaration().ModuleSpecifier
	case api.KindImportEqualsDeclaration:
		if reference := node.AsImportEqualsDeclaration().ModuleReference; reference != nil && reference.Kind == api.KindExternalModuleReference {
			return reference.AsExternalModuleReference().Expression
		}
	case api.KindImportType:
		if argument := node.AsImportTypeNode().Argument; argument != nil && argument.Kind == api.KindLiteralType {
			return argument.AsLiteralTypeNode().Literal
		}
	case api.KindCallExpression:
		call := node.AsCallExpression()
		if call.Expression.Kind == api.KindImportKeyword && call.Arguments != nil && len(call.Arguments.Nodes) > 0 {
			return call.Arguments.Nodes[0]
		}
	}
	return nil
}

// withModuleSpecifier returns node, one of the forms ModuleSpecifierOf reads,
// with its module specifier replaced by specifier.
func withModuleSpecifier(factory *api.NodeFactory, node, specifier *api.Node) *api.Node {
	switch node.Kind {
	case api.KindImportDeclaration:
		declaration := node.AsImportDeclaration()
		return factory.UpdateImportDeclaration(declaration, declaration.Modifiers(), declaration.ImportClause, specifier, declaration.Attributes)
	case api.KindExportDeclaration:
		declaration := node.AsExportDeclaration()
		return factory.UpdateExportDeclaration(declaration, declaration.Modifiers(), declaration.IsTypeOnly, declaration.ExportClause, specifier, declaration.Attributes)
	case api.KindImportEqualsDeclaration:
		declaration := node.AsImportEqualsDeclaration()
		external := declaration.ModuleReference.AsExternalModuleReference()
		return factory.UpdateImportEqualsDeclaration(declaration, declaration.Modifiers(), declaration.IsTypeOnly, node.Name(), factory.UpdateExternalModuleReference(external, specifier))
	case api.KindImportType:
		importType := node.AsImportTypeNode()
		return factory.UpdateImportTypeNode(importType, importType.IsTypeOf, factory.NewLiteralTypeNode(specifier), importType.Attributes, importType.Qualifier, importType.TypeArguments)
	default:
		call := node.AsCallExpression()
		arguments := append([]*api.Node{specifier}, call.Arguments.Nodes[1:]...)
		return factory.UpdateCallExpression(call, call.Expression, call.QuestionDotToken, call.TypeArguments, factory.NewNodeList(arguments), node.Flags)
	}
}

// relativeSpecifier returns what a relative specifier, imported by fileName
// and emitted into the directory from, is written as in the output.
func (layout Layout) relativeSpecifier(specifier, fileName, from string) string {
	// Rewrite rules come before the extension rewrite, and apply whatever the
	// module system.
	if rules := layout.Resolution.Rules(); rules != nil && rewrites.WithinSourceRoot(specifier, fileName, layout.RootDir) {
		prefix, selected := rewrites.SplitRelativePrefix(specifier)
		if matched, ok := rewrites.Apply(selected, rules); ok {
			return prefix + layout.renamedIfEmitted(matched)
		}
	}
	if !layout.RewriteExtensions && !(layout.RewriteTsExtensions && tsExtensionSpecifier.MatchString(specifier)) {
		return specifier
	}
	resolved, ok := layout.Resolution.ResolvePath(specifier, fileName)
	if !ok {
		return specifier
	}
	// A specifier naming a file exactly loads that file at runtime, whatever the
	// compiler resolved it to: `./x.css` beside an `x.css.ts` names the
	// stylesheet.
	named := filepath.Join(filepath.Dir(fileName), filepath.FromSlash(specifier))
	if filepath.Clean(resolved) != named && layout.Resolution.Exists(named) {
		return specifier
	}
	target, ok := layout.EmittedPathOf(resolved)
	if !ok {
		return specifier
	}
	return EmittedSpecifier(from, target)
}

// renamedIfEmitted returns a rewrite rule's replacement with its extension
// mapped as this compile emits it, or unchanged where this compile emits
// nothing for its extension: a css-module's `.js` shim is a source of this
// compile and is renamed with its output; a stylesheet is not.
func (layout Layout) renamedIfEmitted(name string) string {
	extension := filepath.Ext(name)
	mapped, ok := emittedExtension[extension]
	if !ok {
		return name
	}
	if mapped == ".js" && layout.JSExtension != "" {
		mapped = layout.JSExtension
	}
	return name[:len(name)-len(extension)] + mapped
}
