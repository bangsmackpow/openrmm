$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$env:NO_COLOR = '1'
$env:TERM = 'dumb'

function Emit-Json($obj) {
    [Console]::Out.WriteLine(($obj | ConvertTo-Json -Depth 8 -Compress))
    [Console]::Out.Flush()
}

function Get-HResultText($exception) {
    try {
        $code = $exception.HResult
        if ($null -ne $code) { return ('0x{0:X8}' -f ([uint32]$code)) }
    } catch { }
    return ''
}

try {
    if ($null -ne (Get-Variable -Name PSStyle -ErrorAction SilentlyContinue)) {
        $PSStyle.OutputRendering = 'PlainText'
    }

    $rebootRequired = $false
    try {
        $sysInfo = New-Object -ComObject Microsoft.Update.SystemInfo
        $rebootRequired = [bool]$sysInfo.RebootRequired
    } catch { }
    if (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending') {
        $rebootRequired = $true
    }
    if (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired') {
        $rebootRequired = $true
    }
    $pending = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager' -Name PendingFileRenameOperations -ErrorAction SilentlyContinue).PendingFileRenameOperations
    if ($pending) { $rebootRequired = $true }

    $os = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
    $osCaption = ''
    $osBuild = ''
    if ($os) {
        $osCaption = [string]$os.Caption
        $version = [string]$os.Version
        $ubr = $null
        try {
            $ubr = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -Name UBR -ErrorAction Stop).UBR
        } catch { }
        if ($version) {
            if ($null -ne $ubr) { $osBuild = "$version.$ubr" } else { $osBuild = $version }
        } else {
            $osBuild = [string]$os.BuildNumber
        }
    }

    $session = New-Object -ComObject Microsoft.Update.Session
    $searcher = $session.CreateUpdateSearcher()
    $searchResult = $searcher.Search("IsInstalled=0 and IsHidden=0 and BrowseOnly=0")

    $updates = @()
    foreach ($u in $searchResult.Updates) {
        $kbIds = @()
        try {
            foreach ($kb in $u.KBArticleIDs) {
                $kbText = [string]$kb
                if ($kbText -and $kbText -ne '0') { $kbIds += "KB$kbText" }
            }
        } catch { }
        $categories = @()
        try {
            foreach ($c in $u.Categories) {
                if ($c.Name) { $categories += [string]$c.Name }
            }
        } catch { }
        $categories = @($categories | Select-Object -Unique)

        $severity = ''
        try { if ($u.MsrcSeverity) { $severity = [string]$u.MsrcSeverity } } catch { }

        $rebootBehavior = ''
        try {
            switch ([int]$u.RebootBehavior) {
                0 { $rebootBehavior = 'Never' }
                1 { $rebootBehavior = 'Always' }
                2 { $rebootBehavior = 'CanRequestReboot' }
                default { $rebootBehavior = [string]$u.RebootBehavior }
            }
        } catch { }

        $isDriver = $false
        try { if ([int]$u.Type -eq 2) { $isDriver = $true } } catch { }
        if ($categories -contains 'Drivers') { $isDriver = $true }

        $sizeBytes = 0
        try { $sizeBytes = [int64]$u.MaxDownloadSize } catch { }
        $downloaded = $false
        try { $downloaded = [bool]$u.IsDownloaded } catch { }

        $updates += [pscustomobject]@{
            updateId = [string]$u.Identity.UpdateID
            revisionNumber = [int]$u.Identity.RevisionNumber
            kbIds = @($kbIds)
            title = [string]$u.Title
            categories = @($categories)
            severity = $severity
            sizeBytes = $sizeBytes
            rebootBehavior = $rebootBehavior
            isDriver = $isDriver
            isDownloaded = $downloaded
        }
    }

    $recentInstalled = @()
    try {
        $hotfixes = Get-HotFix -ErrorAction SilentlyContinue | Sort-Object InstalledOn -Descending | Select-Object -First 10
        foreach ($hf in $hotfixes) {
            $installedOn = ''
            try { if ($hf.InstalledOn) { $installedOn = $hf.InstalledOn.ToString('yyyy-MM-dd') } } catch { }
            $recentInstalled += [pscustomobject]@{
                kbId = [string]$hf.HotFixID
                title = [string]$hf.Description
                installedOn = $installedOn
            }
        }
    } catch { }

    Emit-Json ([pscustomobject]@{
        ok = $true
        osCaption = $osCaption
        osBuild = $osBuild
        rebootRequired = [bool]$rebootRequired
        updates = @($updates)
        recentInstalled = @($recentInstalled)
    })
} catch {
    $message = $_.Exception.Message
    $hresult = Get-HResultText $_.Exception
    if ($hresult) { $message = "$message ($hresult)" }
    Emit-Json ([pscustomobject]@{
        ok = $false
        error = $message
    })
}
