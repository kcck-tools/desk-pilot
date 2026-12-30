# desk-pilot

[English](README.en.md)

严格后台的 Windows 桌面操控，给 AI agent 与 DeepSeek Harness：**不抢鼠标、不抢键盘、不抢焦点**。

单仓内容：

- `src/`：共享引擎（严格后台策略、确认门、隐藏桌面、只读 OCR、截图缩图）
- `skills/desk-pilot/`：通用 skill 入口（`SKILL.md`、`dp.mjs`、`dp-daemon.mjs`、`wp.mjs` 及 Edge/CDP 辅助脚本）
- `adapters/dsh/`：DeepSeek Harness 可选适配（bundle patch 与 `desk` 工具入口）
- `helper/`：隐藏桌面 helper（基于 copylee711/dsh-computer-use，MIT）
- `docs/SHARED-ENGINE.md`：共享引擎接口契约

> 本项目基于 win-pilot（JeremyWangCY，MIT）与 copylee711/dsh-computer-use 的 helper（MIT），不是它们的官方项目；来源与许可见 [NOTICE.md](NOTICE.md)。

## 解决的痛点

| 用户痛点 | desk-pilot 怎么做 |
|---|---|
| 多数电脑操控 AI 一动手就抢前台、动鼠标，人没法同时干活 | 只走后台通道（UIA 后台派发、WGC 按窗口截图、无头 Edge），不激活窗口、不动鼠标、不发送前台输入 |
| 目标没有后台通道时，工具偷偷降级到前台操作 | 明确返回 `background_unavailable` 并停手，不自动降级 |
| 误点付款/删除/登录/安装/发送消息，或往密码、验证码框乱写 | 确认门 + 敏感值脱敏 + JSONL 动作审计 |
| Win11 记事本、WPF/UWP 等程序自己抢前台 | `launch_hidden` 在隔离隐藏桌面启动，后续按 hwnd 路由 |
| 读不到界面文字、截图吃 token | 只读 Windows OCR（zh-Hans）兜底；可选 `maxDim` 缩图并回传坐标映射 |
| 需要操作网页但不想共享登录态 | 无头 Edge，独立临时 profile，不携带用户登录态 |

## 安装

要求：Windows 10/11、Node.js >= 22.12、支持 bundle 插件的 DeepSeek Harness（DeepSeek Harness 适配在 2026-12 的桌面版上测试）。

**方式 A：DeepSeek Harness 插件（可选适配）**

- 在 DSH 中打开 **Plugins → Add plugin**，输入 `@kcck/desk-pilot`（npm 包名）或本仓库的 GitHub 地址，然后重启 DSH。
- 或命令行：`dsh plugin --profile desktop add @kcck/desk-pilot`
- `win-pilot`（`^0.7.2`，MIT）会作为 npm 依赖自动安装。DSH 适配只在启用时提供 `desk` 工具；核心引擎与 skill 不依赖 DSH。

**方式 B：通用 skill / 命令行（任意 agent）**

```sh
git clone https://github.com/huzhao20060130-create/desk-pilot
cd desk-pilot
npm install
node skills/desk-pilot/dp.mjs '{"action":"list_windows","fields":"hwnd,title,foreground"}'
```

把 `skills/desk-pilot/SKILL.md` 交给支持 Agent Skills 的客户端（Claude Code / Codex / Cursor / DSH 等），或直接调用 `dp.mjs` / `wp.mjs`。`wp.mjs` 是白名单外动作的补充通道（剪贴板、`minimize_window` 等）；白名单内动作仍复用确认门。

## 使用（DSH `desk` 工具）

```js
desk({ action: "list_windows", params: { fields: "hwnd,title,foreground,pid" } })
desk({ action: "get_window_state", params: { hwnd: 123, disable_diffing: true } })
desk({ action: "click", params: { hwnd: 123, element_index: 2, snapshot_id: "..." } })
desk({ action: "set_value", params: { hwnd: 123, element_index: 2, value: "hello", snapshot_id: "..." } })
desk({ action: "launch_hidden", params: { name: "C:\\path\\app.exe", waitMs: 8000 } })
desk({ action: "ocr", params: { hwnd: 123 } })
desk({ action: "help" })
```

- `actions[]` 批量（≤20 步）仅用于当前桌面窗口；隐藏桌面窗口必须单步操作，`batch` 含 `launch_hidden` 或隐藏 hwnd 返回 `batch_hidden_unsupported`。
- 动作字段沿用 win-pilot 命名（`app` / `hwnd` / `window` / `identity_key` / `element_index` / `snapshot_id` / `text` / `key` / `url` / …）。
- `launch_hidden` 返回 `window.hwnd`；之后带该 `hwnd` 的 `get_window_state` / `click` / `set_value` / `type_text` / `scroll` / `screenshot` / `close_window` 自动路由到隐藏桌面。

