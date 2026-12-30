# helper

`desk-pilot-helper.exe` is built from the C# helper of
[copylee711/dsh-computer-use](https://github.com/copylee711/dsh-computer-use) (MIT).
It provides the hidden-desktop host and the background UIA actions used by
`src/hidden.js`.

## Contents

- `desk-pilot-helper.exe` — the binary shipped with the plugin.
- `src/*.cs` — the upstream helper C# source used for the build
  (`Background`, `BrowserHost`, `Capture`, `Collab`, `Desktop`, `ElevatedHost`,
  `Input`, `Native`, `Overlay`, `Program`, `Sketch`, `Uia`, `Windows`), with
  the two local changes below.
- `Uia.patch` — local patch for `Uia.cs`.
- `Desktop.patch` — local patch for `Desktop.cs` (hidden desktop name from
  `DESK_PILOT_HIDDEN_DESKTOP`, default `DshComputerUseBackground`).
- `build.ps1` — reproducible build script.
- `LICENSE-copylee.txt` — the upstream MIT license.

Upstream `helper/Uia.cs` was at commit
`8a6b0afa3f873555bfb0cd6a74cd17f0472ea09b` (2026-12-05) when retrieved; the
other files were retrieved from `main` on the same day.

## Build

Windows .NET Framework `csc.exe` (4.0.30319). From the repository root:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File helper\build.ps1
# optional: write somewhere else without touching the shipped binary
powershell -NoProfile -ExecutionPolicy Bypass -File helper\build.ps1 -Output .tmp\desk-pilot-helper.exe
```

The script compiles every `helper/src/*.cs` with references `System`,
`System.Core`, `System.Drawing`, `System.Windows.Forms`,
`System.Web.Extensions`, `System.Xaml` (from the framework directory),
`WindowsBase`, `PresentationCore`, `PresentationFramework`,
`UIAutomationClient`, `UIAutomationTypes` (from the `WPF` subdirectory) and
`/target:winexe`.

## Local patch

`Uia.patch` wraps the two `ValuePattern.ValueProperty` reads (around lines 379
and 1384 of upstream `Uia.cs`) in `try/catch` so hidden-desktop WPF controls can
be inspected without `ValueProviderWrapper.get_Value` throwing.

`Desktop.patch` replaces the fixed `DshComputerUseBackground` name with a
`DESK_PILOT_HIDDEN_DESKTOP` environment override (falling back to the upstream
default for direct helper use). `src/hidden.js` passes a per-process name such
as `DeskPilotHidden-<pid>-<8 hex>` so two clients do not share hidden windows
unless they explicitly set the same environment value.

The shipped `desk-pilot-helper.exe` is unsigned and may trigger Windows
SmartScreen on first run. Reference build:

```text
sha256  ae1d5df8cf484beb345158aa407e638d56faa0c114e3d35f439d97242330548a  helper/desk-pilot-helper.exe
```

Apply them to a clean upstream source with:

```powershell
git apply helper/Uia.patch
git apply helper/Desktop.patch
```

The original MIT license is in `LICENSE-copylee.txt`.
