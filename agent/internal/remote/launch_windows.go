//go:build windows

package remote

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	rmCreateUnicodeEnvironment = 0x00000400
	rmCreateNoWindow           = 0x08000000
	rmStartfUseShowWindow      = 0x00000001
	rmSwHide                   = 0
)

type processHandle struct {
	pidValue int
	doneCh   chan struct{}
	waitErr  error
	killFn   func() error
}

func (p *processHandle) pid() int              { return p.pidValue }
func (p *processHandle) done() <-chan struct{} { return p.doneCh }
func (p *processHandle) wait() error           { <-p.doneCh; return p.waitErr }
func (p *processHandle) kill() error {
	if p.killFn != nil {
		return p.killFn()
	}
	return nil
}

func launchProcess(exePath string, extraEnv []string, workDir string, serviceMode bool) (*processHandle, error) {
	var currentSession uint32
	if err := windows.ProcessIdToSessionId(uint32(os.Getpid()), &currentSession); err != nil {
		currentSession = 0
	}
	activeSession := chooseActiveSession()
	if !serviceMode || currentSession == activeSession {
		return launchDirect(exePath, extraEnv, workDir)
	}
	return launchInActiveSession(exePath, extraEnv, workDir, activeSession)
}

var wtsQuerySessionInformationW = windows.NewLazySystemDLL("wtsapi32.dll").NewProc("WTSQuerySessionInformationW")

func sessionUsername(sessionID uint32) string {
	var buffer *uint16
	var bytes uint32
	result, _, _ := wtsQuerySessionInformationW.Call(
		0, // WTS_CURRENT_SERVER_HANDLE
		uintptr(sessionID),
		5, // WTSUserName
		uintptr(unsafe.Pointer(&buffer)),
		uintptr(unsafe.Pointer(&bytes)),
	)
	if result == 0 || buffer == nil || bytes < 2 {
		return ""
	}
	defer windows.WTSFreeMemory(uintptr(unsafe.Pointer(buffer)))
	return windows.UTF16PtrToString(buffer)
}

// chooseActiveSession prefers the active console session when a user is
// logged on there; for RDP-only servers it falls back to an active session
// with a logged-on user, and otherwise returns the console session (logon screen).
func chooseActiveSession() uint32 {
	console := windows.WTSGetActiveConsoleSessionId()
	var info *windows.WTS_SESSION_INFO
	var count uint32
	if err := windows.WTSEnumerateSessions(0, 0, 1, &info, &count); err != nil || info == nil {
		return console
	}
	defer windows.WTSFreeMemory(uintptr(unsafe.Pointer(info)))
	size := unsafe.Sizeof(windows.WTS_SESSION_INFO{})
	var activeWithUser uint32
	for idx := uint32(0); idx < count; idx++ {
		session := (*windows.WTS_SESSION_INFO)(unsafe.Add(unsafe.Pointer(info), uintptr(idx)*size))
		if session.State != windows.WTSActive || session.SessionID == 0 {
			continue
		}
		user := sessionUsername(session.SessionID)
		if user == "" {
			continue
		}
		if session.SessionID == console {
			return console
		}
		if activeWithUser == 0 {
			activeWithUser = session.SessionID
		}
	}
	if activeWithUser != 0 {
		return activeWithUser
	}
	return console
}

func launchDirect(exePath string, extraEnv []string, workDir string) (*processHandle, error) {
	cmd := exec.Command(exePath)
	cmd.Env = append(os.Environ(), extraEnv...)
	if workDir != "" {
		_ = os.MkdirAll(workDir, 0o755)
		cmd.Dir = workDir
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: rmCreateNoWindow}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	handle := &processHandle{pidValue: cmd.Process.Pid, doneCh: make(chan struct{})}
	go func() {
		handle.waitErr = cmd.Wait()
		close(handle.doneCh)
	}()
	handle.killFn = func() error {
		_ = exec.Command("taskkill", "/T", "/F", "/PID", strconv.Itoa(handle.pidValue)).Run()
		return cmd.Process.Kill()
	}
	return handle, nil
}

