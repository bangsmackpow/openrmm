//go:build windows

package remote

import (
	"errors"
	"log/slog"
	"math"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const sasPolicyPath = `SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System`

type sasPolicyOriginal struct {
	had     bool
	value   uint32
	changed bool
}

var (
	sasMu         sync.Mutex
	sasRefs       int
	sasStop       chan struct{}
	sasDone       chan struct{}
	sasState      sasPolicyOriginal
	sendSASProc   = windows.NewLazySystemDLL("sas.dll").NewProc("SendSAS")
	advapi32DLL   = windows.NewLazySystemDLL("advapi32.dll")
	convertSDProc = advapi32DLL.NewProc("ConvertStringSecurityDescriptorToSecurityDescriptorW")
)

// AcquireSASListener starts a SYSTEM/Session-0 event listener used by the
// per-session GoVNCServer to request Ctrl+Alt+Del (SAS) on the secure desktop.
// The event is restricted to SYSTEM, and the "SoftwareSASGeneration" Services
// policy is enabled only while a VNC session is active (restored when the last
// session ends). Returns a release function that is safe to call once.
func AcquireSASListener(logger *slog.Logger) func() {
	if logger == nil {
		logger = slog.Default()
	}
	sasMu.Lock()
	defer sasMu.Unlock()
	if sasRefs == 0 {
		if err := sendSASProc.Find(); err != nil {
			logger.Warn("SendSAS unavailable on this Windows edition; Ctrl+Alt+Del at sign-in is disabled", "error", err)
			return func() {}
		}
		state := enableSoftwareSAS(logger)
		event, err := createSASEvent()
		if err != nil {
			logger.Warn("create SAS bridge event failed; Ctrl+Alt+Del at sign-in is unavailable", "error", err)
			restoreSoftwareSAS(logger, state)
			return func() {}
		}
		stop := make(chan struct{})
		done := make(chan struct{})
		sasState = state
		sasStop = stop
		sasDone = done
		servicesAllowed := policyAllowsServices()
		logger.Info("SAS bridge ready", "event", sasEventName, "servicesAllowed", servicesAllowed)
		go runSASListener(logger, event, servicesAllowed, stop, done)
	}
	sasRefs++
	return func() { releaseSASListener(logger) }
}

func releaseSASListener(logger *slog.Logger) {
	sasMu.Lock()
	if sasRefs == 0 {
		sasMu.Unlock()
		return
	}
	sasRefs--
	if sasRefs > 0 {
		sasMu.Unlock()
		return
	}
	stop := sasStop
	done := sasDone
	state := sasState
	sasStop = nil
	sasDone = nil
	sasState = sasPolicyOriginal{}
	sasMu.Unlock()

	if stop != nil {
		close(stop)
	}
	if done != nil {
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			logger.Warn("timed out waiting for SAS listener to stop")
		}
	}
	restoreSoftwareSAS(logger, state)
}

func runSASListener(logger *slog.Logger, event windows.Handle, servicesAllowed bool, stop <-chan struct{}, done chan<- struct{}) {
	defer close(done)
	defer windows.CloseHandle(event)
	for {
		select {
		case <-stop:
			return
		default:
		}
		result, waitErr := windows.WaitForSingleObject(event, 200)
		if waitErr != nil {
			logger.Warn("wait for SAS bridge event failed", "error", waitErr)
			return
		}
		if result != 0 { // WAIT_TIMEOUT = 0x102
			continue
		}
		// SendSAS returns void; success depends on SoftwareSASGeneration
		// allowing Services (bit 1), which we enable around the session.
		_, _, _ = sendSASProc.Call(0) // FALSE: caller is LocalSystem, not the interactive user
		if servicesAllowed || policyAllowsServices() {
			logger.Info("sent Ctrl+Alt+Del (SAS) via SendSAS")
		} else {
			logger.Warn("requested Ctrl+Alt+Del (SAS) but SoftwareSASGeneration does not allow services; Ctrl+Alt+Del will not work")
		}
	}
}

// createSASEvent creates the cross-session event with a DACL granting only
// LocalSystem access, so ordinary local processes cannot trigger SendSAS.
func createSASEvent() (windows.Handle, error) {
	name, err := windows.UTF16PtrFromString(sasEventName)
	if err != nil {
		return 0, err
	}
	sa, err := sasSecurityAttributes()
	if err != nil {
		return 0, err
	}
	defer func() {
		_, _ = windows.LocalFree(windows.Handle(unsafe.Pointer(sa.SecurityDescriptor)))
		sa.SecurityDescriptor = nil
	}()
	return windows.CreateEvent(sa, 0, 0, name)
}

