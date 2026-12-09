/**
 * dsh-clear-command 的 host 半边，注册两个命令：
 *
 *   /clear     清空当前会话的历史与模型上下文（保留会话 id、标题、侧栏位置）。
 *   /clearview 只清除页面上的对话记录与右侧轮次条，模型上下文与记忆完全保留。
 *
 * `/clear` 的实现：向会话日志追加**一条 `user/message`**，并给它一个 surface 替换指令
 * （surfaceOp: { op: 'replace', startSeq, endSeq }）：
 *
 *   surface node 0 是 agent loop 写入的 system prompt，保留不动；
 *   把 node 1 … node N 用这条消息一次性替换掉；
 *   sourceEventSeqs 必须完整列出被覆盖的每一个 surface 节点。
 *
 * 为什么用 `user/message` 承载替换，而不是空的 `system/message`：
 *   - surface 事件里只有 `user/message` 不属于 STEP_EVENT_TYPES（system/message、
 *     developer/message、assistant/attempt）；v4 还原校验要求后三者必须落在「已打开且
 *     坐标一致的 turn + step」内，否则整份会话在下次加载时无法还原；
 *   - 用 system/message 就得自己补 turn/start、step/start、step/end、turn/end。但 agent
 *     loop 的 turn 编号来自进程内的 phase.lastTurn（启动时从日志投影一次，之后只在真实
 *     turn 结束时更新），它并不知道我们插了一个空 turn，下一次真实对话仍会使用同一个
 *     编号，日志里就会出现两个相同的 turn → 会话再次加载时报
 *     `turn/start does not open the expected turn`；
 *   - compaction（dsh-compaction-basic）与 rewind（dsh-rewind-plugin）都用 user/message
 *     做 surface replace，这是 DSH 里经过验证的写法。
 *
 * 清空之后：
 *   - 模型上下文只剩 node 0 的 system prompt + 这条占位消息，旧历史全部不再进入请求；
 *   - 被替换的事件仍留在 append-only 日志里（可审计、可回放），只是被 surface 折叠掉；
 *   - 会话标题是 log-only 的 `session/title` 事件（由 dsh-session-title 维护），不读 surface，
 *     因此清空历史不会改变标题；侧栏排序与位置由 workspace 管理，同样不受影响。
 *
 * `/clearview` 不写任何 surface 事件、不改日志内容，只返回一句成功文案；命令框架自动记录的
 * command/run + command/done 是 log-only 的，模型看不到。客户端把这条命令自己的 seq 当作
 * 「视图截断点」，把该点之前的节点标成 visibility:"hidden"，因此模型记忆原样保留。
 */
import { randomUUID } from "node:crypto";

export const name = "clear-command";
export const inject = ["commands"];

/** 停止进行中的任务时，等待 agent 进入 idle 的上限（毫秒）。 */
const IDLE_TIMEOUT_MS = 15_000;

/** 替换后留在 transcript 里的占位消息文本（只占一行，不含任何旧内容）。 */
const MARKER_TEXT = "（会话已清空）";

/**
 * 等待 agent 进入 idle 状态。
 *
 * @param agent - 目标 agent。
 * @param signal - 命令调用方的取消信号。
 * @param timeoutMs - 超时时间；超时或取消时返回 false。
 * @returns agent 是否已进入 idle。
 */
function waitForAgentIdle(agent, signal, timeoutMs = IDLE_TIMEOUT_MS) {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener?.("abort", onAbort);
			resolve(value);
		};
		const onAbort = () => finish(false);
		const timer = setTimeout(() => finish(false), timeoutMs);
		if (signal?.aborted) {
			finish(false);
			return;
		}
		signal?.addEventListener?.("abort", onAbort, { once: true });
		Promise.resolve(agent.whenIdle()).then(
			() => finish(true),
			() => finish(false),
		);
	});
}

/**
 * 丢弃排队中的 steering 消息，避免清空后旧指令继续插进新一轮对话。
 *
 * @param agent - 目标 agent。
 */
