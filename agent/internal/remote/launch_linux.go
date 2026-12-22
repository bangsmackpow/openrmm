//go:build linux

package remote

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var errLinuxWayland = errors.New("Wayland session detected. GoVNC remote desktop currently supports X11/Xorg sessions only; sign in with an X11 session and retry")

type linuxX11Session struct {
	UID         int
	GID         int
	Groups      []uint32
	Username    string
	Home        string
	Display     string
	XAuthority  string
	RuntimeDir  string
	DBusAddress string
	PathEnv     string
}

type linuxLoginctlSession struct {
	ID       string
	UID      int
	Username string
	Type     string
	Display  string
	State    string
	Active   bool
	Remote   bool
	Class    string
	Leader   int
}

func launchProcess(exePath string, extraEnv []string, _ string, _ bool, runtimeDir string) (*processHandle, error) {
	session, err := resolveLinuxX11Session()
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(runtimeDir) == "" {
		return nil, errors.New("missing remote session runtime directory")
	}
	root := os.Geteuid() == 0
	if root {
		if err := os.Chown(runtimeDir, session.UID, session.GID); err != nil {
			return nil, fmt.Errorf("prepare remote runtime directory for %s: %w", session.Username, err)
		}
	} else if os.Geteuid() != session.UID {
		return nil, fmt.Errorf("the agent is not running as root and cannot launch remote desktop as desktop user %s", session.Username)
	}
	if err := os.Chmod(runtimeDir, 0o700); err != nil {
		return nil, fmt.Errorf("secure remote runtime directory: %w", err)
	}
	cmd := exec.Command(exePath)
	cmd.Dir = runtimeDir
	cmd.Env = mergeUnixEnv(linuxBaseEnv(session), extraEnv)
	attr := &syscall.SysProcAttr{Setpgid: true}
	if root {
		gid := session.GID
		groups := session.Groups
		if len(groups) == 0 {
			groups = []uint32{uint32(gid)}
		}
		attr.Credential = &syscall.Credential{
			Uid:    uint32(session.UID),
			Gid:    uint32(gid),
			Groups: groups,
		}
	}
	cmd.SysProcAttr = attr
	return startUnixProcess(cmd)
}

func linuxBaseEnv(session linuxX11Session) []string {
	env := []string{
		"HOME=" + session.Home,
		"USER=" + session.Username,
		"LOGNAME=" + session.Username,
		"XDG_SESSION_TYPE=x11",
		"DISPLAY=" + session.Display,
		"PATH=" + normalizeUnixPath(session.PathEnv),
		"LANG=C.UTF-8",
		"TMPDIR=/tmp",
	}
	if session.XAuthority != "" {
		env = append(env, "XAUTHORITY="+session.XAuthority)
	}
	if session.RuntimeDir != "" {
		env = append(env, "XDG_RUNTIME_DIR="+session.RuntimeDir)
	}
	if session.DBusAddress != "" {
		env = append(env, "DBUS_SESSION_BUS_ADDRESS="+session.DBusAddress)
	}
	return env
}

