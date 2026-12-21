# LOOMA <-> Codex bridge.
# Claude (in the Claude app) writes a question to release\codex-bridge\inbox\<id>.md.
# This window hands it to Codex CLI (codex exec, READ-ONLY sandbox) and Codex's answer lands in
# release\codex-bridge\outbox\<id>.md, where Claude reads it. <id>.status says running / done / failed.
# Codex can read the project but cannot change files. Close this window or press Ctrl+C to stop:
# nothing is sent to Codex while this window is closed.
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root
$Bridge = Join-Path $Root "release\codex-bridge"
$Inbox = Join-Path $Bridge "inbox"
$Outbox = Join-Path $Bridge "outbox"
$Done = Join-Path $Bridge "done"
$Logs = Join-Path $Bridge "logs"
foreach ($dir in @($Inbox, $Outbox, $Done, $Logs)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
$TimeoutMinutes = 45
$MaxRequestBytes = 200KB
$Utf8 = New-Object System.Text.UTF8Encoding $false

function Stamp { (Get-Date).ToString("yyyy-MM-dd HH:mm:ss") }
function Write-Utf8($path, $text) { [System.IO.File]::WriteAllText($path, $text, $Utf8) }
# Windows PowerShell 5.1 turns a native command's stderr into terminating errors under "Stop".
function Quiet([scriptblock]$cmd) {
  $previous = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try { & $cmd } finally { $ErrorActionPreference = $previous }
}

# Runs a program with arguments and returns what it printed (stdout + stderr), or "timeout".
function Invoke-Captured([string]$exe, [string]$arguments, [int]$timeoutMs) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  if ($exe -match '\.(cmd|bat)$') {
    $psi.FileName = "cmd.exe"
    $psi.Arguments = "/d /s /c `"`"$exe`" $arguments`""
  } else {
    $psi.FileName = $exe
    $psi.Arguments = $arguments
  }
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  try { $p = [System.Diagnostics.Process]::Start($psi) } catch { return "cannot start: $($_.Exception.Message)" }
  $out = $p.StandardOutput.ReadToEndAsync()
  $err = $p.StandardError.ReadToEndAsync()
  if (-not $p.WaitForExit($timeoutMs)) { try { $p.Kill() } catch {}; return "timeout" }
  return ($out.Result + $err.Result).Trim()
}

# Find every working Codex CLI. The "codex" first on PATH can be a broken shim (nvm puts one in .nodejs)
# or the Codex desktop app's alias, neither of which takes CLI commands.
# Only installed places are searched: nothing in the project folder can choose which program the bridge starts.
$candidates = New-Object System.Collections.Generic.List[string]
# The npm "codex.cmd" only starts the native codex.exe inside the package; running it directly skips the node launcher.
$npmPackage = Join-Path $env:APPDATA "npm\node_modules\@openai\codex"
if (Test-Path -LiteralPath $npmPackage) {
  Get-ChildItem -LiteralPath $npmPackage -Recurse -Filter "codex.exe" -File -ErrorAction SilentlyContinue | ForEach-Object { $candidates.Add($_.FullName) }
}
foreach ($found in @(Get-Command codex -All -ErrorAction SilentlyContinue)) {
  $source = $found.Source
  if (-not $source) { continue }
  if ($source -match '\.ps1$') { $source = [System.IO.Path]::ChangeExtension($source, ".cmd") }
  $candidates.Add($source)
}
$candidates.Add((Join-Path $env:APPDATA "npm\codex.cmd"))
$patterns = @(
  (Join-Path $env:USERPROFILE ".codex\packages\standalone\releases\*\codex.exe"),
  (Join-Path $env:USERPROFILE ".codex\packages\standalone\releases\*\*\codex.exe"),
  (Join-Path $env:LOCALAPPDATA "OpenAI\Codex\bin\*\codex.exe"),
  (Join-Path $env:LOCALAPPDATA "Programs\OpenAI\Codex\*\codex.exe")
)
foreach ($pattern in $patterns) {
  Get-ChildItem -Path $pattern -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | ForEach-Object { $candidates.Add($_.FullName) }
}
try {
  foreach ($package in @(Get-AppxPackage -Name "*Codex*" -ErrorAction SilentlyContinue)) {
    if ($package.InstallLocation) {
      Get-ChildItem -LiteralPath $package.InstallLocation -Recurse -Filter "codex.exe" -File -ErrorAction SilentlyContinue | ForEach-Object { $candidates.Add($_.FullName) }
    }
  }
} catch { }  # the app package folder can be off limits; the other places are still tried

