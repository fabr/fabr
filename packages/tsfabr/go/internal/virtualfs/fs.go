// Copyright (c) 2026 Nathan Keynes. Licensed under the Apache License, Version 2.0.

// Package virtualfs reads a program's files through PnP virtual paths, as
// js-tools' tsc driver does.
package virtualfs

import (
	"sync"

	"pnp"

	"github.com/microsoft/TypeScript/tsc/api"
)

// FS is a file system that reads, probes and lists a virtual path at its
// physical one (pnp.ResolveVirtual), and whose Realpath keeps a virtual path
// virtual: the name a program holds a file by stays virtual, since it says
// which package entry the file belongs to. Writes are the inner file system's.
// It records, by the names it was asked by, each file read and each file
// probed and found absent (Reads). It is safe for concurrent use.
type FS struct {
	api.FS
	mutex sync.Mutex
	reads map[string]bool
}

// New returns fs read through virtual paths.
func New(fs api.FS) *FS {
	return &FS{FS: fs, reads: map[string]bool{}}
}

// record records a read of, or a failed probe for, path.
func (fs *FS) record(path string) {
	fs.mutex.Lock()
	defer fs.mutex.Unlock()
	fs.reads[path] = true
}

// Reads returns every file read, and every file probed and found absent:
// such a file appearing would change what the compile resolved.
func (fs *FS) Reads() []string {
	fs.mutex.Lock()
	defer fs.mutex.Unlock()
	reads := make([]string, 0, len(fs.reads))
	for path := range fs.reads {
		reads = append(reads, path)
	}
	return reads
}

func physicalFile(path api.RootedFilePath) api.RootedFilePath {
	physical := pnp.ResolveVirtual(path.AsString())
	if physical == path.AsString() {
		return path
	}
	return api.RootedFilePathFromAbsolute(physical)
}

func physicalDirectory(path api.RootedDirectoryPath) api.RootedDirectoryPath {
	physical := pnp.ResolveVirtual(path.AsString())
	if physical == path.AsString() {
		return path
	}
	return api.RootedDirectoryPathFromAbsolute(physical)
}

func physicalPath(path api.RootedPath) api.RootedPath {
	physical := pnp.ResolveVirtual(path.AsString())
	if physical == path.AsString() {
		return path
	}
	return api.RootedPathFromAbsolute(physical)
}

// FileExists reports whether the file path names exists.
func (fs *FS) FileExists(path api.RootedFilePath) bool {
	found := fs.FS.FileExists(physicalFile(path))
	if !found {
		fs.record(path.AsString())
	}
	return found
}

// ReadFile reads the file path names.
func (fs *FS) ReadFile(path api.RootedFilePath) (string, bool) {
	fs.record(path.AsString())
	return fs.FS.ReadFile(physicalFile(path))
}

// DirectoryExists reports whether the directory path names exists.
func (fs *FS) DirectoryExists(path api.RootedDirectoryPath) bool {
	return fs.FS.DirectoryExists(physicalDirectory(path))
}

// GetAccessibleEntries lists the directory path names.
func (fs *FS) GetAccessibleEntries(path api.RootedDirectoryPath) api.Entries {
	return fs.FS.GetAccessibleEntries(physicalDirectory(path))
}

// Stat describes what path names.
func (fs *FS) Stat(path api.RootedPath) api.FileInfo {
	return fs.FS.Stat(physicalPath(path))
}

// Realpath resolves path's links, the part after a virtual segment kept as
// written.
func (fs *FS) Realpath(path api.RootedPath) api.RootedPath {
	resolved, err := pnp.ThisHost.RealpathKeepingVirtual(path.AsString(), func(base string) (string, error) {
		return fs.FS.Realpath(api.RootedPathFromAbsolute(base)).AsString(), nil
	})
	if err != nil {
		return path
	}
	return api.RootedPathFromAbsolute(resolved)
}
