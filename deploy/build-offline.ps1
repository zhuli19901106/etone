#requires -Version 5.1
<#
.SYNOPSIS
  本地构建易通 etone 离线安装包（Docker 镜像 + PostgreSQL 镜像 + SenseVoice 模型 + Compose + 配置）。
.DESCRIPTION
  不依赖任何 CI；在本机 Docker 环境执行即可。首次运行会从清华 PyPI 镜像下载
  sherpa-onnx v2.0.4 Linux x64 运行时并缓存到 .build-cache/linux-runtime。
#>
param(
  [string]$Version = (Get-Date -Format 'yyyyMMdd-HHmm'),
  [string]$BaseRegistry = 'docker.m.daocloud.io/library',
  [string]$NpmRegistry = 'https://registry.npmmirror.com',
  [string]$Goproxy = 'https://goproxy.cn,direct',
  [string]$AptMirror = 'mirrors.cloud.tencent.com',
  [string]$PypiHost = 'https://pypi.tuna.tsinghua.edu.cn',
  [string]$ModelDir = '',
  [switch]$SkipBuild,
  [switch]$SkipArchive
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Add-Type -AssemblyName System.IO.Compression.FileSystem

$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $root

function Test-DockerImage([string]$Name) {
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & docker image inspect $Name *> $null
    return ($LASTEXITCODE -eq 0)
  } finally {
    $ErrorActionPreference = $prev
  }
}

function Write-Utf8NoBom([string]$Path, [string]$Text) {
  $dir = Split-Path -Parent $Path
  if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  [IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding($false)))
}

function Download-File([string]$Url, [string]$OutFile) {
  if (Test-Path $OutFile) { Remove-Item -Force $OutFile }
  Write-Host "下载: $Url"
  $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
  if ($curl) {
    & curl.exe -L --fail --retry 2 --max-time 300 -o $OutFile $Url
    if ($LASTEXITCODE -eq 0 -and (Test-Path $OutFile)) { return }
  }
  Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing
}

function Extract-ZipEntry([string]$ZipPath, [string]$Suffix, [string]$OutFile) {
  $zip = [IO.Compression.ZipFile]::OpenRead($ZipPath)
  try {
    $entry = $zip.Entries | Where-Object { $_.FullName.EndsWith($Suffix) } | Select-Object -First 1
    if (-not $entry) { throw "压缩包中找不到 $Suffix ($ZipPath)" }
    $dir = Split-Path -Parent $OutFile
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $OutFile, $true)
  } finally {
    $zip.Dispose()
  }
}

function Ensure-LinuxRuntime {
  $cache = Join-Path $root '.build-cache\linux-runtime'
  New-Item -ItemType Directory -Force -Path $cache | Out-Null
  $needed = @(
    'sherpa-onnx-offline',
    'libonnxruntime.so',
    'libsherpa-onnx-c-api.so',
    'libsherpa-onnx-cxx-api.so',
    'include\sherpa-onnx\c-api\c-api.h'
  )
  $missing = $needed | Where-Object { -not (Test-Path (Join-Path $cache $_)) -or (Get-Item (Join-Path $cache $_)).Length -eq 0 }
  if ($missing.Count -gt 0) {
    $binWheel = Join-Path $cache 'sherpa_onnx_bin-2.0.4-py3-none-manylinux2014_x86_64.whl'
    $coreWheel = Join-Path $cache 'sherpa_onnx_core-2.0.4-py3-none-manylinux2014_x86_64.whl'
    if (-not (Test-Path $binWheel)) {
      Download-File "$PypiHost/packages/5f/40/d38c70d2564bc5b272c615e4d5bb1de6b14870ec7833ea5b4cfcf3f0ae69/sherpa_onnx_bin-2.0.4-py3-none-manylinux2014_x86_64.whl" $binWheel
    }
    if (-not (Test-Path $coreWheel)) {
      Download-File "$PypiHost/packages/eb/49/72fc824414b42d3f0729f9b6ed7f43c1c506b085b0f927f6217ebcbe6c02/sherpa_onnx_core-2.0.4-py3-none-manylinux2014_x86_64.whl" $coreWheel
    }
    Extract-ZipEntry $binWheel '/bin/sherpa-onnx-offline' (Join-Path $cache 'sherpa-onnx-offline')
    Extract-ZipEntry $coreWheel '/lib/libonnxruntime.so' (Join-Path $cache 'libonnxruntime.so')
    Extract-ZipEntry $coreWheel '/lib/libsherpa-onnx-c-api.so' (Join-Path $cache 'libsherpa-onnx-c-api.so')
    Extract-ZipEntry $coreWheel '/lib/libsherpa-onnx-cxx-api.so' (Join-Path $cache 'libsherpa-onnx-cxx-api.so')
    Extract-ZipEntry $coreWheel '/include/sherpa-onnx/c-api/c-api.h' (Join-Path $cache 'include\sherpa-onnx\c-api\c-api.h')
  }
  $stage = Join-Path $root '.docker-runtime'
  if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
  New-Item -ItemType Directory -Force -Path (Join-Path $stage 'include\sherpa-onnx\c-api') | Out-Null
  Copy-Item (Join-Path $cache 'sherpa-onnx-offline') $stage
  Copy-Item (Join-Path $cache '*.so') $stage
  Copy-Item (Join-Path $cache 'include\sherpa-onnx\c-api\c-api.h') (Join-Path $stage 'include\sherpa-onnx\c-api\c-api.h')
}

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  throw '未找到 docker 命令，请先安装并启动 Docker Desktop / Docker Engine。'
}

