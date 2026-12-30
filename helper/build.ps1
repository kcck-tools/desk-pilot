# Rebuild desk-pilot-helper.exe from helper/src (copylee711 helper, MIT).
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File helper\build.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File helper\build.ps1 -Output .tmp\helper-test.exe
param(
  [string]$Output = (Join-Path $PSScriptRoot 'desk-pilot-helper.exe')
)
$ErrorActionPreference = 'Stop'
$framework = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319'
$csc = Join-Path $framework 'csc.exe'
$wpf = Join-Path $framework 'WPF'
$srcDir = Join-Path $PSScriptRoot 'src'
$sources = @(Get-ChildItem -LiteralPath $srcDir -Filter *.cs | Sort-Object Name | ForEach-Object { $_.FullName })
if ($sources.Count -eq 0) { throw "No C# sources found in $srcDir" }
if (-not (Test-Path -LiteralPath $csc)) { throw "csc.exe not found: $csc" }
$refs = @(
  (Join-Path $framework 'System.dll'),
  (Join-Path $framework 'System.Core.dll'),
  (Join-Path $framework 'System.Drawing.dll'),
  (Join-Path $framework 'System.Windows.Forms.dll'),
  (Join-Path $framework 'System.Web.Extensions.dll'),
  (Join-Path $framework 'System.Xaml.dll'),
  (Join-Path $wpf 'WindowsBase.dll'),
  (Join-Path $wpf 'PresentationCore.dll'),
  (Join-Path $wpf 'PresentationFramework.dll'),
  (Join-Path $wpf 'UIAutomationClient.dll'),
  (Join-Path $wpf 'UIAutomationTypes.dll')
)
foreach ($ref in $refs) {
  if (-not (Test-Path -LiteralPath $ref)) { throw "Reference assembly not found: $ref" }
}
$outFull = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Output)
$cscArgs = @('/nologo', '/target:winexe', ('/out:' + $outFull)) + ($refs | ForEach-Object { '/r:' + $_ }) + $sources
& $csc @cscArgs
if ($LASTEXITCODE -ne 0) { throw "csc failed with exit code $LASTEXITCODE" }
Write-Host ("Built {0} ({1} bytes)" -f $outFull, (Get-Item -LiteralPath $outFull).Length)
