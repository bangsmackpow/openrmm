//go:build !windows

package software

import (
	"context"
	"errors"
)

func ensureInstallerPrivileges() error {
	return errors.New("software installation is only supported on Windows agents")
}

func detectInstalledMSI(string) (string, bool, error) {
	return "", false, errors.New("MSI detection is only supported on Windows")
}

func detectInstalledContaining(string) (string, bool, error) {
	return "", false, errors.New("software detection is only supported on Windows")
}

func verifyAuthenticode(string, string) error {
	return errors.New("Authenticode verification is only supported on Windows")
}

func installMSI(context.Context, string, string) (bool, error) {
	return false, errors.New("MSI installation is only supported on Windows")
}

func installEXE(context.Context, string, string) (bool, error) {
	return false, errors.New("EXE installation is only supported on Windows")
}