func resolveLinuxX11Session() (linuxX11Session, error) {
	waylandDetected := false
	// Prefer active local X11 login sessions reported by logind.
	for _, login := range listLinuxLoginSessions() {
		if login.UID <= 0 {
			continue
		}
		if login.Class != "" && login.Class != "user" {
			continue
		}
		if login.Remote {
			continue
		}
		if !login.Active && login.State != "active" {
			continue
		}
		sessionType := strings.ToLower(strings.TrimSpace(login.Type))
		if sessionType == "wayland" {
			waylandDetected = true
			continue
		}
		isX11 := sessionType == "x11" || (sessionType == "" && strings.HasPrefix(login.Display, ":"))
		if !isX11 {
			continue
		}
		envHint := findProcX11Env(login.UID)
		display := strings.TrimSpace(login.Display)
		if display == "" {
			display = envHint["DISPLAY"]
		}
		if display == "" {
			display = firstX11Display()
		}
		if display == "" {
			continue
		}
		session, err := buildLinuxX11Session(login.UID, login.Username, display, envHint)
		if err != nil {
			if errors.Is(err, errLinuxWayland) {
				waylandDetected = true
				continue
			}
			return linuxX11Session{}, err
		}
		return session, nil
	}

	// logind unavailable or did not expose an active X11 session: scan /proc
	// for a user process attached to an X11 display.
	if uid, envHint, ok := scanProcForX11Env(); ok {
		session, err := buildLinuxX11Session(uid, "", envHint["DISPLAY"], envHint)
		if err == nil {
			return session, nil
		}
		if errors.Is(err, errLinuxWayland) {
			waylandDetected = true
		} else {
			return linuxX11Session{}, err
		}
	}
	if scanProcForWayland() {
		waylandDetected = true
	}
	if waylandDetected {
		return linuxX11Session{}, errLinuxWayland
	}

	// Minimal fallback for minimal systems without logind/proc env: locate a
	// desktop user and an X11 socket directly.
	if display := firstX11Display(); display != "" {
		if uid, ok := pickLinuxDesktopUID(); ok {
			if session, err := buildLinuxX11Session(uid, "", display, nil); err == nil {
				return session, nil
			} else {
				return linuxX11Session{}, err
			}
		}
	}
	if hasWaylandSocket() {
		return linuxX11Session{}, errLinuxWayland
	}
	return linuxX11Session{}, errors.New("no active X11 graphical session was found for a logged-in user on this endpoint")
}

func listLinuxLoginSessions() []linuxLoginctlSession {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	listOut, err := exec.CommandContext(ctx, "loginctl", "list-sessions", "--no-legend").Output()
	if err != nil {
		return nil
	}
	var sessions []linuxLoginctlSession
	for _, rawLine := range strings.Split(string(listOut), "\n") {
		fields := strings.Fields(rawLine)
		if len(fields) < 2 {
			continue
		}
		uid, err := strconv.Atoi(fields[1])
		if err != nil || uid <= 0 {
			continue
		}
		session := linuxLoginctlSession{ID: fields[0], UID: uid}
		showCtx, showCancel := context.WithTimeout(context.Background(), 2*time.Second)
		out, showErr := exec.CommandContext(showCtx, "loginctl", "show-session", session.ID,
			"-p", "Type", "-p", "Display", "-p", "State", "-p", "Active",
			"-p", "Remote", "-p", "Class", "-p", "Name", "-p", "Leader").Output()
		showCancel()
		if showErr == nil {
			for _, line := range strings.Split(string(out), "\n") {
				key, value, ok := strings.Cut(strings.TrimSpace(line), "=")
				if !ok {
					continue
				}
				switch key {
				case "Type":
					session.Type = value
				case "Display":
					session.Display = value
				case "State":
					session.State = value
				case "Active":
					session.Active = strings.EqualFold(value, "yes")
				case "Remote":
					session.Remote = strings.EqualFold(value, "yes")
				case "Class":
					session.Class = value
				case "Name":
					session.Username = value
				case "Leader":
					session.Leader, _ = strconv.Atoi(value)
				}
			}
		}
		if sessions == nil {
			sessions = make([]linuxLoginctlSession, 0, 4)
		}
		sessions = append(sessions, session)
	}
	sort.SliceStable(sessions, func(i, j int) bool {
		activeI := sessions[i].Active || sessions[i].State == "active"
		activeJ := sessions[j].Active || sessions[j].State == "active"
		return activeI && !activeJ
	})
	return sessions
}

