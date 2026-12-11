// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

package emit

import (
	"regexp"
	"strings"

	"github.com/microsoft/TypeScript/tsc/api"
)

// builtinModules are node's built-in modules, which an import names bare
// (`fs`) or with the `node:` scheme.
var builtinModules = map[string]bool{}

func init() {
	for _, name := range strings.Fields(`_http_agent _http_client _http_common _http_incoming _http_outgoing
		_http_server _stream_duplex _stream_passthrough _stream_readable _stream_transform _stream_wrap
		_stream_writable _tls_common _tls_wrap assert async_hooks buffer child_process cluster console
		constants crypto dgram diagnostics_channel dns domain events fs http http2 https inspector module
		net os path perf_hooks process punycode querystring readline repl stream string_decoder sys timers
		tls trace_events tty url util v8 vm wasi worker_threads zlib`) {
		builtinModules[name] = true
	}
}

// schemed matches a specifier with a URL scheme (`node:fs`, `https://…`).
var schemed = regexp.MustCompile(`(?i)^[a-z][a-z0-9+.-]*:`)

// isPackageSpecifier reports whether specifier names a package, or a `#`
// import of the importing package's `imports` map, and not a path, a URL or a
// node built-in.
func isPackageSpecifier(specifier string) bool {
	if strings.HasPrefix(specifier, ".") || strings.HasPrefix(specifier, "/") || schemed.MatchString(specifier) {
		return false
	}
	return !builtinModules[strings.Split(specifier, "/")[0]]
}

// notIdentifier matches each character an identifier cannot hold.
var notIdentifier = regexp.MustCompile(`[^A-Za-z0-9_$]`)

// identifierFor returns specifier spelled as an identifier: every character an
// identifier cannot hold becomes `_`.
func identifierFor(specifier string) string {
	spelled := notIdentifier.ReplaceAllString(specifier, "_")
	if spelled != "" && spelled[0] >= '0' && spelled[0] <= '9' {
		return "_" + spelled
	}
	return spelled
}

// DefaultImportInterop returns the transform that binds each default import of
// a package under an ES-module emit as `__importDefault` does under a CommonJS
// one: `import X from "foo"` becomes an import of the module under a fresh
// name, followed by `const X = foo_1 && foo_1.__esModule ? foo_1.default :
// foo_1;`. An ES module's default export, and a CommonJS `module.exports` not
// flagged `__esModule`, are bound unchanged.
//
// Every default binding of an import is rewritten (`import X, { a } from`,
// `import X, * as ns from`, `import { default as X } from`), and the other
// bindings stay on the import. A re-export of the default (`export { default }
// from`, `export { default as X } from`) is rewritten the same way, through a
// fresh `const` that is exported under the name written, and the other
// re-exports stay on the export. Imports of paths, URLs and node built-ins,
// and imports with attributes, are left as written.
//
// It runs after the compiler's own transforms, so every use of `X` reads the
// `const`.
func DefaultImportInterop() api.CustomTransform {
	return func(resolver api.EmitResolver, file *api.SourceFile) *api.SourceFile {
		context := resolver.EmitContext()
		if file.Statements == nil {
			return file
		}
		interop := &interop{factory: context.Factory}
		var next []*api.Node
		changed := false
		for _, statement := range file.Statements.Nodes {
			var replaced []*api.Node
			switch statement.Kind {
			case api.KindImportDeclaration:
				replaced = interop.rewriteImport(statement)
			case api.KindExportDeclaration:
				replaced = interop.rewriteExport(statement)
			}
			if replaced == nil {
				next = append(next, statement)
			} else {
				changed = true
				next = append(next, replaced...)
			}
		}
		if !changed {
			return file
		}
		factory := context.Factory
		return factory.UpdateSourceFile(file, factory.NewNodeList(next), file.EndOfFileToken).AsSourceFile()
	}
}

// interop is one file's DefaultImportInterop.
type interop struct {
	factory *api.NodeFactory
}

// isDefault reports whether name is `default`, as an identifier or a string
// literal.
func isDefault(name *api.Node) bool {
	return name != nil && (name.Kind == api.KindIdentifier || name.Kind == api.KindStringLiteral) && name.Text() == "default"
}

// packageSpecifierOf returns the package specifier a declaration imports from,
// with its attributes, or nil where the declaration is left as written.
func packageSpecifierOf(specifier, attributes *api.Node) *api.Node {
	if specifier == nil || specifier.Kind != api.KindStringLiteral || !isPackageSpecifier(specifier.Text()) || attributes != nil {
		return nil
	}
	return specifier
}

