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
	activeSession := windows.WTSGetActiveConsoleSessionId()
	if !serviceMode || currentSession == activeSession {
		return launchDirect(exePath, extraEnv, workDir)
	}
	return launchInActiveSession(exePath, extraEnv, workDir, activeSession)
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
		return nil, errors.New("no active interactive Windows session is logged on")
	}
	var userToken windows.Token
	if err := windows.WTSQueryUserToken(sessionID, &userToken); err != nil {
		return nil, fmt.Errorf("no logged-on user session available for remote desktop (session %d): %w", sessionID, err)
	}
	defer userToken.Close()

	var primary windows.Token
	if err := windows.DuplicateTokenEx(
		userToken,
		windows.MAXIMUM_ALLOWED,
		nil,
		2, // SecurityImpersonation
		1, // TokenPrimary
		&primary,
	); err != nil {
		return nil, fmt.Errorf("duplicate user token: %w", err)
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
