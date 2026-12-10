// The only listening socket is registered in the embedded Tailnet. The Mac
// bridge remains on loopback and sees the original pinned HTTPS byte stream.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
	"time"

	"neoread.app/tailnet/internal/engine"
)

func main() {
	dir := flag.String("state", "", "directory for this node's identity")
	port := flag.Int("bridge-port", 0, "IPv4 loopback port for the NeoRead bridge")
	flag.Parse()
	if !filepath.IsAbs(*dir) || *port < 1 || *port > 65535 {
		os.Exit(2)
	}
	if err := run(*dir, *port); err != nil {
		fmt.Fprintln(os.Stderr, "NeoRead Tailnet helper could not run")
		os.Exit(1)
	}
}

func run(dir string, localPort int) error {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	n, err := engine.Start(dir, "neoread-mac")
	if err != nil {
		return err
	}
	defer n.Close()
	ln, err := n.Listen()
	if err != nil {
		return err
	}
	defer ln.Close()
	go func() {
		defer cancel() // A dead parent closes its stdin pipe.
		in := bufio.NewScanner(os.Stdin)
		for in.Scan() {
			if in.Text() == "login" {
				_ = n.Login()
			}
		}
	}()
	go func() {
		defer cancel()
		enc := json.NewEncoder(os.Stdout)
		for revision := 0; ctx.Err() == nil; {
			st := n.Wait(ctx, revision)
			if ctx.Err() != nil || enc.Encode(st) != nil || st.State == "Unavailable" {
				return
			}
			revision = st.Revision
		}
	}()
	go func() { <-ctx.Done(); _ = ln.Close() }()
	limit := make(chan struct{}, 96)
	for {
		outer, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		select {
		case limit <- struct{}{}:
			go func() {
				defer func() { <-limit }()
				defer outer.Close()
				inner, err := net.DialTimeout("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(localPort)), 3*time.Second)
				if err != nil {
					return
				}
				defer inner.Close()
				stop := context.AfterFunc(ctx, func() { _ = inner.Close(); _ = outer.Close() })
				defer stop()
				pipe(outer, inner)
			}()
		default:
			_ = outer.Close()
		}
	}
}

func pipe(a, b net.Conn) {
	var wg sync.WaitGroup
	copyTo := func(to, from net.Conn) {
		if _, err := io.Copy(to, from); err != nil {
			_ = to.Close()
			_ = from.Close()
			return
		}
		if half, ok := to.(interface{ CloseWrite() error }); ok {
			_ = half.CloseWrite()
		} else {
			_ = to.Close()
		}
	}
	wg.Go(func() { copyTo(a, b) })
	copyTo(b, a)
	wg.Wait()
}