func findProcX11Env(uid int) map[string]string {
	envs := procEnvironmentsForUID(uid)
	var fallback map[string]string
	for _, env := range envs {
		if env["DISPLAY"] == "" {
			continue
		}
		if strings.EqualFold(env["XDG_SESSION_TYPE"], "wayland") || (env["WAYLAND_DISPLAY"] != "" && env["GOVNC_ALLOW_XWAYLAND"] == "") {
			continue
		}
		if env["XAUTHORITY"] != "" {
			if info, err := os.Stat(env["XAUTHORITY"]); err == nil && !info.IsDir() {
				return env
			}
		}
		if fallback == nil {
			fallback = env
		}
	}
	if fallback != nil {
		return fallback
	}
	return map[string]string{}
}

func scanProcForX11Env() (int, map[string]string, bool) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return 0, nil, false
	}
	uids := make([]int, 0, 4)
	seen := make(map[int]bool)
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		if _, err := strconv.Atoi(entry.Name()); err != nil {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok {
			continue
		}
		uid := int(stat.Uid)
		if uid <= 0 || seen[uid] {
			continue
		}
		seen[uid] = true
		uids = append(uids, uid)
	}
	sort.Ints(uids)
	for _, uid := range uids {
		if env := findProcX11Env(uid); len(env) > 0 && env["DISPLAY"] != "" {
			return uid, env, true
		}
	}
	return 0, nil, false
}

func scanProcForWayland() bool {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return false
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		if _, err := strconv.Atoi(entry.Name()); err != nil {
			continue
		}
		env := readProcEnviron(entry.Name())
		if strings.EqualFold(env["XDG_SESSION_TYPE"], "wayland") || env["WAYLAND_DISPLAY"] != "" {
			return true
		}
	}
	return false
}

func procEnvironmentsForUID(uid int) []map[string]string {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil
	}
	out := make([]map[string]string, 0, 8)
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		if _, err := strconv.Atoi(entry.Name()); err != nil {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok || int(stat.Uid) != uid {
			continue
		}
		env := readProcEnviron(entry.Name())
		if len(env) > 0 {
			out = append(out, env)
		}
	}
	return out
}

func readProcEnviron(pid string) map[string]string {
	file, err := os.Open(filepath.Join("/proc", pid, "environ"))
	if err != nil {
		return nil
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, 128*1024))
	if err != nil || len(data) == 0 {
		return nil
	}
	return parseEnviron(data)
}

func buildLinuxX11Session(uid int, usernameHint, displayHint string, envHint map[string]string) (linuxX11Session, error) {
	if envHint == nil {
		envHint = map[string]string{}
	}
	if strings.EqualFold(envHint["XDG_SESSION_TYPE"], "wayland") {
		return linuxX11Session{}, errLinuxWayland
	}
	username, gid, home, err := lookupLinuxUser(uid, usernameHint)
	if err != nil {
		return linuxX11Session{}, fmt.Errorf("resolve desktop user for uid %d: %w", uid, err)
	}
	if username == "" {
		username = usernameHint
	}
	if home == "" {
		home = "/home/" + username
	}
	display := strings.TrimSpace(displayHint)
	if display == "" {
		display = strings.TrimSpace(envHint["DISPLAY"])
	}
	if display == "" {
		return linuxX11Session{}, errors.New("the active desktop session does not expose an X11 DISPLAY")
	}
	if err := checkLocalX11Display(display); err != nil {
		return linuxX11Session{}, err
	}
	runtimeDir := strings.TrimSpace(envHint["XDG_RUNTIME_DIR"])
	if runtimeDir == "" {
		candidate := filepath.Join("/run/user", strconv.Itoa(uid))
		if info, statErr := os.Stat(candidate); statErr == nil && info.IsDir() {
			runtimeDir = candidate
		}
	}
	dbusAddress := strings.TrimSpace(envHint["DBUS_SESSION_BUS_ADDRESS"])
	if dbusAddress == "" && runtimeDir != "" {
		if _, statErr := os.Stat(filepath.Join(runtimeDir, "bus")); statErr == nil {
			dbusAddress = "unix:path=" + filepath.Join(runtimeDir, "bus")
		}
	}
	pathEnv := normalizeUnixPath(strings.TrimSpace(envHint["PATH"]))
	if searchPath("xclip", pathEnv) == "" && searchPath("xsel", pathEnv) == "" {
		return linuxX11Session{}, errors.New("X11 clipboard dependency missing: install xclip or xsel on the endpoint, then retry remote desktop")
	}
	xauthority := strings.TrimSpace(envHint["XAUTHORITY"])
	if xauthority == "" || !regularFileExists(xauthority) {
		xauthority = findXAuthority(home, runtimeDir)
	}
	return linuxX11Session{
		UID:         uid,
		GID:         gid,
		Groups:      lookupLinuxGroups(uid, gid, usernameHint),
		Username:    username,
		Home:        home,
		Display:     display,
		XAuthority:  xauthority,
		RuntimeDir:  runtimeDir,
		DBusAddress: dbusAddress,
		PathEnv:     pathEnv,
	}, nil
}

