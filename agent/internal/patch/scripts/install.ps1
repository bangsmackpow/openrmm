$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$env:NO_COLOR = '1'
$env:TERM = 'dumb'

function Emit-Event($obj) {
    [Console]::Out.WriteLine(($obj | ConvertTo-Json -Depth 8 -Compress))
    [Console]::Out.Flush()
}

function Get-HResultText($value) {
    try { return ('0x{0:X8}' -f ([uint32][int64]$value)) } catch { return '' }
}

function Get-HResultFromException($exception) {
    try {
        if ($null -ne $exception.HResult) { return ('0x{0:X8}' -f ([uint32]$exception.HResult)) }
    } catch { }
    return ''
}

function Get-UpdateKBIDs($update) {
    $kbIds = @()
    try {
        foreach ($kb in $update.KBArticleIDs) {
            $kbText = [string]$kb
            if ($kbText -and $kbText -ne '0') { $kbIds += "KB$kbText" }
        }
    } catch { }
    return @($kbIds)
}

$results = @()
$rebootRequired = $false

try {
    if ($null -ne (Get-Variable -Name PSStyle -ErrorAction SilentlyContinue)) {
        $PSStyle.OutputRendering = 'PlainText'
    }

    $targets = @()
    try {
        $rawTargets = $env:RMM_PATCH_TARGETS_JSON
        if ($rawTargets) { $targets = @($rawTargets | ConvertFrom-Json) }
    } catch {
        throw "Invalid patch target payload: $($_.Exception.Message)"
    }
    if ($targets.Count -eq 0) { throw 'No patch targets were supplied.' }

    Emit-Event ([pscustomobject]@{ event = 'stage'; stage = 'searching'; progress = 0; message = 'Resolving selected updates...' })

    $session = New-Object -ComObject Microsoft.Update.Session
    $searcher = $session.CreateUpdateSearcher()
    $searchResult = $searcher.Search("IsInstalled=0 and IsHidden=0 and BrowseOnly=0")

    $targetById = @{}
    foreach ($target in $targets) {
        $key = ([string]$target.updateId).ToLowerInvariant()
        if ($key) { $targetById[$key] = $target }
    }

    $toInstall = New-Object -ComObject Microsoft.Update.UpdateColl
    $foundKeys = @{}
    foreach ($u in $searchResult.Updates) {
        $key = ([string]$u.Identity.UpdateID).ToLowerInvariant()
        if ($key -and $targetById.ContainsKey($key)) {
            try {
                if (-not $u.EulaAccepted) { $u.AcceptEula() | Out-Null }
            } catch { }
            $toInstall.Add($u) | Out-Null
            $foundKeys[$key] = $true
        }
    }

    foreach ($target in $targets) {
        $key = ([string]$target.updateId).ToLowerInvariant()
        if (-not $foundKeys.ContainsKey($key)) {
            $results += [pscustomobject]@{
                updateId = [string]$target.updateId
                revisionNumber = [int]$target.revisionNumber
                kbIds = @()
                title = ''
                result = 'skipped'
                error = 'Update is no longer applicable or is already installed.'
            }
        }
    }

    if ($toInstall.Count -gt 0) {
        Emit-Event ([pscustomobject]@{
            event = 'stage'
            stage = 'downloading'
            progress = 0
            message = "Downloading $($toInstall.Count) update(s)..."
        })
        $downloader = $session.CreateUpdateDownloader()
        $downloader.Updates = $toInstall
        $downloadResult = $downloader.Download()
        $downloadCode = [int]$downloadResult.ResultCode
        if ($downloadCode -eq 4 -or $downloadCode -eq 5) {
            $downloadHr = ''
            try { if ($downloadResult.HResult) { $downloadHr = Get-HResultText $downloadResult.HResult } } catch { }
            $downloadDetail = ''
            if ($downloadHr) { $downloadDetail = ", $downloadHr" }
            throw "Download failed (result code $downloadCode$downloadDetail)."
        }

        Emit-Event ([pscustomobject]@{
            event = 'stage'
            stage = 'installing'
            progress = 0
            message = "Installing $($toInstall.Count) update(s)..."
        })
        $installer = $session.CreateUpdateInstaller()
        $installer.Updates = $toInstall
        $installResult = $installer.Install()
        try { if ($installResult.RebootRequired) { $rebootRequired = $true } } catch { }
        try { if ($installer.RebootRequired) { $rebootRequired = $true } } catch { }

        $count = $toInstall.Count
        for ($i = 0; $i -lt $count; $i++) {
            $u = $toInstall.Item($i)
            $r = $null
            try { $r = $installResult.GetUpdateResult($i) } catch {
                try { $r = $installResult.Updates.Item($i) } catch { }
            }
            $code = 0
            $hr = ''
            if ($r) {
                try { $code = [int]$r.ResultCode } catch { }
                try { if ($r.HResult -and [int64]$r.HResult -ne 0) { $hr = Get-HResultText $r.HResult } } catch { }
                try { if ($r.RebootRequired) { $rebootRequired = $true } } catch { }
            }
            $resultName = switch ($code) {
                2 { 'succeeded' }
                3 { 'succeededWithErrors' }
                4 { 'failed' }
                5 { 'aborted' }
                default { 'failed' }
            }
            $entry = @{
                updateId = [string]$u.Identity.UpdateID
                revisionNumber = [int]$u.Identity.RevisionNumber
                kbIds = @(Get-UpdateKBIDs $u)
                title = [string]$u.Title
                resultCode = $code
                result = $resultName
            }
            if ($hr) { $entry['hresult'] = $hr }
            if ($code -ne 2 -and $code -ne 3) {
                $hrSuffix = ''
                if ($hr) { $hrSuffix = " ($hr)" }
                $entry['error'] = "Windows Update returned result code $code$hrSuffix"
            }
            $results += [pscustomobject]$entry
        }
    }

    $succeeded = @($results | Where-Object { $_.result -eq 'succeeded' })
    $applied = @($results | Where-Object { $_.result -eq 'succeeded' -or $_.result -eq 'succeededWithErrors' })
    $problem = @($results | Where-Object { $_.result -eq 'failed' -or $_.result -eq 'aborted' -or $_.result -eq 'succeededWithErrors' })
    $skipped = @($results | Where-Object { $_.result -eq 'skipped' })
    $status = 'succeeded'
    if ($problem.Count -gt 0 -and $applied.Count -eq 0) {
        $status = 'failed'
    } elseif ($problem.Count -gt 0) {
        $status = 'partial'
    }
    $message = if ($status -eq 'succeeded' -and $succeeded.Count -eq 0 -and $skipped.Count -gt 0) {
        'Selected updates were already installed or are no longer applicable.'
    } elseif ($status -eq 'succeeded') {
        "Installed $($succeeded.Count) update(s)."
    } elseif ($status -eq 'partial') {
        "Applied $($applied.Count) of $($results.Count) selected update(s); some results need attention."
    } else {
        'No updates were installed.'
    }
    $errorText = ''
    if ($problem.Count -gt 0) {
        $messages = @()
        foreach ($p in $problem) {
            if ($p.error) { $messages += [string]$p.error }
        }
        $errorText = ($messages | Select-Object -Unique) -join '; '
    }

    $final = @{
        event = 'result'
        status = $status
        rebootRequired = [bool]$rebootRequired
        results = @($results)
        message = $message
    }
    if ($errorText) { $final['error'] = $errorText }
    Emit-Event ([pscustomobject]$final)
} catch {
    $message = $_.Exception.Message
    $hresult = Get-HResultFromException $_.Exception
    if ($hresult) { $message = "$message ($hresult)" }
    Emit-Event ([pscustomobject]@{
        event = 'result'
        status = 'failed'
        rebootRequired = [bool]$rebootRequired
        results = @($results)
        message = 'Package installation failed.'
        error = $message
    })
}
