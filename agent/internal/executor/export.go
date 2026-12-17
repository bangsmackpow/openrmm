package executor

import (
	"os"
	"os/exec"
)

// EngineInfo describes a resolved script/shell engine for other agent packages.
type EngineInfo struct {
	Kind    string
	Path    string
	Version string
}

// ResolveEngine exposes engine resolution (pwsh 7, Windows PowerShell 5.1,
// or bash) to the interactive terminal manager.
func ResolveEngine(requested string) (EngineInfo, error) {
	engine, err := resolveEngine(requested)
	if err != nil {
		return EngineInfo{}, err
	}
	return EngineInfo{Kind: engine.Kind, Path: engine.Path, Version: engine.Version}, nil
}

// ConfigureBackgroundCommand applies platform flags that keep child processes
// hidden and (on Unix) in their own process group.
func ConfigureBackgroundCommand(cmd *exec.Cmd) {
	configureCommand(cmd)
}

// KillProcessTree terminates a process and every child process it spawned.
func KillProcessTree(process *os.Process) error {
	return killProcessTree(process)
}
