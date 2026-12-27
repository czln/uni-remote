#Requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [ValidateSet("install", "uninstall", "status")]
    [string]$Action = "status",
    [string]$VddDir = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
if ([string]::IsNullOrWhiteSpace($VddDir)) {
    $VddDir = Join-Path $RepoRoot "work\native\vdd"
}

$setupExe = Join-Path $VddDir "UniVddSetup.exe"
$infPath = Join-Path $VddDir "UniVdd.inf"
$cerPath = Join-Path $VddDir "UniVdd.cer"

if (-not (Test-Path -LiteralPath $setupExe)) {
    throw "UniVddSetup.exe not found at $setupExe. Run scripts\build-win-vdd.ps1 first."
}

function Assert-Admin {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw "Action '$Action' requires Administrator privileges."
    }
}

function Import-CertIdempotent {
    param([string]$CertFile, [string]$StoreLocation)
    $x509 = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($CertFile)
    $existing = Get-ChildItem -Path $StoreLocation -ErrorAction SilentlyContinue |
        Where-Object { $_.Thumbprint -eq $x509.Thumbprint } |
        Select-Object -First 1
    if ($existing) {
        Write-Host "[install-win-vdd] Certificate $($x509.Thumbprint) already in $StoreLocation"
        return
    }
    Write-Host "[install-win-vdd] Importing certificate $($x509.Thumbprint) into $StoreLocation"
    Import-Certificate -FilePath $CertFile -CertStoreLocation $StoreLocation | Out-Null
}

switch ($Action) {
    "status" {
        & $setupExe status
        exit $LASTEXITCODE
    }
    "install" {
        Assert-Admin
        if (-not (Test-Path -LiteralPath $infPath)) {
            throw "UniVdd.inf not found at $infPath"
        }
        if (-not (Test-Path -LiteralPath $cerPath)) {
            throw "UniVdd.cer not found at $cerPath"
        }
        Import-CertIdempotent -CertFile $cerPath -StoreLocation "Cert:\LocalMachine\Root"
        Import-CertIdempotent -CertFile $cerPath -StoreLocation "Cert:\LocalMachine\TrustedPublisher"
        Write-Host "[install-win-vdd] Installing $infPath via UniVddSetup.exe..."
        & $setupExe install $infPath
        exit $LASTEXITCODE
    }
    "uninstall" {
        Assert-Admin
        Write-Host "[install-win-vdd] Uninstalling UniVdd via UniVddSetup.exe..."
        & $setupExe uninstall
        exit $LASTEXITCODE
    }
}
