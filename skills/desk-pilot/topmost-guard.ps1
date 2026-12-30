# topmost-guard.ps1 — GUI 任务前后自检：谁被置顶了、谁被挪了
#
# 为什么有它：agent 为了"截图清楚/点得到"把窗口 SetWindowPos 成 HWND_TOPMOST，
# 用户屏幕上就被钉住一个挡人的窗口（历史事故）。文案管不住，这个能管住。
#
# 用法：
#   pwsh -File topmost-guard.ps1 -Action snapshot   # 开工前记基线（默认 %TEMP%\win-pilot-topmost.json）
#   pwsh -File topmost-guard.ps1 -Action check      # 收工后比对：新增置顶=违规 exit 1；位移=警告 exit 0
#   pwsh -File topmost-guard.ps1 -Action list       # 只看当前置顶窗口
#   pwsh -File topmost-guard.ps1 -Action check -Json
#   pwsh -File topmost-guard.ps1 -SelfTest          # 离线自测（不读实时窗口）
#
# 判据：新增置顶一律算违规（agent 不许自己把窗口钉到最上层）。
#       窗口位移只警告，由调用方在汇报里说明动了哪个窗口、为什么。

param(
  [ValidateSet('snapshot', 'check', 'list')]
  [string]$Action = 'check',
  [string]$Baseline = (Join-Path $env:TEMP 'win-pilot-topmost.json'),
  [int]$MoveTolerance = 8,
  [switch]$Json,
  [switch]$SelfTest
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

if (-not ('TopScan' -as [type])) {
  Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class TopScan
{
    delegate bool EnumProc(IntPtr h, IntPtr l);

    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);

    [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }

    // 每行：hwnd|pid|topmost|L,T,R,B|class|title
    public static string[] Scan()
    {
        var list = new List<string>();
        EnumWindows((h, l) =>
        {
            if (!IsWindowVisible(h)) return true;
            int ex = GetWindowLong(h, -20);
            // 不过滤 WS_POPUP：浮动窗/迷你播放器/通知 HUD 常是 popup 且可能 topmost，
            // 过滤掉就会漏判（实测过滤后 34 个可见窗口只剩 12 个）。系统常驻置顶靠 $noiseClasses 排除。
            var c = new StringBuilder(256); GetClassName(h, c, 256);
            var t = new StringBuilder(512); GetWindowText(h, t, 512);
            uint pid; GetWindowThreadProcessId(h, out pid);
            RECT r; GetWindowRect(h, out r);
            list.Add(string.Format("{0}|{1}|{2}|{3},{4},{5},{6}|{7}|{8}",
                h.ToInt64(), pid, ((ex & 8) != 0) ? "1" : "0",
                r.L, r.T, r.R, r.B,
                c.ToString().Replace("|", "/"), t.ToString().Replace("|", "/")));
            return true;
        }, IntPtr.Zero);
        return list.ToArray();
    }
}
'@
}

function Get-Windows {
  $out = @()
  foreach ($line in [TopScan]::Scan()) {
    $p = $line -split '\|'
    if ($p.Count -lt 6) { continue }
    $rect = $p[3] -split ','
    $out += [pscustomobject]@{
      hwnd    = [long]$p[0]
      pid     = [int]$p[1]
      topmost = ($p[2] -eq '1')
      l       = [int]$rect[0]
      t       = [int]$rect[1]
      r       = [int]$rect[2]
      b       = [int]$rect[3]
      cls     = $p[4]
      title   = $p[5]
    }
  }
  $out
}

# 桌面自带的常驻置顶，不算违规来源（基线里也会出现，靠差异比对天然排除）
$noiseClasses = @(
  'Shell_TrayWnd', 'Shell_SecondaryTrayWnd', 'Progman', 'WorkerW',
  'ThumbnailDeviceHelperWnd', 'SoPY_Status', 'SoPY_UI', 'SoPY_Hint', 'SoPY_Comp', 'SoPY_Menu',
  'Sogou_TSF_UI', 'MSCTFIME UI', 'IME',
  'XamlExplorerHostIslandWindow_WASDK', 'CEF-OSC-WIDGET', 'MultitaskingViewFrame',
  'ForegroundStaging', 'Windows.UI.Core.CoreWindow', 'TaskListThumbnailWnd'
)