if (-not $ModelDir) { $ModelDir = Join-Path $root 'server\data\models\sensevoice' }
$modelFile = Join-Path $ModelDir 'model.int8.onnx'
$tokensFile = Join-Path $ModelDir 'tokens.txt'
if (-not (Test-Path $modelFile) -or (Get-Item $modelFile).Length -lt 1000000) {
  throw "未找到 SenseVoice 模型权重: $modelFile（请先在本地下载模型或通过管理后台下载）"
}
if (-not (Test-Path $tokensFile) -or (Get-Item $tokensFile).Length -eq 0) {
  throw "未找到 SenseVoice tokens.txt: $tokensFile"
}

Ensure-LinuxRuntime

if (-not (Test-DockerImage 'postgres:16')) {
  Write-Host "本地缺少 postgres:16，尝试从镜像源拉取..."
  & docker pull "$BaseRegistry/postgres:16"
  if ($LASTEXITCODE -ne 0) { throw "拉取 PostgreSQL 镜像失败" }
  & docker tag "$BaseRegistry/postgres:16" postgres:16
  if ($LASTEXITCODE -ne 0) { throw "标记 PostgreSQL 镜像失败" }
}
if (-not (Test-DockerImage 'nginx:1.27-alpine')) {
  Write-Host "本地缺少 nginx:1.27-alpine，尝试从镜像源拉取..."
  & docker pull "$BaseRegistry/nginx:1.27-alpine"
  if ($LASTEXITCODE -ne 0) { throw "拉取 Nginx 镜像失败" }
  & docker tag "$BaseRegistry/nginx:1.27-alpine" nginx:1.27-alpine
  if ($LASTEXITCODE -ne 0) { throw "标记 Nginx 镜像失败" }
}

$image = "etone-app:$Version"
if (-not $SkipBuild) {
  $buildLog = Join-Path $root ".build-cache\docker-build-$Version.log"
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $buildLog) | Out-Null
  Write-Host "开始构建应用镜像 $image（日志: $buildLog）..."
  $buildArgs = @(
    'build', '-f', 'deploy/Dockerfile', '--progress=plain',
    '--build-arg', "BASE_REGISTRY=$BaseRegistry",
    '--build-arg', "NPM_REGISTRY=$NpmRegistry",
    '--build-arg', "GOPROXY=$Goproxy",
    '--build-arg', "APT_MIRROR=$AptMirror",
    '-t', $image, '.'
  )
  # docker build writes progress to stderr; with ErrorActionPreference=Stop
  # PowerShell 5.1 would treat that as a terminating error, so relax it while
  # running the native command and check $LASTEXITCODE explicitly.
  $prevEAP = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  & docker @buildArgs 2>&1 | Tee-Object -FilePath $buildLog | ForEach-Object { Write-Host $_ }
  $buildExit = $LASTEXITCODE
  $ErrorActionPreference = $prevEAP
  if ($buildExit -ne 0) { throw "Docker 镜像构建失败，详见 $buildLog" }
} else {
  if (-not (Test-DockerImage $image)) { throw "-SkipBuild 指定了不存在的镜像: $image" }
}

$distRoot = Join-Path $root 'dist'
$pkgName = "etone-offline-$Version"
$pkg = Join-Path $distRoot $pkgName
if (Test-Path $pkg) { Remove-Item -Recurse -Force $pkg }
New-Item -ItemType Directory -Force -Path (Join-Path $pkg 'images'), (Join-Path $pkg 'models\sensevoice'), (Join-Path $pkg 'scripts'), (Join-Path $pkg 'nginx'), (Join-Path $pkg 'certs') | Out-Null

