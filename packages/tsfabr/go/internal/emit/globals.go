// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

package emit

import (
	"strings"
	"sync"

	"github.com/microsoft/TypeScript/tsc/api"
)

// importMetaModuleError is the checker's "'import.meta' is only allowed when
// '--module' is …" grammar error, dropped where the rewrite replaced the
// meta-property it is about.
const importMetaModuleError = 1343

// cjsPathGlobals are the CommonJS globals with an `import.meta` spelling to
// rewrite to under an ES-module emit.
var cjsPathGlobals = map[string]string{"__dirname": "dirname", "__filename": "filename"}

// cjsMetaMembers spells each `import.meta` member in CommonJS; a member absent
// here is left as written, with the checker's own diagnostic on it.
var cjsMetaMembers = map[string]func(f *api.NodeFactory) *api.Node{
	"dirname":  func(f *api.NodeFactory) *api.Node { return f.NewIdentifier("__dirname") },
	"filename": func(f *api.NodeFactory) *api.Node { return f.NewIdentifier("__filename") },
	"url": func(f *api.NodeFactory) *api.Node {
		requireURL := f.NewCallExpression(f.NewIdentifier("require"), nil, nil, f.NewNodeList([]*api.Node{f.NewStringLiteral("node:url", 0)}), api.NodeFlagsNone)
		toURL := f.NewCallExpression(
			f.NewPropertyAccessExpression(requireURL, nil, f.NewIdentifier("pathToFileURL"), api.NodeFlagsNone),
			nil, nil, f.NewNodeList([]*api.Node{f.NewIdentifier("__filename")}), api.NodeFlagsNone)
		return f.NewPropertyAccessExpression(toURL, nil, f.NewIdentifier("href"), api.NodeFlagsNone)
	},
	// Parenthesized: the access this replaces was a primary expression, and the
	// printer adds no parentheses a `!import.meta.main` operand needs.
	"main": func(f *api.NodeFactory) *api.Node {
		return f.NewParenthesizedExpression(f.NewStrictEqualityExpression(
			f.NewPropertyAccessExpression(f.NewIdentifier("require"), nil, f.NewIdentifier("main"), api.NodeFlagsNone),
			f.NewIdentifier("module")))
	},
}

// CrossFormatGlobals rewrites one module format's globals for an emit in the
// other, and finishes the compile's diagnostics to match. `tsc` emits these
// globals unchanged, and they throw `ReferenceError` at runtime.
//
// Under an ES-module emit, `__dirname`/`__filename` become
// `import.meta.dirname`/`.filename` (node 20.11 and later). Under a CommonJS
// emit, the `import.meta` members in cjsMetaMembers are rewritten, and
// FinishDiagnostics drops the checker's TS1343 at each `import.meta` the
// rewrite replaced. Anything else (`require`/`module`/`exports` under an
// ES-module emit, another `import.meta` member under CommonJS) is left as the
// compiler has it, diagnostics included.
//
// Only a reference to an ambient declaration (every declaration in a `.d.ts`)
// is rewritten, so a file's own `__dirname` binding is kept, and the direct
// operand of `typeof` is left alone. Scripts, declaration and JSON files, and
// sources that pinned their own format (`.cts`/`.cjs` under an ES-module
// emit, `.mts`/`.mjs` under CommonJS) are skipped.
type CrossFormatGlobals struct {
	mutex sync.Mutex
	// disposed holds, per file, where each meta-property this rewrite replaced
	// starts: the span the checker reports TS1343 at.
	disposed map[string]map[int]bool
}

// NewCrossFormatGlobals returns a rewrite that has replaced nothing.
func NewCrossFormatGlobals() *CrossFormatGlobals {
	return &CrossFormatGlobals{disposed: map[string]map[int]bool{}}
}

// Transform returns the transform for a compile under options, or nil where
// the project emits neither ES modules nor CommonJS (`node16`/`nodenext`/
// `preserve` take each file's format from the source). It runs before the
// compiler's own transforms, on the parse tree the checker answers for.
func (globals *CrossFormatGlobals) Transform(options *api.CompilerOptions) api.CustomTransform {
	var scan, pinned []string
	var transform func(api.EmitResolver, *api.SourceFile) *api.SourceFile
	switch {
	case EmitsESModules(options):
		scan, pinned, transform = []string{"__dirname", "__filename"}, []string{".cts", ".cjs"}, globals.toESModule
	case options.GetEmitModuleKind() == api.ModuleKindCommonJS:
		scan, pinned, transform = []string{"import.meta"}, []string{".mts", ".mjs"}, globals.toCommonJS
	default:
		return nil
	}
	return func(resolver api.EmitResolver, file *api.SourceFile) *api.SourceFile {
		name := file.FileName().AsString()
		if file.IsDeclarationFile || strings.HasSuffix(name, ".json") || hasAnySuffix(name, pinned) || !containsAny(file.Text(), scan) {
			return file
		}
		// A script has no module format to bridge.
		if file.ExternalModuleIndicator == nil {
			return file
		}
		return transform(resolver, file)
	}
}

// hasAnySuffix reports whether name ends with one of suffixes.
func hasAnySuffix(name string, suffixes []string) bool {
	for _, suffix := range suffixes {
		if strings.HasSuffix(name, suffix) {
			return true
		}
	}
	return false
}

