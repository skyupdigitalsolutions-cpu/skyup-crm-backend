// services/excelPcProgram.js — the "Skyup Excel Sync.cmd" program for the PC
// that has the Excel file. Double-click to run: it uses Windows' own
// PowerShell (nothing to install), asks once which Excel file to use, and
// sends the file to the CRM every time it's saved. Optional: starts with
// Windows (shortcut in the Startup folder, minimised).
//
// The file is a batch/PowerShell hybrid: cmd runs the first lines, which start
// PowerShell on the same file; PowerShell sees those lines as a comment.
"use strict";

const SCRIPT = String.raw`<# : batch part
@echo off
title Skyup Excel Sync
set "SKYUP_SELF=%~f0"
powershell -NoProfile -ExecutionPolicy Bypass -Command "iex ([IO.File]::ReadAllText($env:SKYUP_SELF))"
echo.
pause
goto :eof
#>
# Skyup CRM - sends your Excel file to the finance dashboard (Payment vouchers)
# every time you save it. Keep this window open; you can minimise it.
$Url = '__URL__'
$Key = '__KEY__'

$ErrorActionPreference = 'Stop'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}
$Self = $env:SKYUP_SELF
$PathFile = [IO.Path]::ChangeExtension($Self, '.file.txt')

function Log($msg, $color = 'Gray') { Write-Host ('[{0}] {1}' -f (Get-Date -Format 'dd-MM-yyyy HH:mm:ss'), $msg) -ForegroundColor $color }

$mutex = New-Object Threading.Mutex($false, 'Local\SkyupExcelSync')
if (-not $mutex.WaitOne(0)) { Log 'Skyup Excel Sync is already running on this PC (look for its window).' 'Yellow'; return }

function Pick-File {
  Add-Type -AssemblyName System.Windows.Forms
  $d = New-Object System.Windows.Forms.OpenFileDialog
  $d.Title = 'Choose the Excel file for payment vouchers'
  $d.Filter = 'Excel workbook (*.xlsx;*.xlsm)|*.xlsx;*.xlsm'
  if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { return $d.FileName }
  return $null
}

function Add-Startup {
  try {
    $startup = [Environment]::GetFolderPath('Startup')
    $sh = New-Object -ComObject WScript.Shell
    $lnk = $sh.CreateShortcut((Join-Path $startup 'Skyup Excel Sync.lnk'))
    $lnk.TargetPath = $Self
    $lnk.WorkingDirectory = Split-Path $Self
    $lnk.WindowStyle = 7
    $lnk.Save()
    Log 'It will now start by itself (minimised) when this PC starts.' 'Green'
  } catch { Log ('Could not add it to Startup: ' + $_.Exception.Message) 'Yellow' }
}

$File = $null
if (Test-Path -LiteralPath $PathFile) { $File = ([IO.File]::ReadAllText($PathFile)).Trim() }
if (-not $File -or -not (Test-Path -LiteralPath $File)) {
  Log 'Choose your Excel file in the window that opens...' 'Yellow'
  $File = Pick-File
  if (-not $File) { Log 'No file chosen. Close this window and double-click the program again.' 'Red'; return }
  [IO.File]::WriteAllText($PathFile, $File)
  $ans = Read-Host 'Start this automatically every time the PC starts? (Y/N)'
  if ($ans -match '^[Yy]') { Add-Startup }
}

Log ('Watching: ' + $File) 'Cyan'
Log 'Every time you save this Excel file it goes to the CRM. Keep this window open (minimise it).'
Log ('To use another file: close this window, delete "' + (Split-Path $PathFile -Leaf) + '" next to the program, and start it again.') 'DarkGray'

function Send-File([bool]$ping) {
  $h = @{ 'x-sync-key' = $Key; 'x-pc-name' = [Uri]::EscapeDataString($env:COMPUTERNAME); 'x-file-path' = [Uri]::EscapeDataString($File) }
  if ($ping) {
    return Invoke-RestMethod -Uri ($Url + '?ping=1') -Method Post -Headers $h -TimeoutSec 60 -UseBasicParsing
  }
  $fs = [IO.File]::Open($File, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
  try { $ms = New-Object IO.MemoryStream; $fs.CopyTo($ms); $bytes = $ms.ToArray() } finally { $fs.Close() }
  $info = Get-Item -LiteralPath $File
  $h['x-file-name'] = [Uri]::EscapeDataString($info.Name)
  $h['x-file-modified'] = $info.LastWriteTimeUtc.ToString('o')
  return Invoke-RestMethod -Uri $Url -Method Post -Headers $h -Body $bytes -ContentType 'application/octet-stream' -TimeoutSec 180 -UseBasicParsing
}

function Error-Text($err) {
  $msg = $null
  try { if ($err.ErrorDetails -and $err.ErrorDetails.Message) { $msg = ($err.ErrorDetails.Message | ConvertFrom-Json).message } } catch {}
  if (-not $msg) { $msg = $err.Exception.Message }
  return $msg
}

function Stamp {
  try { $i = Get-Item -LiteralPath $File -ErrorAction Stop; return ('{0}-{1}' -f $i.LastWriteTimeUtc.Ticks, $i.Length) } catch { return $null }
}

$last = $null; $pending = $null; $first = $true; $missing = 0
$lastContact = Get-Date; $retryAt = Get-Date
while ($true) {
  $s = Stamp
  if (-not $s) {
    $missing++
    if ($missing -eq 3) { Log 'The Excel file is not there any more (moved or renamed?). Waiting for it...' 'Yellow' }
  } else {
    $missing = 0
    if ($s -ne $last -and (Get-Date) -ge $retryAt) {
      # Send once the file has stopped changing (saving finished)
      if ($first -or $s -eq $pending) {
        try {
          $r = Send-File $false
          $last = $s; $pending = $null; $first = $false; $lastContact = Get-Date
          if (-not $r.live) { Log 'Sent. Live sync is OFF in the dashboard, so no vouchers were made yet.' 'Yellow' }
          elseif ($r.error) { Log ('Sent, but the sync had a problem: ' + $r.error) 'Red' }
          else {
            $x = $r.result
            $txt = 'Sent - vouchers: {0} new, {1} updated' -f $x.created, $x.updated
            if ($x.missing) { $txt += (', {0} to check (row removed)' -f $x.missing) }
            if ($x.errors) { $txt += (', {0} row(s) could not be read (see the dashboard)' -f $x.errors) }
            Log $txt 'Green'
          }
        } catch {
          $ex = $_.Exception; if ($ex.InnerException) { $ex = $ex.InnerException }
          if ($ex -is [System.IO.IOException]) {
            Log 'Could not read the file yet (still saving?). Trying again...' 'DarkGray'
            $retryAt = (Get-Date).AddSeconds(5)
          } else {
            $code = 0; try { $code = [int]$_.Exception.Response.StatusCode } catch {}
            Log ('Not sent: ' + (Error-Text $_)) 'Red'
            if ($code -eq 400) { $last = $s; $pending = $null; $first = $false }          # file problem: wait for the next save
            elseif ($code -eq 403) { $retryAt = (Get-Date).AddMinutes(5) }
            else { Log 'Trying again in 30 seconds...' 'DarkGray'; $retryAt = (Get-Date).AddSeconds(30) }
          }
        }
      } else { $pending = $s }
    } elseif (((Get-Date) - $lastContact).TotalMinutes -ge 5) {
      try { $null = Send-File $true } catch {}
      $lastContact = Get-Date
    }
  }
  Start-Sleep -Seconds 3
}
`;

/** The program text for one company (Windows line endings, as cmd needs). */
function pcProgram({ url, key }) {
  return SCRIPT.replace("__URL__", String(url).replace(/'/g, "''")).replace("__KEY__", String(key)).replace(/\r?\n/g, "\r\n");
}

module.exports = { pcProgram };
