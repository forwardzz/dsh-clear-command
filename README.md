# dsh-clear-command

给 DeepSeek Harness 增加两个会话命令：

- **`/clear`**：清空当前会话的历史与上下文，但保留会话本身 —— 会话 id、标题、侧栏位置、所属工作区都不变，效果相当于「原地新开会话」。裸调用时会弹出 **Agent 预设选择**：选一个预设 = 清空旧会话 + 立刻在同工作区新建一个沿用标题与侧栏位置的空白会话，旧会话归档（可恢复）；第一行「仅清空当前会话」保留原来的原地行为。
- **`/clearview`**：只清除页面上的对话记录与右侧轮次横条，**模型上下文与记忆完全保留**；刷新页面后视图仍是清空状态（命令记录在日志里），但模型仍记得全部历史。

> English: Adds `/clear` and `/clearview` to DeepSeek Harness. `/clear` clears the current session's history and model context and can optionally replace it with a fresh blank session that keeps the title and sidebar slot; `/clearview` hides the transcript without touching model memory.

## 行为

- 在输入框发送 `/clear` 或 `/clearview`（或从 `/` 命令面板选择），命令直接执行，不产生模型请求。
- `/clear` 若当前有任务在跑，会先取消该任务（同 `dsh-rewind` 的做法），再执行清空；`/clearview` 不打断任何任务，它只影响显示。
- `/clear` 之后：
  - **模型侧**：surface 只剩 `[system prompt, 一条占位 user/message]`，旧历史不再进入请求；
  - **界面侧**：transcript 里清空前的所有行（含旧的用户消息、回复、工具调用）全部隐藏，只留 `/clear` 这一条命令行作为反馈；
  - **会话本身**：id、标题、侧栏位置、所属工作区都不变。
- `/clearview` 之后：
  - **界面侧**：transcript 与右侧轮次横条中，命令执行前的记录全部隐藏，只留 `/clearview` 这一条命令行作为反馈；
  - **模型侧**：完全不变，下一轮请求仍带全部历史；
  - 刷新或重启页面后视图保持清空（客户端按日志里的命令记录重建截断点），再执行一次即可重新截断到更新的位置。
- 选中某个 Agent 预设之后（`/clear` 弹层）：
  - 旧会话先执行一次 `/clear`（模型上下文清空、旧行隐藏），再**新建**一个空白会话，`agentPreset` 取所选值；
  - 新会话沿用旧标题、插到旧会话原来的侧栏位置，并自动打开；旧会话归档（可在归档区恢复）；
  - 为什么必须新建：Host 的 `agent-preset/select` 只允许「还没跑过第一轮」的会话切预设（`agent-preset/locked: This session has already started`），`/clear` 无法回退轮次记账，所以只能开新会话。
- 日志文件（`~/.dsh/sessions/**/session.v4.jsonl.zstd`）是 append-only 的，旧事件仍在，只是被一条 surface 替换事件覆盖、并被客户端隐藏。

## 实现要点

### Host 半边：一次 surface 位置替换

`/clear` 对 session surface 做一次位置替换，只追加 **1 条事件**：

```js
session.append("user/message", marker, {
  surfaceOp: { op: "replace", startSeq: nodes[1], endSeq: nodes[nodes.length - 1] },
  sourceEventSeqs: nodes.slice(1),
});
```

- `surface.nodes[0]` 是 agent loop 写入的 system prompt，保留不动；
- `nodes[1] … nodes[last]` 被一条 `user/message` 覆盖（`sourceEventSeqs` 必须列出全部被覆盖节点，session 会校验）；
- `user/message` 是唯一**不需要 turn/step** 的 surface 事件（`dsh-session-format-v3-to-v4` 的 `STEP_EVENT_TYPES` 不含它），所以既不用伪造空 turn，也不会和 agent loop 的 turn 编号撞车；
- 清空后 surface 只剩 `[system prompt, 占位消息]`，模型请求与全新会话一致（只多一行占位文本）；
- agent-loop 的 `SystemPromptProjection.project()` 认为 `nodes[0]` 文本仍是最新，不会重复写 system prompt。

### Client 半边：让旧行从 transcript 上消失

