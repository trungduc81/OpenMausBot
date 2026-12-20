# LOOMA 1.0.0: commit, push len main va tao GitHub Release v1.0.0 cho trungduc81/OpenMausBot.
# Chi chay sau khi LOOMA-build-install.cmd bao HOAN TAT. Moi buoc that bai se dung ngay.
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root
$Repo = "trungduc81/OpenMausBot"
$Log = Join-Path $Root "release\looma-publish.log"
Start-Transcript -Path $Log -Force | Out-Null

function Step($n, $text) { Write-Host ""; Write-Host "=== [$n/5] $text ===" -ForegroundColor Cyan }
function Fail($text) {
  Write-Host ""; Write-Host "DUNG LAI: $text" -ForegroundColor Red
  Write-Host "Log: $Log"
  Stop-Transcript | Out-Null
  exit 1
}
# Windows PowerShell 5.1 turns a native command's redirected stderr into terminating errors under "Stop".
function Quiet([scriptblock]$cmd) {
  $previous = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try { & $cmd } finally { $ErrorActionPreference = $previous }
}
function Run($label, [scriptblock]$cmd) {
  & $cmd
  if ($LASTEXITCODE -ne 0) { Fail "$label that bai (ma loi $LASTEXITCODE)." }
}

$Version = (Get-Content (Join-Path $Root "package.json") -Raw | ConvertFrom-Json).version
$Tag = "v$Version"
$Setup = "release\OpenMausBot-$Version-setup.exe"
$Assets = @($Setup, "$Setup.blockmap", "release\latest.yml")
$Zip = "release\Looma-$Version-x64.zip"
if (Test-Path $Zip) { $Assets += $Zip }
$Notes = "scripts\looma-release-notes-$Version.md"

Step 1 "Kiem tra ban build $Version"
foreach ($a in $Assets) { if (-not (Test-Path $a)) { Fail "Thieu file $a. Hay chay LOOMA-build-install.cmd truoc." } }
if ((Get-Content "release\latest.yml" -Raw) -notmatch "(?m)^version: $([regex]::Escape($Version))\s*$") { Fail "release\latest.yml khong phai ban $Version." }
if ((Get-Content "release\win-unpacked\resources\app-update.yml" -Raw) -notmatch "(?m)^owner: trungduc81\s*$") { Fail "Ban build khong tro cap nhat ve $Repo." }
$installed = Join-Path $env:LOCALAPPDATA "Programs\openmausbot\resources\app-update.yml"
if (-not (Test-Path $installed) -or ((Get-Content $installed -Raw) -notmatch "(?m)^owner: trungduc81\s*$")) { Fail "Ban Looma da cai chua phai ban moi. Hay chay LOOMA-build-install.cmd cho den HOAN TAT." }
if (-not (Test-Path $Notes)) { Fail "Thieu $Notes." }
Write-Host "OK: du file phat hanh, ban da cai tro ve $Repo"

Step 2 "Kiem tra git va GitHub CLI"
$branch = (git rev-parse --abbrev-ref HEAD).Trim()
if ($branch -ne "main") { Fail "Dang o nhanh '$branch', can o nhanh main." }
Run "git fetch" { git fetch origin main }
$behind = (git rev-list --count HEAD..origin/main).Trim()
if ($behind -ne "0") { Fail "Nhanh main tren GitHub co $behind commit moi chua co o may. Can pull truoc." }
$gh = Get-Command gh -ErrorAction SilentlyContinue
if (-not $gh) { Fail "Chua cai GitHub CLI (gh). Cai tai https://cli.github.com roi chay lai." }
Quiet { gh auth status 2>&1 | Out-Host }
if ($LASTEXITCODE -ne 0) {
  Write-Host "Chua dang nhap GitHub CLI. Lam theo huong dan ben duoi de dang nhap:" -ForegroundColor Yellow
  gh auth login --hostname github.com --git-protocol https --web
  if ($LASTEXITCODE -ne 0) { Fail "Dang nhap GitHub CLI that bai." }
}
Quiet { gh release view $Tag --repo $Repo 2>&1 | Out-Null }
if ($LASTEXITCODE -eq 0) { Fail "Release $Tag da ton tai tren $Repo." }
$global:LASTEXITCODE = 0
Write-Host "OK: nhanh main, gh da dang nhap, chua co Release $Tag"

Step 3 "Commit thay doi"
$Paths = @(
  "README.md", "electron-builder.yml", "package.json", "LOOMA-build-install.cmd",
  "packages/phone-protocol/src/work-tasks.ts",
  "scripts/check-announcements.test.mjs", "scripts/verify-linux-package.mjs",
  "scripts/looma-build-install.ps1", "scripts/looma-publish-release.ps1", "scripts/looma-release-notes-$Version.md",
  "LOOMA-publish-release.cmd",
  "server/data-format-released.json", "server/index.ts", "server/routes/work-tasks.ts", "server/update-check.ts",
  "server/work-tasks-jira.test.ts", "server/work-tasks-jira.ts", "server/work-tasks-runtime.ts",
  "server/work-tasks-telegram.test.ts", "server/work-tasks-telegram.ts", "server/work-tasks.ts",
  "server/work-tasks-hardening.test.ts", "server/work-tasks-subtasks.test.ts",
  "shared/announcements.ts",
  "src/components/AboutDialog.tsx", "src/components/AppNotices.tsx",
  "src/components/SidebarProfileMenu.test.ts", "src/components/SidebarProfileMenu.updates.test.ts",
  "src/components/work-tasks/JiraConfigModal.tsx", "src/components/work-tasks/work-tasks-api.ts",
  "src/lib/app-links.ts", "src/locales/en.json", "src/locales/vi.json"
)
Run "git add" { git add -- $Paths }
git diff --cached --quiet
if ($LASTEXITCODE -eq 0) {
  Write-Host "Khong co thay doi moi de commit (co the da commit truoc do)."
} else {
  $msg = @"
Looma ${Version}: own update channel, Work Tasks hardening

- Version 1.0.0 so OpenMausBot 0.1.x releases are never offered as updates;
  update check, Releases/GitHub links and announcements point at $Repo.
- Work Tasks: refuse duplicate runs, roll parents up to In Review when their
  subtasks finish, validate parent links, keep subtasks when a parent is deleted.
- QA by role or chosen QA bot only; QA cannot review its own work.
- Jira: https-only site URL, token cleared on site/account change, secret
  webhook address, multi-step status sync, negated status names unmapped.
- Jira/Telegram tokens encrypted at rest; Telegram denies all but /myid
  while Allowed Chat IDs is empty.
"@
  Run "git commit" { git commit -m $msg }
}
$global:LASTEXITCODE = 0
git --no-pager log -1 --stat | Out-Host

Step 4 "Push len GitHub"
Run "git push" { git push origin main }

Step 5 "Tao GitHub Release $Tag"
Run "gh release create" { gh release create $Tag @Assets --repo $Repo --target main --title "Looma $Version" --notes-file $Notes }
$names = (gh release view $Tag --repo $Repo --json assets --jq ".assets[].name") -join ", "
if ($names -notmatch "latest\.yml") { Fail "Release da tao nhung thieu latest.yml (co: $names)." }
Write-Host ""
Write-Host "HOAN TAT: https://github.com/$Repo/releases/tag/$Tag" -ForegroundColor Green
Write-Host "File: $names"
Stop-Transcript | Out-Null
exit 0