$diagnose = New-Object System.Text.StringBuilder
[void]$diagnose.AppendLine("checked $(Stamp)")
$working = New-Object System.Collections.Generic.List[string]
$Versions = @{}
$seen = @{}
foreach ($candidate in $candidates) {
  if (-not $candidate) { continue }
  $key = $candidate.ToLowerInvariant()
  if ($seen.ContainsKey($key)) { continue }
  $seen[$key] = $true
  if (-not (Test-Path -LiteralPath $candidate)) { [void]$diagnose.AppendLine("missing  $candidate"); continue }
  # Never start the desktop app itself (an Electron folder has icudtl.dat next to its exe).
  if (Test-Path -LiteralPath (Join-Path (Split-Path -Parent $candidate) "icudtl.dat")) { [void]$diagnose.AppendLine("app-exe  $candidate"); continue }
  $output = Invoke-Captured $candidate "--version" 20000
  $firstLine = ($output -split "`r?`n")[0]
  [void]$diagnose.AppendLine("tried    $candidate => $firstLine")
  if ($output -match 'codex-cli\s+\d') { $working.Add($candidate); $Versions[$candidate] = $firstLine }
}
# Newest Codex first: an older CLI may not know the model set in ~/.codex/config.toml
# (the Codex app updates its own CLI more often than npm). Same version: native exe before a launcher script.
function Get-VersionKey([string]$text) {
  if ($text -match 'codex-cli\s+(\d+)\.(\d+)\.(\d+)') { return [int64]$Matches[1] * 1000000 + [int64]$Matches[2] * 1000 + [int64]$Matches[3] }
  return [int64]0
}
$Usable = New-Object System.Collections.Generic.List[string]
$ordered = @($working | Sort-Object -Property @{ Expression = { Get-VersionKey $Versions[$_] }; Descending = $true }, @{ Expression = { if ($_ -match '\.(cmd|bat)$') { 1 } else { 0 } }; Descending = $false })
foreach ($one in $ordered) { $Usable.Add($one) }
foreach ($one in $Usable) { [void]$diagnose.AppendLine("usable   $one") }
Write-Utf8 (Join-Path $Bridge "diagnose.txt") $diagnose.ToString()

if ($Usable.Count -eq 0) {
  Write-Host "Khong tim thay Codex CLI dung duoc (lenh 'codex' hien co khong nhan lenh CLI)." -ForegroundColor Red
  Write-Host "Da ghi ket qua do tim vao release\codex-bridge\diagnose.txt de Claude doc."
  Write-Host "Cach cai Codex CLI: mo PowerShell, chay: npm i -g @openai/codex   roi chay: codex login"
  exit 1
}

Write-Host "=== Cau noi Claude <-> Codex dang chay ===" -ForegroundColor Cyan
Write-Host "Cac ban Codex dung duoc (thu theo thu tu nay):"
foreach ($one in $Usable) { Write-Host "  $($Versions[$one])  $one" }
Write-Host "Codex chay o che do CHI DOC (--sandbox read-only): doc duoc code, khong sua duoc file."
Write-Host "Moi cau hoi tu Claude se hien o day. Dong cua so nay hoac bam Ctrl+C de dung."
Write-Host ""

