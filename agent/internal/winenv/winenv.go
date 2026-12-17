// Package winenv builds clean environments for Windows PowerShell 5.1 child
// processes. If the agent is launched from PowerShell 7 (for example during
// development), the inherited PSModulePath points at PowerShell 7 modules and
// breaks module autoloading in Windows PowerShell 5.1. The service launched by
// SCM is unaffected, but sanitising keeps manual runs consistent too.
package winenv

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

func ForWindowsPowerShell(base []string) []string {
	if runtime.GOOS != "windows" {
		return base
	}
	filtered := make([]string, 0, len(base)+1)
	for _, entry := range base {
		if strings.HasPrefix(strings.ToUpper(entry), "PSMODULEPATH=") {
			continue
		}
		filtered = append(filtered, entry)
	}

	systemRoot := os.Getenv("SystemRoot")
	if systemRoot == "" {
		systemRoot = `C:\Windows`
	}
	paths := []string{filepath.Join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "Modules")}
	for _, key := range []string{"ProgramFiles", "ProgramFiles(x86)"} {
		if baseDir := os.Getenv(key); baseDir != "" {
			paths = append(paths, filepath.Join(baseDir, "WindowsPowerShell", "Modules"))
		}
	}
	return append(filtered, "PSModulePath="+strings.Join(paths, ";"))
}
