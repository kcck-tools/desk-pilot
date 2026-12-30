# edge-guard.ps1 - read-only desktop state probe for win-pilot edge-tabs.
# Emits one JSON object per sample: foreground hwnd, cursor position, visible
# msedge top-level window captions (active-tab proxy), and last input tick.
# Actions: snap (one sample) | watch (continuous samples every IntervalMs).
# This script only reads desktop state; it never activates, moves, or sends input.

param(
  [ValidateSet('snap', 'watch')]
  [string]$Action = 'snap',
  [int]$IntervalMs = 50,
  [int]$Count = 0
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

if ($IntervalMs -lt 10) { $IntervalMs = 10 }

if (-not ('EdgeGuardNative' -as [type])) {
  Add-Type @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class EdgeGuardNative
{
    [StructLayout(LayoutKind.Sequential)]
    struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }

    delegate bool EnumWindowsProc(IntPtr h, IntPtr l);

    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc cb, IntPtr l);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextLength(IntPtr h);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);

    const char SEP = '\u001f';

    static string SafeText(IntPtr h)
    {
        int len = GetWindowTextLength(h);
        if (len <= 0) return "";
        var sb = new StringBuilder(len + 2);
        GetWindowText(h, sb, sb.Capacity);
        return sb.ToString().Replace('\r', ' ').Replace('\n', ' ').Replace(SEP, ' ');
    }

    static string ProcName(uint pid)
    {
        try { return Process.GetProcessById((int)pid).ProcessName; }
        catch { return ""; }
    }

    public static string[] Snap()
    {
        var lines = new List<string>();
        IntPtr fg = GetForegroundWindow();
        uint fgPid = 0;
        if (fg != IntPtr.Zero) GetWindowThreadProcessId(fg, out fgPid);
        lines.Add("fg" + SEP + fg.ToInt64() + SEP + fgPid + SEP + ProcName(fgPid) + SEP + SafeText(fg));

        POINT pt;
        int cx = 0, cy = 0;
        if (GetCursorPos(out pt)) { cx = pt.X; cy = pt.Y; }
        lines.Add("cursor" + SEP + cx + SEP + cy);

        LASTINPUTINFO lii = new LASTINPUTINFO();
        lii.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
        uint tick = 0;
        if (GetLastInputInfo(ref lii)) tick = lii.dwTime;
        lines.Add("lastinput" + SEP + tick);

        var procCache = new Dictionary<uint, string>();
        var edges = new List<string>();
        EnumWindows((h, l) =>
        {
            if (!IsWindowVisible(h)) return true;
            string title = SafeText(h);
            if (title.Length == 0) return true;
            uint pid;
            GetWindowThreadProcessId(h, out pid);
            string name;
            if (!procCache.TryGetValue(pid, out name))
            {
                name = ProcName(pid);
                procCache[pid] = name;
            }
            if (string.Equals(name, "msedge", StringComparison.OrdinalIgnoreCase))
                edges.Add(h.ToInt64().ToString() + SEP + title);
            return true;
        }, IntPtr.Zero);
        edges.Sort(StringComparer.Ordinal);
        foreach (var e in edges) lines.Add("edge" + SEP + e);
        return lines.ToArray();
    }
}
'@
}

function Get-EdgeSnapshot {
  $lines = [EdgeGuardNative]::Snap()
  $fgHwnd = 0L; $fgPid = 0; $fgProc = ''; $fgTitle = ''
  $cx = 0; $cy = 0; $tick = 0L
  $edge = @()
  foreach ($line in $lines) {
    $p = $line -split ([char]31)
    switch ($p[0]) {
      'fg' {
        $fgHwnd = [long]$p[1]
        $fgPid = [int]$p[2]
        $fgProc = $p[3]
        $fgTitle = $p[4]
      }
      'cursor' { $cx = [int]$p[1]; $cy = [int]$p[2] }
      'lastinput' { $tick = [long]$p[1] }
      'edge' {
        $edge += [pscustomobject]@{ hwnd = [long]$p[1]; title = $p[2] }
      }
    }
  }
  [pscustomobject]@{
    ok = $true
    foreground_hwnd = $fgHwnd
    foreground_pid = $fgPid
    foreground_process = $fgProc
    foreground_title = $fgTitle
    cursor_x = $cx
    cursor_y = $cy
    last_input_tick = $tick
    edge_windows = @($edge)
  }
}

if ($Action -eq 'snap') {
  [Console]::Out.WriteLine((Get-EdgeSnapshot | ConvertTo-Json -Compress -Depth 5))
  [Console]::Out.Flush()
  exit 0
}

$seq = 0
while ($true) {
  $seq++
  $snap = Get-EdgeSnapshot
  if ($null -eq $snap) { exit 1 }
  [Console]::Out.WriteLine(($snap | ConvertTo-Json -Compress -Depth 5))
  [Console]::Out.Flush()
  if ($Count -gt 0 -and $seq -ge $Count) { exit 0 }
  Start-Sleep -Milliseconds $IntervalMs
}