// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

package pnp

import (
	"strings"
)

// Error is a PnP API failure, shaped as Yarn's runtime throws them: PnpCode
// says what failed (`UNDECLARED_DEPENDENCY`, `EXPORTS_RESOLUTION_FAILED`, …),
// and Code is node's code for it, `MODULE_NOT_FOUND` for a lookup that found
// nothing. A failure of node's own algorithm has a Code and no PnpCode.
type Error struct {
	PnpCode string
	Code    string
	Message string
}

func (e *Error) Error() string {
	return e.Message
}

// notFound are the PnP codes whose failure carries node's `MODULE_NOT_FOUND`.
var notFound = map[string]bool{
	"BUILTIN_NODE_RESOLUTION_FAILED":   true,
	"MISSING_DEPENDENCY":               true,
	"MISSING_PEER_DEPENDENCY":          true,
	"QUALIFIED_PATH_RESOLUTION_FAILED": true,
	"UNDECLARED_DEPENDENCY":            true,
}

// pnpError makes a PnP API failure with code pnpCode and node's code for it.
func pnpError(pnpCode, message string) *Error {
	code := pnpCode
	if notFound[pnpCode] {
		code = "MODULE_NOT_FOUND"
	}
	return &Error{PnpCode: pnpCode, Code: code, Message: message}
}

// JoinDepsPath returns the flat spelling of a dependency path: its parts
// (package names, then the file) each encoded as JavaScript's encodeURI
// encodes them, joined with single spaces: the spelling fabr's build cache
// reads a dependency path in.
func JoinDepsPath(parts []string) string {
	encoded := make([]string, len(parts))
	for i, part := range parts {
		encoded[i] = encodeURI(part)
	}
	return strings.Join(encoded, " ")
}

// uriReserved are the characters encodeURI leaves as they are, besides ASCII
// letters and digits.
const uriReserved = ";,/?:@&=+$-_.!~*'()#"

// encodeURI encodes text as JavaScript's encodeURI does.
func encodeURI(text string) string {
	var out strings.Builder
	for i := 0; i < len(text); i++ {
		char := text[i]
		if (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || (char >= '0' && char <= '9') || strings.IndexByte(uriReserved, char) >= 0 {
			out.WriteByte(char)
		} else {
			out.WriteString("%" + strings.ToUpper(string("0123456789abcdef"[char>>4])) + strings.ToUpper(string("0123456789abcdef"[char&15])))
		}
	}
	return out.String()
}
