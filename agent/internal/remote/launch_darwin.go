//go:build darwin

package remote

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type darwinConsoleSession struct {
	UID      int
	GID      int
	Groups   []uint32
	Username string
	Home     string
}

func launchProcess(exePath string, extraEnv []string, _ string, _ bool, runtimeDir string) (*processHandle, error) {
	session, err := resolveDarwinConsoleSession()
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(runtimeDir) == "" {
		return nil, errors.New("missing remote session runtime directory")
	}
	helperPath := filepath.Join(filepath.Dir(exePath), "govnc-helper")
	if info, statErr := os.Stat(helperPath); statErr != nil || info.IsDir() {
		return nil, fmt.Errorf("OpenRMM Remote helper is missing from the app bundle (%s); reinstall OpenRMMRemote.app", helperPath)
	}
	appBundle, err := darwinAppBundleFor(exePath)
	if err != nil {
		return nil, err
	}
	root := os.Geteuid() == 0
	if root {
		if err := os.Chown(runtimeDir, session.UID, session.GID); err != nil {
			return nil, fmt.Errorf("prepare remote runtime directory for %s: %w", session.Username, err)
		}
	} else if os.Geteuid() != session.UID {
		return nil, fmt.Errorf("the agent is not running as root and cannot launch remote desktop as console user %s", session.Username)
	}
	if err := os.Chmod(runtimeDir, 0o700); err != nil {
		return nil, fmt.Errorf("secure remote runtime directory: %w", err)
	}

	pidPath := filepath.Join(runtimeDir, "server.pid")
	envPath := filepath.Join(runtimeDir, "session.env")
	baseEnv := []string{
		"HOME=" + session.Home,
		"USER=" + session.Username,
		"LOGNAME=" + session.Username,
		"PATH=" + normalizeUnixPath(""),
		"TMPDIR=/tmp",
		"LANG=en_US.UTF-8",
		"GOVNC_DARWIN_HELPER=" + helperPath,
		"GOVNC_PID_FILE=" + pidPath,
	}
	env := mergeUnixEnv(baseEnv, extraEnv)
	if err := writeDarwinSessionEnv(envPath, env); err != nil {
		return nil, fmt.Errorf("write macOS remote session env: %w", err)
	}
	if root {
		if err := os.Chown(envPath, session.UID, session.GID); err != nil {
			return nil, fmt.Errorf("chown macOS remote session env: %w", err)
		}
	}
	if err := os.Chmod(envPath, 0o600); err != nil {
		return nil, fmt.Errorf("secure macOS remote session env: %w", err)
	}

	// Launch the app bundle through LaunchServices rather than exec'ing the
	// nested server binary directly. macOS TCC then assigns Screen Recording
	// and Accessibility responsibility to OpenRMMRemote.app instead of
	// inheriting the root OpenRMM agent LaunchDaemon's identity.
	openPath := "/usr/bin/open"
	if _, statErr := os.Stat(openPath); statErr != nil {
		openPath = "open"
	}
	if !root {
		cmd := exec.Command(openPath, "-W", "-n", "-a", appBundle, "--args", "--session-env", envPath)
		cmd.Dir = runtimeDir
		cmd.Env = env
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		handle, err := startUnixProcess(cmd)
		if err != nil {
			return nil, fmt.Errorf("launch OpenRMM Remote app bundle: %w", err)
		}
		handle.killFn = func() error {
			terminateDarwinServer(handle, pidPath)
			return nil
		}
		return handle, nil
	}

	scriptPath := filepath.Join(runtimeDir, "launch.sh")
	script := "#!/bin/sh\n" +
		"exec " + shellSingleQuote(openPath) +
		" -W -n -a " + shellSingleQuote(appBundle) +
		" --args --session-env " + shellSingleQuote(envPath) + "\n"
	if err := os.WriteFile(scriptPath, []byte(script), 0o700); err != nil {
		return nil, fmt.Errorf("write macOS remote launcher: %w", err)
	}
	if err := os.Chown(scriptPath, session.UID, session.GID); err != nil {
		return nil, fmt.Errorf("chown macOS remote launcher: %w", err)
	}

	launchctlPath := "/bin/launchctl"
	if _, statErr := os.Stat(launchctlPath); statErr != nil {
		launchctlPath = "launchctl"
	}
	suPath := "/usr/bin/su"
	if _, statErr := os.Stat(suPath); statErr != nil {
		suPath = "su"
	}
	command := "exec /bin/sh " + shellSingleQuote(scriptPath)
	cmd := exec.Command(launchctlPath, "asuser", strconv.Itoa(session.UID), suPath, session.Username, "-c", command)
	cmd.Env = []string{"PATH=/usr/bin:/bin:/usr/sbin:/sbin"}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	handle, err := startUnixProcess(cmd)
	if err != nil {
		return nil, fmt.Errorf("launch OpenRMM Remote in the macOS console session: %w", err)
	}
	handle.killFn = func() error {
		terminateDarwinServer(handle, pidPath)
		return nil
	}
	return handle, nil
}

