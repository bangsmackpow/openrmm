//go:build !windows && !linux && !darwin

package state

func defaultStateDir() string { return "" }
