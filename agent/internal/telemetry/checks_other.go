//go:build !windows

package telemetry

func probeService(name, _ string) checkObservation {
	return failedCheck("Service check %q is only supported on Windows agents.", name)
}

func probeProcess(target string) checkObservation {
	return failedCheck("Process check %q is only supported on Windows agents.", target)
}
