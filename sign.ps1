# Firma Zen Media Downloader en addons.mozilla.org por el canal "unlisted" (no se publica en la tienda)
# y deja el .xpi firmado en dist\signed, listo para instalar de forma permanente en Zen o Firefox.
#
# Claves de la API: https://addons.mozilla.org/developers/addon/api/key/
#   "JWT issuer" (empieza con user:) y "JWT secret".
# Se piden de forma oculta y solo existen mientras corre el comando; no quedan en el historial.
# (Si ya están en las variables WEB_EXT_API_KEY / WEB_EXT_API_SECRET, se usan esas.)
#
# Cada firma necesita una versión nueva: subí "version" en extension\manifest.json antes de volver a firmar.

$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

$manifest = Get-Content -LiteralPath 'extension\manifest.json' -Raw | ConvertFrom-Json
$version = $manifest.version
$id = $manifest.browser_specific_settings.gecko.id

$key = $env:WEB_EXT_API_KEY
$secret = $env:WEB_EXT_API_SECRET

while (-not $key) {
  $key = (Read-Host -Prompt 'JWT issuer (ej. user:12345678:123)').Trim()
  if (-not $key) { Write-Host 'Pegá el "JWT issuer" de la página de claves de AMO.' -ForegroundColor Yellow }
}
# AMO lo muestra como "user:<números>:<números>"; si se copió sin el prefijo, se lo agregamos.
if ($key -match '^\d+:\d+$') { $key = "user:$key" }
if ($key -notmatch '^user:\d+:\d+$') {
  Write-Host "Ojo: el JWT issuer suele tener la forma user:12345678:123 (recibido: $($key.Length) caracteres)." -ForegroundColor Yellow
}

while (-not $secret) {
  $secure = Read-Host -Prompt 'JWT secret' -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { $secret = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr).Trim() }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
  if (-not $secret) { Write-Host 'Pegá el "JWT secret" de la página de claves de AMO.' -ForegroundColor Yellow }
}
if ($secret -notmatch '^[0-9a-f]{64}$') {
  Write-Host "Ojo: el JWT secret suele ser de 64 caracteres hexadecimales (recibido: $($secret.Length))." -ForegroundColor Yellow
}

Write-Host "Firmando $id versión $version (canal unlisted)..." -ForegroundColor Cyan

$hadKey = Test-Path Env:WEB_EXT_API_KEY
$hadSecret = Test-Path Env:WEB_EXT_API_SECRET
$env:WEB_EXT_API_KEY = $key
$env:WEB_EXT_API_SECRET = $secret
try {
  npx --yes web-ext@8 sign --source-dir extension --artifacts-dir dist\signed --channel unlisted --approval-timeout 900000
  if ($LASTEXITCODE -ne 0) { throw "web-ext sign terminó con código $LASTEXITCODE" }
}
finally {
  if (-not $hadKey) { Remove-Item Env:WEB_EXT_API_KEY -ErrorAction SilentlyContinue }
  if (-not $hadSecret) { Remove-Item Env:WEB_EXT_API_SECRET -ErrorAction SilentlyContinue }
  $secret = $null
}

$signed = Get-ChildItem -LiteralPath 'dist\signed' -Filter '*.xpi' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($signed) {
  Write-Host "`nListo: $($signed.FullName)" -ForegroundColor Green
  Write-Host 'Instalalo en Zen: about:addons -> engranaje -> "Instalar complemento desde archivo..."'
}
