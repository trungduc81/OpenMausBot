# LOOMA 1.0.0: sao luu du lieu, chan ban cap nhat OpenMausBot dang cho, kiem tra, build va cai dat.
# Chay bang LOOMA-build-install.cmd o thu muc goc du an. Moi buoc that bai se dung ngay, khong lam buoc sau.
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root
$Stamp = Get-Date -Format "yyyyMMdd-HHmmss"
New-Item -ItemType Directory -Force -Path (Join-Path $Root "release") | Out-Null
$Log = Join-Path $Root "release\looma-build-install.log"
Start-Transcript -Path $Log -Force | Out-Null

function Step($n, $text) { Write-Host ""; Write-Host "=== [$n/7] $text ===" -ForegroundColor Cyan }
function Fail($text) {
  Write-Host ""; Write-Host "DUNG LAI: $text" -ForegroundColor Red
  Write-Host "Log: $Log"
  Stop-Transcript | Out-Null
  exit 1
}
function Run($label, [scriptblock]$cmd) {
  & $cmd
  if ($LASTEXITCODE -ne 0) { Fail "$label that bai (ma loi $LASTEXITCODE)." }
}

$DataDir = Join-Path $env:USERPROFILE ".openmausbot"
$Pending = Join-Path $env:LOCALAPPDATA "openmausbot-updater\pending"
$InstalledUpdateYml = Join-Path $env:LOCALAPPDATA "Programs\openmausbot\resources\app-update.yml"
$Version = (Get-Content (Join-Path $Root "package.json") -Raw | ConvertFrom-Json).version

Step 1 "Kiem tra Looma/OpenMausBot dang tat"
$running = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -in @("Looma", "OpenMausBot", "openmausbot") }
if ($running) { Fail "Looma dang chay (PID $($running.Id -join ', ')). Hay thoat Looma hoan toan (ca icon o khay he thong) roi chay lai." }
if ($Version -ne "1.0.0") { Fail "package.json dang ghi version $Version, mong doi 1.0.0." }
Write-Host "OK: khong co tien trinh Looma nao, version du an = $Version"

Step 2 "Sao luu du lieu $DataDir"
if (Test-Path $DataDir) {
  $recent = Get-ChildItem "D:\Looma-backups" -Directory -Filter "openmausbot-data-*" -ErrorAction SilentlyContinue |
    Where-Object { $_.CreationTime -gt (Get-Date).AddHours(-24) } | Sort-Object CreationTime -Descending | Select-Object -First 1
  $Backup = if ($recent) { $recent.FullName } else { "D:\Looma-backups\openmausbot-data-$Stamp" }
  New-Item -ItemType Directory -Force -Path $Backup | Out-Null
  # .sock (Windows AF_UNIX sockets) and .guard (lock files) exist only while a provider runs and cannot be copied.
  robocopy $DataDir $Backup /E /COPY:DAT /R:1 /W:1 /NFL /NDL /NP /XF *.sock *.guard | Out-Host
  if ($LASTEXITCODE -ge 8) { Fail "robocopy sao luu that bai (ma $LASTEXITCODE)." }
  $global:LASTEXITCODE = 0
  Write-Host "OK: da sao luu vao $Backup" -ForegroundColor Green
} else {
  Write-Host "Khong thay $DataDir, bo qua sao luu."
}

Step 3 "Xoa ban cap nhat OpenMausBot dang cho cai"
if (Test-Path $Pending) {
  Get-ChildItem $Pending | ForEach-Object { Write-Host "  xoa: $($_.Name)" }
  Remove-Item -LiteralPath $Pending -Recurse -Force
  Write-Host "OK: da xoa $Pending" -ForegroundColor Green
} else {
  Write-Host "Khong co ban cap nhat nao dang cho."
}

Step 4 "Kiem tra Node.js va pnpm"
$nodeVersion = (node -v) 2>$null
if (-not $nodeVersion) { Fail "Khong tim thay Node.js." }
if ([int]($nodeVersion.TrimStart("v").Split(".")[0]) -lt 24) { Fail "Can Node.js >= 24, dang co $nodeVersion." }
$pnpmVersion = (pnpm -v) 2>$null
if (-not $pnpmVersion) { Fail "Khong tim thay pnpm. Chay: corepack enable" }
Write-Host "OK: node $nodeVersion, pnpm $pnpmVersion"
Run "pnpm install" { pnpm install --frozen-lockfile }

Step 5 "Kiem tra code (typecheck + test cac phan da sua)"
Run "pnpm typecheck" { pnpm typecheck }
Run "pnpm lint" { pnpm lint }
Run "vitest" { pnpm exec vitest run work-tasks RoomTasksWorkspace SidebarProfileMenu AboutDialog AppNotices server/update-check server/data-format announcements }

Step 6 "Build bo cai Windows (mat vai phut)"
Run "pnpm package:win" { pnpm package:win }
$Setup = Join-Path $Root "release\OpenMausBot-$Version-setup.exe"
$BuiltUpdateYml = Join-Path $Root "release\win-unpacked\resources\app-update.yml"
if (-not (Test-Path $Setup)) { Fail "Khong thay $Setup sau khi build." }
$built = Get-Content $BuiltUpdateYml -Raw
if ($built -notmatch "(?m)^owner: trungduc81\s*$") { Fail "Ban build van tro cap nhat sai repo:`n$built" }
$latest = Get-Content (Join-Path $Root "release\latest.yml") -Raw
if ($latest -notmatch "(?m)^version: $([regex]::Escape($Version))\s*$") { Fail "latest.yml khong ghi version $Version." }
Write-Host "OK: $Setup tro cap nhat ve trungduc81/OpenMausBot" -ForegroundColor Green

Step 7 "Cai Looma $Version de len ban cu"
$running = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -in @("Looma", "OpenMausBot", "openmausbot") }
if ($running) { Fail "Looma vua duoc mo trong luc build. Hay thoat Looma roi chay lai." }
$p = Start-Process -FilePath $Setup -PassThru
$p.WaitForExit()
if ($p.ExitCode -ne 0) { Fail "Bo cai tra ve ma loi $($p.ExitCode)." }
Start-Sleep -Seconds 3
if (-not (Test-Path $InstalledUpdateYml)) { Fail "Khong thay $InstalledUpdateYml sau khi cai." }
$installed = Get-Content $InstalledUpdateYml -Raw
if ($installed -notmatch "(?m)^owner: trungduc81\s*$") { Fail "Ban da cai van tro cap nhat sai repo:`n$installed" }
Write-Host ""
Write-Host "HOAN TAT: Looma $Version da duoc cai, cap nhat tro ve trungduc81/OpenMausBot." -ForegroundColor Green
Write-Host "Log: $Log"
Stop-Transcript | Out-Null
exit 0
