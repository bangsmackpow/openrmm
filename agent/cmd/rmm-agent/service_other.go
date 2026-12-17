//go:build !windows

package main

// runAsServiceIfNeeded is a no-op outside Windows; the agent runs in the
// foreground as a console process (systemd/launchd support comes with those
// platform agents).
func runAsServiceIfNeeded(string, string) (bool, error) {
	return false, nil
}
