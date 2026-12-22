//go:build windows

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
		Error:           "read-only platform scan is not used on Windows",
		Updates:         []protocol.PatchUpdate{},
		RecentInstalled: []protocol.PatchInstalled{},
	}
}
