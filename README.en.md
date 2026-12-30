# desk-pilot

**Strict background Windows desktop control for AI agents and DeepSeek Harness** — one `desk` tool that never steals your mouse, keyboard, or focus.

[中文说明](README.md)

> Built on win-pilot (JeremyWangCY, MIT) and the C# hidden-desktop helper from copylee711/dsh-computer-use (MIT). Not an official project of either. See [NOTICE.md](NOTICE.md).

## Repository layout (single repo)

- `src/` — shared engine (strict background policy, confirmation gate, hidden desktop, read-only OCR, screenshot downscaling)
- `skills/desk-pilot/` — portable skill entry (`SKILL.md`, `dp.mjs`, `dp-daemon.mjs`, `wp.mjs`, optional Edge/CDP helpers)
- `adapters/dsh/` — optional DeepSeek Harness adapter (bundle patch and the `desk` tool entry)
- `helper/` — hidden-desktop helper (based on copylee711/dsh-computer-use)
- `docs/SHARED-ENGINE.md` — shared engine API contract

## The problem it solves

Most computer-use agents take over the foreground: they activate windows, move the
mouse, and interrupt whatever you are doing. They also fall back to foreground
input when a window has no background path — and may click a dangerous button or
type into a password field by mistake.

desk-pilot takes the opposite approach:

- **Background only**: UI Automation dispatch, per-window WGC screenshots, and
  headless Edge. Foreground requests (`dispatch: "foreground"`, `activate: true`,
  `strategy: "event"`, `focus_policy != "yield"`) are refused before anything is sent.
- **Explicit window targets**: every input action must name its target window;
  when a window has no background path the call stops with `background_unavailable`,
  never falling back to foreground input.
- **Confirmation gate**: dangerous targets (pay / delete / log in / install /
  send message …), sensitive fields (password / OTP / token / credit card …),
  closing windows this process did not launch, and certain key combinations
  require a top-level `confirm: true` supplied after the user agrees.
- **Hidden desktop** (`launch_hidden`): apps that activate themselves (Win11
  Notepad, WPF/UWP apps) run on an isolated hidden desktop with per-process
  isolation.
- **Read-only OCR**: Windows OCR (`zh-Hans-CN`) on a WGC window image; never
  clicks or types.
- **Token-friendly screenshots**: optional `maxDim` saves a downscaled display
  copy and returns the coordinate mapping.
- **Redaction and audit**: sensitive element values are redacted; every call is
  appended as JSONL (without plaintext values) to
  `~/.dsh/audit/desk-pilot-actions.jsonl`.

## Install

Requirements: Windows 10/11, Node.js >= 22.12, and (for the DSH adapter) a
DeepSeek Harness version that supports bundle plugins (tested with the 2026-12
desktop build).

### A. DeepSeek Harness plugin (optional adapter)

In DeepSeek Harness: **Plugins → Add plugin**, enter `@kcck/desk-pilot` (npm package
name) or the GitHub repository URL, then restart DSH. Or from the CLI:

```sh
dsh plugin --profile desktop add @kcck/desk-pilot
```

`win-pilot` (`^0.7.2`, MIT) is installed automatically as an npm dependency. The
DSH adapter exposes the `desk` tool only when enabled; the shared engine and
skill do not depend on DSH.

### B. Generic skill / CLI (any agent)

```sh
git clone https://github.com/huzhao20060130-create/desk-pilot
cd desk-pilot
npm install
node skills/desk-pilot/dp.mjs '{"action":"list_windows","fields":"hwnd,title,foreground"}'
```

Point an Agent Skills capable client (Claude Code / Codex / Cursor / DSH …) at
`skills/desk-pilot/SKILL.md`, or call `dp.mjs` / `wp.mjs` directly. `wp.mjs` is
the supplementary channel for actions outside the allowlist (clipboard,
`minimize_window`, …); allowlisted actions still use the confirmation gate.

## Usage (DSH `desk` tool)

```js
desk({ action: "list_windows", params: { fields: "hwnd,title,foreground,pid" } })
desk({ action: "get_window_state", params: { hwnd: 123, disable_diffing: true } })
desk({ action: "click", params: { hwnd: 123, element_index: 2, snapshot_id: "..." } })
desk({ action: "launch_hidden", params: { name: "C:\\path\\app.exe", waitMs: 8000 } })
desk({ action: "ocr", params: { hwnd: 123 } })
desk({ action: "help" })
```

- `actions[]` batches (up to 20) are supported for current-desktop windows;
  hidden windows must be handled one step at a time.
- `get_window_state` returns `index` and an `element_index` alias; pass
  `snapshot_id` + `element_index` to input actions.
- `maxDim` (64–8192) produces a downscaled display PNG and maps coordinates back
  to the original image.

See [docs/DETAIL.md](docs/DETAIL.md) for the full behavior.

## Safety model (read this)

- The confirmation gate is a **speed bump, not a human approval**: `confirm: true`
  is supplied by the model after the user agrees in the current turn. If the
  model adds it on its own, the gate is bypassed.
- Headless browser clicks are not gated; an anonymous browser can still submit
  public forms.
- `unknown_target` (for example an old snapshot) defaults to allowed and is
  recorded as `confirm_check: "unknown_target"`.
- Window-level input (`type_text` / `set_value` without `element_index`) checks
  the window title only when a title is explicitly passed.
- WinForms text boxes may expose their text through UIA `name`, including
  password boxes. Avoid calling `get_window_state` on untrusted WinForms
  password windows.
- The headless browser uses an independent temporary profile and carries no
  logged-in session.
- Actions outside the allowlist via `wp.mjs` are not protected by this plugin's
  policy layer.

## Known limitations

- Background dispatch depends on the installed `win-pilot` (0.7.x). WinForms
  controls without UIA `Invoke`/`ValuePattern` return `background_unavailable`;
  some WPF/UWP controls self-activate, in which case the call stops with
  `focus_changed` and `desk_policy.stopped = true`. Use `launch_hidden` for those
  programs.
- The hidden desktop supports `get_window_state`, `click`, `set_value`,
  `type_text`, `scroll`, `screenshot`, and `close_window`; it does not support
  `press_key`.
- WPF windows on the hidden desktop may render only their title bar/border in
  `screenshot`; use `get_window_state`.
- Packaged Win11 Notepad may not create a top-level window on a hidden desktop
  (`started_no_window`); classic Win32/WPF apps work (verified with a WPF fixture).
- The helper executable is unsigned and may trigger Windows SmartScreen.

## Development

```sh
npm install
npm test              # 50 unit tests: policy / plugin / engine import / image mapping / OCR
npm run smoke         # read-only current-desktop smoke test
npm run smoke:hidden  # hidden-desktop end-to-end smoke test (compiles a WPF fixture)
```

## Credits and license

- MIT License © 2026 huzhao20060130-create (see [LICENSE](LICENSE)).
- Engine: [win-pilot](https://github.com/JeremyWangCY/win-pilot) 0.7.2 by
  JeremyWangCY (MIT, `LICENSES/win-pilot.LICENSE.txt`), used as a library dependency.
- Hidden-desktop helper: based on
  [copylee711/dsh-computer-use](https://github.com/copylee711/dsh-computer-use)
  (MIT; upstream `Uia.cs` commit `8a6b0afa3f873555bfb0cd6a74cd17f0472ea09b`);
  see `helper/README.md` and `helper/LICENSE-copylee.txt`.
- Full attribution in [NOTICE.md](NOTICE.md).
