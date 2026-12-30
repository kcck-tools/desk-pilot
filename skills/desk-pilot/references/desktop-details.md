# win-pilot 动作速查、环境自检与已知坑

> 本文件由 `SKILL.md` 拆出（2026-12-26）；优先级、准入边界与硬规矩以 `SKILL.md` 为准。

## 常用动作速查（dp.mjs，字段同 win-pilot）

> Electron/Chromium 空壳应用先看 `SKILL.md` 的 CDP 分支，不要对 `Chrome Legacy Window` 做 UIA 坐标点击。

### 桌面
| 动作 | 关键参数 | 说明 |
|---|---|---|
| `list_windows` | `fields:"hwnd,title,foreground,minimized,pid,process_name"` | 列顶层窗口（含 `hidden:true` 的隐藏窗口） |
| `list_apps` | — | 列应用身份 |
| `get_window_state` | `hwnd`，建议 `disable_diffing:true` | 元素树（`index`/`element_index`、`runtimeId`、`available_actions`）+ screenshot + `snapshot_id` |
| `get_window` | `hwnd` / `window:{hwnd}` / `app` | 窗口信息 |
| `launch_app` | `name` / `args` / `url` | 固定 `activate:false`；Chromium 固定 headless |
| `launch_hidden` | `name`(绝对 exe) / `args` / `waitMs` | 隐藏桌面启动（见下节） |
| `click` | `hwnd` + `element_index` + `snapshot_id`；或 `hwnd, x, y, expected_name` | 后台派发（UIA），不动光标 |
| `set_value` / `type_text` | `hwnd, element_index, value/text, snapshot_id` | 隐藏模式看 `outcome:"verified"` |
| `press_key` | `hwnd, key:"ctrl+a" / "enter" …` | 隐藏窗口不支持（`background_unavailable`） |
| `scroll` / `select_text` / `perform_secondary_action` | `hwnd, …` | 后台 |
| `screenshot` | `window:{hwnd}` | 屏幕矩形抓图（CopyFromScreen，被遮挡会截到上层窗口；要窗口自身内容/OCR 用 `get_window_state` 的 WGC 原图）；隐藏窗口走 PrintWindow → JPEG；`x/y` 为屏幕绝对坐标（见「省轮次 / 省图 token 用法」） |
| `ocr` | `hwnd`，可选 `x,y,width,height`（窗口局部） | 只读：WGC 原图 + Windows OCR（zh-Hans），返回窗口局部 `{lines:[{text,x,y,w,h}],image_size}`；敏感行 `text="[redacted]"`；单步，不进 batch；不进确认门 |
| `maxDim`（可选顶层参数） | `maxDim:1280` | 结果层 PNG 缩图（默认不缩放）；另存副本并加 `original_path/image_width/image_height/scale`，原图/`screenshot_id`/`rect` 不改；坐标 click 自动换算回原图；隐藏窗口 JPEG 跳过 |
| `close_window` | `hwnd` | |
| `wait` | `ms` / `duration_ms` | |

**批量**：`{"action":"batch","actions":[...]}`（≤20 步，按序执行、失败即停；**隐藏窗口不能进 batch**）。批内后续步骤用 `use_last_snapshot:true`。
```json
{"action":"batch","actions":[
  {"action":"get_window_state","hwnd":123,"disable_diffing":true},
  {"action":"set_value","hwnd":123,"element_index":2,"value":"hello","use_last_snapshot":true}
]}
```

## 省轮次 / 省图 token 用法（2026-12-30，win-pilot 0.7.x 核对）

> 原则：能少一轮就少一轮，能不带图就不带图；操作优先 `element_index`，不靠缩图/像素坐标猜位置。

