param(
  [switch]$NoStart
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

if (-not (Test-Path '.env')) {
  Copy-Item '.env.example' '.env'
  Write-Host '已从 .env.example 创建 .env，可按需修改端口/账号/大模型配置后重新启动。' -ForegroundColor Yellow
}

Write-Host '正在加载离线 Docker 镜像...'
Get-ChildItem (Join-Path $root 'images\*.tar') | ForEach-Object {
  Write-Host ("  docker load -i " + $_.Name)
  docker load -i $_.FullName
  if ($LASTEXITCODE -ne 0) { throw "加载镜像失败: $($_.Name)" }
}

if ($NoStart) {
  Write-Host '镜像已加载（未启动服务，-NoStart）。'
  exit 0
}

Write-Host '正在启动服务...'
if ((Test-Path 'certs\fullchain.pem') -and (Test-Path 'certs\privkey.pem')) {
  docker compose --profile https up -d
} else {
  docker compose up -d
  Write-Host '未检测到 certs\fullchain.pem + certs\privkey.pem，当前仅启动 HTTP 服务。' -ForegroundColor Yellow
}
if ($LASTEXITCODE -ne 0) { throw 'docker compose up 失败' }
Write-Host ''
docker compose ps
Write-Host ''
Write-Host '启动完成。默认访问地址：http://localhost:28080' -ForegroundColor Green
Write-Host '初始管理员账号：superadmin，密码见 .env 中的 ETONE_SUPERADMIN_PASSWORD。'