# Some Electron/Chromium apps recreate an off-screen hidden topmost helper window
# (Chrome_WidgetWin_1, empty title, entirely above the screen) without agent
# action. Ignore only that exact signature so hwnd churn is not reported as a
# new topmost violation; visible or titled windows stay checked.
function Test-IgnoredOffscreenHelper {
  param(
    [string]$ProcName,
    [string]$Cls,
    [string]$Title,
    [int]$L,
    [int]$T,
    [int]$R,
    [int]$B
  )
  if ($Cls -cne 'Chrome_WidgetWin_1') { return $false }
  if (-not [string]::IsNullOrWhiteSpace($Title)) { return $false }
  if ($R -le $L -or $B -le $T) { return $false }
  return ($B -le 0)
}

$script:procNameCache = @{}
function Get-ProcNameById {
  param([int]$ProcId)
  if ($script:procNameCache.ContainsKey($ProcId)) { return $script:procNameCache[$ProcId] }
  $name = ''
  try { $name = [string](Get-Process -Id $ProcId -ErrorAction Stop).ProcessName } catch {}
  $script:procNameCache[$ProcId] = $name
  return $name
}

function Test-IgnoredWindow {
  param($W)
  if ($noiseClasses -contains $W.cls) { return $true }
  $pn = Get-ProcNameById -ProcId ([int]$W.pid)
  return (Test-IgnoredOffscreenHelper -ProcName $pn -Cls ([string]$W.cls) -Title ([string]$W.title) `
    -L ([int]$W.l) -T ([int]$W.t) -R ([int]$W.r) -B ([int]$W.b))
}

if ($SelfTest) {
  $cases = @(
    @{ name = 'electron offscreen helper'; pn = 'electron-app'; cls = 'Chrome_WidgetWin_1'; title = ''; l = 0; t = -1100; r = 1320; b = -100; want = $true },
    @{ name = 'other process offscreen'; pn = 'msedge'; cls = 'Chrome_WidgetWin_1'; title = ''; l = 0; t = -1100; r = 1320; b = -100; want = $true },
    @{ name = 'electron titled offscreen'; pn = 'electron-app'; cls = 'Chrome_WidgetWin_1'; title = 'x'; l = 0; t = -1100; r = 1320; b = -100; want = $false },
    @{ name = 'electron visible empty title'; pn = 'electron-app'; cls = 'Chrome_WidgetWin_1'; title = ''; l = 0; t = -100; r = 1320; b = 900; want = $false },
    @{ name = 'electron other class'; pn = 'electron-app'; cls = 'OtherWindow'; title = ''; l = 0; t = -1100; r = 1320; b = -100; want = $false }
  )
  $failed = 0
  foreach ($c in $cases) {
    $got = Test-IgnoredOffscreenHelper -ProcName $c.pn -Cls $c.cls -Title $c.title -L $c.l -T $c.t -R $c.r -B $c.b
    if ($got -ne $c.want) {
      $failed++
      Write-Host ("FAIL {0}: got={1} want={2}" -f $c.name, $got, $c.want)
    }
  }
  $imeNoise = Test-IgnoredWindow ([pscustomobject]@{ pid = 0; cls = 'SoPY_Comp'; title = ''; l = 0; t = 0; r = 1; b = 1 })
  if (-not $imeNoise) { $failed++; Write-Host 'FAIL ime noise class not ignored' }
  if ($failed -gt 0) { exit 1 }
  "topmost-guard selftest: PASS $($cases.Count + 1)/$($cases.Count + 1)"
  exit 0
}

$wins = @(Get-Windows | Where-Object { -not (Test-IgnoredWindow $_) })
$top = @($wins | Where-Object { $_.topmost })

switch ($Action) {

  'list' {
    if ($Json) {
      $top | ConvertTo-Json -Depth 4
    } else {
      "topmost windows: $($top.Count)"
      $top | ForEach-Object { "  hwnd={0} pid={1} {2},{3}-{4},{5} class={6} '{7}'" -f $_.hwnd, $_.pid, $_.l, $_.t, $_.r, $_.b, $_.cls, $_.title }
    }
    exit 0
  }

  'snapshot' {
    $data = [pscustomobject]@{
      takenAt = (Get-Date).ToString('o')
      windows = $wins
    }
    $dir = Split-Path -Parent $Baseline
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $data | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $Baseline -Encoding UTF8
    if ($Json) {
      [pscustomobject]@{ ok = $true; action = 'snapshot'; baseline = $Baseline; windows = $wins.Count; topmost = $top.Count } | ConvertTo-Json
    } else {
      "snapshot ok: $($wins.Count) windows, $($top.Count) topmost -> $Baseline"
    }
    exit 0
  }

  'check' {
    if (-not (Test-Path -LiteralPath $Baseline)) {
      if ($Json) { [pscustomobject]@{ ok = $false; error = 'no_baseline'; baseline = $Baseline } | ConvertTo-Json } else { "no baseline at $Baseline — run -Action snapshot first" }
      exit 2
    }
    $base = Get-Content -LiteralPath $Baseline -Raw -Encoding UTF8 | ConvertFrom-Json
    $baseTop = @($base.windows | Where-Object { $_.topmost } | Where-Object { -not (Test-IgnoredWindow $_) })
    $baseById = @{}
    foreach ($w in $base.windows) { $baseById[[long]$w.hwnd] = $w }

    $newTopmost = @($top | Where-Object { $_.hwnd -notin @($baseTop | ForEach-Object { [long]$_.hwnd }) })
    $moved = @()
    foreach ($w in $wins) {
      $old = $baseById[[long]$w.hwnd]
      if (-not $old) { continue }
      if ([math]::Abs($w.l - $old.l) -gt $MoveTolerance -or [math]::Abs($w.t - $old.t) -gt $MoveTolerance -or
          [math]::Abs($w.r - $old.r) -gt $MoveTolerance -or [math]::Abs($w.b - $old.b) -gt $MoveTolerance) {
        $moved += [pscustomobject]@{
          hwnd = $w.hwnd; pid = $w.pid; title = $w.title
          before = "$($old.l),$($old.t),$($old.r),$($old.b)"
          after  = "$($w.l),$($w.t),$($w.r),$($w.b)"
        }
      }
    }
    $newWindows = @($wins | Where-Object { -not $baseById[[long]$_.hwnd] })

    $violation = ($newTopmost.Count -gt 0)
    if ($Json) {
      [pscustomobject]@{
        ok = (-not $violation); action = 'check'; baseline = $Baseline
        new_topmost = $newTopmost; moved = $moved
        new_windows = @($newWindows | Select-Object hwnd, pid, title)
        counts = [pscustomobject]@{ new_topmost = $newTopmost.Count; moved = $moved.Count; new_windows = $newWindows.Count }
      } | ConvertTo-Json -Depth 5
    } else {
      if ($violation) {
        "VIOLATION: $($newTopmost.Count) 个窗口在你之后被置顶（agent 不许自己置顶）："
        $newTopmost | ForEach-Object { "  hwnd={0} pid={1} class={2} '{3}' rect={4},{5}-{6},{7}" -f $_.hwnd, $_.pid, $_.cls, $_.title, $_.l, $_.t, $_.r, $_.b }
        "  → 复原：SetWindowPos(hwnd, -2 /*NOTOPMOST*/, 0,0,0,0, 0x0013)，并说明是谁置顶的"
      } else {
        "ok: 新增置顶 0"
      }
      if ($moved.Count -gt 0) {
        "WARN: $($moved.Count) 个原有窗口位置变了（要说明动了哪个、为什么）："
        $moved | ForEach-Object { "  hwnd={0} pid={1} '{2}' {3} -> {4}" -f $_.hwnd, $_.pid, $_.title, $_.before, $_.after }
      }
      if ($newWindows.Count -gt 0) {
        "info: 新增窗口 $($newWindows.Count) 个（自己启动的应用属正常）："
        $newWindows | ForEach-Object { "  hwnd={0} pid={1} '{2}'" -f $_.hwnd, $_.pid, $_.title }
      }
    }
    if ($violation) { exit 1 } else { exit 0 }
  }
}