- **先观察再动手，一次到位**：`get_window_state` 拿 `snapshot_id` + `element_index`，接着 `click`/`set_value`/`type_text` 带同一份 `snapshot_id`；同一批后续步骤可用 `use_last_snapshot:true`。
- **后置观察（`post_action_observation`）默认自带**：`click`/`drag`/`scroll`/`press_key`/`type_text`/`set_value`/`wait`/`mouse_move` 执行完会自动再观察一次并把结果挂在 `post_action_observation`，**不必再补一次 `get_window_state`**；`double_click` 不在观察动作集。`batch`（`actions[]`）每步不做观察（`observe:false`，`index.js:1669`），只在**最后一步**统一观察一次（`index.js:1683-1694`，结果挂在 `steps.at(-1).post_action_observation`，顶层也带一份）。
  - 文本树默认开启：请求未给 `include_text` 时按 `settings.includeTextDefault:true` 填 `true`（`settings.js:39`、`index.js:1348`），后置观察带 UIA 文本树 + 截图。要省 token、只要图不要树时显式传 `include_text:false`（`index.js:1170` 后置观察按 `include_text === true` 决定）。
  - **`screenshot:false` 关不掉后置观察的图**：后置观察的 `screenshot:true` 是硬编码（`index.js:1170`），请求里的 `screenshot:false` 只影响显式观察（如 `get_window_state`）本身；不要文档化「传 `screenshot:false` 关观察图」。
- **`when` / `expect` 做前置与验收**：动作可带前置条件 `when` 与后置验收 `expect`（`window_exists`、`window_closed`、`accessibility_changed`、`element_value`、`text_present`、`browser_*`、`download_completed` 等），`batch` 每步都可带。`expect` 失败返回 `ok:false, outcome:'unknown', error_code:'postcondition_failed'`：**动作已发出但验收未达，禁止当没执行而重发副作用操作**，先重新观察再决定。
- **省图 token**：
  - `get_window_state` 默认带图（图贵）；只要文本树时显式传 `screenshot:false`（别名 `include_screenshot:false`）。`list_windows` 不带图，`fields` 可选 `foreground,id,minimized,rect,process_name,title,app,pid,hwnd`（`native-helper.js:34`）。
  - 区域截图：`screenshot {window:{hwnd}, x, y, width, height}` 的 `x/y` 是**屏幕绝对坐标**（`win-pilot-helper.ps1:6050-6062`，传 `x` 直接覆盖 DWM rect 的屏幕 x），不是窗口内坐标；窗口内局部坐标 = 窗口 `rectangle.x/y` + 局部偏移。
  - 局部放大仅 `wp.mjs` 可用：`zoom {screenshot_path, x, y, width, height}`（源图内坐标，`win-pilot-helper.ps1:6126-6138`）。`dp.mjs`/desk 均无 `zoom`；DSH 通道调 `wp zoom` 会被 dsh-guard 弹鼠标接管卡（`DESK_READONLY_ACTIONS` 不含 `zoom`）。
- **优先 `element_index`**：点击/赋值用 `element_index` + `snapshot_id`；只有 UIA 树退化时才用 `expected_name` + 坐标，不要靠缩图/像素猜位置。

## 确认门与动作审计（desk-pilot 共享引擎，2026-12-28）

DSH 的 `desk` 工具与 `dp.mjs`/`wp.mjs` 都走 desk-pilot 共享引擎，确认门对多条通道同时生效。它是“减速带”不是人类审批：`confirm:true` 只能在用户当前对话明确同意后带，**不能常驻带**。

**需要确认（未带顶层 `confirm:true` 时本地拒绝，不发给 win-pilot）**
- 桌面点击类 `click`/`double_click`/`perform_secondary_action`：目标名（`expected_name`/`name`/`perform`，或 `snapshot_id`+`element_index` 回查元素 `name`/`automation_id`）命中强词：付款、支付、转账、购买、下单、删除、清空、注销、卸载、登录、授权、安装、**发送消息**；英文 pay、buy、purchase、transfer、delete、remove、uninstall、install、log in、sign in、authorize。`name` 仍用词边界匹配；`automation_id` 用无词边界子串匹配（驼峰 `deleteButton`/`btnPay` 也命中，`displayLabel` 不误伤）。**单独的「发送」和英文 send 不算强词**（避免聊天应用高频打断）。
- 敏感输入 `type_text`/`set_value`/`browser_type`/`browser_replace`：目标名命中 密码、验证码、令牌、密钥、私钥、卡号、OTP（含 password/passcode/secret/token/api key/private key/credit card/one-time code）；`automation_id` 用无词边界子串匹配（UIA 常见驼峰 `passwordBox`/`txtPassword` 也算）；browser 同时认 `browser_element` 与 `element` 别名；窗口级输入（`type_text`/`set_value`，无 `element_index`）在显式传了 `window.title`/`title` 且命中敏感词时也要确认。
- 结构性高危：`close_window` 关闭非本进程 `launch_app`/`launch_hidden` 启动且非隐藏桌面的窗口（隐藏窗口放行；自启动窗口仅在返回带 hwnd 时记入归属，TTL 2 小时、经由本引擎 `close_window` 成功后立即移除，用户手动关闭或应用自退的窗口保留到 TTL，防 hwnd 复用误放行；`launch_app` 拿不到 hwnd 时按未知归属处理）；`press_key`/`browser_key` 含 alt+f4、ctrl+q、ctrl+f4、shift+delete；`browser_dialog` `accept:true`；`browser_upload`。
- 命中返回：`{ok:false, error_code:"confirmation_required", field:"confirm", rule, outcome:"not_executed", actionSent:false, retry:"after_confirmation", message}`；batch 任一步命中整批拒绝（不会执行一半）。用户当轮明确同意后在**顶层**加 `confirm:true` 重发（DSH `desk`：`{"action":"click","params":{...},"confirm":true}` 或 `{"actions":[...],"confirm":true}`；dp：payload 顶层 `"confirm":true`）；策略层消耗 `confirm`，不透传 win-pilot。不提供可关闭的环境变量开关。

