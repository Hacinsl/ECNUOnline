# 打包 ECNU Online 扩展：分别产出 Chromium（Chrome/Edge）与 Firefox 两个 zip。
#   Chromium 版用 manifest.json（background.service_worker）
#   Firefox 版 用 manifest.firefox.json（background.scripts），压缩包内更名为 manifest.json
#
# 用法：
#   .\build.ps1                 # 用 manifest.json 里的 version
#   .\build.ps1 -Version 0.1.2  # 临时覆盖版本号
#   .\build.ps1 -KeepStage      # 保留 dist\stage-* 便于检查

param(
    [string]$Version,
    [switch]$KeepStage
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$dist = Join-Path $root 'dist'

$shared = @('background.js', 'login-guard.js', 'options.html', 'options.js', 'popup.html', 'popup.js', 'icons')

function Read-Manifest {
    param([string]$Path)
    $raw = [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8)
    return $raw | ConvertFrom-Json
}

$chromiumManifest = Read-Manifest (Join-Path $root 'manifest.json')
$firefoxManifest = Read-Manifest (Join-Path $root 'manifest.firefox.json')

if (-not $Version) { $Version = $chromiumManifest.version }

# 两侧版本号必须一致，否则商店更新会错乱
if ($chromiumManifest.version -ne $firefoxManifest.version) {
    throw "版本号不一致：manifest.json=$($chromiumManifest.version)，manifest.firefox.json=$($firefoxManifest.version)"
}

# 关键字段互斥性校验，避免又把两个字段写进同一个 manifest
if (-not $chromiumManifest.background.service_worker) {
    throw 'manifest.json 缺少 background.service_worker（Chromium 版必需）'
}
if ($chromiumManifest.background.PSObject.Properties.Name -contains 'scripts') {
    throw 'manifest.json 不应包含 background.scripts：MV3 下 Chromium 商店校验会直接失败'
}
if (-not $firefoxManifest.background.scripts) {
    throw 'manifest.firefox.json 缺少 background.scripts（Firefox 不支持 service_worker）'
}
if ($firefoxManifest.background.PSObject.Properties.Name -contains 'service_worker') {
    throw 'manifest.firefox.json 不应包含 background.service_worker：Firefox 会拒绝加载'
}

New-Item -ItemType Directory -Force -Path $dist | Out-Null
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

# 手工写 zip：Compress-Archive 会把目录分隔符写成反斜杠，Firefox(AMO) 解包时
# 会把 icons\icon16.png 当成单个文件名，导致图标丢失。
function New-Zip {
    param([string]$Stage, [string]$Zip)

    if (Test-Path $Zip) { Remove-Item $Zip -Force }
    $base = (Resolve-Path $Stage).Path.TrimEnd('\')
    $fs = [IO.File]::Open($Zip, [IO.FileMode]::CreateNew)
    try {
        $archive = New-Object IO.Compression.ZipArchive($fs, [IO.Compression.ZipArchiveMode]::Create)
        try {
            Get-ChildItem $Stage -Recurse -File | ForEach-Object {
                $rel = $_.FullName.Substring($base.Length + 1).Replace('\', '/')
                $entry = $archive.CreateEntry($rel, [IO.Compression.CompressionLevel]::Optimal)
                $entry.LastWriteTime = $_.LastWriteTime
                $out = $entry.Open()
                try {
                    $bytes = [IO.File]::ReadAllBytes($_.FullName)
                    $out.Write($bytes, 0, $bytes.Length)
                } finally { $out.Dispose() }
            }
        } finally { $archive.Dispose() }
    } finally { $fs.Dispose() }
}

function New-Package {
    param([string]$Name, [string]$ManifestPath)

    $stage = Join-Path $dist "stage-$Name"
    if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
    New-Item -ItemType Directory -Path $stage | Out-Null

    foreach ($item in $shared) {
        Copy-Item -Path (Join-Path $root $item) -Destination $stage -Recurse -Force
    }
    Copy-Item -Path (Join-Path $root $ManifestPath) -Destination (Join-Path $stage 'manifest.json') -Force

    $zip = Join-Path $dist "$Name-$Version.zip"
    New-Zip -Stage $stage -Zip $zip

    if (-not $KeepStage) { Remove-Item $stage -Recurse -Force }

    $kb = [math]::Round((Get-Item $zip).Length / 1KB, 1)
    Write-Host ("  {0,-34} {1,8} KB" -f (Split-Path $zip -Leaf), $kb)
    return $zip
}

Write-Host "版本 $Version，输出目录 $dist"
New-Package -Name 'ECNUOnline-chromium' -ManifestPath 'manifest.json' | Out-Null
New-Package -Name 'ECNUOnline-firefox'  -ManifestPath 'manifest.firefox.json' | Out-Null
Write-Host '完成。Chromium 包传 Chrome Web Store / Edge Add-ons，Firefox 包传 AMO。'
