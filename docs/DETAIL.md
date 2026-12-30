# Desk Pilot

严格后台的 Windows 桌面操控：一个 DSH 插件、一个 `desk` 工具。它不置前窗口、不动鼠标、不发送前台输入；用 UI Automation 与窗口消息在后台操作，用 WGC 按窗口截图，用无头 Edge 做网页自动化；对会自抢前台的程序（WPF、Win11 记事本类）可启动到隔离的隐藏桌面。

## 为什么不是直接装 win-pilot

- 本插件通过 npm 依赖使用 **win-pilot 0.7.2**（只当库调用），不启用它的 DSH 插件，因此没有悬浮窗、状态条、任务桌面、skill 注册等附加物。
- 策略层是本仓库自己写的：动作白名单、拒绝一切前台请求、输入动作必须带窗口目标、`focus_policy` 强制 `yield`、结果里的 `focus_changed` / `background_unavailable` 会被明确标记为停手。

## 工具

只有一个 `desk` 工具：

```
desk({ action: "list_windows", params: { fields: "hwnd,title,foreground,pid" } })
desk({ action: "get_window_state", params: { hwnd: 123, disable_diffing: true } })
desk({ action: "click", params: { hwnd: 123, element_index: 2, snapshot_id: "..." } })
desk({ action: "launch_hidden", params: { name: "C:\\path\\app.exe", waitMs: 8000 } })
desk({ action: "help" })
```

`action: "help"` 返回常用动作与字段速查。批量用 `actions: [...]`（≤20 步）。隐藏窗口只能单步：`batch` 里出现 `launch_hidden` 或隐藏 hwnd 时会在本地直接以 `batch_hidden_unsupported` 拒绝，不会发进 win-pilot。

## 隐藏桌面

`launch_hidden` 用 copylee711/dsh-computer-use 的 helper（`helper/desk-pilot-helper.exe`，MIT；源码、本地补丁与构建脚本在 `helper/`）在隐藏桌面创建并启动程序。桌面名默认按 Node 进程隔离为 `DeskPilotHidden-<pid>-<8位随机>`，也可以用环境变量 `DESK_PILOT_HIDDEN_DESKTOP` 显式指定共享名（只写桌面名，不含 `WinSta0\\`）。返回的 `window.hwnd` 之后用于 `get_window_state` / `click` / `set_value` / `type_text` / `scroll` / `screenshot` / `close_window` 时自动路由到该桌面；`list_windows` 会合并**本进程 helper 的**隐藏窗口并标 `hidden:true`，默认不会看到其他进程的隐藏窗口。

- 支持 UIA 后台点击、ValuePattern 赋值、后台输入（WPF Edit 用 ValuePattern）、滚动、PrintWindow 截图、关闭；不支持按键（`press_key` 返回 `background_unavailable`）。
- 隐藏截图在 WPF 上可能只显示标题栏/边框；状态以 `get_window_state` 为准。
- 打包版 Win11 记事本在隐藏桌面上可能不创建窗口，返回 `started_no_window`；经典 Win32/WPF 程序已验证可用。

## 硬约束