Chat 的人眼 transcript **只从 append 来源的 surface 事件建行**——这是官方的刻意设计（`dsh-client-ui-chat` 注释原文：a landed replacement would erase conversation the user already saw）。所以 surface replace 只影响模型，不会让界面删行；只做 host 半边的话，旧消息会一直留在屏幕上。

`lib/client.js` 因此补了另一半：包住 Chat 的 view builder，把「最近一次成功执行的 `/clear` 的 `sourceEventSeq`」当作 marker，凡是 `anchorSeq <= marker` 的节点都标成 `visibility: "hidden"`（并保留 `/clear` 命令行本身）。marker 变化时整体重建，平时只映射增量 upsert。

### Client 半边之二：让右侧轮次导航条同步清空

右侧的轮次横条（TurnNavigator）有两个数据源：当前可见窗口的 timeline，以及 Host 的 `turnOutline` 投影。前者会随隐藏行一起变短，后者仍列出**全部**历史轮次，所以只隐藏 transcript 行时，横条依然会留下旧轮次的灰色标记。

`lib/client.js` 里的做法是「构建器发布 + 横条读取」的两段式握手：

1. `ClearVisibilityBuilder` 在每次全量重建时算出**最老仍可见的轮次**，写到根元素属性 `data-dsh-clear-visible-turn` 上（`"none"` 表示一条都不剩；没有 marker 时移除该属性）。构建器是唯一知道哪些节点被隐藏的地方，所以这里拿到的轮次最可靠。
2. `installTurnRailHider()` 读这个属性，把轮次导航按钮（`button[data-index][aria-label]`，轮次号从 `aria-label` 里解析）中 `turn < 该值` 的标记隐藏，其余恢复；属性为 `"none"` 时全部隐藏。它用 `MutationObserver` 监听 DOM 变化重新计算，所以清空后新发的轮次会自动重新出现，切到没有 `/clear` 的会话时也会恢复全部标记。

该逻辑只在 DOM 上做显示开关（`style.display`），不改数据、不改投影。控制台会打印一行 `[clear-command] rail cut=… buttons=… hidden=…` 便于排查。

### Client 半边之四：标题 / 侧栏位置 / 置顶怎么继承

新建的空白会话默认三样都没有，得挨个搬：

| 信息 | 来源 | 复刻方式 |
| --- | --- | --- |
| 标题 | `sessions.list.getSnapshot().byId[oldId].title`（投影值；空白会话没有） | 首选 `sessions.manager.rename(newId, title)`（同时更新列表投影），回退 `remote.session.rename({ sessionId, title })` |
| 侧栏位置 | `workspaces.list.getSnapshot().items[].sessionIds` | `workspaces.insertSessionBefore(workspaceId, newId, oldId)`，先等新 id 出现在 workspace 快照里再插 |
| 置顶 | `workspaces.list.getSnapshot().pinnedSessionIds` | 旧会话在集合里就 `workspaces.pinSession(newId)`；归档旧会话会自动把它从置顶集合里移除 |

现场日志出现过 `[clear-command] title copy failed TypeError: sessions.rename is not a function` —— 客户端 `sessions` 门面只暴露 `list/create/fork/...`，重命名要落到绑定会话或 `remote.session` 命名空间上。

### Client 半边之三：预设列表怎么取

预设弹层要把 `agentPresets/list` 的 roster 渲染成菜单项，这里踩过两个坑：

1. **Remote 返回的是 Result 包装**（`{ ok: true, value: { presets } }`），不是 payload 本身；直接当 roster 用会只剩「仅清空」一行。
2. **`ctx.remote` 属性访问受 `inject` 白名单限制**（未注入时抛 `cannot get property "remote" without inject`）；用 `ctx.get("remote")` 取服务绕开该限制（`dsh-better-sidebar` 也是这样取 `workspaces` / `uiWorkspace` 的）。

因此 `inject` 只保留 `["uiConversation", "sessions"]` 这两个「缺了就没法隐藏 transcript」的服务，其余一律 `tryService(ctx, name)` 惰性取；取不到就退化成只有「仅清空当前会话」一行，不会让整个客户端包失效。读取失败时首项副标题会写出原因（`预设列表读取失败：…`），便于现场定位。