func lookupLinuxUser(uid int, usernameHint string) (username string, gid int, home string, err error) {
	if u, lookupErr := user.LookupId(strconv.Itoa(uid)); lookupErr == nil {
		gid, _ = strconv.Atoi(u.Gid)
		return u.Username, gid, u.HomeDir, nil
	}
	if name, group, dir, ok := lookupLinuxUserNSS(uid, usernameHint); ok {
		return name, group, dir, nil
	}
	if data, readErr := os.ReadFile("/etc/passwd"); readErr == nil {
		for _, line := range strings.Split(string(data), "\n") {
			fields := strings.Split(strings.TrimSpace(line), ":")
			if len(fields) < 6 {
				continue
			}
			if fields[2] != strconv.Itoa(uid) && (usernameHint == "" || fields[0] != usernameHint) {
				continue
			}
			group, _ := strconv.Atoi(fields[3])
			homeDir := fields[5]
			if homeDir == "" {
				homeDir = "/home/" + fields[0]
			}
			return fields[0], group, homeDir, nil
		}
	}
	return "", 0, "", errors.New("user not found")
}

func lookupLinuxUserNSS(uid int, usernameHint string) (username string, gid int, home string, ok bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if out, getentErr := exec.CommandContext(ctx, "getent", "passwd", strconv.Itoa(uid)).Output(); getentErr == nil {
		if name, group, dir, parsed := parsePasswdLine(strings.TrimSpace(string(out))); parsed && name != "" {
			return name, group, dir, true
		}
	}
	if usernameHint != "" {
		if u, lookupErr := user.Lookup(usernameHint); lookupErr == nil {
			group, _ := strconv.Atoi(u.Gid)
			return u.Username, group, u.HomeDir, true
		}
		if out, getentErr := exec.CommandContext(ctx, "getent", "passwd", usernameHint).Output(); getentErr == nil {
			if name, group, dir, parsed := parsePasswdLine(strings.TrimSpace(string(out))); parsed && name != "" {
				return name, group, dir, true
			}
		}
	}
	return "", 0, "", false
}

func parsePasswdLine(line string) (username string, gid int, home string, ok bool) {
	fields := strings.Split(strings.TrimSpace(line), ":")
	if len(fields) < 6 || fields[0] == "" {
		return "", 0, "", false
	}
	gid, _ = strconv.Atoi(fields[3])
	home = fields[5]
	if home == "" {
		home = "/home/" + fields[0]
	}
	return fields[0], gid, home, true
}

func lookupLinuxGroups(uid, gid int, usernameHint string) []uint32 {
	if u, err := user.LookupId(strconv.Itoa(uid)); err == nil {
		if ids, groupErr := u.GroupIds(); groupErr == nil {
			groups := make([]uint32, 0, len(ids)+1)
			groups = append(groups, uint32(gid))
			for _, id := range ids {
				value, convErr := strconv.Atoi(id)
				if convErr == nil && value >= 0 {
					groups = append(groups, uint32(value))
				}
			}
			return uniqueUint32(groups)
		}
	}
	if groups, ok := lookupGroupsViaID(uid); ok {
		return uniqueUint32(append([]uint32{uint32(gid)}, groups...))
	}
	_ = usernameHint
	return []uint32{uint32(gid)}
}

