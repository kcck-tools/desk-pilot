# 共享引擎接口

`src/engine.js` 是 desk-pilot 的共享引擎入口，供 DSH 适配（`adapters/dsh/`）和 `skills/desk-pilot/` 里的 `dp.mjs`、`wp.mjs` 等封装直接 import。本文件记录稳定契约。

## 怎么 import

```js
import { executeDesk, closeRuntime } from '@kcck/desk-pilot/engine'

const result = await executeDesk({
  action: 'list_windows',
  fields: 'hwnd,title,foreground,pid,process_name',
})
await closeRuntime()
```

在仓库内开发时，也可以按相对路径 `src/engine.js` import。`package.json` 的 `exports["./engine"]` 指向 `./src/engine.js`。

- Node >= 22.12（已在 Node 22.23.2 与 26.13.1 验证）。
- 不依赖 DSH/Cordis 运行时上下文，也不需要 DSH 的 `desk` 工具或 profile；只需要已安装的 win-pilot 运行时（npm 依赖 `win-pilot` ^0.7.2，或用 `WIN_PILOT_PKG` 指定包目录）。
- 不启动 win-pilot 的 DSH 插件、悬浮窗、状态条、任务桌面或 skill；本进程里通过 `src/policy.js` 强制严格后台策略。

## 稳定导出

以下导出的签名与返回形状按稳定契约维护：

| 导出 | 契约 |
| --- | --- |
| `executeDesk(rawRequest, { signal } = {})` | 执行一个请求，返回 Promise；策略拒绝也 resolve（`ok:false` + `error_code`），不抛错。请求是单步 `{ action, ...字段 }` 或 `{ action: 'batch', actions: [...] }`。内部串行执行并套 `src/policy.js` + `applyResultPolicy`。`launch_hidden` 及隐藏 hwnd 的动作自动路由到隐藏桌面。 |
| `closeRuntime()` | 关闭 win-pilot 运行时与隐藏桌面 helper；外部封装退出时调用。可重复调用。 |
| `getEngineInfo()` | `{ package_dir, version }`；运行时尚未启动时 `version` 可能为 `null`。 |
| `findWinPilot(env = process.env)` | 返回已找到的 win-pilot 包目录或 `null`；支持 `WIN_PILOT_PKG`。 |
| `winPilotCandidates(env = process.env)` | 返回候选包目录数组（去重）。 |

`src/policy.js` 的 `sanitizeRequest` / `applyResultPolicy` 与 `src/hidden.js` 的 `hidden` 是内部实现，可以随实现调整；外部只需要上述五个导出。`help` 文案由 DSH 插件 `index.js` 负责，`executeDesk` 不提供 `help` 动作。2026-12-28 起 `src/policy.js` 额外导出 `checkConfirmation(raw, options)` 供 `win-pilot/wp.mjs` 等外部封装对白名单内动作复用确认门；`sanitizeRequest(raw, options?)` 的第二参数是可选的查表辅助 `{ lookupTarget, lookupBrowserTarget, isHidden, isOwned }`。

## 行为要点

- 严格后台：`dispatch:foreground`、`strategy:event`、`activate:true`、`focus_policy != yield`、`recovery != none` 在派发前返回 `disallowed_by_background_policy`；输入动作必须带窗口目标。
- 隐藏桌面：`launch_hidden` 返回 `window.hwnd` 与 `hidden_desktop`；之后用该 hwnd 调 `get_window_state` / `click` / `set_value` / `type_text` / `scroll` / `screenshot` / `close_window` 自动走隐藏桌面。隐藏窗口只能单步，`batch` 里出现 `launch_hidden` 或隐藏 hwnd 会本地返回 `batch_hidden_unsupported`。
- 结果守卫：`focus_changed` / `background_unavailable` 会被 `applyResultPolicy` 附加 `desk_policy` 与 `retry:"never"`（提示停手，不降级为前台输入）。
- 确认门（2026-12-28）：`sanitizeRequest` 在原有白名单/前台字段/窗口目标检查之后调用 `checkConfirmation`；高危动作未带顶层 `confirm:true` 时 `executeDesk` 返回 `{ok:false, error_code:"confirmation_required", field:"confirm", rule, outcome:"not_executed", actionSent:false, retry:"after_confirmation", message}`（不再统一包成 `disallowed_by_background_policy`）；`confirm` 由策略层消耗，不透传 win-pilot。规则：
  - 桌面点击类（`click` / `double_click` / `perform_secondary_action`）目标名命中强词：付款/支付/转账/购买/下单/删除/清空/注销/卸载/登录/授权/安装/发送消息；英文 pay/buy/purchase/transfer/delete/remove/uninstall/install/log in/sign in/authorize。单独的「发送」和英文 send 不算强词。`name` 仍用词边界匹配，`automation_id` 用无词边界子串匹配（驼峰 `deleteButton`/`btnPay` 也命中，`displayLabel` 不误伤）。
  - 敏感字段输入（`type_text` / `set_value` / `browser_type` / `browser_replace`）目标名命中：密码/验证码/令牌/密钥/私钥/卡号/OTP（含 passcode/secret/token/api key/private key/credit card/one-time code）；`automation_id` 用无词边界的子串匹配（UIA 常见驼峰 `passwordBox`/`txtPassword`），browser 同时认 `browser_element` 与 `element` 别名；窗口级输入（`type_text`/`set_value`，无 `element_index`）检查 `window.title`/`title` 是否命中敏感词。
  - 结构性高危：关闭非本进程 `launch_app`/`launch_hidden` 启动且非隐藏桌面的窗口（`src/owned-windows.js`：返回带 hwnd 才记入，TTL 2 小时、`close_window` 成功后立即移除，防 hwnd 复用误放行；用户手动关闭或应用自退的窗口会保留到 TTL）；`press_key`/`browser_key` 的 alt+f4、ctrl+q、ctrl+f4、shift+delete；`browser_dialog` `accept:true`；`browser_upload`。
  - 弱词（确认/确定/允许/继续/OK/confirm/allow/continue）与 `ctrl+w` 只记警告不拦（`confirm_check:"weak_target"`）；无头浏览器点击类（`browser_click` / `browser_click_text` / `browser_click_point`）与 `browser_close` / `browser_shutdown` 放行；隐藏桌面窗口与自启动窗口关闭放行。
  - 查不到目标名（批内 `use_last_snapshot`、重启后旧快照、无 `expected_name` 的坐标点击）默认放行并记 `confirm_check:"unknown_target"`；batch 任一步命中整批拒绝；顶层 `confirm:true` 放行整批。
  - 快照索引（`src/snapshot-index.js`）：只存 `index/name/role/automation_id`（browser 元素存 `ref/name/role`，按 `browser_element` 或 `element` 别名查），LRU 32 快照 × 每快照 512 元素（browser 同限），不存 `value`/`text`；`closeRuntime()` 清空。
