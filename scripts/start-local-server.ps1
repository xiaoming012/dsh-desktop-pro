# 本地起 DSH Desktop Pro 管理服务端，连接线上 192.168.0.226 的 PostgreSQL。
# 用法:  .\scripts\start-local-server.ps1                          # 默认 8080 端口
#        .\scripts\start-local-server.ps1 -Port 8082                # 换端口
#        .\scripts\start-local-server.ps1 -LocalDb                  # 用本地 SQLite（空库）
#        .\scripts\start-local-server.ps1 -BindIp 192.168.0.133     # 用本机 IP（局域网可访问）
# 注意:  改动 users 表会真实写到生产库。要看干净的测试数据，请用 -LocalDb。

param(
  [int]    $Port    = 8080,
  [switch] $LocalDb = $false,
  [string] $BindIp  = '192.168.0.133'
)

$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot\..

# 数据库
if ($LocalDb) {
  $dbDir = Join-Path $env:TEMP ('dsh-local-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
  New-Item -ItemType Directory -Force -Path $dbDir | Out-Null
  $env:DATABASE_URL = 'sqlite:' + (Join-Path $dbDir 'local.sqlite')
  Write-Host "[local] SQLite at $env:DATABASE_URL (empty, no production data)" -ForegroundColor Cyan
}
else {
  $env:DATABASE_URL = 'postgres://dsh:792FA4FEF298D5029064C2A99BE6715F775BF9DF4F068FEB@192.168.0.226:5432/dsh'
  Write-Host '[prod] PostgreSQL at 192.168.0.226:5432/dsh  (writes hit production!)' -ForegroundColor Yellow
}

# 必填的 secret —— 必须与线上一致，否则库里的密文解不开
$env:DSH_SERVER_SECRET = '6B4FE417AF804EBD9536464ED26623E1D3156B55FE354CB3CCEDEE7BE30EF2FE471CE35C61F5E7612A082DCBCD79347E'

# publicUrl 必须与浏览器实际访问的地址一致，否则跨站写拦截会拒绝登录 POST
$env:DSH_PUBLIC_URL = "http://$BindIp`:$Port"
$env:HOST           = '0.0.0.0'    # 监听所有网卡，局域网可访问
$env:PORT           = "$Port"

# 用 devLogin 满足「必须配置至少一种登录方式」的强制要求
$env:DSH_DEV_LOGIN = '1'
$env:DSH_BOOTSTRAP_TOKEN = 'local-dev-bootstrap'

# 关掉自动清理，别让本地服务端删生产数据
$env:DSH_REQUEST_RETENTION_DAYS = '0'
$env:DSH_AUDIT_RETENTION_DAYS   = '0'

$env:DSH_TENANT_ID   = 'default'
$env:DSH_TENANT_NAME = '我的组织'
$env:DSH_GATEWAY     = 'direct'
$env:DSH_TIMEZONE    = 'Asia/Shanghai'

Write-Host ''
Write-Host "打开控制台: $env:DSH_PUBLIC_URL/console/" -ForegroundColor Green
Write-Host "本机访问:   http://localhost:$Port/console/" -ForegroundColor Cyan
Write-Host ''

pnpm run server
