//go:build !windows && !linux && !darwin

package remote

import "errors"

func launchProcess(string, []string, string, bool, string) (*processHandle, error) {
	return nil, errors.New("remote desktop sessions are only supported on Windows, Linux, and macOS")
}
