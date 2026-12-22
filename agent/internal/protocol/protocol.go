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
	Signature       string `json:"signature,omitempty"`
}

// PingMessage is the gateway's application-level liveness probe. Agents
// respond with a PongMessage so the gateway can detect half-open sockets.
type PingMessage struct {
	Type string `json:"type"`
	At   string `json:"at"`
}

type PongMessage struct {
	Type string `json:"type"`
	At   string `json:"at"`
}

// UpdateStatusMessage reports the installed service's automatic update state
// so operators can see why an endpoint is not updating.
type UpdateStatusMessage struct {
	Type           string `json:"type"`
	Status         string `json:"status"`
	CurrentVersion string `json:"currentVersion"`
	LatestVersion  string `json:"latestVersion,omitempty"`
	Message        string `json:"message,omitempty"`
	CheckedAt      string `json:"checkedAt,omitempty"`
}

type Capabilities struct {
	PwshVersion             string `json:"pwshVersion,omitempty"`
	PowershellVersion       string `json:"powershellVersion,omitempty"`
	BashVersion             string `json:"bashVersion,omitempty"`
	OSVersion               string `json:"osVersion,omitempty"`
	LanIP                   string `json:"lanIp,omitempty"`
	ServiceManager          string `json:"serviceManager,omitempty"`
	RemoteDesktop           bool   `json:"remoteDesktop,omitempty"`
	PatchManagement         bool   `json:"patchManagement,omitempty"`
	SoftwareManagement      bool   `json:"softwareManagement,omitempty"`
	Terminal                bool   `json:"terminal,omitempty"`
	ReadOnlyPatchMonitoring bool   `json:"readOnlyPatchMonitoring,omitempty"`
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

// SoftwareApp is a desired application release pushed from the gateway.
type SoftwareApp struct {
	AppID                 string `json:"appId"`
	Name                  string `json:"name"`
	Version               string `json:"version"`
	DownloadURL           string `json:"downloadUrl"`
	InstallerType         string `json:"installerType"`
	InstallArgs           string `json:"installArgs"`
	DetectionPattern      string `json:"detectionPattern,omitempty"`
	DetectionNameContains string `json:"detectionNameContains,omitempty"`
	Executable            string `json:"executable,omitempty"`
	SignerContains        string `json:"signerContains,omitempty"`
	SHA256                string `json:"sha256,omitempty"`
}

type SoftwareMessage struct {
	Type string        `json:"type"`
	Apps []SoftwareApp `json:"apps"`
}

// MonitoringCheck is a tenant-configured endpoint check pushed with the policy.
// Kind is service, process, port, http, tcp, certificate, backup_file,
// scheduled_task, or defender. Expected carries the service state, certificate
// threshold in days, backup max age in hours, or Defender signature max age in
// days; it is empty for other kinds.
type MonitoringCheck struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Kind     string `json:"kind"`
	Target   string `json:"target"`
	Expected string `json:"expected,omitempty"`
}

// MonitoringPolicy is pushed by the server and controls local edge detection,
// event collection, and upload cadence.
type MonitoringPolicy struct {
	Revision                 int               `json:"revision"`
	CPUPercent               float64           `json:"cpuPercent"`
	MemoryPercent            float64           `json:"memoryPercent"`
	StreakSamples            int               `json:"streakSamples"`
	DiskFreePercent          float64           `json:"diskFreePercent"`
	DiskFreeBytes            uint64            `json:"diskFreeBytes"`
	CollectSystemEvents      bool              `json:"collectSystemEvents"`
	CollectApplicationEvents bool              `json:"collectApplicationEvents"`
	CollectSecurityEvents    bool              `json:"collectSecurityEvents"`
	CollectDefenderEvents    bool              `json:"collectDefenderEvents"`
	CollectionIntervalSecs   int               `json:"collectionIntervalSeconds"`
	RollupIntervalSecs       int               `json:"rollupIntervalSeconds"`
	Checks                   []MonitoringCheck `json:"checks,omitempty"`
}

type MonitoringPolicyMessage struct {
	Type   string           `json:"type"`
	Policy MonitoringPolicy `json:"policy"`
}

type SoftwareStatusMessage struct {
	Type             string `json:"type"`
	AppID            string `json:"appId"`
	TargetVersion    string `json:"targetVersion"`
	Phase            string `json:"phase"`
	InstalledVersion string `json:"installedVersion,omitempty"`
	Progress         int    `json:"progress,omitempty"`
	Message          string `json:"message,omitempty"`
}

type SoftwareInventoryItem struct {
	RegistryScope   string `json:"registryScope"`
	RegistryKey     string `json:"registryKey"`
	DisplayName     string `json:"displayName"`
	DisplayVersion  string `json:"displayVersion,omitempty"`
	Publisher       string `json:"publisher,omitempty"`
	InstallDate     string `json:"installDate,omitempty"`
	EstimatedSizeKb int64  `json:"estimatedSizeKb,omitempty"`
	InstallLocation string `json:"installLocation,omitempty"`
}