**放行 / 只警告**
- 弱词只记警告不拦：确认、确定、允许、继续、OK、confirm、allow、continue；`ctrl+w` 同样只告警。
- 无头浏览器点击类（`browser_click`/`browser_click_text`/`browser_click_point`）不拦；`browser_close`/`browser_shutdown` 放行。
- 查不到目标名（批内 `use_last_snapshot`、重启后旧快照、无 `expected_name` 的坐标点击、browser `@eN` 未缓存）默认放行，审计记 `confirm_check:"unknown_target"`；要正常判定名字，批内先 `get_window_state`、下次调用带 `snapshot_id` + `element_index`。

**敏感值脱敏**
- `get_window_state`/`elements` 返回的元素 `name` 命中敏感词、`automation_id` 无词边界命中（或 `password:true`）时，`value`/`text`/`value_preview` 替换为 `[redacted]`，加 `redacted:true` 与 `length`；`name` 不遮，隐藏桌面密码框的 `[password]` 原样保留。

**动作审计**
- 每次调用（含被拒）向 `~/.dsh/audit/desk-pilot-actions.jsonl` 追加一行 JSONL（`DESK_PILOT_AUDIT_FILE=<路径|off>` 可改路径或关闭；5MB 轮转 `.1`；写失败静默；测试须设 `off`）。
- 字段：`ts, pid, action, steps[{action, element_index}], target_hwnd, ok, error_code, outcome, focus_changed, policy_stopped, confirm_used, confirm_check, elapsed_ms`；不含 `text`/`value`/`expected_name` 明文。

**已知边界**
- `launch_app` 返回 `window_unavailable:true`（无 `window` 对象，例如商店版应用/协议委托启动）时窗口不入归属表，`close_window` 需 `confirm:true`。
- `wp.mjs` 只对 desk-pilot 白名单内动作套确认门；白名单外动作（剪贴板、`minimize_window`、`cursor_position`、`stop/resume` 等）不受护栏保护。`wp.mjs` 找不到 desk-pilot policy 时只对结构性高危 fail-closed，其余放行并在 stderr 警告；`wp.mjs` 无 owned/hidden 信息，`close_window` 需 `confirm:true`。
- 无头浏览器点击不拦 → 匿名可提交的公开表单仍可能被提交。
- 窗口级输入（`type_text`/`set_value`）仅在显式传了 `window.title`/`title` 时检查敏感词；只传 `hwnd` 不查。
- 确认门不是人类审批：模型若自作主张带 `confirm:true` 可绕过；靠提示词与审计约束。

## 隐藏桌面（launch_hidden，应用自己会抢焦点时用）

