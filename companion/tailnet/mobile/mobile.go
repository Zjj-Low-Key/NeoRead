// Package mobile provides the small gomobile ABI used by the Android app.
package mobile

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"time"

	"neoread.app/tailnet/internal/engine"
)

type Node struct{ inner *engine.Node }

func Open(stateDir string) (*Node, error) {
	n, err := engine.Start(stateDir, "neoread-android")
	if err != nil {
		return nil, err
	}
	return &Node{inner: n}, nil
}

func (n *Node) Status(revision, timeoutMillis int) string {
	ctx, cancel := context.WithTimeout(context.Background(), duration(timeoutMillis))
	defer cancel()
	raw, _ := json.Marshal(n.inner.Wait(ctx, revision))
	return string(raw)
}

func (n *Node) Login() error   { return n.inner.Login() }
func (n *Node) RefreshRoutes() { n.inner.NetworkChanged() }

func (n *Node) Dial(host string, timeoutMillis int) (*Stream, error) {
	ctx, cancel := context.WithTimeout(context.Background(), duration(timeoutMillis))
	defer cancel()
	c, err := n.inner.Dial(ctx, host)
	if err != nil {
		return nil, err
	}
	return &Stream{conn: c}, nil
}

type Stream struct{ conn net.Conn }

// -1 is EOF and -2 is a timeout. A timed-out read must be distinguished
// from EOF by Conscrypt. Any bytes read always take precedence over EOF.
func (s *Stream) Read(buf []byte, timeoutMillis int) (int, error) {
	var deadline time.Time
	if timeoutMillis > 0 {
		// The updater can wait for the Mac to finish verifying a release. Keep
		// the short cap for status/dial, but honor the HTTP read timeout.
		deadline = time.Now().Add(time.Duration(min(timeoutMillis, 17*60_000)) * time.Millisecond)
	}
	if err := s.conn.SetReadDeadline(deadline); err != nil {
		return 0, err
	}
	count, err := s.conn.Read(buf)
	if count > 0 {
		return count, nil
	}
	if errors.Is(err, io.EOF) {
		return -1, nil
	}
	if errors.Is(err, os.ErrDeadlineExceeded) {
		return -2, nil
	}
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() {
		return -2, nil
	}
	return count, err
}

func (s *Stream) Write(buf []byte) error {
	if err := s.conn.SetWriteDeadline(time.Now().Add(15 * time.Second)); err != nil {
		return err
	}
	n, err := s.conn.Write(buf)
	if err == nil && n != len(buf) {
		return io.ErrShortWrite
	}
	return err
}

func (s *Stream) Close() { _ = s.conn.Close() }

func duration(ms int) time.Duration { return time.Duration(min(max(ms, 0), 30_000)) * time.Millisecond }
