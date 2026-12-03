package neoread

import "strconv"

// Change time is included because file editors can restore the old mtime after overwriting bytes.
func encodeOriginalStamp(dev, ino uint64, size, mtime, sec, nsec int64) string {
	var buf [112]byte
	stamp := buf[:0]
	for i, n := range [...]uint64{dev, ino, uint64(size), uint64(mtime), uint64(sec), uint64(nsec)} {
		if i != 0 {
			stamp = append(stamp, ':')
		}
		stamp = strconv.AppendUint(stamp, n, 16)
	}
	return string(stamp)
}
