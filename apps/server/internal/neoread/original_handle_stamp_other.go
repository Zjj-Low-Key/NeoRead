//go:build !windows

package neoread

import "os"

func originalHandleStamp(_ *os.File, info os.FileInfo) string {
	return originalFileStamp(info)
}
