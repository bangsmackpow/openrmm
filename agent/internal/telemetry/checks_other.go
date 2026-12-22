//go:build !windows

package telemetry

import "context"

func probeService(name, _ string) checkObservation {
	return failedCheck("Service check %q is only supported on Windows agents.", name)
}

func probeProcess(target string) checkObservation {
	return failedCheck("Process check %q is only supported on Windows agents.", target)
}

func probeScheduledTask(_ context.Context, target, _ string) checkObservation {
	return failedCheck("Scheduled task check %q is only supported on Windows agents.", target)
}

func probeDefender(_ context.Context, target, _ string) checkObservation {
	return failedCheck("Defender check %q is only supported on Windows agents.", target)
}
