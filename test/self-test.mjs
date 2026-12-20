// 自测脚本：验证 dsh-clear-command 的注册形状与 clearSession 的 surface 替换。
// 不依赖 DSH 运行时：用 stub ctx / agent / session 调用 apply() 与 handler。
//
//   node test/self-test.mjs
const mod = await import(new URL("../lib/index.js", import.meta.url).href);

const MARKER_TEXT = "（会话已清空）";

const results = [];
const check = (ok, label, extra = "") => results.push({ ok, label, extra });

check(mod.name === "clear-command", "plugin name = clear-command", mod.name);
check(Array.isArray(mod.inject) && mod.inject.includes("commands"), "inject includes commands", JSON.stringify(mod.inject));
check(typeof mod.apply === "function", "apply is function");

// ---- 1. 注册形状 ----
const registrations = [];
const ctx = {
	effect(factory, label) {
		const cleanup = factory();
		check(label === "clear commands lifecycle", "effect label", label);
		return cleanup;
	},
	commands: {
		register(definition) {
			registrations.push(definition);
			return () => {};
		},
	},
};
mod.apply(ctx);
const registered = registrations.find((definition) => definition.name === "clear");
const viewCommand = registrations.find((definition) => definition.name === "clearview");
check(registrations.length === 2, "two commands registered", String(registrations.length));
check(viewCommand !== undefined, "/clearview registered");
check(/^[a-z][a-z0-9_-]*$/.test(viewCommand?.name ?? ""), "/clearview name matches command name regex");
check(typeof viewCommand?.description === "string" && viewCommand.description.length > 0, "/clearview description non-empty");
check(registered?.name === "clear", "/clear registered", registered?.name);
check(/^[a-z][a-z0-9_-]*$/.test(registered?.name ?? ""), "name matches command name regex");
check(typeof registered?.description === "string" && registered.description.length > 0, "description non-empty");
check(typeof registered?.handler === "function", "handler is function");
check(registered?.input === undefined, "no input descriptor (single `execute` dispatch)");

// ---- 2. 正常清空：一条 user/message 承载 replace ----
function makeAgent({ nodes, status = "idle", failOnType, systemNodes, whenIdleImpl, onCancel }) {
	const appended = [];
	const session = {
		surface: { nodes },
		seq: 100,
		append(type, data, opts) {
			if (type === failOnType) throw new Error("boom");
			appended.push({ type, data, opts });
			return { seq: 900 + appended.length, type, data };
		},
	};
	if (Array.isArray(systemNodes)) session.surface.systemNodes = systemNodes;
	const agent = {
		status,
		session,
		inbox: { nextStep: [] },
		cancelled: false,
		cancel(kind, opts) {
			this.cancelled = true;
			this.status = "idle";
			if (typeof onCancel === "function") onCancel(this);
			return { kind, opts };
		},
		async whenIdle() {
			if (typeof whenIdleImpl === "function") await whenIdleImpl();
		},
	};
	return { agent, appended };
}

const nodes = [8, 9, 14, 20, 33];
const { agent, appended } = makeAgent({ nodes });
const res = await registered.handler({ agent, rawInput: "", signal: undefined, commandId: "cmd-1" });
check(res.kind === "success", "clear returns success", JSON.stringify(res));
check(res.sourceEventSeq === 901, "sourceEventSeq points at the replace event", String(res.sourceEventSeq));
check(appended.length === 1, "exactly one event appended (no synthetic turn)", JSON.stringify(appended.map((i) => i.type)));
check(appended[0]?.type === "user/message", "replace event type = user/message", appended[0]?.type);

