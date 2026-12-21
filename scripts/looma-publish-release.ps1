# LOOMA: commit, push len main va tao GitHub Release cho trungduc81/OpenMausBot.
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
function Run($label, [scriptblock]$cmd) {
  & $cmd
  if ($LASTEXITCODE -ne 0) { Fail "$label that bai (ma loi $LASTEXITCODE)." }
}

$Version = (Get-Content (Join-Path $Root "package.json") -Raw | ConvertFrom-Json).version
$Tag = "v$Version"
$Setup = "release\OpenMausBot-$Version-setup.exe"
$Zip = "release\Looma-$Version-x64.zip"
# Every build makes all four; a release is never published with one missing.
$Assets = @($Setup, "$Setup.blockmap", "release\latest.yml", $Zip)
$Notes = "scripts\looma-release-notes-$Version.md"

Step 1 "Kiem tra ban build $Version"
foreach ($a in $Assets) { if (-not (Test-Path $a)) { Fail "Thieu file $a. Hay chay LOOMA-build-install.cmd truoc." } }
if ((Get-Content "release\latest.yml" -Raw) -notmatch "(?m)^version: $([regex]::Escape($Version))\s*$") { Fail "release\latest.yml khong phai ban $Version." }
if ((Get-Content "release\win-unpacked\resources\app-update.yml" -Raw) -notmatch "(?m)^owner: trungduc81\s*$") { Fail "Ban build khong tro cap nhat ve $Repo." }
$installed = Join-Path $env:LOCALAPPDATA "Programs\openmausbot\resources\app-update.yml"
if (-not (Test-Path $installed) -or ((Get-Content $installed -Raw) -notmatch "(?m)^owner: trungduc81\s*$")) { Fail "Ban Looma da cai chua phai ban moi. Hay chay LOOMA-build-install.cmd cho den HOAN TAT." }
if (-not (Test-Path $Notes)) { Fail "Thieu $Notes." }
# The release must be the very source the installer was built from: nothing edited after the build, nothing left out.
$SourceFile = Join-Path $Root "release\looma-build-source.txt"
if (-not (Test-Path $SourceFile)) { Fail "Chua co dau van ma nguon cua ban build. Hay chay LOOMA-build-install.cmd truoc." }
$sourceLines = @(Get-Content $SourceFile)
if ($sourceLines.Count -lt 2 -or $sourceLines[0].Trim() -ne $Version) { Fail "Dau van ma nguon khong phai cua ban $Version. Hay chay lai LOOMA-build-install.cmd." }
$BuiltTree = $sourceLines[1].Trim()
# The files to upload must be the very files that build made, byte for byte.
$builtHashes = @{}
foreach ($line in $sourceLines[2..($sourceLines.Count - 1)]) {
  if ($line -match '^([0-9a-f]{64}) (.+)$') { $builtHashes[$Matches[2].Trim()] = $Matches[1] }
}
if ($builtHashes.Count -ne $Assets.Count) { Fail "Dau van ghi $($builtHashes.Count) file phat hanh, nhung co $($Assets.Count) file de tai len. Hay chay lai LOOMA-build-install.cmd." }
foreach ($asset in $Assets) {
  if (-not $builtHashes.ContainsKey($asset)) { Fail "$asset khong co trong dau van cua ban build. Hay chay lai LOOMA-build-install.cmd." }
  $hash = (Get-FileHash -LiteralPath (Join-Path $Root $asset) -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($hash -ne $builtHashes[$asset]) { Fail "$asset da bi thay doi sau khi build. Hay chay lai LOOMA-build-install.cmd." }
}
$NowTree = Get-SourceTreeId
if (-not $NowTree) { Fail "Khong doc duoc ma nguon bang git." }
if ($NowTree -ne $BuiltTree) { Fail "Ma nguon da thay doi sau khi build, nen ban build khong khop voi ban se commit. Hay chay lai LOOMA-build-install.cmd roi phat hanh." }
Write-Host "OK: ma nguon va 4 file phat hanh dung la cua lan build da ghi"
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
$viewed = (Quiet { gh release view $Tag --repo $Repo 2>&1 } | Out-String)
if ($LASTEXITCODE -eq 0) { Fail "Release $Tag da ton tai tren $Repo." }
# Only "not found" means there is no Release yet; any other failure (network, sign-in) is not an answer.
if ($viewed -notmatch "(?i)release not found") { Fail "Khong kiem tra duoc Release $Tag tren GitHub: $($viewed.Trim())" }
# A tag left without a Release would make GitHub ignore the commit the Release is pinned to.
$remoteTag = (Quiet { git ls-remote --tags origin "refs/tags/$Tag" 2>$null } | Out-String).Trim()
if ($LASTEXITCODE -ne 0) { Fail "Khong kiem tra duoc tag $Tag tren GitHub." }
if ($remoteTag) { Fail "Tag $Tag da co tren GitHub nhung chua co Release. Hay kiem tra va xoa tag do truoc." }
$global:LASTEXITCODE = 0
Write-Host "OK: nhanh main, gh da dang nhap, chua co Release $Tag"

Step 3 "Commit thay doi"
# Something staged before this script ran is someone's own selection: never mix it into the release, never undo it.
$preStaged = @(git diff --cached --name-only)
if ($LASTEXITCODE -ne 0) { Fail "Khong doc duoc trang thai git (ma loi $LASTEXITCODE)." }
if ($preStaged.Count -gt 0) {
  Fail "Dang co $($preStaged.Count) file da duoc stage san (vi du: $($preStaged[0])). Hay commit hoac bo stage chung (git restore --staged .) roi chay lai."
}
# The whole project, as it was built: the staged tree must be exactly the source tree recorded at build time.
Run "git add" { git add -A }
$stagedTree = (Quiet { git write-tree 2>$null } | Out-String).Trim()
if ($stagedTree -ne $BuiltTree) {
  git reset -q | Out-Null
  Fail "Cac file sap commit khong khop ma nguon da build. Khong co gi bi commit. Hay chay lai LOOMA-build-install.cmd."
}
git diff --cached --quiet
$diffCode = $LASTEXITCODE
if ($diffCode -gt 1) { Fail "Khong kiem tra duoc cac file da stage (ma loi $diffCode)." }
if ($diffCode -eq 0) {
  Write-Host "Khong co thay doi moi de commit: ban build chinh la commit hien tai."
} else {
  # Show exactly what is about to be committed, so a stray file never rides along unnoticed.
  Write-Host ""
  Write-Host "Cac file se duoc commit (A = moi, M = sua, D = xoa):" -ForegroundColor Yellow
  git --no-pager diff --cached --name-status | Out-Host
  $answer = Read-Host "Commit dung cac file tren? Go y roi Enter de tiep tuc, Enter de dung"
  if ($answer -notmatch '^(y|yes|c|co)$') {
    # Nothing was staged before this script, so unstaging everything puts the index back exactly as it was.
    git reset -q | Out-Null
    Fail "Ban da dung lai truoc khi commit. Khong co gi bi commit hay push."
  }
  $notesTitle = (Get-Content $Notes -TotalCount 1 -Encoding UTF8).TrimStart("#").Trim()
  $msg = "$notesTitle`n`nSee $Notes for what changed."
  # Through a UTF-8 file without BOM: Windows PowerShell 5.1 can mangle Vietnamese passed as an argument.
  $msgFile = Join-Path $Root "release\looma-commit-message.txt"
  [System.IO.File]::WriteAllText($msgFile, $msg, (New-Object System.Text.UTF8Encoding $false))
  Run "git commit" { git commit -F $msgFile }
}
$global:LASTEXITCODE = 0
git --no-pager log -1 --stat | Out-Host
# One commit, read once: its own tree must be exactly the built source, and that very commit is what is pushed,
# tagged and released, whatever happens to the branch meanwhile.
$ReleaseSha = (Quiet { git rev-parse --verify HEAD 2>$null } | Out-String).Trim()
if ($ReleaseSha -notmatch '^[0-9a-f]{40,64}$') { Fail "Khong doc duoc ma commit hien tai." }
$releaseTree = (Quiet { git rev-parse --verify "$($ReleaseSha)^{tree}" 2>$null } | Out-String).Trim()
if ($releaseTree -ne $BuiltTree) { Fail "Commit $ReleaseSha khong khop ma nguon da build. Chua push gi." }

Step 4 "Push len GitHub"
# That commit, not whatever main is now; without --force, GitHub only accepts it as a fast-forward of main.
Run "git push" { git push origin "$($ReleaseSha):refs/heads/main" }

Step 5 "Tao GitHub Release $Tag"
# What is uploaded is a private copy of each file, checked against the build's fingerprint just before upload, so
# nothing that happens in release\ meanwhile (another build, say) can change what is published.
$Staging = Join-Path $Root ("release\looma-publish-{0}" -f [guid]::NewGuid().ToString("N"))
function Drop-Staging { Remove-Item -LiteralPath $Staging -Recurse -Force -ErrorAction SilentlyContinue }
# The copies are removed however this step ends: a failure, an error from a command, or Ctrl+C.
try {
New-Item -ItemType Directory -Force -Path $Staging | Out-Null
$Upload = @()
foreach ($asset in $Assets) {
  $copy = Join-Path $Staging (Split-Path -Leaf $asset)
  Copy-Item -LiteralPath (Join-Path $Root $asset) -Destination $copy
  $hash = (Get-FileHash -LiteralPath $copy -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($hash -ne $builtHashes[$asset]) { Drop-Staging; Fail "$asset da bi thay doi sau khi build. Chua tao tag hay Release nao." }
  $Upload += $copy
}
# The tag is made first, on the checked commit. Without --force, git refuses if a tag by that name already points
# elsewhere; the Release is then made only on that existing tag (--verify-tag), so GitHub cannot move it.
git push origin "$($ReleaseSha):refs/tags/$Tag"
if ($LASTEXITCODE -ne 0) { Drop-Staging; Fail "Khong tao duoc tag $Tag tren GitHub (co the tag da ton tai o commit khac). Chua tao Release." }
$tagSha = (((Quiet { git ls-remote origin "refs/tags/$Tag" 2>$null } | Out-String).Trim()) -split '\s+')[0]
if ($tagSha -ne $ReleaseSha) { Drop-Staging; Fail "Tag $Tag tren GitHub tro toi '$tagSha', khong phai commit da kiem $ReleaseSha. Chua tao Release." }
gh release create $Tag @Upload --repo $Repo --verify-tag --title "Looma $Version" --notes-file $Notes
$created = $LASTEXITCODE
} finally {
  Drop-Staging
}
if ($created -ne 0) {
  Fail "Tao Release that bai (ma loi $created). Tag $Tag da co o commit $ReleaseSha. Hay mo https://github.com/$Repo/releases xem Release (co the la ban nhap) va tag truoc; chi xoa tag (git push origin :refs/tags/$Tag) khi chac chan khong co Release nao dung no."
}
$tagSha = (((Quiet { git ls-remote origin "refs/tags/$Tag" 2>$null } | Out-String).Trim()) -split '\s+')[0]
if ($tagSha -ne $ReleaseSha) { Fail "Tag $Tag tren GitHub tro toi '$tagSha', khong phai commit da kiem $ReleaseSha. Hay kiem tra Release tren GitHub." }
$uploaded = @(gh release view $Tag --repo $Repo --json assets --jq ".assets[].name")
if ($LASTEXITCODE -ne 0) { Fail "Release da tao nhung khong doc lai duoc danh sach file. Hay kiem tra tren GitHub." }
$names = $uploaded -join ", "
foreach ($asset in $Assets) {
  $leaf = Split-Path -Leaf $asset
  if ($uploaded -cnotcontains $leaf) { Fail "Release da tao nhung thieu $leaf (co: $names)." }
}
Write-Host ""
Write-Host "HOAN TAT: https://github.com/$Repo/releases/tag/$Tag" -ForegroundColor Green
Write-Host "File: $names"
Stop-Transcript | Out-Null
exit 0
