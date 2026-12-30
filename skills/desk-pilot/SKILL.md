---
name: desk-pilot
description: 不抢鼠标/键盘/焦点的 Windows 后台 GUI 操控（UIA 后台派发、WGC 按窗口截图、无头 Edge）。优先用 dp.mjs（共享引擎 + 严格后台策略 + 隐藏桌面）；白名单外动作走 wp.mjs；Electron/Chromium 应用可走 CDP 通道。适用于 Windows 桌面 GUI 读取/点击/输入、静默启动与浏览器自动化。
---

# desk-pilot：Windows 后台 GUI 操控

desk-pilot 给 Windows 提供一个严格后台的桌面自动化入口：只操作指定窗口，不激活窗口、不移动鼠标、不发送前台输入。目标没有后台通道时返回 `background_unavailable` 并停手，不自动降级为前台操作。

## 准备

- Windows 10/11；Node.js >= 22.12。
- 在仓库根目录执行 `npm install`（会安装 `win-pilot` 依赖）。
- 本 skill 位于仓库的 `skills/desk-pilot/`；下面的命令默认在仓库根目录运行。

## 入口

- **`dp.mjs`**（首选）：共享引擎的薄封装，含严格后台策略、确认门、隐藏桌面与只读 OCR。
  ```powershell
  node skills/desk-pilot/dp.mjs '{"action":"list_windows","fields":"hwnd,title,foreground"}'
  '{"action":"list_windows"}' | node skills/desk-pilot/dp.mjs -
  node skills/desk-pilot/dp.mjs @payload.json
  node skills/desk-pilot/dp.mjs --help      # 也可用 --version / --status / --stop
  ```
  输出一行 UTF-8 JSON；退出码 0 = `ok !== false`，1 = `ok:false`/异常，2 = 环境/参数错误。
- **`wp.mjs`**：upstream `win-pilot` 的补充通道，用于白名单外动作（剪贴板、`minimize_window`、`cursor_position`、`stop`/`resume` 等）。白名单内动作仍复用 desk-pilot 的确认门；白名单外动作不受该护栏保护。
  ```powershell
  node skills/desk-pilot/wp.mjs '{"action":"list_windows"}'
  node skills/desk-pilot/wp.mjs --version
  ```
- **`dp-daemon.mjs`**：由 `dp.mjs` 按需拉起的常驻进程（默认空闲 30 分钟退出），用于让隐藏桌面/隐藏窗口与无头浏览器跨调用存活；不要直接调用。
- 其他辅助：`edge-tabs.mjs`（默认 Edge 已有标签页，Playwright Extension，见 `references/edge-existing-tabs.md`）、`cdp-app.mjs`（Electron/Chromium 应用 CDP，见 `references/cdp-app.md`）、`topmost-guard.ps1`（GUI 任务前后检查置顶窗口）、`edge-guard.ps1`。

## 常用动作

- `list_windows` / `list_apps` / `get_window` / `wait`
- `get_window_state`（UIA 元素树 + 截图）
- `click` / `double_click` / `set_value` / `type_text` / `press_key` / `scroll` / `select_text` / `perform_secondary_action`
- `launch_app`（默认不激活；Chromium 系强制无头）/ `close_window`
- `launch_hidden` + 上述窗口动作：在隔离隐藏桌面运行会自抢前台的应用（每次只能单步，不支持 `press_key`）
- `screenshot`（WGC 按窗口）
- `ocr`（只读、单步；Windows OCR，`zh-Hans`，窗口局部坐标）
- `browser_*`（无头 Edge；独立临时 profile）

详细字段、返回形状与错误码见 `references/desktop-details.md`。

## 硬约束

1. **严格后台**：只允许后台派发；`dispatch:foreground`、`activate:true`、`strategy:event`、`focus_policy != yield`、`recovery != none`、`activate_window`、`task_desktop`、剪贴板等会被本地拒绝。
2. **必须指定窗口目标**：输入动作必须带 `app`/`hwnd`/`window`/`identity_key`（或 `snapshot_id + element_index`）；不会作用于当前焦点窗口。
3. **失败即停**：`background_unavailable` 或 `focus_changed` 时必须停下，不反复重试，也不改用前台输入；需要前台操作时，先向用户说明原因并取得明确同意。
4. **确认门**：高危动作（付款/支付/转账/购买/下单/删除/清空/注销/卸载/登录/授权/安装/发送消息等；英文 pay/buy/purchase/transfer/delete/remove/uninstall/install/log in/sign in/authorize；向密码/验证码/令牌/密钥/私钥/卡号/OTP 等敏感字段输入；关闭非本进程启动的窗口；alt+f4/ctrl+q/ctrl+f4/shift+delete；browser_dialog accept；browser_upload）未带顶层 `confirm:true` 时返回 `confirmation_required`（`retry:"after_confirmation"`、`actionSent:false`）。`confirm:true` 只能在用户当轮明确同意后带，不能常驻。
5. **只读 OCR**：`ocr` 单步、需 `hwnd`；命中敏感词的行 `text` 会被替换为 `[redacted]`；不点不写。
6. **缩图（可选）**：顶层 `maxDim`（64–8192；1280 预设）会另存展示缩图并返回坐标映射；默认不缩放。
7. **审计**：每次调用追加 JSONL 到 `~/.dsh/audit/desk-pilot-actions.jsonl`（可用 `DESK_PILOT_AUDIT_FILE=<路径|off>` 修改/关闭），不含明文输入值。
8. **隐藏桌面限制**：只支持 `get_window_state`、`click`、`set_value`、`type_text`、`scroll`、`screenshot`、`close_window`；不支持 `press_key`。WPF 隐藏窗口的 `screenshot` 可能只显示边框，状态以 `get_window_state` 为准。Win11 打包版记事本可能 `started_no_window`。
9. **无头浏览器**：不携带用户登录态；`browser_click` / `browser_click_text` / `browser_click_point` 不经过确认门。
10. **Topmost 守护**：需要时可运行 `powershell -File skills/desk-pilot/topmost-guard.ps1 -Action snapshot`（开工前）与 `-Action check`（收工后）；不要在未经说明的情况下把窗口设为置顶。

## 排障

- `win-pilot was not found`：在仓库根目录运行 `npm install`，或设置 `WIN_PILOT_PKG` 指向 `win-pilot` 包目录。
- `dp daemon did not start`：检查 `%TEMP%\desk-pilot-daemon.log`。
- `dp.mjs` 找不到引擎：设 `DESK_PILOT_DIR`（仓库根目录）或 `DESK_PILOT_ENGINE`（`src/engine.js` 路径）。
- Edge 已有标签页功能仅适用于配置了 Playwright Extension 的默认 Edge；扩展/token 缺失时会停手报错，不会自动重装。

## 参考资料

- `references/desktop-details.md`：动作、字段、错误码、确认门与审计细节。
- `references/cdp-app.md`：Electron/Chromium 桌面应用的 CDP 后台操作。
- `references/edge-existing-tabs.md`：默认 Edge 已有标签页（Playwright Extension）。
- `references/app-playbooks.md`：应用操作经验。
