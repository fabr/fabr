// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

package pnp

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"slices"
	"strconv"
)

// Value is a manifest's `exports` or `imports` entry: a target path (string),
// an ordered fallback list ([]Value), a condition or subpath map (*Map), or
// nil, which refuses the subpath and stops the search.
type Value any

// Map is a JSON object with its keys in the order the document wrote them.
type Map struct {
	// Keys are the object's keys in document order, each once.
	Keys []string
	// Values holds each key's value.
	Values map[string]Value
}

// Get returns the value of key, and whether the map has it.
func (m *Map) Get(key string) (Value, bool) {
	value, ok := m.Values[key]
	return value, ok
}

// jsOrder returns the keys as JavaScript enumerates an object's properties:
// array indices first, ascending, then the others in document order.
func (m *Map) jsOrder() []string {
	var indices, others []string
	for _, key := range m.Keys {
		if isArrayIndex(key) {
			indices = append(indices, key)
		} else {
			others = append(others, key)
		}
	}
	slices.SortFunc(indices, func(a, b string) int {
		x, _ := strconv.ParseUint(a, 10, 64)
		y, _ := strconv.ParseUint(b, 10, 64)
		switch {
		case x < y:
			return -1
		case x > y:
			return 1
		}
		return 0
	})
	return append(indices, others...)
}

// ParseValue reads a manifest's `exports` or `imports` field from its JSON
// text. A value of any other JSON type than a string, array, object or null
// (which node refuses as an invalid target) is read as nil. A key written
// twice keeps its first place and its last value, as JavaScript reads it.
func ParseValue(data []byte) (Value, error) {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	value, err := decodeValue(decoder)
	if err != nil {
		return nil, err
	}
	if _, err := decoder.Token(); err != io.EOF {
		return nil, fmt.Errorf("unexpected data after the JSON value")
	}
	return value, nil
}

// decodeValue reads the next JSON value from decoder as a Value.
func decodeValue(decoder *json.Decoder) (Value, error) {
	token, err := decoder.Token()
	if err != nil {
		return nil, err
	}
	switch token := token.(type) {
	case string:
		return token, nil
	case json.Delim:
		switch token {
		case '[':
			list := []Value{}
			for decoder.More() {
				entry, err := decodeValue(decoder)
				if err != nil {
					return nil, err
				}
				list = append(list, entry)
			}
			_, err := decoder.Token()
			return list, err
		case '{':
			object := &Map{Values: map[string]Value{}}
			for decoder.More() {
				keyToken, err := decoder.Token()
				if err != nil {
					return nil, err
				}
				key := keyToken.(string)
				entry, err := decodeValue(decoder)
				if err != nil {
					return nil, err
				}
				if _, seen := object.Values[key]; !seen {
					object.Keys = append(object.Keys, key)
				}
				object.Values[key] = entry
			}
			_, err := decoder.Token()
			return object, err
		}
	}
	return nil, nil
}