- `activate_window`、`dispatch:foreground`、`strategy:event`、`recovery:foreground_once`、`activate:true`、`focus_policy≠yield` 在派发前拒绝。
- `click` / `type_text` / `press_key` / `scroll` / `set_value` / `select_text` / `perform_secondary_action` / `close_window` 必须有窗口目标，不会作用于用户当前焦点窗口。
- `launch_app` 固定 `activate:false`；Chromium 系浏览器固定 `headless:true`，其它应用固定 `headless:false`。
- 目标没有后台通道时返回 `background_unavailable` 且不执行；应用自己抢前台时返回 `focus_changed` 并停手，本插件再加 `desk_policy.stopped=true`。
- 无头浏览器使用独立临时 profile，不携带用户登录态。
- 确认门（2026-12-28）：桌面高危动作（点击/双击/次级操作目标名命中强词：付款/支付/转账/购买/下单/删除/清空/注销/卸载/登录/授权/安装/发送消息，英文 pay/buy/purchase/transfer/delete/remove/uninstall/install/log in/sign in/authorize；单独「发送」/send 不算；点击类 `automation_id` 无词边界匹配驼峰英文如 `deleteButton`，`name` 仍用词边界；向敏感字段输入：密码/验证码/令牌/密钥/私钥/卡号/OTP，`automation_id` 无词边界子串匹配，browser 认 `browser_element` 或 `element` 别名，窗口级输入 `type_text`/`set_value` 查 `window.title`；关闭非本进程启动且非隐藏窗口，自启动窗口 TTL 2 小时、经由本引擎 `close_window` 成功即移除归属，用户手动关闭/应用自退保留到 TTL；`press_key`/`browser_key` 的 alt+f4/ctrl+q/ctrl+f4/shift+delete；`browser_dialog` `accept:true`；`browser_upload`）未带顶层 `confirm:true` 时本地拒绝 `confirmation_required` + `retry:"after_confirmation"`、`actionSent:false`；batch 任一步命中整批拒绝；`confirm` 不透传 win-pilot。弱词（确认/确定/允许/继续/OK/confirm/allow/continue）与 `ctrl+w` 只记警告；无头浏览器点击类与 `browser_close`/`browser_shutdown` 放行；查不到目标名默认放行并审计记 `unknown_target`。
- 敏感脱敏：`get_window_state`/`elements` 结果中 `name` 命中敏感词、`automation_id` 无词边界命中或 `password:true` 的元素 `value`/`text`/`value_preview` 替换为 `[redacted]`（保留 `name` 与 `length`）。
- 动作审计：`~/.dsh/audit/desk-pilot-actions.jsonl`（`DESK_PILOT_AUDIT_FILE=off` 可关，或设为其他路径；5MB 轮转），不含 `text`/`value`/`expected_name` 明文。
- 可选显示缩图（`maxDim`，默认不缩放）：顶层 `maxDim`（64–8192；1280=长边≤1280/短边≤720）会给结果 PNG 截图另存展示副本，`screenshot.path` 指向副本，新增 `original_path`/`image_width`/`image_height`/`scale`（原宽/图宽，1920→1280=1.5）；原图、`width`/`height`、`screenshot_id`、`rect` 不改；隐藏窗口 JPEG 跳过；`value.ok === false` 不处理。之后同一 hwnd 的坐标 `click`/`double_click` 的 `x/y` 按像素中心规则自动换算回原图坐标（越界 `invalid_coordinates`、`actionSent:false`），`element_index`/`snapshot_id` 点击不受影响。
  - 实测（2026-12-30，本机 1920x1080 Program Manager 真实窗口，`get_window_state maxDim:1280`）：返回 `image_width=1280 image_height=720 scale=1.5`，原图 3,603,838 bytes → 缩图 2,205,419 bytes；我（模型）辨认：大图标/时钟字号清晰，桌面小图标标签（如 `B694956b...`、`39e2486...`）发虚难认，因此默认不缩放、仅提供 `maxDim` 可选参数。
  - 映射纯函数在 `src/image-mapping.js`（`computeDownscale`/`imageToOriginal`/`originalToImage`），PNG 缩放在 `src/image-scale.js`，结果改写与映射在 `src/image-display.js`；单测 `tests/image-mapping.test.mjs`（含 1280x720 全图往返、越界 RangeError、1:1 边界、PNG 64x36 缩放、结果字段回归）。
- 只读 OCR（`ocr {hwnd, x?, y?, width?, height?}`，2026-12-30）：需 `hwnd`，单步（batch 含 ocr → `batch_ocr_unsupported`）。流程：`get_window_state`（WGC 按窗口原图，非 `screenshot` 的 CopyFromScreen）→ Windows PowerShell 5.1 + WinRT `Windows.Media.Ocr`（`zh-Hans`）→ 行框转窗口局部 → `{lines:[{text,x,y,w,h}], image_size, line_count, coordinate_space:"window"}`；输入 `x/y/width/height` 也是窗口局部坐标（可选裁剪）。命中敏感词的行 `text` 直接置为 `[redacted]`（`redacted:true`、`length` 为原长），不裸返。`ocr` 永远读原图（不走 `maxDim` 缩图）；不进确认门，只读不点不写。
  - spike 实测（2026-12-30，本机）：Windows PowerShell `5.1.26100.10248` 可直接加载 `[Windows.Media.Ocr.OcrEngine,...]`，`AvailableRecognizerLanguages=zh-Hans-CN`，`RecognizeAsync` 成功返回 24 行；PowerShell 7 直接加载同类型报 `Unable to find type [Windows.Media.Ocr.OcrEngine,...]`（需 interop），故固定用 `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`。取图用 `get_window_state` WGC：目标窗口 Realtek Audio Console (0,0 1920x1032) 被前台 DSH 窗口 (610,95 1282x821) 遮挡时，OCR 结果仍是该窗口自身的 `Audio Console` 文本而非前景 DSH 内容，证明不走 CopyFromScreen。依赖为 0（只用系统自带 .NET/PowerShell）。

## 已知限制

- 引擎仍是 win-pilot 0.7.x 的当前桌面后台实现。WinForms 控件没有 UIA Invoke/ValuePattern 时，后台 click/set_value 返回 `background_unavailable` 且不执行；WPF/UWP 部分控件后台调用后会把目标窗口自己抬到前台，win-pilot 以 `focus_changed` 停手，无法阻止应用自身激活。
- `get_window_state` 元素的原始字段是 `index`；本插件已补充 `element_index` 别名。
- WinForms 文本框的 UIA `name` 可能直接暴露输入文本（含密码框）；WPF PasswordBox 未发现此问题。避免对不可信的 WinForms 密码窗口调用 get_window_state。
- 确认门是“减速带”不是人类审批：`confirm:true` 由模型在用户当轮明确同意后带，模型若自作主张带 confirm 门就失效。无头浏览器点击类不拦（匿名可提交公开表单仍可能被提交）；`unknown_target` 默认放行意味着批内 `use_last_snapshot`/旧快照的敏感字段不会被拦；窗口级输入（`type_text`/`set_value`）仅在显式传了 `window.title`/`title` 时检查；白名单之外的 win-pilot 封装动作不在本插件护栏范围内。
- 引擎通过 npm 依赖 `win-pilot`（^0.7.2）自动获取，也可用 `WIN_PILOT_PKG` 指定已有包目录；本插件不修改用户配置。
