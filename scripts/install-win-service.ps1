#Requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [ValidateSet("status", "install", "start", "stop", "uninstall")]
    [string]$Action = "status",
    [string]$ServiceExe = "",
    [string]$ElectronExe = "",
    [string]$AppDir = "",
    [string]$ImportFrom = "",
    [string]$ExportTo = "",
    [switch]$Start,
    [switch]$Purge,
    [switch]$NoImport
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path

function Resolve-ServiceExe {
    param([string]$Explicit)
    if (-not [string]::IsNullOrWhiteSpace($Explicit)) {
        if (-not (Test-Path -LiteralPath $Explicit)) {
            throw "UniRemoteService.exe not found at $Explicit"
        }
        return (Resolve-Path -LiteralPath $Explicit).Path
    }

    $candidates = @(
        (Join-Path $RepoRoot "work\native\UniRemoteService.exe"),
        (Join-Path $RepoRoot "work\native\win-build\UniRemoteService.exe"),
        (Join-Path $RepoRoot "work\native\win-build\Release\UniRemoteService.exe"),
        (Join-Path $RepoRoot "resources\UniRemoteService.exe")
    )
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate) {
            return (Resolve-Path -LiteralPath $candidate).Path
        }
    }
    throw "UniRemoteService.exe not found. Build native\win via CMake first (checked: $($candidates -join ', '))."
}

function Assert-Admin {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw "Action '$Action' requires Administrator privileges."
    }
}

$exe = Resolve-ServiceExe -Explicit $ServiceExe
$cliArgs = New-Object System.Collections.Generic.List[string]
$cliArgs.Add($Action)

switch ($Action) {
    "status" {
        # Unprivileged read-only query.
    }
    "install" {
        Assert-Admin
        if (-not [string]::IsNullOrWhiteSpace($ElectronExe)) {
            $cliArgs.Add("--electron")
            $cliArgs.Add($ElectronExe)
        } else {
            $devElectron = Join-Path $RepoRoot "node_modules\electron\dist\electron.exe"
            if (Test-Path -LiteralPath $devElectron) {
                $cliArgs.Add("--electron")
                $cliArgs.Add($devElectron)
                if ([string]::IsNullOrWhiteSpace($AppDir)) {
                    $AppDir = $RepoRoot
                }
            }
        }
        if (-not [string]::IsNullOrWhiteSpace($AppDir)) {
            $cliArgs.Add("--app")
            $cliArgs.Add($AppDir)
        }
        if (-not $NoImport) {
            $importDir = $ImportFrom
            if ([string]::IsNullOrWhiteSpace($importDir) -and -not [string]::IsNullOrWhiteSpace($env:APPDATA)) {
                $defaultUserData = Join-Path $env:APPDATA "Uni Remote"
                if (Test-Path -LiteralPath $defaultUserData) {
                    $importDir = $defaultUserData
                }
            }
            if (-not [string]::IsNullOrWhiteSpace($importDir)) {
                $cliArgs.Add("--import-from")
                $cliArgs.Add($importDir)
            }
        }
        if ($Start) {
            $cliArgs.Add("--start")
        }
    }
    "start" {
        Assert-Admin
    }
    "stop" {
        Assert-Admin
        if (-not [string]::IsNullOrWhiteSpace($ExportTo)) {
            $cliArgs.Add("--export-to")
            $cliArgs.Add($ExportTo)
        }
    }
    "uninstall" {
        Assert-Admin
        if (-not [string]::IsNullOrWhiteSpace($ExportTo)) {
            $cliArgs.Add("--export-to")
            $cliArgs.Add($ExportTo)
        }
        if ($Purge) {
            $cliArgs.Add("--purge")
        }
    }
}

& $exe @cliArgs
exit $LASTEXITCODE
