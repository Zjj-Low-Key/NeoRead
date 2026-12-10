package mobile

import (
	"encoding/json"
	"net"
	"net/netip"
	"sync/atomic"

	"tailscale.com/net/netmon"
)

type link struct {
	Name string
	MTU  int
	IPs  []string
}

var links atomic.Value

func init() {
	netmon.RegisterInterfaceGetter(func() ([]netmon.Interface, error) {
		var network []link
		if current, ok := links.Load().([]link); ok {
			network = current
		}
		list := []netmon.Interface{{Interface: &net.Interface{Name: "lo", Flags: net.FlagUp | net.FlagLoopback}, AltAddrs: []net.Addr{}}}
		for _, item := range network {
			iface := netmon.Interface{Interface: &net.Interface{Name: item.Name, MTU: item.MTU, Flags: net.FlagUp | net.FlagRunning}, AltAddrs: []net.Addr{}}
			for _, ip := range item.IPs {
				if p, err := netip.ParsePrefix(ip); err == nil {
					iface.AltAddrs = append(iface.AltAddrs, &net.IPNet{IP: p.Addr().AsSlice(), Mask: net.CIDRMask(p.Bits(), p.Addr().BitLen())})
				}
			}
			list = append(list, iface)
		}
		return list, nil
	})
}

// Android 11+ restricts netlink interface enumeration from ordinary app UIDs.
// ConnectivityManager supplies this app's active interface; it does not alter routes.
func UpdateRoutes(defaultLink, snapshot string) {
	var value []link
	if json.Unmarshal([]byte(snapshot), &value) == nil {
		links.Store(value)
		netmon.UpdateLastKnownDefaultRouteInterface(defaultLink)
	}
}
