// Built into tsnet-ohos/go/capi. No process environment or OS proxy changes.
package main

import (
	"encoding/json"
	"net"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"

	"github.com/lifecoder1988/tsnet-ohos/go/ohoscompat"
	"golang.org/x/net/http/httpproxy"
	"tailscale.com/net/tshttpproxy"
)

type networkSettings struct {
	DNS     []string `json:"dns"`
	Host    string   `json:"host"`
	Port    int      `json:"port"`
	Exclude []string `json:"exclude"`
}

var systemProxy atomic.Pointer[httpproxy.Config]

func init() {
	// Must be registered before the first control-plane request caches the proxy.
	_ = tshttpproxy.SetProxyFunc(func(u *url.URL) (*url.URL, error) {
		cfg := systemProxy.Load()
		if cfg == nil {
			return nil, nil
		}
		return cfg.ProxyFunc()(u)
	})
}

func configureNetwork(raw string) {
	var config struct {
		Network networkSettings `json:"harmonyNetwork"`
	}
	if json.Unmarshal([]byte(raw), &config) != nil {
		return
	}
	n := config.Network
	var dns []string
	for _, addr := range n.DNS {
		if ip := net.ParseIP(addr); ip != nil && !ip.IsUnspecified() {
			dns = append(dns, ip.String())
		}
	}
	ohoscompat.SetDNSServers(dns)
	var proxy *httpproxy.Config
	if n.Host != "" && n.Port > 0 && n.Port <= 65535 && !strings.ContainsAny(n.Host, "@/?# ") {
		endpoint := "http://" + net.JoinHostPort(strings.Trim(n.Host, "[]"), strconv.Itoa(n.Port))
		proxy = &httpproxy.Config{HTTPProxy: endpoint, HTTPSProxy: endpoint,
			NoProxy: strings.Join(n.Exclude, ",") + ",localhost,127.0.0.0/8,::1,100.64.0.0/10,10.0.0.0/8,192.168.0.0/16,172.16.0.0/12"}
	}
	systemProxy.Store(proxy)
	tshttpproxy.InvalidateCache()
}
