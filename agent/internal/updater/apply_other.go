//go:build !windows

package updater

import (
	"context"
	"errors"
)

func verifyStagedVersion(context.Context, string, string) error {
	return nil
}

func launchApplyHelper(context.Context, string, string, string) error {
	return errors.New("auto-update apply is only supported on Windows agents")
}

func launchStandaloneUpdateHelper(context.Context, string, string, string, int) error {
	return errors.New("one-shot agent update is only supported on Windows agents")
}

func RunApplyUpdate([]string) error {
	return errors.New("apply-update is only supported on Windows")
}
