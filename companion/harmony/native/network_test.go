package main

import (
	"net/http"
	"testing"

	"tailscale.com/net/tshttpproxy"
)

func TestHarmonyNetwork(t *testing.T) {
	configureNetwork(`{"harmonyNetwork":{"host":"127.0.0.1","port":7890,"exclude":["example.org"]}}`)
	check := func(host, expected string) {
		t.Helper()
		req, err := http.NewRequest("GET", "https://"+host, nil)
		if err != nil {
			t.Fatal(err)
		}
		proxy, err := tshttpproxy.ProxyFromEnvironment(req)
		if err != nil || (expected == "" && proxy != nil) || (expected != "" && (proxy == nil || proxy.Host != expected)) {
			t.Fatalf("proxy for %s: %v, %v", host, proxy, err)
		}
	}
	check("controlplane.tailscale.com", "127.0.0.1:7890")
	for _, host := range []string{"example.org", "localhost", "192.168.1.2", "100.88.3.4"} {
		check(host, "")
	}
	configureNetwork(`{"harmonyNetwork":{}}`)
	check("controlplane.tailscale.com", "")
}