while ($true) {
  Write-Utf8 (Join-Path $Bridge "bridge.alive") "looma-codex-bridge v3`r`n$(Stamp)`r`n$($Usable -join "`r`n")`r`n"
  $requests = @(Get-ChildItem -LiteralPath $Inbox -Filter "*.md" -File | Sort-Object LastWriteTime)
  foreach ($request in $requests) {
    $id = $request.BaseName
    if ($id -notmatch '^[A-Za-z0-9_-]{1,64}$' -or $request.Length -gt $MaxRequestBytes) {
      Write-Host "[$(Stamp)] Bo qua $($request.Name): ten hoac kich thuoc khong hop le." -ForegroundColor Yellow
      Move-Item -LiteralPath $request.FullName -Destination (Join-Path $Done "$($request.Name).ignored") -Force
      continue
    }
    # A file still being written is picked up on a later pass.
    if (((Get-Date) - $request.LastWriteTime).TotalSeconds -lt 2) { continue }
    $prompt = Join-Path $Done "$id.md"
    $answer = Join-Path $Outbox "$id.md"
    $status = Join-Path $Outbox "$id.status"
    Move-Item -LiteralPath $request.FullName -Destination $prompt -Force
    $title = Get-Content -LiteralPath $prompt -TotalCount 1 -Encoding UTF8
    Write-Host "[$(Stamp)] Claude hoi Codex ($id): $title" -ForegroundColor Cyan
    Write-Utf8 $status "running since $(Stamp)"
    $winner = $null
    $attempt = 0
    $outcome = ""
    foreach ($codexExe in @($Usable)) {
      $attempt++
      $log = Join-Path $Logs "$id.$attempt.log"
      $started = Get-Date
      # This Codex's own folder goes first on PATH for this run only, so a broken "codex.exe" shim
      # elsewhere on PATH is never the one that answers when Codex starts itself again.
      $savedPath = $env:PATH
      $env:PATH = (Split-Path -Parent $codexExe) + ";" + $savedPath
      try {
        # The prompt goes in on stdin, byte for byte; Codex's progress goes to the log, its final answer to outbox.
        $cmdLine = "/d /s /c `"`"$codexExe`" exec --sandbox read-only -o `"$answer`" - < `"$prompt`" > `"$log`" 2>&1`""
        $process = Start-Process -FilePath "cmd.exe" -ArgumentList $cmdLine -WorkingDirectory $Root -NoNewWindow -PassThru
      } finally {
        $env:PATH = $savedPath
      }
      $null = $process.Handle  # keeps ExitCode readable after the process exits
      if (-not $process.WaitForExit($TimeoutMinutes * 60 * 1000)) {
        Quiet { taskkill.exe /T /F /PID $process.Id 2>&1 | Out-Null }
        $outcome = "failed: timed out after $TimeoutMinutes minutes (codex=$codexExe)"
        break
      }
      $code = $process.ExitCode
      $minutes = [math]::Round(((Get-Date) - $started).TotalMinutes, 1)
      if ($code -eq 0 -and (Test-Path -LiteralPath $answer) -and (Get-Item -LiteralPath $answer).LastWriteTime -ge $started) {
        $winner = $codexExe
        $outcome = "done exit=0 minutes=$minutes codex=$codexExe"
        break
      }
      $outcome = "failed exit=$code minutes=$minutes codex=$codexExe (see logs\$id.$attempt.log)"
      # A run that got going and then failed is not retried: another try would spend Codex quota again.
      if ($minutes -ge 2) { break }
      Write-Host "[$(Stamp)] Ban Codex nay loi ngay (ma $code), thu ban tiep theo..." -ForegroundColor Yellow
    }
    Write-Utf8 $status $outcome
    if ($winner) {
      Write-Host "[$(Stamp)] Codex da tra loi ($id). $outcome" -ForegroundColor Green
      # Use the Codex that worked first next time.
      [void]$Usable.Remove($winner)
      $Usable.Insert(0, $winner)
    } else {
      Write-Host "[$(Stamp)] Codex bao loi ($id). $outcome" -ForegroundColor Red
    }
  }
  Start-Sleep -Seconds 3
}
