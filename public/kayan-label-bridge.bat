<# :
@echo off
set "KB_SELF=%~f0"
set "KB_DIR=%LOCALAPPDATA%\KayanLabelBridge"
if not exist "%KB_DIR%" mkdir "%KB_DIR%"
if /i not "%~f0"=="%KB_DIR%\bridge.bat" copy /y "%~f0" "%KB_DIR%\bridge.bat" >nul
> "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\KayanLabelBridge.cmd" echo @start "" /min "%%LOCALAPPDATA%%\KayanLabelBridge\bridge.bat" run
set "KB_SELF=%KB_DIR%\bridge.bat"
start "" powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command "iex (Get-Content -Raw -LiteralPath $env:KB_SELF)"
if /i "%~1"=="run" exit
echo.
echo  Kayan label bridge installed and running.
echo  It starts automatically with Windows. You can close this window.
echo.
pause
exit /b
#>
$ErrorActionPreference = 'Stop'
$allowed = @('https://kayan-pos.vercel.app', 'http://localhost:5173')

Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class KayanRaw {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public class DocInfo { public string Name; public string OutputFile; public string DataType; }
  [DllImport("winspool.drv", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool OpenPrinterW(string name, out IntPtr h, IntPtr defaults);
  [DllImport("winspool.drv", CharSet=CharSet.Unicode, SetLastError=true)] static extern int StartDocPrinterW(IntPtr h, int level, [In] DocInfo di);
  [DllImport("winspool.drv", SetLastError=true)] static extern bool StartPagePrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError=true)] static extern bool WritePrinter(IntPtr h, byte[] data, int count, out int written);
  [DllImport("winspool.drv", SetLastError=true)] static extern bool EndPagePrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError=true)] static extern bool EndDocPrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError=true)] static extern bool ClosePrinter(IntPtr h);
  public static void Send(string printer, byte[] data) {
    IntPtr h;
    if (!OpenPrinterW(printer, out h, IntPtr.Zero)) throw new Exception("OpenPrinter failed");
    try {
      DocInfo di = new DocInfo(); di.Name = "Kayan label"; di.DataType = "RAW";
      if (StartDocPrinterW(h, 1, di) == 0) throw new Exception("StartDocPrinter failed");
      try {
        StartPagePrinter(h);
        int written;
        if (!WritePrinter(h, data, data.Length, out written) || written != data.Length) throw new Exception("WritePrinter failed");
        EndPagePrinter(h);
      } finally { EndDocPrinter(h); }
    } finally { ClosePrinter(h); }
  }
}
'@

function Find-LabelPrinter {
  Get-CimInstance Win32_Printer | Where-Object { $_.Name -match 'XP-?233|Xprinter' } |
    Sort-Object @{ Expression = { $_.Name -notmatch '233' } }, WorkOffline |
    Select-Object -First 1 -ExpandProperty Name
}

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add('http://localhost:9123/')
try { $listener.Start() } catch { exit }  # already running

while ($listener.IsListening) {
  $ctx = $listener.GetContext()
  try {
    $req = $ctx.Request
    $res = $ctx.Response
    $origin = $req.Headers['Origin']
    $status = 200
    $body = @{ ok = $true }
    if ($allowed -notcontains $origin) {
      $status = 403; $body = @{ ok = $false; error = 'origin not allowed' }
    } else {
      $res.Headers.Add('Access-Control-Allow-Origin', $origin)
      $res.Headers.Add('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
      $res.Headers.Add('Access-Control-Allow-Headers', 'Content-Type')
      $res.Headers.Add('Access-Control-Allow-Private-Network', 'true')
      try {
        if ($req.HttpMethod -eq 'GET') {
          $body = @{ ok = $true; printer = [string](Find-LabelPrinter) }
        } elseif ($req.HttpMethod -eq 'POST') {
          if ($req.ContentLength64 -le 0 -or $req.ContentLength64 -gt 2MB) { throw 'bad size' }
          $reader = New-Object System.IO.StreamReader($req.InputStream)
          $job = $reader.ReadToEnd() | ConvertFrom-Json
          $printer = Find-LabelPrinter
          if (-not $printer) { throw 'label printer not found' }
          [KayanRaw]::Send($printer, [Convert]::FromBase64String($job.data))
          $body = @{ ok = $true; printer = $printer }
        }
      } catch {
        $status = 500; $body = @{ ok = $false; error = "$($_.Exception.Message)" }
      }
    }
    $bytes = [Text.Encoding]::UTF8.GetBytes(($body | ConvertTo-Json -Compress))
    $res.StatusCode = $status
    $res.ContentType = 'application/json'
    $res.OutputStream.Write($bytes, 0, $bytes.Length)
    $res.Close()
  } catch { }
}
