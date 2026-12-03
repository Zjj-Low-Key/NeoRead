package neoread

import (
	"fmt"
	"os"
	"unsafe"

	"golang.org/x/sys/windows"
)

func originalHandleStamp(f *os.File, info os.FileInfo) string {
	// FILE_BASIC_INFO includes the NTFS change timestamp, which the Go file
	// info does not expose. Return no cache key on volumes without that field.
	var basic struct {
		Creation, Access, Write, Change int64
		Attributes, padding             uint32
	}
	var identity windows.ByHandleFileInformation
	fd := windows.Handle(f.Fd())
	if windows.GetFileInformationByHandleEx(fd, windows.FileBasicInfo, (*byte)(unsafe.Pointer(&basic)), uint32(unsafe.Sizeof(basic))) != nil || basic.Change == 0 ||
		windows.GetFileInformationByHandle(fd, &identity) != nil || identity.FileIndexHigh == 0 && identity.FileIndexLow == 0 {
		return ""
	}
	return fmt.Sprintf("windows:%d:%d:%d:%d:%d:%d", identity.VolumeSerialNumber, identity.FileIndexHigh, identity.FileIndexLow, info.Size(), basic.Write, basic.Change)
}
