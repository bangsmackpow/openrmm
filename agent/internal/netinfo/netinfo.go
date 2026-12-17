// Package netinfo reports the endpoint's primary LAN IPv4 address for display
// in the console. It prefers the source address of the default route and falls
// back to the first active non-loopback interface address.
package netinfo

import "net"

// PrimaryLANIPv4 returns the preferred local IPv4 address, or "" when none can
// be determined.
func PrimaryLANIPv4() string {
	// A UDP connect performs a route lookup without sending packets and tells
	// us which local address would be used to reach the outside world.
	if conn, err := net.Dial("udp4", "1.1.1.1:53"); err == nil {
		defer conn.Close()
		if addr, ok := conn.LocalAddr().(*net.UDPAddr); ok && usableIPv4(addr.IP) {
			return addr.IP.To4().String()
		}
	}

	interfaces, err := net.Interfaces()
	if err != nil {
		return ""
	}
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			var ip net.IP
			switch value := addr.(type) {
			case *net.IPNet:
				ip = value.IP
			case *net.IPAddr:
				ip = value.IP
			}
			if usableIPv4(ip) {
				return ip.To4().String()
			}
		}
	}
	return ""
}

func usableIPv4(ip net.IP) bool {
	if ip == nil {
		return false
	}
	v4 := ip.To4()
	if v4 == nil {
		return false
	}
	if v4.IsLoopback() || v4.IsUnspecified() || v4.IsLinkLocalUnicast() || v4.IsMulticast() {
		return false
	}
	return true
}