function dropPendingSteering(agent) {
	const pending = agent.inbox?.nextStep;
	if (pending === undefined) return;
	for (const message of [...pending]) agent.inbox.remove(message.id);
}

/**
 * 构造用于承载 surface 替换的占位消息。
 *
 * 形状与 `@deepseek-ai/dsh-llm` 的 `createUserMessage` 一致（这里不直接 import，
 * 避免本地 bundle 在工作区目录下解析不到 `@deepseek-ai/*`）：
 * `assertMessageEventShape` 要求 id 为非空字符串、role 与事件类型匹配、source.kind 非空、
 * content 为数组，这四项都满足。
 *
 * @returns 一条不可复用的 user 消息。
 */
function createClearMarker() {
	return {
		id: randomUUID(),
		role: "user",
		content: [{ type: "text", text: MARKER_TEXT }],
		source: { kind: "user" },
	};
}

/**
 * 清空会话 surface。
 *
 * @param session - 目标会话。
 * @returns 命令结果（成功时带替换事件的 seq）。
 */
function clearSession(session) {
	const nodes = [...session.surface.nodes];
	if (nodes.length === 0) {
		return { kind: "success", text: "当前会话还没有任何历史，无需清空。" };
	}
	if (nodes.length === 1) {
		return { kind: "success", text: "当前会话已经是空的。" };
	}
	const event = session.append("user/message", createClearMarker(), {
		surfaceOp: { op: "replace", startSeq: nodes[1], endSeq: nodes[nodes.length - 1] },
		sourceEventSeqs: nodes.slice(1),
	});
	return {
		kind: "success",
		text: `已清空 ${nodes.length - 1} 条历史消息，当前会话等同于新会话。`,
		sourceEventSeq: event.seq,
	};
}

/**
 * `/clear` 命令实现。
 *
 * @param invocation - 命令调用（agent、rawInput、signal、commandId）。
 * @returns 命令结果。
 */
async function handleClear(invocation) {
	const { agent, signal } = invocation;
	try {
		if (agent.status !== "idle") {
			agent.cancel({ kind: "user" }, { keepInbox: true });
			const stopped = await waitForAgentIdle(agent, signal);
			if (!stopped) {
				if (signal?.aborted) return { kind: "error", text: "清空会话已取消。" };
				return { kind: "error", text: "当前任务没有在 15 秒内停止，未执行清空。" };
			}
		}
		dropPendingSteering(agent);
		if (signal?.aborted) return { kind: "error", text: "清空会话已取消。" };
		return clearSession(agent.session);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { kind: "error", text: `清空会话失败：${message}` };
	}
}

/**
 * `/clearview` 命令实现：只清视图，不动日志与模型上下文。
 *
 * 文案里的「已从视图清除」同时是客户端 rail 隐藏器的触发信号；不带 sourceEventSeq，
 * 客户端因此走「命令自身 seq 作为截断点」的分支。
 *
 * @param invocation - 命令调用。
 * @returns 命令结果。
 */
function handleClearView(invocation) {
	try {
		const count = Math.max(0, invocation.agent.session.surface.nodes.length - 1);
		if (count === 0) return { kind: "success", text: "页面上还没有可隐藏的记录。" };
		return {
			kind: "success",
			text: `已从视图清除 ${count} 条记录，上下文与记忆保持不变。`,
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { kind: "error", text: `清除页面记录失败：${message}` };
	}
}

/**
 * 注册 `/clear` 与 `/clearview`。
 *
 * @param ctx - 插件上下文。
 */
export function apply(ctx) {
	ctx.effect(() => {
		const unregisterClear = ctx.commands.register({
			name: "clear",
			description: "清空当前会话的历史与上下文；可选 Agent 预设并新开会话，保留标题与位置",
			handler: handleClear,
		});
		const unregisterView = ctx.commands.register({
			name: "clearview",
			description: "只清除页面上的对话记录与右侧轮次条，保留上下文与记忆",
			handler: handleClearView,
		});
		return () => {
			unregisterView();
			unregisterClear();
		};
	}, "clear commands lifecycle");
}
