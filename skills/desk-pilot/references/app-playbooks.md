# win-pilot 应用操作 playbook（playbook-lite 骨架）

> 用途：沉淀各应用在本机后台通道（dp.mjs / CDP / Edge / launch_hidden）下**验证过**的窗口特征、关键步骤与踩过的坑，供后续会话直接照做。
>
> 维护规矩：
> - 每段由 AI 起草（注明日期与验证方式），**经审查后才入库**；只写实测事实，不写猜测。
> - 不引入模型自维护存储；不改 `SKILL.md` 预算（本文件独立，按需查阅）。
> - 新应用照下面模板在「已收录」下追加；未验证的内容不要写。

## 模板（新应用照此填写）

### <应用名 / 进程名.exe>
- **窗口特征**：进程名、窗口类/标题、UIA 树特点（是否只有 `Chrome Legacy Window`、是否 WinForms 退化）、最小化/隐藏桌面是否可用
- **关键步骤**：推荐通道（`dp.mjs` / CDP / Edge / `launch_hidden`）与调用顺序（含 `snapshot_id` + `element_index`、批内 `use_last_snapshot:true` 等）
- **踩过的坑**：已知失败码（`background_unavailable`、`focus_changed`、`snapshot_required` 等）与对应替代路线
- **来源**：验证日期 + 会话/提交（可核）

## 已收录

（暂无。首个 playbook 按上模板补充，审查通过后从本行下移。）