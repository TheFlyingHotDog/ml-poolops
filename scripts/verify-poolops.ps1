<#
.SYNOPSIS
  ML-PoolOps Windows 11 OS-Level Verification & Pre-Flight Smoke Script
.DESCRIPTION
  Verifies at the Windows 11 OS level that:
    1. The packaged Windows 11 NSIS installer (release\ML-PoolOps-Setup-<Version>-x64.exe) exists.
    2. Windows Defender Firewall rules for ML-PoolOps / node-daemon.exe (P2P TCP 3031) are registered.
    3. Start Menu and Desktop shortcuts for ML-PoolOps exist.
    4. %LOCALAPPDATA%\ML-PoolOps\user-data\ is strictly isolated outside C:\ML_PoolOps (and the repo root)
       with zero .mlvault, .env, wallet DBs, or RPC cookies inside the application directory.
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\verify-poolops.ps1
#>

[CmdletBinding()]
param(
  [string]$RepoRoot = "",
  [string]$Version = "",
  [string]$ExpectedInstallRoot = "C:\ML_PoolOps"
)

$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($RepoRoot)) {
  if ($PSScriptRoot) {
    $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
  } else {
    $RepoRoot = (Get-Location).Path
  }
} else {
  if (Test-Path $RepoRoot) {
    $RepoRoot = (Resolve-Path $RepoRoot).Path
  }
}

if ([string]::IsNullOrWhiteSpace($Version)) {
  $pkgPath = Join-Path $RepoRoot "package.json"
  if (Test-Path -LiteralPath $pkgPath -PathType Leaf) {
    try {
      $pkgObj = Get-Content -LiteralPath $pkgPath -Raw | ConvertFrom-Json
      if ($pkgObj.version) {
        $Version = [string]$pkgObj.version
      }
    } catch {}
  }
  if ([string]::IsNullOrWhiteSpace($Version)) {
    $Version = "1.7.13"
  }
}

$results = New-Object System.Collections.Generic.List[object]

function Add-CheckResult {
  param(
    [string]$Id,
    [string]$Title,
    [ValidateSet("PASS", "WARN", "FAIL")]
    [string]$Status,
    [string]$Detail
  )
  $results.Add([PSCustomObject]@{
    Id     = $Id
    Title  = $Title
    Status = $Status
    Detail = $Detail
  })
  $color = switch ($Status) {
    "PASS" { "Green" }
    "WARN" { "Yellow" }
    "FAIL" { "Red" }
  }
  Write-Host ("[{0}] {1}" -f $Status, $Title) -ForegroundColor $color
  Write-Host ("       {0}" -f $Detail) -ForegroundColor Gray
}

function Join-PathIfBasePresent {
  param(
    [string]$BasePath,
    [string]$ChildPath
  )
  if ([string]::IsNullOrWhiteSpace($BasePath) -or [string]::IsNullOrWhiteSpace($ChildPath)) {
    return $null
  }
  return (Join-Path $BasePath $ChildPath)
}