```json
{"action":"launch_hidden","name":"C:\\path\\app.exe","args":["..."],"waitMs":8000}
```
- 用 copylee711 的 helper 在隔离隐藏桌面启动（经典 Win32 / WPF exe 可用）；返回 `window.hwnd`、`hidden:true`、`hidden_desktop`、`window.foreground:false`。
- 之后带该 `hwnd` 的 `get_window_state` / `click` / `set_value` / `type_text` / `scroll` / `screenshot` / `close_window` 自动路由到隐藏桌面（经 dp daemon，**跨调用有效**）；`list_windows` 合并隐藏窗口并标 `hidden:true`（附 `hidden_count`）。
- 隐藏窗口**只能单步**：batch 含 `launch_hidden` 或隐藏 hwnd → `batch_hidden_unsupported`。
- 隐藏模式点击/输入走 UIA（Invoke / ValuePattern，用元素 `runtimeId`）；密码框 `password:true`、值恒为 `[password]`；`set_value`/`type_text` 看 `outcome:"verified"` 才算写进去。
- 隐藏窗口只支持 7 个动作：get_window_state / click / set_value / type_text / scroll / screenshot / close_window；`press_key` 返回 `background_unavailable`，`double_click`/`select_text`/`perform_secondary_action` 返回 `unsupported_hidden_action`——如实报告、别硬重试。
- `screenshot` 走 PrintWindow：WPF 隐藏时可能只画标题栏/边框，控件状态以 `get_window_state` 为准。
- 打包应用（如 Win11 商店版记事本）可能 `outcome:"started_no_window"`（有进程无窗口）→ 报告或换路。
- 隐藏窗口活在 daemon 里：daemon 退出/停止后旧 hwnd 失效，要重新 `launch_hidden`。
- 隐藏桌面名默认 `DeskPilotHidden-<daemon pid>-<随机>`，与 DSH 进程各自隔离。要跨进程共享：在**同一条命令**里先设 `$env:DESK_PILOT_HIDDEN_DESKTOP='<1–64 位 A-Za-z0-9._->'`，接着 `dp.mjs --stop`（停掉旧 daemon 及旧桌面名），再调用 `dp.mjs '{...}'`（新 daemon 继承该环境变量）；PowerShell 每条命令是独立进程，分几次设不生效；名字非法（如含空格）会报 `(daemon exit 2: import engine failed: Desktop names must be …)` 并退出码 2。

### 无头浏览器
先 `{"action":"launch_app","name":"msedge","url":"https://example.com"}` → `browser:{endpoint, tab_id}`。
动作：`browser_tabs`（`include_url:true`）、`browser_state`（别名 `browser_observe`，可 `with_screenshot:true`）、`browser_open`、`browser_navigate`、`browser_back/forward/reload`、`browser_click`（`browser_element:"@e1"`）、`browser_click_text`、`browser_click_point`、`browser_type`、`browser_replace`、`browser_key`、`browser_scroll`、`browser_scroll_to_text`、`browser_wait`（`browser_wait_for:"selector|text|url_change|ready"`）、`browser_read`、`browser_screenshot`、`browser_select`、`browser_hover`、`browser_upload`、`browser_frames`、`browser_dialog`、`browser_filechooser`、`browser_history`、`browser_downloads`、`browser_events`、`browser_claim_tab`、`browser_finalize`、`browser_close`、`browser_shutdown`。
`browser_request`、`browser_activate` 不在 dp 白名单 → 需要时用 wp.mjs。

## 实测记录（2026-12-17，本机）

- `dp.mjs`：daemon 冷启首调 ~0.4s、热调 ~0.1s（list_windows 2ms、15 窗口）。
- 隐藏桌面跨多次 dp.mjs 调用（WPF 测试窗）：launch_hidden → 13 元素 / 密码框 `[password]` / click 后 Clicks 0→1 / set_value verified → close 消失；全程前台窗口 66172 未变、光标未动；桌面名 `DeskPilotHidden-<daemon pid>-<随机>`。
- 无头 Edge 经 dp：launch 3.1s → browser_state ok → browser_shutdown ok（同一 daemon 直接可关）。
- 策略拒绝：`click {app, dispatch:"foreground"}` → `disallowed_by_background_policy`。
- 原装 win-pilot 的坑仍成立：Win11 记事本 `set_value` 会被目标自己抢前台（focus_changed 停手）；WinForms UIA 树退化；`win-pilot request` CLI 做 `browser_*` 后挂 ~5 分钟。

## 置顶 / 位移自检（topmost-guard.ps1）

