//go:build !windows && !linux && !darwin

package updater

import (
	"errors"
	"time"
)

func unixServiceName() string { return "openrmm-agent" }

func serviceInstalled(string) error {
	return errors.New("service restart is only supported on Linux and macOS agents")
}

func stopServiceAndWait(string, time.Duration) error {
	return errors.New("service restart is only supported on Linux and macOS agents")
}

func startAndWaitService(string, time.Duration) error {
	return errors.New("service restart is only supported on Linux and macOS agents")
}
