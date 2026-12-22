//go:build !darwin

package remote

import "context"

func platformEnsureServer(context.Context, *Manager, govncManifest, string) (string, bool, error) {
	return "", false, nil
}