```powershell
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$g = "skills\desk-pilot\topmost-guard.ps1"
& $g -Action snapshot    # 开工前：基线写到 %TEMP%\win-pilot-topmost.json
& $g -Action check       # 收工后：新增置顶 = exit 1（硬失败）；窗口位移 = WARN（exit 0）
& $g -Action list        # 只看当前置顶窗口
& $g -Action check -Json # 结构化输出，便于脚本判
& $g -SelfTest           # 离线自测排除规则（不读实时窗口）
```

- **新增置顶是硬失败**：agent 不许自己把窗口钉到最上层（历史事故）；判失败后立刻 `SetWindowPos(hwnd, -2 /*NOTOPMOST*/, 0,0,0,0, 0x0013)` 复原并回到原位。
- **位移只警告**：自己 `launch_app` 的窗口挪位置属正常，但要在汇报里说清动了哪个窗口、为什么。
- **内置排除**：系统常驻置顶（任务栏、桌宠、NVIDIA 浮层、输入法状态/候选窗等）按窗口类排除；离屏隐藏辅助窗口仅匹配类 `Chrome_WidgetWin_1` + 空标题 + 窗口完全位于屏幕上方（`B <= 0`），避免其重建 hwnd 被误报；真实可见/带标题的窗口仍照常检查。
- **自测**：`-SelfTest` 固定验证上述签名与不误伤其他进程/有标题/可见/其他窗口类（当前 6 用例）。

## 「真没办法」硬判据（至少一条，且已试 dp/wp 替代路径）

- `background_unavailable`（窗口最小化，或 WinForms 无 UIA Invoke/ValuePattern），且 `launch_hidden` 对经典 Win32/WPF exe 也不行；
- UIA 树退化拿不到 `element_index`，后台坐标点击也失败；Electron/CEF/Chromium 壳须先试 CDP 分支，CDP 失败才算；
- 应用自抢前台，`launch_hidden` 仍不行（如 Win11 商店版记事本 `started_no_window`）；
- 必须在用户已登录的浏览器/桌面会话做 → 先按 Edge 或已登录浏览器分支换路，失败再交还人工；
- dp/wp 本身不可用且修不好。
- **不算「没办法」**：还没 `list_windows`/`get_window_state` 就放弃、参数没带对、没试 `launch_hidden`、只是嫌慢。
- **CDP 失败即停**：应用不认调试参数、端口打不开或 `/json/list` 无 page → 报告并停；不得自动降级 `wp.mjs strategy:"event"`/`activate_window`/`omni_device_use`。

## 已设好的用户偏好（`~/.win-pilot/config.json`，热加载；原装 win-pilot 用）

| 项 | 值 | 含义 |
|---|---|---|
| overlay / statusPill | false | 不弹悬浮层、不显示状态条 |
| ignoreUserInput | true | 用户动鼠标/打字不会打断在途动作 |
| browserControl / browserHeadlessDefault | true | 浏览器通道开启，默认无头 |
| desktopEnvironment | current（默认） | 不做任务桌面 |

## 环境自检

```powershell
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
node "skills\desk-pilot\dp.mjs" --version
node "skills\desk-pilot\dp.mjs" '{"action":"list_windows","fields":"hwnd,title,foreground"}'
node "skills\desk-pilot\wp.mjs" --version
node "skills\desk-pilot\edge-tabs.mjs" setup-check
node "skills\desk-pilot\edge-tabs.mjs" --selftest
```
- `edge-tabs.mjs setup-check` 只查固定目录/manifest 0.7.0/ID、MCP 0.0.88、guard 脚本与 token 是否存在，不连接/操作 Edge；真实 Edge 测试需另行授权。`--selftest` 离线运行，不启动 Edge。
- dp 报找不到引擎：确认从完整仓库运行（`skills/desk-pilot/` 与 `src/engine.js` 在同一仓库），或设 `DESK_PILOT_DIR` / `DESK_PILOT_ENGINE`。
- wp 报 `win-pilot package not found`：`npm install -g win-pilot` 或设 `WIN_PILOT_PKG`。

## 已知坑

