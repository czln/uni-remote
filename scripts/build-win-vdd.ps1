#Requires -Version 5.1
[CmdletBinding()]
param(
    [string]$OutDir = "",
    [string]$CertSubject = "CN=Uni Remote Local Virtual Display",
    [string]$UmdfVersion = "2.33",
    [string]$IddCxVersion = "1.10",
    [switch]$SkipSign
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$VddSrcDir = Join-Path $RepoRoot "native\win\vdd"
if ([string]::IsNullOrWhiteSpace($OutDir)) {
    $OutDir = Join-Path $RepoRoot "work\native\vdd"
}

function Write-Step {
    param([string]$Message)
    Write-Host "[build-win-vdd] $Message" -ForegroundColor Cyan
}

function Find-VcVars64 {
    $candidates = @(
        "D:\Programes\VSBuildTools\VC\Auxiliary\Build\vcvars64.bat",
        "C:\Program Files\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat",
        "C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat",
        "C:\Program Files\Microsoft Visual Studio\2022\Professional\VC\Auxiliary\Build\vcvars64.bat",
        "C:\Program Files\Microsoft Visual Studio\2022\Enterprise\VC\Auxiliary\Build\vcvars64.bat",
        "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat"
    )
    foreach ($p in $candidates) {
        if (Test-Path -LiteralPath $p) { return $p }
    }

    $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
    if (Test-Path -LiteralPath $vswhere) {
        $installPath = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2>$null
        if (-not [string]::IsNullOrWhiteSpace($installPath)) {
            $bat = Join-Path $installPath.Trim() "VC\Auxiliary\Build\vcvars64.bat"
            if (Test-Path -LiteralPath $bat) { return $bat }
        }
    }

    throw "Could not locate VS 2022 vcvars64.bat (checked D:\Programes\VSBuildTools, Program Files, vswhere)."
}

function Import-VcVarsEnvironment {
    param([string]$VcVarsBat)
    Write-Step "Importing x64 MSVC environment from $VcVarsBat"
    $envDump = cmd.exe /d /c "`"$VcVarsBat`" >nul && set"
    if ($LASTEXITCODE -ne 0) {
        throw "vcvars64.bat exited with code $LASTEXITCODE"
    }
    foreach ($line in $envDump) {
        $eq = $line.IndexOf('=')
        if ($eq -gt 0) {
            $name = $line.Substring(0, $eq)
            $val = $line.Substring($eq + 1)
            [System.Environment]::SetEnvironmentVariable($name, $val, "Process")
        }
    }
}

function Find-WdkLayout {
    param([string]$WantedUmdf, [string]$WantedIddCx)

    $kitRoots = @(
        @(
            "D:\Programes\WindowsKits\10",
            "D:\Programes\WDK\10",
            "D:\Programes\WDK",
            "C:\Program Files (x86)\Windows Kits\10",
            "C:\Program Files\Windows Kits\10"
        ) | Where-Object { Test-Path -LiteralPath $_ }
    )

    if ($kitRoots.Count -eq 0) {
        throw "No Windows Kits / WDK 10 root found."
    }

    $selectedKit = $null
    $selectedSdkVer = $null
    $iddcxIncDir = $null
    $iddcxStubLib = $null

    foreach ($kit in $kitRoots) {
        $incBase = Join-Path $kit "Include"
        if (-not (Test-Path -LiteralPath $incBase)) { continue }

        $sdkDirs = @(Get-ChildItem -LiteralPath $incBase -Directory |
            Where-Object { $_.Name -match '^\d+\.\d+\.\d+\.\d+$' } |
            Sort-Object { [version]$_.Name } -Descending)

        foreach ($sd in $sdkDirs) {
            $ver = $sd.Name
            $candInc = Join-Path $kit "Include\$ver\um\iddcx\$WantedIddCx"
            $candLib = Join-Path $kit "Lib\$ver\um\x64\iddcx\$WantedIddCx\iddcxstub.lib"
            if ((Test-Path -LiteralPath (Join-Path $candInc "IddCx.h")) -and (Test-Path -LiteralPath $candLib)) {
                $selectedKit = $kit
                $selectedSdkVer = $ver
                $iddcxIncDir = $candInc
                $iddcxStubLib = $candLib
                break
            }
        }
        if ($selectedKit) { break }
    }

    if (-not $selectedKit) {
        throw "Could not find WDK IddCx $WantedIddCx headers/libs (IddCx.h + iddcxstub.lib) under: $($kitRoots -join ', ')"
    }

    # Resolve UMDF 2 headers & x64 stub library (prefer requested version, fallback to 2.15 / 2.33 / highest).
    $wdfUmdfBase = Join-Path $selectedKit "Include\wdf\umdf"
    $umdfCandidates = @(@($WantedUmdf, "2.33", "2.35", "2.31") | Select-Object -Unique)
    $resolvedUmdfVer = $null
    $wdfUmdfIncDir = $null
    $wdfUmdfStubLib = $null

    foreach ($uv in $umdfCandidates) {
        $ci = Join-Path $wdfUmdfBase $uv
        $cl = Join-Path $selectedKit "Lib\wdf\umdf\x64\$uv\WdfDriverStubUm.lib"
        if ((Test-Path -LiteralPath (Join-Path $ci "wdf.h")) -and (Test-Path -LiteralPath $cl)) {
            $resolvedUmdfVer = $uv
            $wdfUmdfIncDir = $ci
            $wdfUmdfStubLib = $cl
            break
        }
    }
    if (-not $resolvedUmdfVer -and (Test-Path -LiteralPath $wdfUmdfBase)) {
        $dirs = @(Get-ChildItem -LiteralPath $wdfUmdfBase -Directory | Sort-Object Name -Descending)
        foreach ($d in $dirs) {
            $cl = Join-Path $selectedKit "Lib\wdf\umdf\x64\$($d.Name)\WdfDriverStubUm.lib"
            if ((Test-Path -LiteralPath (Join-Path $d.FullName "wdf.h")) -and (Test-Path -LiteralPath $cl)) {
                $resolvedUmdfVer = $d.Name
                $wdfUmdfIncDir = $d.FullName
                $wdfUmdfStubLib = $cl
                break
            }
        }
    }
    if (-not $resolvedUmdfVer) {
        throw "Could not find UMDF 2 wdf.h + WdfDriverStubUm.lib under $selectedKit"
    }

    # Locate Inf2Cat.exe (x86-only in WDK 10.0.26100; check both x86 and x64 across bin versions).
    $inf2catCandidates = @(
        (Join-Path $selectedKit "bin\$selectedSdkVer\x86\Inf2Cat.exe"),
        (Join-Path $selectedKit "bin\$selectedSdkVer\x64\Inf2Cat.exe"),
        (Join-Path $selectedKit "bin\x86\Inf2Cat.exe"),
        (Join-Path $selectedKit "bin\x64\Inf2Cat.exe")
    )
    $inf2catExe = $inf2catCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    if (-not $inf2catExe) {
        $found = Get-ChildItem -Path (Join-Path $selectedKit "bin") -Filter "Inf2Cat.exe" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($found) { $inf2catExe = $found.FullName }
    }
    if (-not $inf2catExe) {
        throw "Could not locate Inf2Cat.exe under $selectedKit\bin"
    }

    # Locate signtool.exe (prefer x64 then x86).
    $signtoolCandidates = @(
        (Join-Path $selectedKit "bin\$selectedSdkVer\x64\signtool.exe"),
        (Join-Path $selectedKit "bin\$selectedSdkVer\x86\signtool.exe"),
        (Join-Path $selectedKit "bin\x64\signtool.exe"),
        (Join-Path $selectedKit "bin\x86\signtool.exe")
    )
    $signtoolExe = $signtoolCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    if (-not $signtoolExe) {
        $found = Get-ChildItem -Path (Join-Path $selectedKit "bin") -Filter "signtool.exe" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($found) { $signtoolExe = $found.FullName }
    }
    if (-not $signtoolExe) {
        throw "Could not locate signtool.exe under $selectedKit\bin"
    }

    $umdfParts = $resolvedUmdfVer.Split('.')
    $iddParts = $WantedIddCx.Split('.')

    return [PSCustomObject]@{
        KitRoot        = $selectedKit
        SdkVersion     = $selectedSdkVer
        UmIncDir       = Join-Path $selectedKit "Include\$selectedSdkVer\um"
        SharedIncDir   = Join-Path $selectedKit "Include\$selectedSdkVer\shared"
        UcrtIncDir     = Join-Path $selectedKit "Include\$selectedSdkVer\ucrt"
        UmLibDir       = Join-Path $selectedKit "Lib\$selectedSdkVer\um\x64"
        UcrtLibDir     = Join-Path $selectedKit "Lib\$selectedSdkVer\ucrt\x64"
        IddCxIncDir    = $iddcxIncDir
        IddCxStubLib   = $iddcxStubLib
        IddCxMajor     = [int]$iddParts[0]
        IddCxMinor     = [int]$iddParts[1]
        UmdfVersion    = $resolvedUmdfVer
        UmdfMajor      = [int]$umdfParts[0]
        UmdfMinor      = [int]$umdfParts[1]
        WdfUmdfIncDir  = $wdfUmdfIncDir
        WdfUmdfStubLib = $wdfUmdfStubLib
        Inf2CatExe     = $inf2catExe
        SignToolExe    = $signtoolExe
    }
}

function Get-OrCreateLocalCodeSigningCert {
    param([string]$Subject)

    $now = Get-Date
    $storePath = "Cert:\CurrentUser\My"
    $existing = Get-ChildItem -Path $storePath -ErrorAction SilentlyContinue |
        Where-Object {
            $_.Subject -eq $Subject -and
            $_.HasPrivateKey -and
            $_.NotAfter -gt $now.AddDays(30) -and
            $_.EnhancedKeyUsageList -and
            ($_.EnhancedKeyUsageList | Where-Object { $_.ObjectId -eq "1.3.6.1.5.5.7.3.3" })
        } |
        Sort-Object NotAfter -Descending |
        Select-Object -First 1

    if ($existing) {
        Write-Step "Reusing local code-signing cert: $($existing.Thumbprint) (expires $($existing.NotAfter.ToString('yyyy-MM-dd')))"
        return $existing
    }

    Write-Step "Creating new local SHA-256 code-signing certificate ($Subject)"
    $cert = New-SelfSignedCertificate `
        -Type CodeSigningCert `
        -Subject $Subject `
        -FriendlyName "Uni Remote Local Virtual Display" `
        -KeyAlgorithm RSA `
        -KeyLength 3072 `
        -HashAlgorithm SHA256 `
        -KeyExportPolicy Exportable `
        -CertStoreLocation $storePath `
        -NotAfter $now.AddYears(10)
    Write-Step "Created certificate thumbprint: $($cert.Thumbprint)"
    return $cert
}

# ============================================================================
# Main Build Pipeline
# ============================================================================

$vcvars = Find-VcVars64
Import-VcVarsEnvironment -VcVarsBat $vcvars

$wdk = Find-WdkLayout -WantedUmdf $UmdfVersion -WantedIddCx $IddCxVersion
Write-Step "WDK Root   : $($wdk.KitRoot) (SDK $($wdk.SdkVersion))"
Write-Step "UMDF 2     : $($wdk.UmdfVersion) ($($wdk.WdfUmdfIncDir))"
Write-Step "IddCx      : $($wdk.IddCxMajor).$($wdk.IddCxMinor) ($($wdk.IddCxIncDir))"
Write-Step "Inf2Cat    : $($wdk.Inf2CatExe)"
Write-Step "SignTool   : $($wdk.SignToolExe)"

$tmpDir = Join-Path $RepoRoot "work\native\vdd-build-tmp"
$catStageDir = Join-Path $tmpDir "cat-stage"
if (Test-Path -LiteralPath $tmpDir) {
    Remove-Item -LiteralPath $tmpDir -Recurse -Force
}
New-Item -ItemType Directory -Path $catStageDir -Force | Out-Null
New-Item -ItemType Directory -Path $OutDir -Force | Out-Null

$driverSrc = Join-Path $VddSrcDir "UniVddDriver.cpp"
$setupSrc = Join-Path $VddSrcDir "UniVddSetup.cpp"
$infTemplate = Join-Path $VddSrcDir "UniVdd.inf"

$driverObj = Join-Path $tmpDir "UniVddDriver.obj"
$setupObj = Join-Path $tmpDir "UniVddSetup.obj"
$stagedDll = Join-Path $catStageDir "UniVdd.dll"
$stagedInf = Join-Path $catStageDir "UniVdd.inf"
$stagedCat = Join-Path $catStageDir "univdd.cat"
$outDll = Join-Path $OutDir "UniVdd.dll"
$outInf = Join-Path $OutDir "UniVdd.inf"
$outCat = Join-Path $OutDir "univdd.cat"
$outCer = Join-Path $OutDir "UniVdd.cer"
$outSetup = Join-Path $OutDir "UniVddSetup.exe"

# 1. Compile & link UniVdd.dll (UMDF 2 + IddCx DLL, static /MT CRT).
Write-Step "Compiling UniVddDriver.cpp..."
& cl.exe /nologo /c /O2 /MT /std:c++20 /EHsc /W4 /wd4201 /utf-8 /permissive- /GS /guard:cf `
    /external:W0 `
    /DUNICODE /D_UNICODE /DWIN32_LEAN_AND_MEAN /DNOMINMAX `
    "/DUMDF_VERSION_MAJOR=$($wdk.UmdfMajor)" `
    "/DUMDF_VERSION_MINOR=$($wdk.UmdfMinor)" `
    "/DIDDCX_VERSION_MAJOR=$($wdk.IddCxMajor)" `
    "/DIDDCX_VERSION_MINOR=$($wdk.IddCxMinor)" `
    "/external:I$($wdk.WdfUmdfIncDir)" `
    "/external:I$($wdk.IddCxIncDir)" `
    "/external:I$($wdk.UmIncDir)" `
    "/external:I$($wdk.SharedIncDir)" `
    "/external:I$($wdk.UcrtIncDir)" `
    "/I$VddSrcDir" `
    "/Fo$driverObj" `
    "$driverSrc"
if ($LASTEXITCODE -ne 0) {
    throw "cl.exe failed compiling UniVddDriver.cpp (exit $LASTEXITCODE)"
}

Write-Step "Linking UniVdd.dll..."
& link.exe /nologo /DLL /MACHINE:X64 /OPT:REF /OPT:ICF /DYNAMICBASE /NXCOMPAT /GUARD:CF `
    /EXPORT:FxDriverEntryUm `
    "/LIBPATH:$($wdk.UmLibDir)" `
    "/LIBPATH:$($wdk.UcrtLibDir)" `
    "$driverObj" `
    "$($wdk.IddCxStubLib)" `
    "$($wdk.WdfUmdfStubLib)" `
    d3d11.lib dxgi.lib ntdll.lib kernel32.lib advapi32.lib ole32.lib uuid.lib `
    "/OUT:$stagedDll"
if ($LASTEXITCODE -ne 0) {
    throw "link.exe failed linking UniVdd.dll (exit $LASTEXITCODE)"
}

# Verify FxDriverEntryUm is exported so WUDFHost.exe can load UniVdd.dll.
$dumpbin = Get-Command dumpbin.exe -ErrorAction SilentlyContinue
if ($dumpbin) {
    $exports = & dumpbin.exe /nologo /EXPORTS "$stagedDll"
    if (-not ($exports | Select-String -SimpleMatch "FxDriverEntryUm")) {
        throw "Verification failed: UniVdd.dll does not export FxDriverEntryUm!"
    }
    Write-Step "Verified UniVdd.dll exports FxDriverEntryUm"
}

# 2. Compile & link standalone UniVddSetup.exe (static /MT CRT).
Write-Step "Compiling and linking UniVddSetup.exe..."
& cl.exe /nologo /O2 /MT /std:c++20 /EHsc /W4 /wd4201 /utf-8 /permissive- /GS /guard:cf `
    /DUNICODE /D_UNICODE /DWIN32_LEAN_AND_MEAN /DNOMINMAX `
    "/I$($wdk.UmIncDir)" `
    "/I$($wdk.SharedIncDir)" `
    "/I$($wdk.UcrtIncDir)" `
    "/I$VddSrcDir" `
    "/Fo$setupObj" `
    "/Fe$outSetup" `
    "$setupSrc" `
    /link /nologo /MACHINE:X64 /OPT:REF /OPT:ICF /DYNAMICBASE /NXCOMPAT /GUARD:CF `
    "/LIBPATH:$($wdk.UmLibDir)" `
    "/LIBPATH:$($wdk.UcrtLibDir)" `
    setupapi.lib newdev.lib cfgmgr32.lib advapi32.lib kernel32.lib
if ($LASTEXITCODE -ne 0) {
    throw "Failed building UniVddSetup.exe (exit $LASTEXITCODE)"
}

# 3. Stage UniVdd.inf with build-date DriverVer and matched UmdfLibraryVersion.
Write-Step "Staging UniVdd.inf (UmdfLibraryVersion=$($wdk.UmdfVersion).0)..."
$driverDate = (Get-Date).ToString("MM/dd/yyyy")
$infContent = Get-Content -LiteralPath $infTemplate -Raw -Encoding UTF8
$infContent = [regex]::Replace($infContent, '(?m)^DriverVer\s*=.*$', "DriverVer   = $driverDate,$($wdk.IddCxMajor).$($wdk.IddCxMinor).0.0")
$infContent = [regex]::Replace($infContent, '(?m)^UmdfLibraryVersion\s*=.*$', "UmdfLibraryVersion = $($wdk.UmdfVersion).0")
# Write ASCII/UTF-8 without BOM so Inf2Cat parses cleanly on all locales.
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($stagedInf, $infContent, $utf8NoBom)

# 4. Sign UniVdd.dll BEFORE Inf2Cat so univdd.cat hashes the final signed binary!
$cert = $null
if (-not $SkipSign) {
    $cert = Get-OrCreateLocalCodeSigningCert -Subject $CertSubject
    Export-Certificate -Cert $cert -FilePath $outCer -Type CERT -Force | Out-Null

    Write-Step "Signing UniVdd.dll with SHA-256 certificate $($cert.Thumbprint)..."
    & $wdk.SignToolExe sign /v /fd SHA256 /sha1 $cert.Thumbprint /s My "$stagedDll"
    if ($LASTEXITCODE -ne 0) {
        throw "signtool failed signing UniVdd.dll (exit $LASTEXITCODE)"
    }
}

# 5. Generate univdd.cat via Inf2Cat in the isolated cat-stage directory (contains only INF + DLL).
Write-Step "Running Inf2Cat to generate univdd.cat..."
& $wdk.Inf2CatExe "/driver:$catStageDir" "/os:10_VB_X64,10_GE_X64" /uselocaltime
if ($LASTEXITCODE -ne 0) {
    Write-Warning "Inf2Cat with 10_VB_X64,10_GE_X64 exited $LASTEXITCODE; retrying with /os:10_VB_X64..."
    & $wdk.Inf2CatExe "/driver:$catStageDir" "/os:10_VB_X64" /uselocaltime
    if ($LASTEXITCODE -ne 0) {
        throw "Inf2Cat failed generating univdd.cat (exit $LASTEXITCODE)"
    }
}
if (-not (Test-Path -LiteralPath $stagedCat)) {
    throw "Inf2Cat succeeded but expected catalog file was not created: $stagedCat"
}

# 6. Sign univdd.cat (and UniVddSetup.exe for tidy Authenticode metadata).
if (-not $SkipSign) {
    Write-Step "Signing univdd.cat..."
    & $wdk.SignToolExe sign /v /fd SHA256 /sha1 $cert.Thumbprint /s My "$stagedCat"
    if ($LASTEXITCODE -ne 0) {
        throw "signtool failed signing univdd.cat (exit $LASTEXITCODE)"
    }

    Write-Step "Signing UniVddSetup.exe..."
    & $wdk.SignToolExe sign /v /fd SHA256 /sha1 $cert.Thumbprint /s My "$outSetup"
    if ($LASTEXITCODE -ne 0) {
        throw "signtool failed signing UniVddSetup.exe (exit $LASTEXITCODE)"
    }
}

# 7. Stage final outputs into work/native/vdd/.
Copy-Item -LiteralPath $stagedDll -Destination $outDll -Force
Copy-Item -LiteralPath $stagedInf -Destination $outInf -Force
Copy-Item -LiteralPath $stagedCat -Destination $outCat -Force

# Clean temp directory.
Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue

Write-Step "Build complete! Staged artifacts in ${OutDir}:"
Get-ChildItem -LiteralPath $OutDir | Select-Object Name, Length, LastWriteTime | Format-Table -AutoSize
