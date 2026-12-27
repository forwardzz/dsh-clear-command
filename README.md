# dsh-clear-command

Adds `/clear` and `/clearview` to DeepSeek Harness.

## 功能

- `/clear`：清空当前会话的历史与模型上下文，保留会话 id、标题、侧栏位置以及 system prompt 与增量 system 更新。裸调用会弹出 Agent 预设列表：选预设会清空旧会话，并在同一工作区新建空白会话（沿用标题与侧栏位置，旧会话归档，可恢复）；第一项「仅清空当前会话」保持原地清空。
- `/clearview`：只隐藏页面上的对话记录和右侧轮次导航条，模型上下文与记忆不变；刷新页面后仍然隐藏。

命令可直接在输入框发送，或从 `/` 命令面板选择，不会发起模型请求。`/clear` 会先取消当前任务并丢弃排队中的后续消息，等会话真正空闲后才写入清空记录；`/clearview` 不打断任务。

### `/clear` 后的统计读数

执行 `/clear` 后，旧历史留下的读数会从两处清掉，再只统计 `/clear` 之后已完成的回合：

- **输入框底部**：轮次/步数与 tok/s 活动胶囊、token 用量与缓存命中胶囊、上下文占用环都不再显示旧数据。此后发出的第一条回复结算时，上下文环按新的请求重新显示，胶囊显示清空后的轮数、步数、速度、token 与缓存命中；活动与用量胶囊跟随宿主的紧凑/详细偏好。
- **右侧会话面板**（dsh-claude-style）：Context 占用、Session stats 与 Token usage 先归零，再按清空后的增量显示上下文、轮次、步数、耗时、速度、token、缓存命中与费用。面板的结构、文案与编辑行为仍由 dsh-claude-style 负责；未安装该插件时只处理输入框底部。

读数基线按会话持久化，刷新页面后仍有效。`/clearview` 只切页面视图，不改动底部与右栏读数。

## 安装

桌面版在 DSH 插件管理器里搜索 `dsh-clear-command` 安装（`desktop` profile 由 Electron 独占管理，不能用 `dsh plugin` 直接修改）。

命令行管理的 profile（如 `tui`、`web`，需要 pnpm）：

```sh
dsh plugin --profile tui add dsh-clear-command
```

也可以直接从 GitHub 安装：

```sh
dsh plugin --profile tui add github:forwardzz/dsh-clear-command
```

安装后重启 DSH；升级客户端代码后刷新页面。要求 DSH `^0.1.5-rc.2 || ^0.2.2-rc.5 || ^0.3.0-rc.2 || ^0.4.0-rc.1`、Node `^22.19.0 || >=24.0.0`。

## 说明

- `/clear` 是逻辑清空：会话日志仍是 append-only，旧事件不会物理删除；模型侧为每段被清空的历史保留一条「（会话已清空）」占位消息，增量 system 更新会把它切成多段，因此占位消息可能不止一条。
- `/clearview` 的截断点记录在日志里，刷新或重启后仍按最后一次命令隐藏。
- `/clear` 后的底部与右栏统计都按清空时记录的全日志投影基线取差值，只反映 `/clear` 之后已结算的助手步骤；宿主整体投影仍保留全日志数据，插件只在显示层重置。基线按会话保存在 `localStorage`，写入失败时退化为当前页面内存。
- 选择预设时，只有宿主确认清空成功才会继续；命令报错、RPC 拒绝或请求异常都不会新建会话、切换预设或归档旧会话。
- 只影响当前会话；其他会话、工作区文件和归档快照不受影响。
- 兼容 DSH `0.4.0+`：宿主移除了 `assistant-step` 最终节点上的 `timing` 字段，清空后的实时输出速度（tok/s）依赖宿主 `sessionStats` 投影；无投影的降级路径仍统计轮数、步数与 token，但速度为空。远程服务键优先按 `remote:<namespace>` 查找，并回退到旧版 `remote.<namespace>`。

## License

MIT，见 [LICENSE](LICENSE).