// containsAny reports whether text contains one of tokens.
func containsAny(text string, tokens []string) bool {
	for _, token := range tokens {
		if strings.Contains(text, token) {
			return true
		}
	}
	return false
}

// ambientReference reports whether node, an identifier, is a value reference
// resolving to the ambient global — every declaration in a declaration file —
// rather than to a binding of the source's own, or to a property that shares
// the name.
func ambientReference(resolver api.EmitResolver, node *api.Node) bool {
	parent := node.Parent
	if parent == nil || parent.Kind == api.KindQualifiedName || parent.Kind == api.KindTypeQuery || !api.IsValueReference(node) {
		return false
	}
	declarations := resolver.GetReferencedValueDeclarations(node)
	if len(declarations) == 0 {
		return false
	}
	for _, declaration := range declarations {
		if !api.SourceFileOf(declaration).IsDeclarationFile {
			return false
		}
	}
	return true
}

// toESModule rewrites file's ambient `__dirname`/`__filename` references to
// their `import.meta` spellings.
func (globals *CrossFormatGlobals) toESModule(resolver api.EmitResolver, file *api.SourceFile) *api.SourceFile {
	context := resolver.EmitContext()
	f := context.Factory
	metaAccess := func(name string) *api.Node {
		return f.NewPropertyAccessExpression(f.NewMetaProperty(api.KindImportKeyword, f.NewIdentifier("meta")), nil, f.NewIdentifier(cjsPathGlobals[name]), api.NodeFlagsNone)
	}
	var visitor *api.NodeVisitor
	visit := func(node *api.Node) *api.Node {
		switch node.Kind {
		case api.KindTypeOfExpression:
			// The direct operand of `typeof` is kept: rewriting it would change
			// what the guard detects. A deeper expression is visited.
			operand := node.AsTypeOfExpression().Expression
			if operand.Kind == api.KindIdentifier {
				if _, ok := cjsPathGlobals[operand.Text()]; ok {
					return node
				}
			}
		case api.KindShorthandPropertyAssignment:
			// `{ __dirname }`: the replacement carries the property name the
			// shorthand implied.
			name := node.Name()
			if _, ok := cjsPathGlobals[name.Text()]; ok && ambientReference(resolver, name) {
				return f.NewPropertyAssignment(nil, f.NewIdentifier(name.Text()), nil, nil, metaAccess(name.Text()))
			}
			return node
		case api.KindIdentifier:
			if _, ok := cjsPathGlobals[node.Text()]; ok && ambientReference(resolver, node) {
				return metaAccess(node.Text())
			}
			return node
		}
		return visitor.VisitEachChild(node)
	}
	visitor = context.NewNodeVisitor(visit)
	return visitor.VisitSourceFile(file)
}

// toCommonJS rewrites file's `import.meta` members that have a CommonJS
// spelling, and records each meta-property it replaced.
func (globals *CrossFormatGlobals) toCommonJS(resolver api.EmitResolver, file *api.SourceFile) *api.SourceFile {
	context := resolver.EmitContext()
	f := context.Factory
	var replaced []int
	var visitor *api.NodeVisitor
	visit := func(node *api.Node) *api.Node {
		if node.Kind == api.KindPropertyAccessExpression {
			access := node.AsPropertyAccessExpression()
			meta := access.Expression
			if meta.Kind == api.KindMetaProperty && meta.AsMetaProperty().KeywordToken == api.KindImportKeyword && access.Name().Kind == api.KindIdentifier {
				if spelled, ok := cjsMetaMembers[access.Name().Text()]; ok {
					replaced = append(replaced, api.NodeStart(file, meta))
					return spelled(f)
				}
			}
		}
		return visitor.VisitEachChild(node)
	}
	visitor = context.NewNodeVisitor(visit)
	result := visitor.VisitSourceFile(file)
	if len(replaced) > 0 {
		globals.mutex.Lock()
		defer globals.mutex.Unlock()
		starts := globals.disposed[file.FileName().AsString()]
		if starts == nil {
			starts = map[int]bool{}
			globals.disposed[file.FileName().AsString()] = starts
		}
		for _, start := range replaced {
			starts[start] = true
		}
	}
	return result
}

// FinishDiagnostics returns diagnostics without the checker's TS1343s on the
// meta-properties the rewrite replaced.
func (globals *CrossFormatGlobals) FinishDiagnostics(diagnostics []*api.Diagnostic) []*api.Diagnostic {
	globals.mutex.Lock()
	defer globals.mutex.Unlock()
	if len(globals.disposed) == 0 {
		return diagnostics
	}
	kept := diagnostics[:0:0]
	for _, diagnostic := range diagnostics {
		if diagnostic.Code() == importMetaModuleError && diagnostic.File() != nil &&
			globals.disposed[diagnostic.File().FileName().AsString()][diagnostic.Pos()] {
			continue
		}
		kept = append(kept, diagnostic)
	}
	return kept
}

// EmitsESModules reports whether a compile under options emits ES modules:
// not CommonJS, `preserve`, or `node16`/`nodenext`, which decide each file's
// format.
func EmitsESModules(options *api.CompilerOptions) bool {
	module := options.GetEmitModuleKind()
	return module >= api.ModuleKindES2015 && module < api.ModuleKindNode16
}