func sasSecurityAttributes() (*windows.SecurityAttributes, error) {
	sddl, err := windows.UTF16PtrFromString("D:(A;;GA;;;SY)")
	if err != nil {
		return nil, err
	}
	var sd unsafe.Pointer
	result, _, lastErr := convertSDProc.Call(
		uintptr(unsafe.Pointer(sddl)),
		1, // SDDL_REVISION_1
		uintptr(unsafe.Pointer(&sd)),
		0,
	)
	if result == 0 {
		return nil, lastErr
	}
	return &windows.SecurityAttributes{
		Length:             uint32(unsafe.Sizeof(windows.SecurityAttributes{})),
		SecurityDescriptor: (*windows.SECURITY_DESCRIPTOR)(sd),
	}, nil
}

func policyAllowsServices() bool {
	key, err := registry.OpenKey(registry.LOCAL_MACHINE, sasPolicyPath, registry.QUERY_VALUE)
	if err != nil {
		return false
	}
	defer key.Close()
	value, valueType, getErr := key.GetIntegerValue("SoftwareSASGeneration")
	if getErr != nil || valueType != registry.DWORD || value > math.MaxUint32 {
		return false
	}
	return uint32(value)&1 != 0
}

func enableSoftwareSAS(logger *slog.Logger) sasPolicyOriginal {
	state := sasPolicyOriginal{}

	readKey, err := registry.OpenKey(registry.LOCAL_MACHINE, sasPolicyPath, registry.QUERY_VALUE)
	if err != nil {
		logger.Warn("open SoftwareSASGeneration policy for reading failed; leaving it unchanged", "error", err)
		return state
	}
	value, valueType, getErr := readKey.GetIntegerValue("SoftwareSASGeneration")
	readKey.Close()
	if getErr == nil {
		if valueType != registry.DWORD || value > math.MaxUint32 {
			logger.Warn("SoftwareSASGeneration has an unexpected type or width; leaving it unchanged", "type", valueType)
			return state
		}
		state.had = true
		state.value = uint32(value)
		if state.value&1 != 0 {
			logger.Info("SoftwareSASGeneration already allows services", "value", state.value)
			return state // Services already allowed; nothing to restore.
		}
	} else if !errors.Is(getErr, registry.ErrNotExist) {
		logger.Warn("read SoftwareSASGeneration failed; leaving it unchanged", "error", getErr)
		return state
	}

	writeKey, _, err := registry.CreateKey(
		registry.LOCAL_MACHINE,
		sasPolicyPath,
		registry.SET_VALUE|registry.QUERY_VALUE,
	)
	if err != nil {
		logger.Warn("open SoftwareSASGeneration policy for update failed; leaving it unchanged", "error", err)
		return sasPolicyOriginal{}
	}
	defer writeKey.Close()

	// Re-read under the write handle so a concurrent change is preserved.
	current, currentType, currentErr := writeKey.GetIntegerValue("SoftwareSASGeneration")
	if currentErr == nil {
		if currentType != registry.DWORD || current > math.MaxUint32 {
			logger.Warn("SoftwareSASGeneration changed to an unexpected type; leaving it unchanged", "type", currentType)
			return sasPolicyOriginal{}
		}
		state.had = true
		state.value = uint32(current)
		if state.value&1 != 0 {
			logger.Info("SoftwareSASGeneration already allows services", "value", state.value)
			return state
		}
	} else if errors.Is(currentErr, registry.ErrNotExist) {
		state.had = false
		state.value = 0
	} else {
		logger.Warn("re-read SoftwareSASGeneration failed; leaving it unchanged", "error", currentErr)
		return sasPolicyOriginal{}
	}

	next := state.value | 1
	if err := writeKey.SetDWordValue("SoftwareSASGeneration", next); err != nil {
		logger.Warn("enable SoftwareSASGeneration for services failed; leaving it unchanged", "error", err)
		return sasPolicyOriginal{}
	}
	state.changed = true
	logger.Info("enabled SoftwareSASGeneration services policy for remote session", "value", next)
	return state
}

func restoreSoftwareSAS(logger *slog.Logger, state sasPolicyOriginal) {
	if !state.changed {
		return
	}
	key, err := registry.OpenKey(
		registry.LOCAL_MACHINE,
		sasPolicyPath,
		registry.SET_VALUE|registry.QUERY_VALUE,
	)
	if err != nil {
		logger.Warn("open SoftwareSASGeneration policy for restore failed", "error", err)
		return
	}
	defer key.Close()
	if state.had {
		if err := key.SetDWordValue("SoftwareSASGeneration", state.value); err != nil {
			logger.Warn("restore SoftwareSASGeneration failed", "error", err, "value", state.value)
		} else {
			logger.Info("restored SoftwareSASGeneration policy", "value", state.value)
		}
		return
	}
	if err := key.DeleteValue("SoftwareSASGeneration"); err != nil && !errors.Is(err, registry.ErrNotExist) {
		logger.Warn("delete temporary SoftwareSASGeneration value failed", "error", err)
	} else {
		logger.Info("removed temporary SoftwareSASGeneration policy")
	}
}