完整字段与返回形状见 [docs/DETAIL.md](docs/DETAIL.md)、[docs/SHARED-ENGINE.md](docs/SHARED-ENGINE.md) 与 [skills/desk-pilot/references/desktop-details.md](skills/desk-pilot/references/desktop-details.md)。

## 安全模型

- **严格后台**：`dispatch:foreground`、`activate:true`、`strategy:event`、`focus_policy != yield`、`recovery != none`、`activate_window`、`task_desktop`、剪贴板等会被本地拒绝；输入动作必须带窗口目标；结果出现 `focus_changed` 或 `background_unavailable` 时标记 `desk_policy.stopped = true` 并停手。
- **确认门**：点击类高危目标（付款/支付/转账/购买/下单/删除/清空/注销/卸载/登录/授权/安装/发送消息；英文 pay/buy/purchase/transfer/delete/remove/uninstall/install/log in/sign in/authorize）、向敏感字段输入（密码/验证码/令牌/密钥/私钥/卡号/OTP）、关闭非本进程启动且非隐藏窗口、`alt+f4`/`ctrl+q`/`ctrl+f4`/`shift+delete`、`browser_dialog` `accept:true`、`browser_upload` 等，未带顶层 `confirm:true` 时返回 `confirmation_required`（`actionSent:false`、`retry:"after_confirmation"`）。`confirm:true` 只能在用户当轮明确同意后带，不能常驻。
- **敏感脱敏与审计**：敏感元素的 `value`/`text`/`value_preview` 替换为 `[redacted]`；每次调用追加 JSONL 到 `~/.dsh/audit/desk-pilot-actions.jsonl`（`DESK_PILOT_AUDIT_FILE=off` 可关），不含明文输入值。
- **只读 OCR**：`ocr` 单步、需 `hwnd`，命中敏感词的行 `text` 为 `[redacted]`，不点不写。
- **无头浏览器**：独立临时 profile，不带登录态；无头浏览器点击类不过确认门。

## 已知限制

- 当前桌面模式基于 win-pilot 0.7.x。WinForms 控件可能没有 UIA Invoke/ValuePattern，后台点击/赋值返回 `background_unavailable` 且不执行；Win11 记事本、WPF/UWP 部分控件自抢前台时 win-pilot 返回 `focus_changed` 并停手，无法阻止应用自身激活——这类程序改用 `launch_hidden`。
- 隐藏桌面支持 `get_window_state`、`click`、`set_value`、`type_text`、`scroll`、`screenshot`、`close_window`；不支持 `press_key`。隐藏窗口只能单步调用。
- 隐藏桌面 `screenshot` 走 PrintWindow；WPF 窗口隐藏时可能只渲染标题栏/边框，内容区空白，以 `get_window_state` 为准。
- 打包版 Win11 记事本在隐藏桌面上可能不创建顶层窗口（`started_no_window`）；经典 Win32/WPF 程序可用（已用 WPF 夹具验证）。
- `get_window_state` 的元素序号字段是 `index`，动作里用 `element_index`（已补充 `element_index` 别名）。
- WinForms 文本框的 UIA `name` 可能直接是输入文本（密码框也可能出现明文）；WPF PasswordBox 未发现此问题。避免对不可信的 WinForms 密码窗口调用 `get_window_state`。
- 确认门是“减速带”不是人类审批；无头浏览器点击不拦；`unknown_target` 默认放行并在审计中记 `unknown_target`；窗口级输入仅在显式传 `window.title`/`title` 时检查标题；白名单之外的 `wp.mjs` 动作不受本插件护栏保护。
- 隐藏桌面 helper 来自 copylee711/dsh-computer-use（MIT），源码、本地补丁、构建脚本与来源见 `helper/` 和 [helper/README.md](helper/README.md)；随包 exe 未签名，首次运行可能触发 Windows SmartScreen，参考 SHA-256 见 `NOTICE.md`。

## 开发与测试

```sh
npm install
npm test              # 50 unit tests: policy / plugin / engine import / image mapping / OCR
npm run smoke         # read-only current-desktop smoke test
npm run smoke:hidden  # hidden-desktop end-to-end smoke test (compiles a WPF fixture)
```

## 来源与许可

- 本项目 MIT 许可，© 2026 huzhao20060130-create（见 `LICENSE`）。
- 依赖与上游：win-pilot 0.7.2（MIT，JeremyWangCY，npm 依赖，许可全文见 `LICENSES/win-pilot.LICENSE.txt`）；隐藏桌面 helper 基于 copylee711/dsh-computer-use（MIT，上游 `helper/Uia.cs` commit `8a6b0afa3f873555bfb0cd6a74cd17f0472ea09b`，本地补丁见 `helper/`，许可见 `helper/LICENSE-copylee.txt`）。
- 完整归属见 [NOTICE.md](NOTICE.md)。
