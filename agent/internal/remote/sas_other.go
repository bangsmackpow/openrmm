//go:build !windows

package remote

import "log/slog"

func AcquireSASListener(*slog.Logger) func() {
	return func() {}
}
