// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

package wave

import (
	"slices"
	"testing"
)

// A name holding a character beyond the BMP sorts before one holding a
// character from U+E000 to U+FFFF in code-unit order, and after it in UTF-8
// byte order.
func TestSortedKeysSortsInCodeUnitOrder(t *testing.T) {
	keys := sortedKeys(map[string]bool{"a\uE000": true, "a\U0001F600": true, "a": true})
	if want := []string{"a", "a\U0001F600", "a\uE000"}; !slices.Equal(keys, want) {
		t.Fatalf("sortedKeys = %q, want %q", keys, want)
	}
}