type SoftwareInventoryUpload struct {
	Type      string                  `json:"type,omitempty"`
	ScannedAt string                  `json:"scannedAt"`
	Source    string                  `json:"source"`
	OK        bool                    `json:"ok"`
	Error     string                  `json:"error,omitempty"`
	Items     []SoftwareInventoryItem `json:"items"`
}

type SoftwareUninstallMessage struct {
	Type          string `json:"type"`
	OperationID   string `json:"operationId"`
	RegistryScope string `json:"registryScope"`
	RegistryKey   string `json:"registryKey"`
}

type SoftwareUninstallStatusMessage struct {
	Type           string `json:"type"`
	OperationID    string `json:"operationId"`
	Status         string `json:"status"`
	Stage          string `json:"stage"`
	Message        string `json:"message,omitempty"`
	Removed        *bool  `json:"removed,omitempty"`
	RebootRequired *bool  `json:"rebootRequired,omitempty"`
}

type DiskInfo struct {
	Mount      string `json:"mount"`
	TotalBytes uint64 `json:"totalBytes"`
	FreeBytes  uint64 `json:"freeBytes"`
}

type MetricSample struct {
	TS                   string     `json:"ts"`
	CPUPercent           float64    `json:"cpuPercent"`
	MemoryTotalBytes     uint64     `json:"memoryTotalBytes"`
	MemoryAvailableBytes uint64     `json:"memoryAvailableBytes"`
	Disks                []DiskInfo `json:"disks"`
}

type EventRecord struct {
	TS       string `json:"ts"`
	Channel  string `json:"channel"`
	Provider string `json:"provider"`
	EventID  int    `json:"eventId"`
	Level    int    `json:"level"`
	RecordID int64  `json:"recordId"`
	Message  string `json:"message,omitempty"`
}

type DiskRollup struct {
	Mount        string `json:"mount"`
	TotalBytes   uint64 `json:"totalBytes"`
	FreeBytesMin uint64 `json:"freeBytesMin"`
}

type MetricRollup struct {
	BucketStart          string       `json:"bucketStart"`
	Samples              int          `json:"samples"`
	CPUAvg               float64      `json:"cpuAvg"`
	CPUMin               float64      `json:"cpuMin"`
	CPUMax               float64      `json:"cpuMax"`
	MemoryUsedAvgPercent float64      `json:"memoryUsedAvgPercent"`
	MemoryUsedMaxPercent float64      `json:"memoryUsedMaxPercent"`
	Disks                []DiskRollup `json:"disks"`
}

type TransitionEvidence struct {
	Metrics []MetricSample `json:"metrics"`
	Events  []EventRecord  `json:"events"`
}

// AlertTransition is an edge-evaluated metric rule state change. The server
// still owns the alert record, dedupe, notifications, and resolution.
type AlertTransition struct {
	TS       string              `json:"ts"`
	RuleKey  string              `json:"ruleKey"`
	Status   string              `json:"status"`
	Detail   string              `json:"detail"`
	Evidence *TransitionEvidence `json:"evidence,omitempty"`
}

type TelemetryBatch struct {
	Metrics        []MetricSample    `json:"metrics"`
	Events         []EventRecord     `json:"events"`
	Rollups        []MetricRollup    `json:"rollups"`
	Transitions    []AlertTransition `json:"transitions"`
	LanIP          string            `json:"lanIp,omitempty"`
	PolicyRevision int               `json:"policyRevision,omitempty"`
}

type CancelMessage struct {
	Type  string `json:"type"`
	JobID string `json:"jobId"`
}

type RemoteSessionStart struct {
	ID        string `json:"id"`
	RelayURL  string `json:"relayUrl"`
	Token     string `json:"token"`
	ExpiresAt string `json:"expiresAt"`
}

type RemoteSessionMessage struct {
	Type    string             `json:"type"`
	Session RemoteSessionStart `json:"session"`
}

type RemoteSessionStatusMessage struct {
	Type        string `json:"type"`
	SessionID   string `json:"sessionId"`
	Status      string `json:"status"`
	Message     string `json:"message,omitempty"`
	Fingerprint string `json:"fingerprint,omitempty"`
}

type DeviceFileEntry struct {
	Name       string `json:"name"`
	SizeBytes  int64  `json:"sizeBytes"`
	ModifiedAt string `json:"modifiedAt"`
}

type DeviceFileListRequestMessage struct {
	Type      string `json:"type"`
	RequestID string `json:"requestId"`
}

type DeviceFileListResponseMessage struct {
	Type      string            `json:"type"`
	RequestID string            `json:"requestId"`
	Files     []DeviceFileEntry `json:"files"`
	Error     string            `json:"error,omitempty"`
}

