param(
    [string]$BannerlordDir = $env:BANNERLORD_DIR,
    [switch]$DeployToEditor
)

$ErrorActionPreference = "Stop"

if (-not $BannerlordDir) {
    $BannerlordDir = $env:BANNERLORD_GAME_DIR
}
if (-not $BannerlordDir) {
    $BannerlordDir = $env:BannerlordRoot
}
if (-not $BannerlordDir) {
    $BannerlordDir = foreach ($d in "C", "D", "E", "F", "G", "H", "I", "J") {
        foreach ($lib in "SteamLibrary", "Program Files (x86)\Steam", "Steam") {
            $candidate = "${d}:\$lib\steamapps\common\Mount & Blade II Bannerlord"
            if (Test-Path "$candidate\bin\Win64_Shipping_wEditor") { $candidate }
        }
    }
    $BannerlordDir = $BannerlordDir | Select-Object -First 1
    if (-not $BannerlordDir) {
        throw "Bannerlord Modding Kit not found. Pass -BannerlordDir or set BANNERLORD_DIR."
    }
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $scriptDir
$wEditorBin = Join-Path $BannerlordDir "bin\Win64_Shipping_wEditor"
if (-not (Test-Path $wEditorBin)) {
    throw "Bannerlord Modding Kit bin folder not found: $wEditorBin"
}

$csprojPath = Join-Path $scriptDir "BannerlordEditorBridge.csproj"
$distModuleRoot = Join-Path $repoRoot "dist\BannerlordEditorBridge"
$distEditorBin = Join-Path $distModuleRoot "bin\Win64_Shipping_wEditor"

if (Test-Path $distModuleRoot) {
    Remove-Item -LiteralPath $distModuleRoot -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $distEditorBin | Out-Null

$dotnetExe = "dotnet"
if (Test-Path "C:\Program Files\dotnet\dotnet.exe") {
    $dotnetExe = "C:\Program Files\dotnet\dotnet.exe"
}

Write-Host "Building BannerlordEditorBridge (Release | x64 | net472) against: $wEditorBin"
& $dotnetExe build $csprojPath `
    -c Release `
    -p:BannerlordDir="$BannerlordDir" `
    -p:OutputPath="$distEditorBin\" `
    -nologo `
    /warnaserror

if ($LASTEXITCODE -ne 0) {
    throw "dotnet build failed with exit code $LASTEXITCODE"
}

# Remove any stray debug symbols or XML docs so only pure editor assembly + SubModule.xml are staged
Get-ChildItem -LiteralPath $distEditorBin -File | Where-Object { $_.Name -ne "BannerlordEditorBridge.dll" } | Remove-Item -Force
Copy-Item -LiteralPath (Join-Path $scriptDir "SubModule.xml") -Destination (Join-Path $distModuleRoot "SubModule.xml") -Force

$outDll = Join-Path $distEditorBin "BannerlordEditorBridge.dll"
if (-not (Test-Path $outDll)) {
    throw "Expected output DLL was not produced: $outDll"
}

Write-Host "Staged wEditor-only module package to: $distModuleRoot"
Write-Host "  SubModule.xml : $(Join-Path $distModuleRoot 'SubModule.xml')"
Write-Host "  Editor DLL    : $outDll"

if ($DeployToEditor) {
    $modRoot = Join-Path $BannerlordDir "Modules\BannerlordEditorBridge"
    $editorOut = Join-Path $modRoot "bin\Win64_Shipping_wEditor"
    New-Item -ItemType Directory -Force -Path $editorOut | Out-Null
    Copy-Item -LiteralPath (Join-Path $distModuleRoot "SubModule.xml") -Destination (Join-Path $modRoot "SubModule.xml") -Force
    Copy-Item -LiteralPath $outDll -Destination (Join-Path $editorOut "BannerlordEditorBridge.dll") -Force
    Get-ChildItem -LiteralPath $editorOut -Filter "*.pdb" -File -ErrorAction SilentlyContinue | Remove-Item -Force
    Write-Host "Deployed wEditor-only BannerlordEditorBridge module to: $modRoot"
}
