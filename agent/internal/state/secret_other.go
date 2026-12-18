//go:build !windows

package state

func dpapiAvailable() bool { return false }

func protectDeviceSecret(string) (string, error) {
	return "", nil
}

func unprotectDeviceSecret(string) (string, error) {
	return "", nil
}
