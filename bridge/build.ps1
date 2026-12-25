param(
    [string]$BannerlordDir = $env:BANNERLORD_DIR,
    [switch]$SkipDeploy
)

$ErrorActionPreference = "Stop"

# No explicit path: look in the common Steam library locations
if (-not $BannerlordDir) {
    $BannerlordDir = foreach ($d in "C", "D", "E", "F", "G", "H", "I", "J") {
        foreach ($lib in "SteamLibrary", "Program Files (x86)\Steam", "Steam") {
            $candidate = "${d}:\$lib\steamapps\common\Mount & Blade II Bannerlord"
            if (Test-Path "$candidate\bin\Win64_Shipping_wEditor") { $candidate }
        }
    }
    $BannerlordDir = $BannerlordDir | Select-Object -First 1
    if (-not $BannerlordDir) {
        throw "Bannerlord not found. Pass -BannerlordDir or set BANNERLORD_DIR."
    }
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$wEditorBin = Join-Path $BannerlordDir "bin\Win64_Shipping_wEditor"
if (-not (Test-Path $wEditorBin)) {
    throw "Bannerlord Modding Kit bin folder not found: $wEditorBin"
}

# Locate Roslyn csc.exe (from Visual Studio) or fallback to .NET Framework csc.exe
$vsCsc = @()
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
if (Test-Path $vswhere) {
    $vsCsc = @(& $vswhere -latest -products * -find "MSBuild\Current\Bin\Roslyn\csc.exe")
}
$cscCandidates = $vsCsc + @(
    "${env:ProgramFiles}\Microsoft Visual Studio\2022\Community\MSBuild\Current\Bin\Roslyn\csc.exe",
    "${env:ProgramFiles}\Microsoft Visual Studio\2022\Professional\MSBuild\Current\Bin\Roslyn\csc.exe",
    "${env:ProgramFiles}\Microsoft Visual Studio\2022\Enterprise\MSBuild\Current\Bin\Roslyn\csc.exe",
    "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
)
$csc = $cscCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $csc) {
    throw "Could not find csc.exe to compile BannerlordEditorBridge."
}
Write-Host "Using compiler: $csc"

$outDir = Join-Path $scriptDir "dist"
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$outDll = Join-Path $outDir "BannerlordEditorBridge.dll"

$fxDir = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319"
$refs = @(
    (Join-Path $fxDir "mscorlib.dll"),
    (Join-Path $fxDir "System.dll"),
    (Join-Path $fxDir "System.Core.dll"),
    (Join-Path $fxDir "netstandard.dll"),
    (Join-Path $wEditorBin "Newtonsoft.Json.dll"),
    (Join-Path $wEditorBin "TaleWorlds.DotNet.dll"),
    (Join-Path $wEditorBin "TaleWorlds.Library.dll"),
    (Join-Path $wEditorBin "TaleWorlds.Engine.dll"),
    (Join-Path $wEditorBin "TaleWorlds.Core.dll"),
    (Join-Path $wEditorBin "TaleWorlds.MountAndBlade.dll")
)

foreach ($r in $refs) {
    if (-not (Test-Path $r)) {
        throw "Missing reference assembly: $r"
    }
}

$sources = Get-ChildItem (Join-Path $scriptDir "src") -Filter "*.cs" | Select-Object -ExpandProperty FullName
$argsList = @(
    "/nologo",
    "/target:library",
    "/platform:x64",
    "/optimize+",
    "/langversion:7.3",
    "/nostdlib+",
    "/out:$outDll"
)
foreach ($r in $refs) {
    $argsList += "/reference:$r"
}
$argsList += $sources

Write-Host "Compiling BannerlordEditorBridge.dll..."
& $csc @argsList
if ($LASTEXITCODE -ne 0) {
    throw "C# compilation failed with exit code $LASTEXITCODE"
}
Write-Host "Compiled successfully: $outDll"

if (-not $SkipDeploy) {
    $modRoot = Join-Path $BannerlordDir "Modules\BannerlordEditorBridge"
    $editorOut = Join-Path $modRoot "bin\Win64_Shipping_wEditor"
    $clientOut = Join-Path $modRoot "bin\Win64_Shipping_Client"

    New-Item -ItemType Directory -Force -Path $editorOut | Out-Null
    New-Item -ItemType Directory -Force -Path $clientOut | Out-Null

    Copy-Item (Join-Path $scriptDir "SubModule.xml") (Join-Path $modRoot "SubModule.xml") -Force
    Copy-Item $outDll (Join-Path $editorOut "BannerlordEditorBridge.dll") -Force
    Copy-Item $outDll (Join-Path $clientOut "BannerlordEditorBridge.dll") -Force

    Write-Host "Deployed BannerlordEditorBridge module to: $modRoot"
}