Write-Host '导出模型权重...'
Copy-Item $modelFile (Join-Path $pkg 'models\sensevoice\model.int8.onnx')
Copy-Item $tokensFile (Join-Path $pkg 'models\sensevoice\tokens.txt')

Write-Host '复制 Compose、配置模板与安装脚本...'
$compose = Get-Content -Raw -Encoding UTF8 (Join-Path $root 'deploy\offline\docker-compose.yml.template')
Write-Utf8NoBom (Join-Path $pkg 'docker-compose.yml') ($compose -replace '__ETONE_VERSION__', $Version)
Copy-Item (Join-Path $root 'deploy\offline\env.example') (Join-Path $pkg '.env.example')
Copy-Item (Join-Path $root 'deploy\offline\install.ps1') (Join-Path $pkg 'install.ps1')
Copy-Item (Join-Path $root 'deploy\offline\install.sh') (Join-Path $pkg 'install.sh')
Copy-Item (Join-Path $root 'deploy\offline\部署说明.md') (Join-Path $pkg '部署说明.md')
Copy-Item (Join-Path $root 'deploy\nginx\etone.conf') (Join-Path $pkg 'nginx\etone.conf')
Copy-Item (Join-Path $root 'deploy\nginx\certs\README.md') (Join-Path $pkg 'certs\README.md')

Write-Host '导出 Docker 镜像（应用镜像 + PostgreSQL 镜像 + Nginx 镜像）...'
& docker save -o (Join-Path $pkg "images\etone-app-$Version.tar") $image
if ($LASTEXITCODE -ne 0) { throw 'docker save 应用镜像失败' }
& docker save -o (Join-Path $pkg 'images\postgres-16.tar') postgres:16
if ($LASTEXITCODE -ne 0) { throw 'docker save PostgreSQL 镜像失败' }
& docker save -o (Join-Path $pkg 'images\nginx-1.27-alpine.tar') nginx:1.27-alpine
if ($LASTEXITCODE -ne 0) { throw 'docker save Nginx 镜像失败' }

$builtAt = (Get-Date).ToString('o')
$manifest = [ordered]@{
  name        = 'etone-offline'
  version     = $Version
  built_at    = $builtAt
  image       = $image
  postgres    = 'postgres:16'
  nginx       = 'nginx:1.27-alpine'
  os          = 'linux/amd64'
  sensevoice  = [ordered]@{
    version = '2.0.4'
    runtime = 'linux-x64-shared'
    model   = 'model.int8.onnx'
    tokens  = 'tokens.txt'
  }
  compose     = 'docker-compose.yml'
  env_example = '.env.example'
}
Write-Utf8NoBom (Join-Path $pkg 'manifest.json') ($manifest | ConvertTo-Json -Depth 6)

Write-Host '生成校验文件...'
$hashLines = New-Object System.Collections.Generic.List[string]
Get-ChildItem $pkg -Recurse -File | Where-Object { $_.Name -ne 'checksums.sha256' } | Sort-Object FullName | ForEach-Object {
  $rel = $_.FullName.Substring($pkg.Length + 1).Replace('\', '/')
  $hash = (Get-FileHash -Algorithm SHA256 $_.FullName).Hash.ToLowerInvariant()
  $hashLines.Add("$hash *$rel")
}
Write-Utf8NoBom (Join-Path $pkg 'checksums.sha256') (($hashLines -join "`n") + "`n")

if (-not $SkipArchive) {
  $archive = Join-Path $distRoot "$pkgName.tar.gz"
  if (Test-Path $archive) { Remove-Item -Force $archive }
  Write-Host "打包离线安装包: $archive ..."
  $tar = Get-Command tar.exe -ErrorAction SilentlyContinue
  if ($tar) {
    & tar.exe -czf $archive -C $distRoot $pkgName
    if ($LASTEXITCODE -ne 0) { throw '创建 tar.gz 失败' }
  } else {
    Compress-Archive -Path $pkg -DestinationPath $archive -CompressionLevel Optimal
  }
}

$pkgSize = (Get-ChildItem $pkg -Recurse -File | Measure-Object Length -Sum).Sum
Write-Host ''
Write-Host '离线安装包生成完成：' -ForegroundColor Green
Write-Host "  目录: $pkg"
Write-Host ("  大小: {0:N1} MB" -f ($pkgSize / 1MB))
if (-not $SkipArchive) {
  $archive = Join-Path $distRoot "$pkgName.tar.gz"
  Write-Host ("  压缩包: $archive ({0:N1} MB)" -f ((Get-Item $archive).Length / 1MB))
}
Write-Host '  目标机器执行 install.ps1 / install.sh 即可离线加载镜像并启动。'
