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

	baseEnv := []string{
		"HOME=" + session.Home,
		"USER=" + session.Username,
		"LOGNAME=" + session.Username,
		"PATH=" + normalizeUnixPath(""),
		"TMPDIR=/tmp",
		"LANG=en_US.UTF-8",
		"GOVNC_DARWIN_HELPER=" + helperPath,
	}
	env := mergeUnixEnv(baseEnv, extraEnv)
	if !root {
		cmd := exec.Command(exePath)
		cmd.Dir = runtimeDir
		cmd.Env = env
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		return startUnixProcess(cmd)
	}

	pidPath := filepath.Join(runtimeDir, "server.pid")
	scriptPath := filepath.Join(runtimeDir, "launch.sh")
	var script strings.Builder
	script.WriteString("#!/bin/sh\n")
	script.WriteString("echo $$ > " + shellSingleQuote(pidPath) + "\n")
	for _, entry := range env {
		key, value, ok := strings.Cut(entry, "=")
		if !ok || key == "" {
			continue
		}
		script.WriteString("export " + key + "=" + shellSingleQuote(value) + "\n")
	}
	script.WriteString("exec " + shellSingleQuote(exePath) + "\n")
	if err := os.WriteFile(scriptPath, []byte(script.String()), 0o700); err != nil {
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
		_ = terminateUnixProcess(handle.pidValue, handle.done())
		if data, readErr := os.ReadFile(pidPath); readErr == nil {
			if pid, convErr := strconv.Atoi(strings.TrimSpace(string(data))); convErr == nil && pid > 0 {
				_ = syscall.Kill(pid, syscall.SIGTERM)
				go func() {
					select {
					case <-handle.done():
					case <-time.After(2 * time.Second):
					}
					_ = syscall.Kill(pid, syscall.SIGKILL)
					_ = syscall.Kill(-pid, syscall.SIGKILL)
				}()
			}
		}
		return nil
	}
	return handle, nil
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
