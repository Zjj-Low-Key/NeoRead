package neoread

import (
	"os"
	"syscall"
)

func originalFileStamp(info os.FileInfo) string {
	if info == nil || !info.Mode().IsRegular() {
		return ""
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return ""
	}
	return encodeOriginalStamp(uint64(st.Dev), st.Ino, info.Size(), info.ModTime().UnixNano(), int64(st.Ctim.Sec), int64(st.Ctim.Nsec))
}
