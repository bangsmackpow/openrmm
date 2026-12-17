package protocol

const (
	Version               = 1
	MaxOutputBytes        = 256 * 1024
	DefaultTimeoutSeconds = 120
	MaxTimeoutSeconds     = 600
)

// Job is the server-authored command pushed to an agent.
type Job struct {
	ID             string `json:"id"`
	TenantID       string `json:"tenantId"`
	DeviceID       string `json:"deviceId"`
	Kind           string `json:"kind"`
	Engine         string `json:"engine"`
	Script         string `json:"script"`
	TimeoutSeconds int    `json:"timeoutSeconds"`
	CreatedAt      string `json:"createdAt"`
}

type Envelope struct {
	Type string `json:"type"`
}

type JobMessage struct {
	Type            string `json:"type"`
	ProtocolVersion int    `json:"protocolVersion"`
	Job             Job    `json:"job"`
}

type Capabilities struct {
	PwshVersion       string `json:"pwshVersion,omitempty"`
	PowershellVersion string `json:"powershellVersion,omitempty"`
	OSVersion         string `json:"osVersion,omitempty"`
}

type HelloMessage struct {
	Type            string       `json:"type"`
	ProtocolVersion int          `json:"protocolVersion"`
	AgentVersion    string       `json:"agentVersion"`
	Hostname        string       `json:"hostname"`
	OS              string       `json:"os"`
	Arch            string       `json:"arch"`
	Capabilities    Capabilities `json:"capabilities"`
}

type AckMessage struct {
	Type   string `json:"type"`
	JobID  string `json:"jobId"`
	Phase  string `json:"phase"`
	At     string `json:"at"`
	Engine string `json:"engine,omitempty"`
	PID    int    `json:"pid,omitempty"`
}

type OutputMessage struct {
	Type   string `json:"type"`
	JobID  string `json:"jobId"`
	Seq    int    `json:"seq"`
	Stream string `json:"stream"`
	Data   string `json:"data"`
}

type ExitMessage struct {
	Type       string `json:"type"`
	JobID      string `json:"jobId"`
	ExitCode   int    `json:"exitCode"`
	DurationMs int64  `json:"durationMs"`
	TimedOut   bool   `json:"timedOut"`
	Output     string `json:"output"`
	Error      string `json:"error,omitempty"`
}

type EnrollRequest struct {
	Token        string       `json:"token"`
	Name         string       `json:"name"`
	Hostname     string       `json:"hostname"`
	OS           string       `json:"os"`
	Arch         string       `json:"arch"`
	AgentVersion string       `json:"agentVersion"`
	Capabilities Capabilities `json:"capabilities"`
}

type EnrollResponse struct {
	DeviceID     string `json:"deviceId"`
	DeviceSecret string `json:"deviceSecret"`
	TenantID     string `json:"tenantId"`
	ServerTime   string `json:"serverTime"`
}

type ErrorResponse struct {
	Error string `json:"error"`
}