- 敏感脱敏：`applyResultPolicy` 把 `name` 命中敏感词、`automation_id` 无词边界命中或 `password:true` 的元素 `value`/`text`/`value_preview` 替换为 `[redacted]`（加 `redacted:true` 与 `length`），`name` 不遮，`[password]` 原样保留。
- 动作审计：`executeDesk` 每次调用（含被拒绝）追加一行 JSONL 到 `~/.dsh/audit/desk-pilot-actions.jsonl`；环境变量 `DESK_PILOT_AUDIT_FILE=<路径|off>` 可改路径或关闭（`off`），5MB 轮转 `.1`，写失败静默。字段：`ts,pid,action,steps[{action,element_index}],target_hwnd,ok,error_code,outcome,focus_changed,policy_stopped,confirm_used,confirm_check,elapsed_ms`；不含 `text`/`value`/`expected_name` 明文。测试须设 `DESK_PILOT_AUDIT_FILE=off`。
- 隐藏桌面名：默认每个 Node 进程自动生成 `DeskPilotHidden-<pid>-<8位随机>`，所以不同进程各自启动的 helper 默认互不可见、互不会误关；`list_windows` 只合并本进程 helper 的隐藏窗口。需要共享同一隐蔽桌面时，在两边进程启动前设置相同的 `DESK_PILOT_HIDDEN_DESKTOP`（1–64 位 `A-Za-z0-9._-`，只写桌面名，不含 `WinSta0\\`）；此时两边会共享隐藏桌面并按 hwnd 互相可见。`launch_hidden` 结果的 `hidden_desktop` 字段可用于确认实际名称。
- 可选显示缩图（`maxDim`，2026-12-30，向后兼容增量）：请求顶层可选 `maxDim`（64–8192，整数；1280 预设长边≤1280/短边≤720），默认不缩放。结果中 PNG 截图另存缩图并把 `screenshot.path` 指向副本，同时新增 `original_path`/`image_width`/`image_height`/`scale`（原宽/图宽，1920→1280=1.5；`width`/`height`、`screenshot_id`、`rect`、原图均不改）；覆盖顶层截图对象、`screenshot` 动作顶层字段、`steps[]`、`post_action_observation`、`screenshots[]`；`value.ok !== false` 才处理；隐藏窗口 JPEG 跳过。缩图后的同一 hwnd 坐标 `click`/`double_click` 的 `x/y` 自动按 `round(ix*scale+(scale-1)/2)` 换算回原图坐标（越界本地返回 `invalid_coordinates` + `actionSent:false` 并附 `desk_image_mapping`），`element_index`+`snapshot_id` 路径不受影响。`maxDim` 由策略层消费不透传 win-pilot；非法值返回 `invalid_max_dim`。纯函数与单测见 `src/image-mapping.js`、`src/image-scale.js`、`src/image-display.js`、`tests/image-mapping.test.mjs`。
- 只读 OCR（`ocr`，2026-12-30，向后兼容增量）：`executeDesk({action:"ocr", hwnd, x?, y?, width?, height?})` 为 desk-pilot 本地显式分支（upstream win-pilot 0.7.x 无 ocr 动作，不透传）。`hwnd` 必填（策略层要求窗口目标；缺 hwnd 报 `target_required`/策略拒绝）；`x/y/width/height` 是窗口局部像素，全部缺省=整窗，只能全给或全不给（否则 `invalid_region`）。取图走 `get_window_state` 的 WGC 按窗口原图（被遮挡不串前景；永不使用 `maxDim` 缩图），经 Windows PowerShell 5.1 + WinRT `Windows.Media.Ocr`（`zh-Hans`）识别，返回 `{ok:true, action:"ocr", lines:[{text,x,y,w,h}], line_count, image_size:{width,height}, coordinate_space:"window", region, language, screenshot_id}`。敏感词行 `text` 置为 `"[redacted]"` 并带 `redacted:true` + 原 `length`。单步专用：`batch` 含 `ocr` 本地返回 `batch_ocr_unsupported`（`actionSent:false`）。只读、不过确认门。

## 兼容规则

- 向后兼容的增量（新可选字段、新动作、新导出）可以直接改，但要更新本文件与测试。
- 不得随意修改上表函数签名、删返回字段或改变 `executeDesk` 的“策略拒绝 resolve 而非抛错”行为；确需破坏性变更时请同步更新本文件与测试。
- `tests/engine-import.test.mjs` 在无 DSH 的 Node 进程中校验导入与策略路径；`tests/hidden-smoke.mjs` 校验隐藏桌面端到端。
