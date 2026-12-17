package netinfo

import (
	"net"
	"testing"
)

func TestUsableIPv4(t *testing.T) {
	cases := []struct {
		value string
		want  bool
	}{
		{"192.168.1.42", true},
		{"10.0.0.5", true},
		{"172.16.4.9", true},
		{"127.0.0.1", false},
		{"169.254.10.2", false},
		{"0.0.0.0", false},
		{"::1", false},
		{"not-an-ip", false},
	}
	for _, tc := range cases {
		if got := usableIPv4(net.ParseIP(tc.value)); got != tc.want {
			t.Errorf("usableIPv4(%q) = %v, want %v", tc.value, got, tc.want)
		}
	}
}
