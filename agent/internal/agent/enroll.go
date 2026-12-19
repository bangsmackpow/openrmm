package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"runtime"
	"strings"
	"time"

	"builtnetworks.com/rmm/agent/internal/executor"
	"builtnetworks.com/rmm/agent/internal/protocol"
	"builtnetworks.com/rmm/agent/internal/state"
)

// EnrollmentError is returned when the control plane rejects an enrollment
// request. StatusCode lets callers distinguish permanent failures (bad token)
// from retryable ones.
type EnrollmentError struct {
	StatusCode int
	Code       string
	Message    string
}

func (e *EnrollmentError) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("enrollment rejected (%d): %s", e.StatusCode, e.Code)
	}
	if e.Message != "" {
		return fmt.Sprintf("enrollment rejected (%d): %s", e.StatusCode, e.Message)
	}
	return fmt.Sprintf("enrollment rejected (%d)", e.StatusCode)
}

// EnrollResult contains the freshly issued identity plus the probed engines.
type EnrollResult struct {
	Identity     state.Identity
	Capabilities protocol.Capabilities
}

// Enroll exchanges a one-time enrollment token for a device identity. It does
// not persist anything; the caller decides where and how to store the identity.
func Enroll(ctx context.Context, server, token, name string) (EnrollResult, error) {
	server, err := state.NormalizeServerURL(server)
	if err != nil {
		return EnrollResult{}, err
	}
	token = strings.TrimSpace(token)
	if token == "" {
		return EnrollResult{}, fmt.Errorf("enrollment token is required")
	}

	host, err := os.Hostname()
	if err != nil || strings.TrimSpace(host) == "" {
		host = "unknown-host"
	}
	displayName := strings.TrimSpace(name)
	if displayName == "" {
		displayName = host
	}

	caps := executor.DetectCapabilities()
	request := protocol.EnrollRequest{
		Token:        token,
		Name:         displayName,
		Hostname:     host,
		OS:           runtime.GOOS,
		Arch:         runtime.GOARCH,
		AgentVersion: AgentVersion,
		Capabilities: caps,
	}
	body, err := json.Marshal(request)
	if err != nil {
		return EnrollResult{}, err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, server+"/agent/v1/enroll", bytes.NewReader(body))
	if err != nil {
		return EnrollResult{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "rmm-agent/"+AgentVersion)

	httpClient := &http.Client{Timeout: 20 * time.Second}
	resp, err := httpClient.Do(req)
	if err != nil {
		return EnrollResult{}, fmt.Errorf("enrollment request failed: %w", err)
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	if resp.StatusCode != http.StatusCreated {
		var apiErr protocol.ErrorResponse
		_ = json.Unmarshal(respBody, &apiErr)
		message := strings.TrimSpace(string(respBody))
		if apiErr.Error != "" {
			message = apiErr.Error
		}
		return EnrollResult{}, &EnrollmentError{StatusCode: resp.StatusCode, Code: apiErr.Error, Message: message}
	}

	var enrolled protocol.EnrollResponse
	if err := json.Unmarshal(respBody, &enrolled); err != nil {
		return EnrollResult{}, fmt.Errorf("decode enrollment response: %w", err)
	}
	if enrolled.DeviceID == "" || enrolled.DeviceSecret == "" || enrolled.TenantID == "" {
		return EnrollResult{}, fmt.Errorf("enrollment response was missing device credentials")
	}

	return EnrollResult{
		Identity:     state.NewIdentity(server, enrolled.DeviceID, enrolled.DeviceSecret, enrolled.TenantID, displayName, time.Now()),
		Capabilities: caps,
	}, nil
}
