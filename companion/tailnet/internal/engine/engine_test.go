package engine

import (
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"log"
	"net"
	"net/http/httptest"
	"net/netip"
	"testing"
	"time"

	"tailscale.com/derp/derpserver"
	"tailscale.com/tailcfg"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/key"
	"tailscale.com/types/logger"
)

func TestDestinationAndLoginBoundaries(t *testing.T) {
	for _, ip := range []string{"100.64.0.1", "100.127.255.254"} {
		if !ValidPeer(netip.MustParseAddr(ip)) {
			t.Errorf("rejected %s", ip)
		}
	}
	for _, ip := range []string{"127.0.0.1", "100.63.255.255", "100.128.0.1", "100.100.100.100", "::ffff:100.64.0.1"} {
		if ValidPeer(netip.MustParseAddr(ip)) {
			t.Errorf("accepted %s", ip)
		}
	}
	good := "https://login.tailscale.com/a/0123456789"
	if officialLogin(good) != good {
		t.Error("official authorization URL was rejected")
	}
	for _, raw := range []string{"http://login.tailscale.com/a/x", "https://login.tailscale.com.evil.test/a/x", "https://some@evil.test/a/x", "https://login.tailscale.com:8443/a/x", "https://login.tailscale.com/other"} {
		if officialLogin(raw) != "" {
			t.Errorf("accepted invalid authorization URL: %s", raw)
		}
	}
}

func TestEmbeddedNodesReconnectWithPersistentIdentity(t *testing.T) {
	// The official protocol and DERP run locally; no real tailnet is enrolled.
	derp := derpserver.New(key.NewNode(), logger.Discard)
	t.Cleanup(func() { _ = derp.Close() })
	relay := httptest.NewTLSServer(derpserver.Handler(derp))
	t.Cleanup(relay.Close)
	control := &testcontrol.Server{
		DERPMap: &tailcfg.DERPMap{Regions: map[tailcfg.DERPRegionID]*tailcfg.DERPRegion{
			1: {RegionID: 1, RegionCode: "test", Nodes: []*tailcfg.DERPNode{{
				Name: "test", RegionID: 1, HostName: "127.0.0.1", IPv4: "127.0.0.1", IPv6: "none", STUNPort: -1,
				DERPPort: relay.Listener.Addr().(*net.TCPAddr).Port, CertName: fmt.Sprintf("sha256-raw:%x", sha256.Sum256(relay.Certificate().Raw)),
			}}},
		}},
		DNSConfig:      &tailcfg.DNSConfig{Proxied: true},
		MagicDNSDomain: "test.ts.net",
	}
	control.HTTPTestServer = httptest.NewUnstartedServer(control)
	control.HTTPTestServer.Config.ErrorLog = log.New(io.Discard, "", 0)
	control.HTTPTestServer.Start()
	t.Cleanup(control.HTTPTestServer.Close)
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	defer cancel()
	startNode := func(name, dir string) (*Node, string) {
		t.Helper()
		n, err := start(dir, name, control.HTTPTestServer.URL, "")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(n.Close)
		for revision := 0; ctx.Err() == nil; {
			st := n.Wait(ctx, revision)
			if st.State == "Running" {
				return n, st.Host
			}
			revision = st.Revision
		}
		t.Fatalf("%s never joined: %s", name, n.Wait(context.Background(), 0).State)
		return nil, ""
	}
	macDir, androidDir := t.TempDir(), t.TempDir()
	var oldMacIP, oldPhoneIP string
	for i := range 2 {
		mac, macIP := startNode("test-neoread-mac", macDir)
		if i == 1 && macIP != oldMacIP {
			t.Fatalf("Mac address changed: %s to %s", oldMacIP, macIP)
		}
		oldMacIP = macIP
		ln, err := mac.Listen()
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = ln.Close() })
		phone, phoneIP := startNode("test-neoread-android", androidDir)
		if i == 1 && phoneIP != oldPhoneIP {
			t.Fatalf("phone address changed: %s to %s", oldPhoneIP, phoneIP)
		}
		oldPhoneIP = phoneIP
		if accidental, err := net.DialTimeout("tcp", "127.0.0.1:18429", 250*time.Millisecond); err == nil {
			accidental.Close()
			t.Fatal("unexpected host listener; the test port must be free")
		}
		if conn, err := phone.Dial(ctx, "100.127.255.254"); err == nil {
			conn.Close()
			t.Fatal("attempt succeeded for address not present in the test tailnet")
		}
		go func() {
			c, err := ln.Accept()
			if err == nil {
				defer c.Close()
				_, _ = io.WriteString(c, "synthetic reading stream")
			}
		}()
		c, err := phone.Dial(ctx, macIP)
		if err != nil {
			t.Fatal(err)
		}
		_ = c.SetDeadline(time.Now().Add(5 * time.Second))
		payload, err := io.ReadAll(c)
		_ = c.Close()
		if err != nil || string(payload) != "synthetic reading stream" {
			t.Fatalf("bad stream: %q, %v", payload, err)
		}
		phone.Close()
		_ = ln.Close()
		mac.Close()
	}
}
