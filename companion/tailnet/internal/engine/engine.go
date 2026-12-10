// Package engine owns a persistent userspace Tailscale node. No TUN device,
// system VPN, exit node, subnet routing, or local SOCKS listener is installed.
package engine

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/ipn"
	"tailscale.com/tsnet"
)

const Port = 18429

var tailnetIPv4 = netip.MustParsePrefix("100.64.0.0/10")
var serviceIP = netip.MustParseAddr("100.100.100.100")

func ValidPeer(ip netip.Addr) bool { return tailnetIPv4.Contains(ip) && ip != serviceIP }

type Status struct {
	State    string `json:"state"`
	Host     string `json:"host,omitempty"`
	LoginURL string `json:"login,omitempty"`
	Revision int    `json:"revision"`
}

type Node struct {
	server *tsnet.Server
	local  *local.Client
	ctx    context.Context
	cancel context.CancelFunc
	closed sync.Once

	mu      sync.Mutex
	status  Status
	changed chan struct{}
}

func Start(dir, hostname string) (*Node, error) {
	// tsnet can normally consume ambient CLI auth settings. Each companion
	// enrolls only via its own official interactive login instead.
	for _, key := range []string{"TS_AUTHKEY", "TS_AUTH_KEY", "TS_CLIENT_SECRET", "TS_CLIENT_ID", "TS_ID_TOKEN", "TS_AUDIENCE", "TSNET_FORCE_LOGIN"} {
		_ = os.Unsetenv(key)
	}
	return start(dir, hostname, ipn.DefaultControlURL, "")
}

func start(dir, hostname, controlURL, authKey string) (*Node, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	server := &tsnet.Server{Dir: dir, Hostname: hostname, ControlURL: controlURL, AuthKey: authKey,
		UserLogf: func(string, ...any) { /* Do not log browser authorization URLs. */ }}
	if err := server.Start(); err != nil {
		_ = server.Close()
		return nil, err
	}
	client, err := server.LocalClient()
	if err != nil {
		_ = server.Close()
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	n := &Node{server: server, local: client, ctx: ctx, cancel: cancel,
		status: Status{State: "Starting", Revision: 1}, changed: make(chan struct{})}
	go n.observe()
	return n, nil
}

func officialLogin(raw string) string {
	u, err := url.Parse(raw)
	if err == nil && len(raw) <= 2048 && u.Scheme == "https" && u.Host == "login.tailscale.com" &&
		u.User == nil && strings.HasPrefix(u.Path, "/a/") && len(u.Path) > 3 {
		return raw
	}
	return ""
}

func (n *Node) observe() {
	defer n.publish(Status{State: "Unavailable"})
	watch, err := n.local.WatchIPNBus(n.ctx, ipn.NotifyInitialState)
	if err != nil {
		return
	}
	defer watch.Close()
	for {
		update, err := watch.Next()
		if err != nil {
			return
		}
		if update.State == nil && update.BrowseToURL == nil && update.SelfChange == nil {
			continue
		}
		ctx, cancel := context.WithTimeout(n.ctx, 3*time.Second)
		st, err := n.local.StatusWithoutPeers(ctx)
		cancel()
		if err != nil {
			continue
		}
		next := Status{State: st.BackendState}
		switch next.State {
		case "Running":
			for _, ip := range st.TailscaleIPs {
				if ValidPeer(ip) {
					next.Host = ip.String()
					break
				}
			}
			if next.Host == "" {
				next.State = "Starting"
			}
		case "NeedsLogin":
			next.LoginURL = officialLogin(st.AuthURL)
			if next.LoginURL == "" && update.BrowseToURL != nil {
				next.LoginURL = officialLogin(*update.BrowseToURL)
			}
		}
		n.publish(next)
	}
}

func (n *Node) publish(next Status) {
	n.mu.Lock()
	defer n.mu.Unlock()
	next.Revision = n.status.Revision
	if next != n.status {
		next.Revision++
		n.status = next
		close(n.changed)
		n.changed = make(chan struct{})
	}
}

// Wait returns immediately for a new revision, otherwise when the state changes
// or the caller's deadline is reached. Zero always returns the current state.
func (n *Node) Wait(ctx context.Context, revision int) Status {
	for {
		n.mu.Lock()
		st, next := n.status, n.changed
		n.mu.Unlock()
		if st.Revision != revision || ctx.Err() != nil || n.ctx.Err() != nil {
			return st
		}
		select {
		case <-ctx.Done():
		case <-n.ctx.Done():
		case <-next:
		}
	}
}

func (n *Node) Login() error {
	st := n.Wait(n.ctx, 0)
	if st.State != "NeedsLogin" || st.LoginURL != "" {
		return nil
	}
	ctx, cancel := context.WithTimeout(n.ctx, 5*time.Second)
	defer cancel()
	return n.local.StartLoginInteractive(ctx)
}

func (n *Node) Listen() (net.Listener, error) { return n.server.Listen("tcp4", ":18429") }

func (n *Node) Dial(ctx context.Context, address string) (net.Conn, error) {
	ip, err := netip.ParseAddr(address)
	if err != nil || !ValidPeer(ip) {
		return nil, errors.New("invalid NeoRead Tailnet destination")
	}
	for revision := 0; ; {
		st := n.Wait(ctx, revision)
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if n.ctx.Err() != nil || st.State == "Unavailable" || st.State == "NeedsMachineAuth" || (st.State == "NeedsLogin" && st.LoginURL != "") {
			return nil, errors.New("NeoRead Tailnet node not ready")
		}
		if st.State == "Running" {
			break
		}
		revision = st.Revision
	}
	// Use the userspace dialer directly. Server.Dial can otherwise fall
	// back to the host's network stack when a destination isn't a peer.
	d := n.server.Sys().Dialer.Get()
	if !d.UseNetstackForIP(ip) {
		return nil, errors.New("NeoRead Mac not present in this Tailnet")
	}
	return d.NetstackDialTCP(ctx, netip.AddrPortFrom(ip, Port))
}

func (n *Node) NetworkChanged() {
	if monitor, ok := n.server.Sys().NetMon.GetOK(); ok {
		monitor.InjectEvent()
	}
}

func (n *Node) Close() {
	n.closed.Do(func() { n.cancel(); _ = n.server.Close() })
}