## 为什么不用「空 system/message」

第一版用空 `system/message` 做替换，结果在 v4 持久化时被拒：

```
SessionFormatError: system/message turn must be a non-negative safe integer
  at sessionFormatCount (dsh-session-format)
  at positive (dsh-session-format-v3-to-v4:227)
  at assertV4SystemMessageFields (:255)
  at assertV4RowAdmission (:1114)
  at encodeEvent (:1097) → eventLine → encodeEventBatch
```

v4 行校验要求 `system/message` 的 `data.turn` / `data.step` 为正整数；补上 turn/step 后又会卡在还原校验（`system/message does not match an open turn and step`），而伪造 turn 会让 loop 的下一个真实 turn 编号重复、导致会话下次加载时报 `turn/start does not open the expected turn`。因此改用 step-free 的 `user/message`。

## 安装

桌面版的 `desktop` profile 由 Electron 应用独占管理，`dsh plugin` 不能直接改它——请在 DSH 的插件管理器里搜索 `dsh-clear-command` 安装。

命令行管理的 profile（例如 `tui`、`web`，需要本机有 pnpm）可以用（把 `tui` 换成你的 profile）：

```sh
dsh plugin --profile tui add dsh-clear-command
```

也可以直接从 GitHub 安装：

```sh
dsh plugin --profile tui add github:forwardzz/dsh-clear-command
```

安装后重启 DSH（或按插件管理器提示重载）。客户端半边由 `package.json` 的 `exports["./client"]` + `dsh.client` 声明，浏览器按惰性 CJS 加载；升级客户端代码后刷新页面即可重新加载。

## 验证

```sh
node test/self-test.mjs     # host：40/40
node test/client-test.mjs   # client：64/64
```

- host 自测覆盖：两个命令的注册形状、`/clear` 只追加 1 条 user/message、`surfaceOp` 覆盖 `nodes[1..last]`、`sourceEventSeqs` 完整、占位消息字段、不带 turn/step、单节点/空会话不写、忙碌时先取消、abort 不写、append 失败转 error；`/clearview` 不写日志、无 surface marker、只返回视图条数、surface 读取失败转 error。
- client 自测覆盖：包裹 Chat `definition.create`、安装后重建已开会话、marker 之前的行隐藏、`/clear` 行保留、清空后的新行可见、第二个 marker 触发整体 replace、无 marker 时不隐藏且清除发布属性、卸载时还原；`/clearview` 以命令节点自身 seq 作截断点、旧 `/clear` 行会被隐藏、最新命令胜出；以及横条截断点的发布（`data-dsh-clear-visible-turn` 从 `"2"` → `"4"` → `"5"`、无 marker 时被移除、清空后出现的新一轮会把截断点前移）与两个纯函数（`parseTurnLabel` 解析轮次号、`isTurnLabel` 只认「跳转到第 N 轮 / Jump to turn N」这类标签，避免误伤其它带数字的按钮）；预设弹层部分覆盖 decorate 形状（`name` / `available` / `popupSelect`）、roster 映射（过滤 `broken`、默认预设回退 id、保留名称与描述、无 roster 只剩原地项）与选择链（先 `/clear` → 同工作区 `create` 带 `agentPreset` → `sessions.manager.rename` 复制旧标题（不走旧门面，也不多打一次 RPC）→ `insertSessionBefore` 占位 → 旧会话置顶状态转给新会话 → `openSession` → 归档旧会话；原地项只清空）。

离线真校验器（`tools/verify/`，开发用，不随 npm 包发布；`v34.mjs` 需从本机 DSH 安装中生成/复制，原因见 [`tools/verify/README.md`](tools/verify/README.md)，`diag.mjs` 可 dump surface 便于排查）：

```sh
cd tools/verify
node check.mjs                                  # 11/11：写盘路径（两个命令都注册 + 真实 v4 行校验 + 旧形状对照）
node check_restore.mjs <session.v4.jsonl.zstd>  # 3/3：还原路径（需给一份真实日志）
```

- `check.mjs`：真实 `assertV4RowAdmission` 接受该行；旧形状仍精确复现现场报错；
- `check_restore.mjs`：真实日志 + 该替换事件可被 `restoreReleasedV4Artifact` 整份还原；旧形状在还原路径被拒。

