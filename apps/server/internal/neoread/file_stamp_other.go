//go:build !darwin && !linux

package neoread

import "os"

// No trusted change time: always hash actual bytes, never trust just mtime.
func originalFileStamp(os.FileInfo) string { return "" }