func launchInActiveSession(exePath string, extraEnv []string, workDir string, sessionID uint32) (*processHandle, error) {
	if sessionID == 0xffffffff {
		return nil, errors.New("no active Windows session is available for remote desktop")
	}
	// Launch with a SYSTEM token from the active session's winlogon.exe so the
	// server can capture and inject input on both the user's desktop and the
	// Winlogon/UAC secure desktop (lock screen and sign-in).
	primary, err := findSystemTokenInSession(sessionID)
	if err != nil {
		return nil, err
	}
	defer primary.Close()

	var envBlock *uint16
	if err := windows.CreateEnvironmentBlock(&envBlock, primary, false); err != nil {
		return nil, fmt.Errorf("create user environment: %w", err)
	}
	defer windows.DestroyEnvironmentBlock(envBlock)
	merged := mergeEnvironment(readEnvBlock(envBlock), extraEnv)
	envUTF16 := buildEnvBlock(merged)

	exePtr, err := windows.UTF16PtrFromString(exePath)
	if err != nil {
		return nil, err
	}
	cmdLine := `"` + exePath + `"`
	cmdLinePtr, err := windows.UTF16PtrFromString(cmdLine)
	if err != nil {
		return nil, err
	}
	var dirPtr *uint16
	if workDir != "" {
		_ = os.MkdirAll(workDir, 0o755)
		dirPtr, err = windows.UTF16PtrFromString(workDir)
		if err != nil {
			return nil, err
		}
	}
	desktopPtr, _ := windows.UTF16PtrFromString("winsta0\\default")
	var startup windows.StartupInfo
	startup.Cb = uint32(unsafe.Sizeof(startup))
	startup.Desktop = desktopPtr
	startup.Flags = rmStartfUseShowWindow
	startup.ShowWindow = rmSwHide
	var info windows.ProcessInformation
	flags := uint32(rmCreateUnicodeEnvironment | rmCreateNoWindow)
	if err := windows.CreateProcessAsUser(
		primary,
		exePtr,
		cmdLinePtr,
		nil,
		nil,
		false,
		flags,
		&envUTF16[0],
		dirPtr,
		&startup,
		&info,
	); err != nil {
		return nil, fmt.Errorf("launch GoVNCServer in active user session: %w", err)
	}
	_ = windows.CloseHandle(info.Thread)

	handle := &processHandle{pidValue: int(info.ProcessId), doneCh: make(chan struct{})}
	var closeOnce sync.Once
	closeProc := func() {
		closeOnce.Do(func() { _ = windows.CloseHandle(info.Process) })
	}
	go func() {
		event, err := windows.WaitForSingleObject(info.Process, 0xffffffff)
		if err == nil && event != 0 {
			err = errors.New("wait for GoVNCServer failed")
		}
		closeProc()
		handle.waitErr = err
		close(handle.doneCh)
	}()
	handle.killFn = func() error {
		_ = exec.Command("taskkill", "/T", "/F", "/PID", strconv.Itoa(handle.pidValue)).Run()
		return windows.TerminateProcess(info.Process, 1)
	}
	return handle, nil
}

func enablePrivilege(name string) {
	process, err := windows.GetCurrentProcess()
	if err != nil {
		return
	}
	var token windows.Token
	if err := windows.OpenProcessToken(process, windows.TOKEN_ADJUST_PRIVILEGES|windows.TOKEN_QUERY, &token); err != nil {
		return
	}
	defer token.Close()
	var luid windows.LUID
	namePtr, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return
	}
	if err := windows.LookupPrivilegeValue(nil, namePtr, &luid); err != nil {
		return
	}
	var privileges windows.Tokenprivileges
	privileges.PrivilegeCount = 1
	privileges.Privileges[0].Luid = luid
	privileges.Privileges[0].Attributes = windows.SE_PRIVILEGE_ENABLED
	_ = windows.AdjustTokenPrivileges(token, false, &privileges, uint32(unsafe.Sizeof(privileges)), nil, nil)
}

