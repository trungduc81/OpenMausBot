# LOOMA: sao luu du lieu, chan ban cap nhat OpenMausBot dang cho, kiem tra, build va cai dat.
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
# Windows PowerShell 5.1 turns a native command's redirected stderr into terminating errors under "Stop".
function Quiet([scriptblock]$cmd) {
  $previous = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try { & $cmd } finally { $ErrorActionPreference = $previous }
}
# The whole project source (tracked and new files, ignored ones left out) as one git tree id, worked out in a scratch
# index so the real one is never touched. The same id means exactly the same source.
function Get-SourceTreeId {
  # Its own scratch file, so a build and a publish running at once never share one.
  $index = Join-Path $Root ("release\looma-source-{0}-{1}.index" -f $PID, [guid]::NewGuid().ToString("N"))
  $previous = $env:GIT_INDEX_FILE
  try {
    $env:GIT_INDEX_FILE = $index
    Quiet { git read-tree HEAD 2>$null }
    if ($LASTEXITCODE -ne 0) { return $null }
    Quiet { git add -A 2>$null }
    if ($LASTEXITCODE -ne 0) { return $null }
    $id = (Quiet { git write-tree 2>$null } | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or $id -notmatch '^[0-9a-f]{40,64}$') { return $null }
    return $id
  } finally {
    if ($previous) { $env:GIT_INDEX_FILE = $previous } else { Remove-Item Env:GIT_INDEX_FILE -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath $index -Force -ErrorAction SilentlyContinue
  }
}

$DataDir = Join-Path $env:USERPROFILE ".openmausbot"
$Pending = Join-Path $env:LOCALAPPDATA "openmausbot-updater\pending"
$InstalledUpdateYml = Join-Path $env:LOCALAPPDATA "Programs\openmausbot\resources\app-update.yml"
$Version = (Get-Content (Join-Path $Root "package.json") -Raw | ConvertFrom-Json).version

Step 1 "Kiem tra Looma/OpenMausBot dang tat"
$running = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -in @("Looma", "OpenMausBot", "openmausbot") }
if ($running) { Fail "Looma dang chay (PID $($running.Id -join ', ')). Hay thoat Looma hoan toan (ca icon o khay he thong) roi chay lai." }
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
Run "vitest" { pnpm exec vitest run work-tasks server/work-task-stages server/deliverables RoomTasksWorkspace GroupView SidebarProfileMenu AboutDialog AppNotices server/update-check server/data-format announcements }

Step 6 "Build bo cai Windows (mat vai phut)"
# The exact source this installer is built from, so publishing can prove the release commit is that same source.
$SourceTree = Get-SourceTreeId
if (-not $SourceTree) { Fail "Khong doc duoc ma nguon bang git (git co cai dat va repo con nguyen khong?)." }
# A fingerprint from an earlier build never stands for this one: it is removed before packaging and written only once
# this build has finished and checked out.
$SourceFile = Join-Path $Root "release\looma-build-source.txt"
Remove-Item -LiteralPath $SourceFile -Force -ErrorAction SilentlyContinue
if (Test-Path -LiteralPath $SourceFile) { Fail "Khong xoa duoc dau van cu $SourceFile." }
$PackageStarted = Get-Date
Run "pnpm package:win" { pnpm package:win }
$Setup = Join-Path $Root "release\OpenMausBot-$Version-setup.exe"
$BuiltUpdateYml = Join-Path $Root "release\win-unpacked\resources\app-update.yml"
if (-not (Test-Path $Setup)) { Fail "Khong thay $Setup sau khi build." }
$built = Get-Content $BuiltUpdateYml -Raw
if ($built -notmatch "(?m)^owner: trungduc81\s*$") { Fail "Ban build van tro cap nhat sai repo:`n$built" }
$latest = Get-Content (Join-Path $Root "release\latest.yml") -Raw
if ($latest -notmatch "(?m)^version: $([regex]::Escape($Version))\s*$") { Fail "latest.yml khong ghi version $Version." }
Write-Host "OK: $Setup tro cap nhat ve trungduc81/OpenMausBot" -ForegroundColor Green
if ((Get-SourceTreeId) -ne $SourceTree) { Fail "Ma nguon da thay doi trong luc build, nen ban build khong ung voi ma nguon nao. Hay chay lai LOOMA-build-install.cmd." }
# The fingerprint names the source and every file this build made for the release, each by its SHA-256.
$manifest = New-Object System.Text.StringBuilder
[void]$manifest.Append("$Version`r`n$SourceTree`r`n")
foreach ($asset in @("release\OpenMausBot-$Version-setup.exe", "release\OpenMausBot-$Version-setup.exe.blockmap", "release\latest.yml", "release\Looma-$Version-x64.zip")) {
  $file = Join-Path $Root $asset
  if (-not (Test-Path -LiteralPath $file)) { Fail "Build khong tao ra $asset." }
  if ((Get-Item -LiteralPath $file).LastWriteTime -lt $PackageStarted) { Fail "$asset khong phai do lan build nay tao ra (file cu)." }
  $hash = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
  [void]$manifest.Append("$hash $asset`r`n")
}
[System.IO.File]::WriteAllText($SourceFile, $manifest.ToString(), (New-Object System.Text.UTF8Encoding $false))
Write-Host "OK: da ghi dau van ma nguon va 4 file phat hanh cua ban build ($SourceTree)"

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
