package mobile

import (
	"net"
	"testing"
	"time"
)

type recordedReadDeadline struct {
	net.Conn
	deadline time.Time
}

func (c *recordedReadDeadline) SetReadDeadline(deadline time.Time) error {
	c.deadline = deadline
	return nil
}

func (c *recordedReadDeadline) Read(p []byte) (int, error) {
	p[0] = 'x'
	return 1, nil
}

func TestStreamReadKeepsUpdaterTimeout(t *testing.T) {
	for _, tc := range []struct {
		millis int
		want   time.Duration
	}{{0, 0}, {15_000, 15 * time.Second}, {16 * 60_000, 16 * time.Minute}, {20 * 60_000, 17 * time.Minute}} {
		conn := &recordedReadDeadline{}
		stream := &Stream{conn: conn}
		before := time.Now()
		buf := make([]byte, 1)
		if n, err := stream.Read(buf, tc.millis); n != 1 || err != nil || buf[0] != 'x' {
			t.Fatalf("Read returned %d, %v, %q", n, err, buf)
		}
		if tc.want == 0 {
			if !conn.deadline.IsZero() {
				t.Fatalf("unexpected deadline: %v", conn.deadline)
			}
		} else if conn.deadline.Before(before.Add(tc.want)) || conn.deadline.After(time.Now().Add(tc.want)) {
			t.Fatalf("read timeout %d ms set a deadline %v in the future, expected %v", tc.millis, conn.deadline.Sub(before), tc.want)
		}
	}
	if duration(16*60_000) != 30*time.Second {
		t.Fatal("status/dial must retain their shorter timeout cap")
	}
}