// findSystemTokenInSession duplicates a primary token from the winlogon.exe
// process running in the active console session. LocalSystem services can use
// this to start a process in that session with secure-desktop access.
func findSystemTokenInSession(sessionID uint32) (windows.Token, error) {
	enablePrivilege("SeDebugPrivilege")
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return 0, fmt.Errorf("enumerate processes: %w", err)
	}
	defer windows.CloseHandle(snapshot)

	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	var lastErr error
	for err = windows.Process32First(snapshot, &entry); err == nil; err = windows.Process32Next(snapshot, &entry) {
		exe := windows.UTF16ToString(entry.ExeFile[:])
		if !strings.EqualFold(exe, "winlogon.exe") {
			continue
		}
		var processSession uint32
		if windows.ProcessIdToSessionId(entry.ProcessID, &processSession) != nil || processSession != sessionID {
			continue
		}
		var process windows.Handle
		process, lastErr = windows.OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, false, entry.ProcessID)
		if lastErr != nil {
			process, lastErr = windows.OpenProcess(windows.PROCESS_QUERY_INFORMATION, false, entry.ProcessID)
		}
		if lastErr != nil {
			continue
		}
		var rawToken windows.Token
		openErr := windows.OpenProcessToken(process, windows.TOKEN_DUPLICATE|windows.TOKEN_ASSIGN_PRIMARY|windows.TOKEN_QUERY, &rawToken)
		_ = windows.CloseHandle(process)
		if openErr != nil {
			lastErr = openErr
			continue
		}
		var primary windows.Token
		dupErr := windows.DuplicateTokenEx(
			rawToken,
			windows.MAXIMUM_ALLOWED,
			nil,
			2, // SecurityImpersonation
			1, // TokenPrimary
			&primary,
		)
		rawToken.Close()
		if dupErr != nil {
			lastErr = dupErr
			continue
		}
		return primary, nil
	}
	if lastErr != nil {
		return 0, fmt.Errorf("open winlogon SYSTEM token in session %d: %w", sessionID, lastErr)
	}
	return 0, fmt.Errorf("no winlogon process found in active session %d", sessionID)
}

func readEnvBlock(block *uint16) []string {
	if block == nil {
		return nil
	}
	var out []string
	offset := uintptr(0)
	for {
		first := (*uint16)(unsafe.Add(unsafe.Pointer(block), offset*2))
		if first == nil || *first == 0 {
			break
		}
		length := 0
		for *(*uint16)(unsafe.Add(unsafe.Pointer(block), (offset+uintptr(length))*2)) != 0 {
			length++
		}
		slice := unsafe.Slice(first, length+1)
		value := windows.UTF16ToString(slice)
		if value != "" {
			out = append(out, value)
		}
		offset += uintptr(length) + 1
	}
	return out
}

func mergeEnvironment(base []string, overrides []string) []string {
	values := make(map[string]string)
	order := make(map[string]string)
	put := func(entry string) {
		eq := strings.Index(entry, "=")
		if eq <= 0 {
			return
		}
		key := entry[:eq]
		upper := strings.ToUpper(key)
		values[upper] = entry
		order[upper] = key
	}
	for _, entry := range base {
		put(entry)
	}
	for _, entry := range overrides {
		put(entry)
	}
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	out := make([]string, 0, len(keys))
	for _, key := range keys {
		out = append(out, values[key])
	}
	return out
}

func buildEnvBlock(entries []string) []uint16 {
	var block []uint16
	for _, entry := range entries {
		encoded := syscall.StringToUTF16(entry)
		if len(encoded) > 0 && encoded[len(encoded)-1] == 0 {
			encoded = encoded[:len(encoded)-1]
		}
		block = append(block, encoded...)
		block = append(block, 0)
	}
	block = append(block, 0)
	if len(block) == 0 {
		block = []uint16{0}
	}
	return block
}