function Test-PathIsWithin {
  param(
    [string]$CandidatePath,
    [string]$ParentPath
  )
  if ([string]::IsNullOrWhiteSpace($CandidatePath) -or [string]::IsNullOrWhiteSpace($ParentPath)) {
    return $false
  }
  $normCandidate = [System.IO.Path]::GetFullPath($CandidatePath).TrimEnd('\', '/').ToLowerInvariant()
  $normParent = [System.IO.Path]::GetFullPath($ParentPath).TrimEnd('\', '/').ToLowerInvariant()
  if ($normCandidate -eq $normParent) { return $true }
  return $normCandidate.StartsWith($normParent + "\")
}

Write-Host ""
Write-Host "==================================================================" -ForegroundColor Cyan
Write-Host "  ML-PoolOps -- Windows 11 OS-Level Verification Script" -ForegroundColor Cyan
Write-Host "==================================================================" -ForegroundColor Cyan
Write-Host ("  Repo Root:           {0}" -f $RepoRoot) -ForegroundColor DarkGray
Write-Host ("  Expected App Root:   {0}" -f $ExpectedInstallRoot) -ForegroundColor DarkGray
Write-Host ("  Target Version:      v{0}" -f $Version) -ForegroundColor DarkGray
Write-Host ""

# ------------------------------------------------------------------
# 1. Packaged Windows 11 Installer Executable Check
# ------------------------------------------------------------------
$installerName = "ML-PoolOps-Setup-$Version-x64.exe"
$candidateInstallerPaths = @(
  (Join-Path $RepoRoot "release\$installerName"),
  (Join-Path $ExpectedInstallRoot "release\$installerName")
) | Select-Object -Unique

$foundInstaller = $candidateInstallerPaths | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
if ($foundInstaller) {
  $fileInfo = Get-Item -LiteralPath $foundInstaller
  $sizeMb = [math]::Round($fileInfo.Length / 1MB, 2)
  $sha256 = (Get-FileHash -LiteralPath $foundInstaller -Algorithm SHA256).Hash.ToLowerInvariant()
  Add-CheckResult -Id "installer-exe" `
    -Title "Windows 11 Installer Artifact ($installerName)" `
    -Status "PASS" `
    -Detail ("Found {0} ({1} MB | SHA-256: {2}...)" -f $foundInstaller, $sizeMb, $sha256.Substring(0, 16))
} else {
  Add-CheckResult -Id "installer-exe" `
    -Title "Windows 11 Installer Artifact ($installerName)" `
    -Status "FAIL" `
    -Detail ("Missing {0}. Build the Windows installer first with: npm run dist:win" -f ($candidateInstallerPaths -join " or "))
}

# ------------------------------------------------------------------
# 2. Windows Defender Firewall Rule Check (ML-PoolOps / node-daemon.exe)
# ------------------------------------------------------------------
try {
  $matchingRules = @()
  $allRules = Get-NetFirewallRule -ErrorAction Stop | Where-Object {
    $_.DisplayName -like "*ML-PoolOps*" -or $_.DisplayName -like "*node-daemon*"
  }
  foreach ($rule in $allRules) {
    $appFilter = Get-NetFirewallApplicationFilter -AssociatedNetFirewallRule $rule -ErrorAction SilentlyContinue
    $portFilter = Get-NetFirewallPortFilter -AssociatedNetFirewallRule $rule -ErrorAction SilentlyContinue
    if (
      ($rule.DisplayName -like "*ML-PoolOps*") -or
      ($appFilter -and $appFilter.Program -like "*node-daemon.exe*")
    ) {
      $matchingRules += [PSCustomObject]@{
        DisplayName = $rule.DisplayName
        Direction   = $rule.Direction
        Enabled     = $rule.Enabled
        Action      = $rule.Action
        Program     = if ($appFilter) { $appFilter.Program } else { "" }
        LocalPort   = if ($portFilter) { ($portFilter.LocalPort -join ",") } else { "" }
      }
    }
  }

  $activeNodeRule = $matchingRules | Where-Object {
    $_.Enabled -eq "True" -and $_.Action -eq "Allow" -and (
      $_.DisplayName -like "*ML-PoolOps*" -or $_.Program -like "*node-daemon.exe*"
    )
  }

  if ($activeNodeRule) {
    $summaryNames = ($activeNodeRule | ForEach-Object { "{0} [{1}, Port={2}]" -f $_.DisplayName, $_.Direction, $_.LocalPort }) -join "; "
    Add-CheckResult -Id "windows-firewall" `
      -Title "Windows Defender Firewall Rule (ML-PoolOps / node-daemon.exe)" `
      -Status "PASS" `
      -Detail ("Registered & enabled: {0}" -f $summaryNames)
  } else {
    Add-CheckResult -Id "windows-firewall" `
      -Title "Windows Defender Firewall Rule (ML-PoolOps / node-daemon.exe)" `
      -Status "FAIL" `
      -Detail 'No enabled Allow rule found for "ML-PoolOps" / node-daemon.exe (TCP 3031). Run the installer with elevation or register the P2P rule once.'
  }
} catch {
  Add-CheckResult -Id "windows-firewall" `
    -Title "Windows Defender Firewall Rule (ML-PoolOps / node-daemon.exe)" `
    -Status "FAIL" `
    -Detail ("Unable to query Windows Defender Firewall rules: {0}" -f $_.Exception.Message)
}

# ------------------------------------------------------------------
# 3. Start Menu & Desktop Shortcuts Check
# ------------------------------------------------------------------
$userDesktopDir = ""
try {
  $userDesktopDir = [Environment]::GetFolderPath("Desktop")
} catch {
  $userDesktopDir = ""
}

$startMenuCandidates = @(
  (Join-PathIfBasePresent $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Mintlayer\ML-PoolOps.lnk"),
  (Join-PathIfBasePresent $env:APPDATA "Microsoft\Windows\Start Menu\Programs\ML-PoolOps.lnk"),
  (Join-PathIfBasePresent $env:ProgramData "Microsoft\Windows\Start Menu\Programs\Mintlayer\ML-PoolOps.lnk"),
  (Join-PathIfBasePresent $env:ProgramData "Microsoft\Windows\Start Menu\Programs\ML-PoolOps.lnk")
) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }

$desktopCandidates = @(
  (Join-PathIfBasePresent $userDesktopDir "ML-PoolOps.lnk"),
  (Join-PathIfBasePresent $env:PUBLIC "Desktop\ML-PoolOps.lnk")
) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }

$foundStartMenu = $startMenuCandidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
$foundDesktop = $desktopCandidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1

if ($foundStartMenu -and $foundDesktop) {
  Add-CheckResult -Id "windows-shortcuts" `
    -Title "Start Menu & Desktop Shortcuts (ML-PoolOps)" `
    -Status "PASS" `
    -Detail ("Start Menu: {0} | Desktop: {1}" -f $foundStartMenu, $foundDesktop)
} else {
  $missing = @()
  if (-not $foundStartMenu) { $missing += "Start Menu shortcut (Mintlayer\ML-PoolOps.lnk)" }
  if (-not $foundDesktop) { $missing += "Desktop shortcut (ML-PoolOps.lnk)" }
  Add-CheckResult -Id "windows-shortcuts" `
    -Title "Start Menu & Desktop Shortcuts (ML-PoolOps)" `
    -Status "FAIL" `
    -Detail ("Missing: {0}. Run {1} to install Windows 11 shortcuts." -f ($missing -join ", "), $installerName)
}

# ------------------------------------------------------------------
# 4. Isolated %LOCALAPPDATA%\ML-PoolOps\user-data\ & Zero-Leak App Folder Check
# ------------------------------------------------------------------
$localAppDataDir = $env:LOCALAPPDATA
if ([string]::IsNullOrWhiteSpace($localAppDataDir)) {
  try {
    $localAppDataDir = [Environment]::GetFolderPath("LocalApplicationData")
  } catch {
    $localAppDataDir = ""
  }
}
$userDataDir = Join-PathIfBasePresent $localAppDataDir "ML-PoolOps\user-data"
$isolatedFromExpected = (-not [string]::IsNullOrWhiteSpace($userDataDir)) -and (-not (Test-PathIsWithin -CandidatePath $userDataDir -ParentPath $ExpectedInstallRoot))
$isolatedFromRepo = (-not [string]::IsNullOrWhiteSpace($userDataDir)) -and (-not (Test-PathIsWithin -CandidatePath $userDataDir -ParentPath $RepoRoot))
$userDataExists = (-not [string]::IsNullOrWhiteSpace($userDataDir)) -and (Test-Path -LiteralPath $userDataDir -PathType Container)

$scanRoots = @($RepoRoot)
if ((Test-Path -LiteralPath $ExpectedInstallRoot -PathType Container) -and ($ExpectedInstallRoot.ToLowerInvariant() -ne $RepoRoot.ToLowerInvariant())) {
  $scanRoots += $ExpectedInstallRoot
}

$leakedArtifacts = New-Object System.Collections.Generic.List[string]
$sensitivePatterns = @("*.mlvault", ".env", ".env.*", "*-rpc-cookie", "*.dat", "*.db", "*.sqlite", "*.sqlite3", "*.key", "companion-interop.json", "RECOVERY_INSTRUCTIONS.txt")

foreach ($root in $scanRoots) {
  if (-not (Test-Path -LiteralPath $root -PathType Container)) { continue }
  $appUserData = Join-Path $root "user-data"
  if (Test-Path -LiteralPath $appUserData) {
    $leakedArtifacts.Add($appUserData)
  }
  foreach ($pattern in $sensitivePatterns) {
    $hits = Get-ChildItem -LiteralPath $root -Filter $pattern -Recurse -Force -ErrorAction SilentlyContinue | Where-Object {
      $_.FullName -notmatch "\\(node_modules|\.git|dist|dist-server|dist-electron|release)\\" -and
      $_.Name -ne ".env.example"
    }
    foreach ($hit in $hits) {
      $leakedArtifacts.Add($hit.FullName)
    }
  }
}

if ($isolatedFromExpected -and $isolatedFromRepo -and $leakedArtifacts.Count -eq 0) {
  $dirNote = if ($userDataExists) { "directory exists" } else { "directory will be created on first launch" }
  Add-CheckResult -Id "isolated-user-data" `
    -Title "Isolated %LOCALAPPDATA%\ML-PoolOps\user-data\ Separation" `
    -Status "PASS" `
    -Detail ("{0} ({1}) is strictly isolated outside {2} and {3}; 0 leaked secrets/vault/cookie files found in app folders." -f $userDataDir, $dirNote, $ExpectedInstallRoot, $RepoRoot)
} else {
  $issues = @()
  if (-not $isolatedFromExpected) { $issues += "user-data overlaps $ExpectedInstallRoot" }
  if (-not $isolatedFromRepo) { $issues += "user-data overlaps $RepoRoot" }
  if ($leakedArtifacts.Count -gt 0) {
    $preview = ($leakedArtifacts | Select-Object -First 5) -join ", "
    $issues += ("found {0} sensitive file(s) inside app directory ({1})" -f $leakedArtifacts.Count, $preview)
  }
  Add-CheckResult -Id "isolated-user-data" `
    -Title "Isolated %LOCALAPPDATA%\ML-PoolOps\user-data\ Separation" `
    -Status "FAIL" `
    -Detail ($issues -join "; ")
}

# ------------------------------------------------------------------
# Summary & Exit Code
# ------------------------------------------------------------------
$passCount = @($results | Where-Object { $_.Status -eq "PASS" }).Count
$failCount = @($results | Where-Object { $_.Status -eq "FAIL" }).Count

Write-Host ""
Write-Host "==================================================================" -ForegroundColor Cyan
if ($failCount -eq 0) {
  Write-Host ("  ALL {0}/{1} WINDOWS 11 OS CHECKS PASSED" -f $passCount, $results.Count) -ForegroundColor Green
  Write-Host "==================================================================" -ForegroundColor Cyan
  exit 0
} else {
  Write-Host ("  {0} PASSED | {1} FAILED (out of {2} checks)" -f $passCount, $failCount, $results.Count) -ForegroundColor Red
  Write-Host "==================================================================" -ForegroundColor Cyan
  exit 1
}