type DeviceFileTransferMessage struct {
	Type       string `json:"type"`
	TransferID string `json:"transferId"`
	Direction  string `json:"direction"`
	FileName   string `json:"fileName"`
	SizeBytes  int64  `json:"sizeBytes,omitempty"`
	SHA256     string `json:"sha256,omitempty"`
}

type DeviceFileTransferStatusMessage struct {
	Type       string `json:"type"`
	TransferID string `json:"transferId"`
	Status     string `json:"status"`
	Message    string `json:"message,omitempty"`
	SizeBytes  int64  `json:"sizeBytes,omitempty"`
	SHA256     string `json:"sha256,omitempty"`
}

// Terminal frames drive an interactive PowerShell/Bash shell over the control socket.
type TerminalOpenMessage struct {
	Type       string `json:"type"`
	TerminalID string `json:"terminalId"`
	Engine     string `json:"engine,omitempty"`
}

type TerminalInputMessage struct {
	Type       string `json:"type"`
	TerminalID string `json:"terminalId"`
	Data       string `json:"data"`
}

type TerminalInterruptMessage struct {
	Type       string `json:"type"`
	TerminalID string `json:"terminalId"`
}

type TerminalCloseMessage struct {
	Type       string `json:"type"`
	TerminalID string `json:"terminalId"`
}

type TerminalOpenedMessage struct {
	Type       string `json:"type"`
	TerminalID string `json:"terminalId"`
	Engine     string `json:"engine"`
	Version    string `json:"version,omitempty"`
	PID        int    `json:"pid,omitempty"`
}

type TerminalOutputMessage struct {
	Type       string `json:"type"`
	TerminalID string `json:"terminalId"`
	Seq        int    `json:"seq"`
	Stream     string `json:"stream"`
	Data       string `json:"data"`
}

type TerminalExitMessage struct {
	Type       string `json:"type"`
	TerminalID string `json:"terminalId"`
	ExitCode   int    `json:"exitCode"`
	Error      string `json:"error,omitempty"`
}

// Windows patch management frames.
type PatchTarget struct {
	UpdateID       string `json:"updateId"`
	RevisionNumber int    `json:"revisionNumber"`
}

type PatchInstallMessage struct {
	Type        string        `json:"type"`
	OperationID string        `json:"operationId"`
	Updates     []PatchTarget `json:"updates"`
	RebootMode  string        `json:"rebootMode"`
}

type PatchCancelMessage struct {
	Type        string `json:"type"`
	OperationID string `json:"operationId"`
}

type PatchRebootMessage struct {
	Type         string `json:"type"`
	DelaySeconds int    `json:"delaySeconds"`
}

type PatchUpdate struct {
	UpdateID       string   `json:"updateId"`
	RevisionNumber int      `json:"revisionNumber"`
	KBIDs          []string `json:"kbIds"`
	Title          string   `json:"title"`
	Categories     []string `json:"categories"`
	Severity       string   `json:"severity,omitempty"`
	SizeBytes      int64    `json:"sizeBytes,omitempty"`
	RebootBehavior string   `json:"rebootBehavior,omitempty"`
	IsDriver       bool     `json:"isDriver"`
	IsDownloaded   bool     `json:"isDownloaded"`
}

type PatchInstalled struct {
	KBID        string `json:"kbId,omitempty"`
	Title       string `json:"title,omitempty"`
	InstalledOn string `json:"installedOn,omitempty"`
}

type PatchScanUpload struct {
	ScannedAt       string           `json:"scannedAt"`
	Source          string           `json:"source"`
	OK              bool             `json:"ok"`
	Error           string           `json:"error,omitempty"`
	OSCaption       string           `json:"osCaption,omitempty"`
	OSBuild         string           `json:"osBuild,omitempty"`
	RebootRequired  bool             `json:"rebootRequired"`
	Updates         []PatchUpdate    `json:"updates"`
	RecentInstalled []PatchInstalled `json:"recentInstalled"`
}

type PatchUpdateResult struct {
	UpdateID       string   `json:"updateId"`
	RevisionNumber int      `json:"revisionNumber,omitempty"`
	KBIDs          []string `json:"kbIds,omitempty"`
	Title          string   `json:"title,omitempty"`
	ResultCode     int      `json:"resultCode,omitempty"`
	Result         string   `json:"result"`
	HResult        string   `json:"hresult,omitempty"`
	Error          string   `json:"error,omitempty"`
}

type PatchOperationStatusMessage struct {
	Type              string              `json:"type"`
	OperationID       string              `json:"operationId"`
	Status            string              `json:"status"`
	Stage             string              `json:"stage"`
	Progress          *int                `json:"progress,omitempty"`
	Message           string              `json:"message,omitempty"`
	Error             string              `json:"error,omitempty"`
	RebootRequired    *bool               `json:"rebootRequired,omitempty"`
	RebootScheduledAt string              `json:"rebootScheduledAt,omitempty"`
	Results           []PatchUpdateResult `json:"results,omitempty"`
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
	Canceled   bool   `json:"canceled,omitempty"`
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
