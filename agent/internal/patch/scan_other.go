//go:build !windows && !linux && !darwin

package patch

import (
	"context"

	"builtnetworks.com/rmm/agent/internal/protocol"
)

func readOnlyPlatformScan(_ context.Context, scannedAt, source string) protocol.PatchScanUpload {
	return protocol.PatchScanUpload{
		ScannedAt:       scannedAt,
		Source:          source,
		OK:              false,
		Error:           "read-only OS patch monitoring is only supported on Linux and macOS",
		Updates:         []protocol.PatchUpdate{},
		RecentInstalled: []protocol.PatchInstalled{},
	}
}
