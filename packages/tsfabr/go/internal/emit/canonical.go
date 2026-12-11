// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

package emit

import (
	"slices"
	"strings"
	"unicode/utf16"

	"github.com/microsoft/TypeScript/tsc/api"
)

// CanonicalizeUnions sorts every union's members by their text, and every type
// literal's named members by name, in code-unit order, in the emitted
// declaration file fileName, and returns the text. The compiler orders a union
// by type id, which depends on the order types were created in the program, so
// a full compile and a wave would otherwise print the same type differently.
// fileName is absolute.
//
// `interface` and class bodies are left as written. Unnamed members (call,
// construct and index signatures) keep their positions: overload resolution
// reads them in order. The text is spliced, never reprinted, so separators,
// indentation and each member's doc comment stay as the compiler wrote them;
// nested types are sorted innermost first.
func CanonicalizeUnions(fileName, text string) string {
	// A file with neither character holds no union or type literal.
	if !strings.ContainsAny(text, "|{") {
		return text
	}
	c := canonicalizer{source: api.ParseDeclarationFile(fileName, text), text: text}
	return c.splice(c.source.AsNode(), 0, len(text))
}

// canonicalizer sorts the unions and type literals of one parsed file.
type canonicalizer struct {
	source *api.SourceFile
	text   string
}

// start returns where node's own text begins, after its leading trivia.
func (c *canonicalizer) start(node *api.Node) int {
	return api.NodeStart(c.source, node)
}

// splice returns the canonical text of everything between from and to in node,
// with each child replaced by its own canonical text and every gap between
// them (punctuation, whitespace, comments) carried across untouched.
func (c *canonicalizer) splice(node *api.Node, from, to int) string {
	var out strings.Builder
	cursor := from
	node.ForEachChild(func(child *api.Node) bool {
		at := c.start(child)
		if at < cursor {
			return false
		}
		out.WriteString(c.text[cursor:at])
		out.WriteString(c.canonical(child, at))
		cursor = child.End()
		return false
	})
	out.WriteString(c.text[cursor:to])
	return out.String()
}

// rearrange returns node's text with its members' canonical texts (texts, each
// from at) placed in order, each into a member's original span, a member's span
// beginning at at.
func (c *canonicalizer) rearrange(node *api.Node, members []*api.Node, at func(*api.Node) int, texts []string, order []int) string {
	var out strings.Builder
	cursor := c.start(node)
	for index, member := range members {
		out.WriteString(c.text[cursor:at(member)])
		out.WriteString(texts[order[index]])
		cursor = member.End()
	}
	out.WriteString(c.text[cursor:node.End()])
	return out.String()
}

// canonical returns node's canonical text, from from.
func (c *canonicalizer) canonical(node *api.Node, from int) string {
	switch {
	case node.Kind == api.KindUnionType && len(node.AsUnionTypeNode().Types.Nodes) > 1:
		members := node.AsUnionTypeNode().Types.Nodes
		texts := make([]string, len(members))
		indices := make([]int, len(members))
		for index, member := range members {
			texts[index] = c.canonical(member, c.start(member))
			indices[index] = index
		}
		return c.rearrange(node, members, c.start, texts, byKey(texts, indices))
	case node.Kind == api.KindTypeLiteral && len(node.Members()) > 1:
		members := node.Members()
		names := make([]string, len(members))
		texts := make([]string, len(members))
		var named []int
		for index, member := range members {
			texts[index] = c.canonical(member, member.Pos())
			if name := member.Name(); name != nil {
				names[index] = c.text[c.start(name):name.End()]
				named = append(named, index)
			}
		}
		// Named members move only into each other's slots; an unnamed one keeps
		// its index.
		sorted := byKey(names, named)
		order := make([]int, len(members))
		for index := range members {
			order[index] = index
		}
		for index, slot := range named {
			order[slot] = sorted[index]
		}
		return c.rearrange(node, members, (*api.Node).Pos, texts, order)
	}
	return c.splice(node, from, node.End())
}

// byKey returns indices sorted by their keys in code-unit order, ties keeping
// their order.
func byKey(keys []string, indices []int) []int {
	units := make([][]uint16, len(keys))
	for _, index := range indices {
		units[index] = utf16.Encode([]rune(keys[index]))
	}
	sorted := slices.Clone(indices)
	slices.SortStableFunc(sorted, func(a, b int) int {
		return slices.Compare(units[a], units[b])
	})
	return sorted
}