const ev = appended[0];
check(ev.opts?.surfaceOp?.op === "replace", "surfaceOp.op = replace");
check(ev.opts?.surfaceOp?.startSeq === 9 && ev.opts?.surfaceOp?.endSeq === 33, "covers nodes[1]..nodes[last]", JSON.stringify(ev.opts?.surfaceOp));
check(JSON.stringify(ev.opts?.sourceEventSeqs) === JSON.stringify([9, 14, 20, 33]), "sourceEventSeqs lists every shadowed node", JSON.stringify(ev.opts?.sourceEventSeqs));
check(typeof ev.data?.id === "string" && ev.data.id.length > 0, "marker.id non-empty string");
check(ev.data?.role === "user", "marker.role = user", ev.data?.role);
check(typeof ev.data?.source?.kind === "string" && ev.data.source.kind.length > 0, "marker.source.kind non-empty");
check(Array.isArray(ev.data?.content), "marker.content is an array");
check(ev.data?.content?.[0]?.type === "text" && ev.data.content[0].text === MARKER_TEXT, "marker content is the placeholder line", JSON.stringify(ev.data?.content));
check(!("turn" in (ev.data ?? {})) && !("step" in (ev.data ?? {})), "marker carries no turn/step (not a step event)");

// ---- 3. 边界：只剩 system prompt ----
{
	const { agent: a2, appended: ap2 } = makeAgent({ nodes: [8] });
	const r2 = await registered.handler({ agent: a2, rawInput: "", signal: undefined, commandId: "cmd-2" });
	check(r2.kind === "success" && ap2.length === 0, "single-node session: no append, still success", r2.text);
}
// ---- 4. 边界：空会话 ----
{
	const { agent: a3, appended: ap3 } = makeAgent({ nodes: [] });
	const r3 = await registered.handler({ agent: a3, rawInput: "", signal: undefined, commandId: "cmd-3" });
	check(r3.kind === "success" && ap3.length === 0, "empty session: no append, still success", r3.text);
}
// ---- 5. 忙碌时先取消再清空 ----
{
	const { agent: a4, appended: ap4 } = makeAgent({ nodes: [8, 9, 14], status: "running" });
	const r4 = await registered.handler({ agent: a4, rawInput: "", signal: undefined, commandId: "cmd-4" });
	check(a4.cancelled === true, "busy agent gets cancelled");
	check(r4.kind === "success" && ap4.length === 1, "busy agent cleared after idle", r4.text);
}
// ---- 6. 取消信号即刻返回 ----
{
	const { agent: a5, appended: ap5 } = makeAgent({ nodes: [8, 9], status: "running" });
	a5.whenIdle = () => new Promise(() => {});
	const ac = new AbortController();
	const p = registered.handler({ agent: a5, rawInput: "", signal: ac.signal, commandId: "cmd-5" });
	ac.abort();
	p.then((r5) => {
		check(r5.kind === "error" && ap5.length === 0, "aborted command appends nothing", r5.text);
	});
	const r5 = await p;
	check(r5.kind === "error" && ap5.length === 0, "aborted command appends nothing (awaited)", r5.text);
}
// ---- 7. append 失败转 error ----
{
	const { agent: a6, appended: ap6 } = makeAgent({ nodes: [8, 9], failOnType: "user/message" });
	const r6 = await registered.handler({ agent: a6, rawInput: "", signal: undefined, commandId: "cmd-6" });
	check(r6.kind === "error" && r6.text.includes("boom"), "append failure becomes error result", r6.text);
	check(ap6.length === 0, "failed append leaves no event", String(ap6.length));
}

// ---- 8. /clearview only hides the view: no log write, no surface change ----
{
	const { agent: a7, appended: ap7 } = makeAgent({ nodes: [8, 9, 14, 20] });
	const r7 = await viewCommand.handler({ agent: a7, rawInput: "", signal: undefined, commandId: "cmd-7" });
	check(r7.kind === "success", "/clearview returns success", JSON.stringify(r7));
	check(typeof r7.sourceEventSeq === "undefined", "/clearview carries no surface marker", String(r7.sourceEventSeq));
	check(r7.text.startsWith("已从视图清除 3 条记录"), "/clearview reports the hidden count", r7.text);
	check(ap7.length === 0, "/clearview writes no session event", String(ap7.length));
}
// ---- 9. /clearview on a view with only the system prompt ----
{
	const { agent: a8, appended: ap8 } = makeAgent({ nodes: [8] });
	const r8 = await viewCommand.handler({ agent: a8, rawInput: "", signal: undefined, commandId: "cmd-8" });
	check(r8.kind === "success" && ap8.length === 0, "/clearview on a single-node session is a no-op", r8.text);
}
// ---- 10. /clearview failure becomes an error result ----
{
	const agent9 = {
		session: {
			get surface() {
				throw new Error("no surface");
			},
		},
	};
	const r9 = viewCommand.handler({ agent: agent9, rawInput: "", signal: undefined, commandId: "cmd-9" });
	check(r9.kind === "error" && r9.text.includes("no surface"), "/clearview failure becomes an error result", r9.text);
}