// bindDefault returns the import of specifier's module under a fresh name,
// with the other bindings bindings names, and the `const` statement binding
// each of locals to its default, both placed where original is.
func (i *interop) bindDefault(original *api.Node, modifiers *api.ModifierList, specifier *api.Node, bindings *api.Node, locals []*api.Node) []*api.Node {
	f := i.factory
	module := f.NewUniqueName(identifierFor(specifier.Text()))
	imported := f.NewImportDeclaration(modifiers, f.NewImportClause(0, module, bindings), specifier, nil)
	value := f.NewConditionalExpression(
		f.NewLogicalANDExpression(module, f.NewPropertyAccessExpression(module, nil, f.NewIdentifier("__esModule"), api.NodeFlagsNone)),
		f.NewToken(api.KindQuestionToken),
		f.NewPropertyAccessExpression(module, nil, f.NewIdentifier("default"), api.NodeFlagsNone),
		f.NewToken(api.KindColonToken),
		module,
	)
	declarations := make([]*api.Node, len(locals))
	for index, local := range locals {
		declarations[index] = f.NewVariableDeclaration(local, nil, nil, value)
	}
	bound := f.NewVariableStatement(nil, f.NewVariableDeclarationList(f.NewNodeList(declarations), api.NodeFlagsConst))
	imported.Loc = original.Loc
	bound.Loc = original.Loc
	return []*api.Node{imported, bound}
}

// rewriteImport returns the statements to replace an import with, or nil to
// keep it.
func (i *interop) rewriteImport(statement *api.Node) []*api.Node {
	declaration := statement.AsImportDeclaration()
	clause := declaration.ImportClause
	specifier := packageSpecifierOf(declaration.ModuleSpecifier, declaration.Attributes)
	if clause == nil || clause.IsTypeOnly() || specifier == nil {
		return nil
	}
	importClause := clause.AsImportClause()
	var named []*api.Node
	if importClause.NamedBindings != nil && importClause.NamedBindings.Kind == api.KindNamedImports {
		named = importClause.NamedBindings.AsNamedImports().Elements.Nodes
	}
	var defaults, kept []*api.Node
	for _, element := range named {
		specifierOf := element.AsImportSpecifier()
		name := specifierOf.PropertyName
		if name == nil {
			name = specifierOf.Name()
		}
		if !specifierOf.IsTypeOnly && isDefault(name) {
			defaults = append(defaults, element)
		} else {
			kept = append(kept, element)
		}
	}
	var locals []*api.Node
	if importClause.Name() != nil {
		locals = append(locals, i.factory.NewIdentifier(importClause.Name().Text()))
	}
	for _, element := range defaults {
		locals = append(locals, i.factory.NewIdentifier(element.AsImportSpecifier().Name().Text()))
	}
	if len(locals) == 0 {
		return nil
	}
	bindings := importClause.NamedBindings
	if named != nil {
		bindings = nil
		if len(kept) > 0 {
			bindings = i.factory.NewNamedImports(i.factory.NewNodeList(kept))
		}
	}
	return i.bindDefault(statement, statement.Modifiers(), specifier, bindings, locals)
}

// rewriteExport returns the statements to replace a re-export with, or nil to
// keep it.
func (i *interop) rewriteExport(statement *api.Node) []*api.Node {
	declaration := statement.AsExportDeclaration()
	specifier := packageSpecifierOf(declaration.ModuleSpecifier, declaration.Attributes)
	if declaration.IsTypeOnly || specifier == nil || declaration.ExportClause == nil || declaration.ExportClause.Kind != api.KindNamedExports {
		return nil
	}
	var defaults, kept []*api.Node
	for _, element := range declaration.ExportClause.AsNamedExports().Elements.Nodes {
		exported := element.AsExportSpecifier()
		name := exported.PropertyName
		if name == nil {
			name = exported.Name()
		}
		if !exported.IsTypeOnly && isDefault(name) {
			defaults = append(defaults, element)
		} else {
			kept = append(kept, element)
		}
	}
	if len(defaults) == 0 {
		return nil
	}
	f := i.factory
	locals := make([]*api.Node, len(defaults))
	specifiers := make([]*api.Node, len(defaults))
	for index, element := range defaults {
		locals[index] = f.NewUniqueName("default")
		specifiers[index] = f.NewExportSpecifier(false, locals[index], element.AsExportSpecifier().Name())
	}
	exported := f.NewExportDeclaration(nil, false, f.NewNamedExports(f.NewNodeList(specifiers)), nil, nil)
	exported.Loc = statement.Loc
	result := append(i.bindDefault(statement, nil, specifier, nil, locals), exported)
	if len(kept) > 0 {
		rest := f.NewExportDeclaration(statement.Modifiers(), false, f.NewNamedExports(f.NewNodeList(kept)), specifier, nil)
		rest.Loc = statement.Loc
		result = append(result, rest)
	}
	return result
}