端到端验证（需人工，在 GUI 里做）：

1. 新建会话，发一句「你好」，确认出现回复；
2. 输入 `/clear` 并回车，应看到「已清空 N 条历史消息，当前会话等同于新会话。」；
3. 确认 transcript 里之前的消息全部消失，只剩 `/clear` 这一行；右侧轮次横条的旧标记也一并消失；会话标题与侧栏位置不变；
4. 再发一句「我们刚才聊了什么」，模型应回答不知道/没有上下文。
5. 另建会话，发两三句对话后输入 `/clearview`，应看到「已从视图清除 N 条记录，上下文与记忆保持不变。」；
6. 确认 transcript 与右侧横条都只从这条命令往后再显示，**再发一句「我们刚才聊了什么」，模型应能复述刚才的内容**（记忆被保留）；
7. 刷新页面，确认 `/clearview` 之前的记录仍然不显示（截断点由日志里的命令记录重建）。
8. 在任意会话输入 `/clear` 并回车，应先弹出预设列表（第一行「仅清空当前会话」，其后是当前可用的 Agent 预设）；选一个预设；
9. 确认：旧会话被清空并归档，新的空白会话自动打开，标题、侧栏位置与旧会话一致，顶部预设芯片显示所选预设；
10. 在新会话里发一句话，确认按新预设运行（例如不同预设的系统提示/工具集不同）；旧会话可在侧栏归档区恢复。

## 文件

- `lib/index.js` —— host 插件，注册 `/clear` 与 `/clearview`。
- `lib/client.js` —— client 插件，隐藏清空前的 transcript 行与右侧轮次横条。
- `cordis.patch.yml` —— bundle patch，把插件插入 profile。
- `test/self-test.mjs` —— host 纯 Node 自测（stub ctx / agent / session）。
- `test/client-test.mjs` —— client 纯 Node 自测（stub `window.__ModuleLoader__` / view builder）。
- `tools/verify/` —— 本地校验 harness（写盘 + 还原两条路径；`v34.mjs` 从本机 DSH 生成，不纳入版本库，详见 [`tools/verify/README.md`](tools/verify/README.md)）。
- `locale/en.json`、`locale/zh.json` —— 插件管理器里显示的标题与描述。
- `icon.svg` —— 插件图标。

## 边界与已知行为

- 只清空「当前会话」的模型可见历史；其他会话、工作区文件、归档快照都不受影响。
- 会话日志是 append-only 的：旧事件仍在文件里，只是不再进入模型上下文；如需物理删除要另做（不推荐，会破坏可审计性与回放）。
- `/clear` 自身会留下 `command/run` + `command/done` 记录（log-only），在会话记录里可见，但不会进入模型上下文。
- 占位消息「（会话已清空）」会留在模型上下文里（这是 step-free 替换的代价）；如果希望模型完全看不到任何内容，需要另做「清空 + 不落 surface 节点」的方案，目前 DSH 的 surface 模型不支持 0 节点会话。
- 客户端半边依赖 Chat view 的 `create` 包装（与 dsh-rewind 相同的做法）；若 DSH 升级改了 view builder 契约，需要同步调整。客户端未加载时，host 半边仍会清空模型上下文，只是旧行会留在屏幕上。轮次横条的隐藏依赖构建器发布的 `data-dsh-clear-visible-turn` 属性与 `button[data-index][aria-label]` 选择器，若 Chat 改版导致失配，表现是「横条照旧」而不是报错；控制台 `[clear-command] rail …` 一行可判断是属性没发布还是选择器没命中。
- 预设弹层依赖 `commandUi.decorate` 的 `popupSelect` 契约与 `agentPresets/list` RPC；若承载会话没有 workspace（也不带 cwd），或宿主拒绝了 `session/create`，会在控制台打印 `[clear-command] preset switch failed …`，此时旧会话仍已被清空，只是没有新会话替换。归档失败（例如还有后台任务在跑）只记日志，旧会话会留在侧栏。
- 若某轮里存在工具调用且正在执行，清空会先取消该轮，工具的中断由 agent loop 自身负责收尾。

## License

MIT，见 [LICENSE](LICENSE)。