// ---- 11. Incremental system/message nodes between turns (and after the last turn) survive ----
{
	const { agent: a10, appended: ap10 } = makeAgent({ nodes: [8, 15, 16, 17, 30, 31], systemNodes: [8, 16, 31] });
	const r10 = await registered.handler({ agent: a10, rawInput: "", signal: undefined, commandId: "cmd-10" });
	check(r10.kind === "success", "multi-range clear succeeds", JSON.stringify(r10));
	check(ap10.length === 2, "a system node mid-history splits clearing into two replace events", JSON.stringify(ap10.map((item) => item.opts?.surfaceOp)));
	check(JSON.stringify(ap10[0]?.opts?.surfaceOp) === JSON.stringify({ op: "replace", startSeq: 15, endSeq: 15 }), "first segment covers only the first turn", JSON.stringify(ap10[0]?.opts?.surfaceOp));
	check(JSON.stringify(ap10[1]?.opts?.surfaceOp) === JSON.stringify({ op: "replace", startSeq: 17, endSeq: 30 }), "second segment resumes after the system update and skips trailing system node", JSON.stringify(ap10[1]?.opts?.surfaceOp));
	check(JSON.stringify(ap10[1]?.opts?.sourceEventSeqs) === JSON.stringify([17, 30]), "sourceEventSeqs only lists non-system nodes", JSON.stringify(ap10[1]?.opts?.sourceEventSeqs));
	check(r10.sourceEventSeq === 902, "result points at the last replace event", String(r10.sourceEventSeq));
	check(ap10.every((item) => item.data.content[0].text === MARKER_TEXT), "every segment carries the placeholder marker");
}
// ---- 12. /clearview keeps system nodes out of the hidden count ----
{
	const { agent: a11, appended: ap11 } = makeAgent({ nodes: [8, 15, 16, 17], systemNodes: [8, 16] });
	const r11 = await viewCommand.handler({ agent: a11, rawInput: "", signal: undefined, commandId: "cmd-11" });
	check(r11.kind === "success" && r11.text.startsWith("已从视图清除 2 条记录"), "/clearview counts only non-system nodes", r11.text);
	check(ap11.length === 0, "/clearview still writes no event when system nodes are present", String(ap11.length));
}
// ---- 13. idle-looking maintenance still cancels and waits before clearing ----
{
	let releaseIdle;
	let waited = false;
	let cancelled = 0;
	const { agent: a12, appended: ap12 } = makeAgent({
		nodes: [8, 9, 14],
		status: "idle",
		onCancel() {
			cancelled += 1;
		},
		whenIdleImpl() {
			waited = true;
			return new Promise((resolve) => { releaseIdle = resolve; });
		},
	});
	const pending = registered.handler({ agent: a12, rawInput: "", signal: undefined, commandId: "cmd-12" });
	await new Promise((resolve) => setTimeout(resolve, 0));
	check(cancelled === 1 && waited === true, "clear always cancels even when status is idle", `${cancelled}/${waited}`);
	check(ap12.length === 0, "clear waits for maintenance whenIdle before appending", String(ap12.length));
	releaseIdle();
	const r12 = await pending;
	check(r12.kind === "success" && ap12.length === 1, "maintenance clear finishes after idle", r12.text);
}

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.label}${r.extra ? `  [${r.extra}]` : ""}`);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) process.exit(1);
