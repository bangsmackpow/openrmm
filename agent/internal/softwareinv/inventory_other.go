//go:build !windows

package softwareinv

import (
	"context"

	"builtnetworks.com/rmm/agent/internal/protocol"
)

func scanInstalledSoftware() ([]protocol.SoftwareInventoryItem, error) {
	return nil, ErrUnsupported
}

func realUninstall(context.Context, protocol.SoftwareUninstallMessage, func(protocol.SoftwareUninstallStatusMessage)) uninstallOutcome {
	return uninstallOutcome{
		Status:  "failed",
		Stage:   "failed",
		Message: ErrUnsupported.Error(),
	}
}