func darwinAppBundleFor(exePath string) (string, error) {
	for current := filepath.Dir(filepath.Clean(exePath)); ; {
		if strings.HasSuffix(current, ".app") {
			if info, err := os.Stat(current); err == nil && info.IsDir() {
				return current, nil
			}
			break
		}
		parent := filepath.Dir(current)
		if parent == current {
			break
		}
		current = parent
	}
	return "", fmt.Errorf("OpenRMMRemote.app bundle could not be resolved from %s", exePath)
}

func writeDarwinSessionEnv(path string, env []string) error {
	var content strings.Builder
	for _, entry := range env {
		key, value, ok := strings.Cut(entry, "=")
		if !ok || key == "" || strings.ContainsAny(key, " \t\r\n") || strings.ContainsAny(value, "\r\n\x00") {
			return fmt.Errorf("invalid session env entry for %q", key)
		}
		content.WriteString(key)
		content.WriteByte('=')
		content.WriteString(value)
		content.WriteByte('\n')
	}
	return os.WriteFile(path, []byte(content.String()), 0o600)
}

func terminateDarwinServer(handle *processHandle, pidPath string) {
	_ = terminateUnixProcess(handle.pidValue, handle.done())
	data, err := os.ReadFile(pidPath)
	if err != nil {
		return
	}
	pid, convErr := strconv.Atoi(strings.TrimSpace(string(data)))
	if convErr != nil || pid <= 0 {
		return
	}
	_ = syscall.Kill(pid, syscall.SIGTERM)
	go func() {
		select {
		case <-handle.done():
		case <-time.After(2 * time.Second):
		}
		_ = syscall.Kill(pid, syscall.SIGKILL)
	}()
}

func resolveDarwinConsoleSession() (darwinConsoleSession, error) {
	info, err := os.Stat("/dev/console")
	if err != nil {
		return darwinConsoleSession{}, fmt.Errorf("inspect macOS console user: %w", err)
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	uid := 0
	if ok {
		uid = int(stat.Uid)
	}
	if uid <= 0 {
		if cmdOut, cmdErr := exec.Command("/usr/bin/stat", "-f", "%u", "/dev/console").Output(); cmdErr == nil {
			uid, _ = strconv.Atoi(strings.TrimSpace(string(cmdOut)))
		}
	}
	if uid <= 0 {
		return darwinConsoleSession{}, errors.New("no logged-in macOS console user was found; sign in to the desktop and retry remote desktop")
	}
	username, gid, home, lookupErr := lookupDarwinUser(uid)
	if lookupErr != nil {
		return darwinConsoleSession{}, lookupErr
	}
	groups := lookupDarwinGroups(uid, gid)
	return darwinConsoleSession{
		UID:      uid,
		GID:      gid,
		Groups:   groups,
		Username: username,
		Home:     home,
	}, nil
}

func lookupDarwinUser(uid int) (username string, gid int, home string, err error) {
	if u, lookupErr := user.LookupId(strconv.Itoa(uid)); lookupErr == nil {
		gid, _ = strconv.Atoi(u.Gid)
		return u.Username, gid, u.HomeDir, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	out, idErr := exec.CommandContext(ctx, "/usr/bin/id", "-nu", strconv.Itoa(uid)).Output()
	if idErr != nil {
		return "", 0, "", fmt.Errorf("resolve macOS console user for uid %d: %w", uid, idErr)
	}
	username = strings.TrimSpace(string(out))
	if username == "" {
		return "", 0, "", fmt.Errorf("macOS console user for uid %d has no username", uid)
	}
	if gidOut, gidErr := exec.CommandContext(ctx, "/usr/bin/id", "-g", strconv.Itoa(uid)).Output(); gidErr == nil {
		gid, _ = strconv.Atoi(strings.TrimSpace(string(gidOut)))
	}
	if gid <= 0 {
		gid = uid
	}
	home = "/Users/" + username
	if dsclOut, dsclErr := exec.CommandContext(ctx, "/usr/bin/dscl", ".", "-read", "/Users/"+username, "NFSHomeDirectory").Output(); dsclErr == nil {
		for _, line := range strings.Split(string(dsclOut), "\n") {
			key, value, ok := strings.Cut(strings.TrimSpace(line), ":")
			if ok && strings.EqualFold(strings.TrimSpace(key), "NFSHomeDirectory") {
				if trimmed := strings.TrimSpace(value); trimmed != "" {
					home = trimmed
				}
			}
		}
	}
	return username, gid, home, nil
}

func lookupDarwinGroups(uid, gid int) []uint32 {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	groups := []uint32{uint32(gid)}
	if out, err := exec.CommandContext(ctx, "/usr/bin/id", "-G", strconv.Itoa(uid)).Output(); err == nil {
		groups = append(groups, parseIDList(string(out))...)
	}
	return uniqueUint32(groups)
}