- `win-pilot request` CLI 做完 `browser_*` 后挂 ~5 分钟——一律用 dp.mjs / wp.mjs。
- daemon 退出（空闲 30 分钟 / `--stop` / 崩溃）会带走隐藏窗口与无头浏览器；daemon 重启后旧 hwnd / endpoint 失效，重新 launch。
- 批量里某步 `ok:false` 后面步骤不执行（看 `steps`）。
- 无头浏览器是独立临时 profile（`%TEMP%\win-pilot-headless-*`），不共享用户浏览器登录态/cookie。
- win-pilot 返回的 `focus_changed:true` 也可能是用户自己切窗口造成的；仍当停手信号处理，重新观察后再继续。
- 2026-12-20：DSH 会话为点 Tailscale 后台设置，用 PowerShell `ShowWindow(9)` + `Start-Process` 恢复用户最小化的默认 Edge，前台被切走；随后 `desk` 多次 click 返回 `focus_changed:true` 仍连点。教训：默认 Edge 没 CDP 端口 → 只剩「恢复窗口 + UIA 点」一条路，等于抢焦点；按「需要已登录的浏览器时」换路或交还用户。
- Electron 空壳先 CDP，CDP 失败即报告并停；不自动退回 `wp.mjs strategy:"event"` / `activate_window` / `omni_device_use`。
- CDP `Input.dispatchMouseEvent` 坐标按顶层视口算；iframe 内坐标必须加父级 iframe 偏移后从顶层 page 派发，不能直接点主页面（也不要把临时端口或某个应用的 iframe 片段写成通用规则）。
- CDP `--frame` 只认独立 target 的 iframe（跨源 OOPIF）；同源内嵌 iframe 没独立 target 会 `frame_not_found`。`restart` 是 `Stop-Process -Force` 强杀，可能丢应用内部草稿/会话状态，必须确认后 `--confirm`。
- Edge 已有标签页分支：扩展 unpacked 目录固定在 `%LOCALAPPDATA%\win-pilot\playwright-extension`，**不要移动**（ID 由绝对路径决定，移动要重新加载扩展并重配 token）；`edge-tabs.mjs setup-check` 会校验 manifest 0.7.0 与 MCP 0.0.88。
- `edge-tabs.mjs` 每次 MCP 操作都用 `edge-guard.ps1` 采样：`markActionStart()` 等待标记后的新采样作基线（不计入轮询）；动作成功后调用 `markActionComplete()`，动作期间照常采样，**动作返回后另行单独采满 `--poll-count` 个尾部采样**（动作期间采样不抵扣尾部；`polls` 为基线后总计、`tail_polls` 为独立尾部计数，`ignored_background_caption_hwnds` 记录累计被忽略的后台 Edge caption 变化 hwnd）。`last_input_tick` 能解释的光标/前台窗口/前台 Edge caption 变化会被接受并更新基线（主人可在前台正常用电脑，不会被打断）；前台 Edge caption 变化仅在当前命令是 `navigate`/`click`/`type` 时接受为 `expected_page_title_change`（该豁免无法区分自然标题变化与同窗口前台标签切换，属已接受边界），其他命令无 tick 仍中止；后台 Edge 窗口 caption 变化不参与判定（避免无关动态标题误报，后台窗口活动标签切换靠租约/current 校验与禁止 `select` 兜底）。只有无法用 tick 或操作预期解释的前台/光标/前台 caption 变化才中止 `guard_changed`（疑似 agent 侧副作用，停手检查，不自动重试）。`last_input_tick` 是全系统输入 tick，同一 50ms 区间内无法区分先后，属已知漏判边界。普通窗口已实测 `ensure/list/claim/navigate/snapshot/eval`（含前台活动受控标签 idle 与用户正常操作）；最小化窗口已实测 `list/claim/snapshot/eval/navigate/type/click/close/ensure/open/guard/release`（含用户正常移动鼠标/键盘时；`ensure/open` 覆盖复用与空会话显式新建后台标签）。未配置 token 时只有 `setup-check` 给 warning，`list`/`claim`/动作会 `token_missing`。
- Edge 已有标签页分支实测（2026-12-25）：`ensure` 新建后台受控标签、外网 HTTPS、公网明文 HTTP、`eval`/`click`/`type` 均通过 24+ 次 guard 采样；非活动后台受控标签导航 `127.0.0.1` / `localhost` 会触发 `foreground_window_changed`，`navigate` 已用 `loopback_blocked` 前置拒绝。局域网 IP 未测，默认视为可能触发，不擅自做防火墙/监听测试。