func lookupGroupsViaID(uid int) ([]uint32, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "id", "-G", strconv.Itoa(uid)).Output()
	if err != nil {
		return nil, false
	}
	return parseIDList(string(out)), true
}

func findXAuthority(home, runtimeDir string) string {
	candidates := make([]string, 0, 8)
	if runtimeDir != "" {
		if matches, err := filepath.Glob(filepath.Join(runtimeDir, "xauth_*")); err == nil {
			candidates = append(candidates, matches...)
		}
		candidates = append(candidates,
			filepath.Join(runtimeDir, "gdm", "Xauthority"),
			filepath.Join(runtimeDir, "Xauthority"),
		)
		if matches, err := filepath.Glob(filepath.Join(runtimeDir, ".mutter-Xwaylandauth.*")); err == nil {
			candidates = append(candidates, matches...)
		}
	}
	if home != "" {
		candidates = append(candidates, filepath.Join(home, ".Xauthority"))
	}
	sort.Strings(candidates)
	for _, candidate := range candidates {
		if regularFileExists(candidate) {
			return candidate
		}
	}
	return ""
}

func checkLocalX11Display(display string) error {
	if !strings.HasPrefix(display, ":") {
		return nil
	}
	number := strings.TrimPrefix(display, ":")
	if idx := strings.IndexByte(number, '.'); idx >= 0 {
		number = number[:idx]
	}
	if number == "" {
		return fmt.Errorf("invalid X11 DISPLAY %q", display)
	}
	socket := filepath.Join("/tmp/.X11-unix", "X"+number)
	info, err := os.Stat(socket)
	if err != nil || info.Mode()&os.ModeSocket == 0 {
		return fmt.Errorf("X11 display %s is not available (missing X11 socket %s)", display, socket)
	}
	return nil
}

func firstX11Display() string {
	matches, err := filepath.Glob("/tmp/.X11-unix/X*")
	if err != nil {
		return ""
	}
	sort.Strings(matches)
	for _, match := range matches {
		info, statErr := os.Stat(match)
		if statErr != nil || info.Mode()&os.ModeSocket == 0 {
			continue
		}
		suffix := strings.TrimPrefix(filepath.Base(match), "X")
		if _, convErr := strconv.Atoi(suffix); convErr == nil {
			return ":" + suffix
		}
	}
	return ""
}

func hasWaylandSocket() bool {
	entries, err := os.ReadDir("/run/user")
	if err != nil {
		return false
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		if _, convErr := strconv.Atoi(entry.Name()); convErr != nil {
			continue
		}
		matches, globErr := filepath.Glob(filepath.Join("/run/user", entry.Name(), "wayland-*"))
		if globErr == nil && len(matches) > 0 {
			return true
		}
	}
	return false
}

func pickLinuxDesktopUID() (int, bool) {
	entries, err := os.ReadDir("/run/user")
	if err == nil {
		uids := make([]int, 0, 4)
		for _, entry := range entries {
			if !entry.IsDir() {
				continue
			}
			uid, convErr := strconv.Atoi(entry.Name())
			if convErr == nil && uid > 0 {
				uids = append(uids, uid)
			}
		}
		if len(uids) > 0 {
			sort.Ints(uids)
			return uids[0], true
		}
	}
	if info, statErr := os.Stat("/dev/console"); statErr == nil {
		if stat, ok := info.Sys().(*syscall.Stat_t); ok && stat.Uid > 0 {
			return int(stat.Uid), true
		}
	}
	return 0, false
}
