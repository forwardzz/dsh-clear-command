// Offline test for the client half: wraps the Chat view builder and hides rows
// anchored at or before the newest executed /clear marker.
//
//   node test/client-test.mjs
import { readFileSync } from "node:fs";

const results = [];
const check = (ok, label, extra = "") => results.push({ ok, label, extra });

let captured;
globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      captured = entry;
    },
  },
};

const domAttrs = new Map();
globalThis.document = {
  documentElement: {
    getAttribute: (key) => (domAttrs.has(key) ? domAttrs.get(key) : null),
    setAttribute: (key, value) => domAttrs.set(key, value),
    removeAttribute: (key) => domAttrs.delete(key),
  },
};
const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
const dataUrl = `data:text/javascript;base64,${Buffer.from(source, "utf8").toString("base64")}`;
await import(dataUrl);

check(captured?.id === "dsh-clear-command", "client module loads with plugin id", String(captured?.id));
const mod = captured.factory(() => ({}));
check(mod.name === "clear-command", "client export name", String(mod.name));
const declared = Array.isArray(mod.inject) ? mod.inject : [...(mod.inject?.required ?? []), ...(mod.inject?.optional ?? [])];
check(declared.includes("uiConversation") && declared.includes("sessions"), "client inject requires the chat view and sessions", JSON.stringify(mod.inject));

// ---- fake Chat builder & uiConversation ----
const replaced = [];
const applied = [];
const inner = {
  empty: { nodes: [] },
  replace(input) {
    replaced.push(input);
    return { kind: "replace", count: input.nodes.length };
  },
  apply(input) {
    applied.push(input);
    return { kind: "apply", count: input.upserts.length };
  },
};

const definition = {
  target: "chat",
  create() {
    return inner;
  },
};

const rebuilds = [];
const ui = {
  views: {
    entries: () => [definition],
    subscribe: () => () => {},
  },
  binding: (id) => ({ rebuild: () => rebuilds.push(id) }),
};

const workspaceSessionIds = ["s1"];
const disposers = [];
const pickerCalls = [];
const pickerStubs = {
  "remote.agentPresets": { list: async () => ({ ok: true, value: roster }) },
  commandUi: {
    decorate(spec) {
      pickerStubs.commandUi.spec = spec;
      return () => {};
    },
    async execute(session, line) {
      pickerCalls.push(["execute", session.sessionId, line]);
      return { kind: "success", text: "已清空 3 条历史消息" };
    },
    spec: undefined,
  },
  sessions: {
    list: {
      getSnapshot: () => ({
        ids: ["s1"],
        byId: {
          s1: { title: "MISC1", cwd: "C:/ws", retainedBy: { mainView: 1 }, projectionValues: { agentPreset: "standard" } },
        },
      }),
    },
    async create(request) {
      pickerCalls.push(["create", request]);
      workspaceSessionIds.push("new-1");
      return "new-1";
    },
    manager: {
      async rename(sessionId, title) {
        pickerCalls.push(["rename", sessionId, title]);
        return { ok: true, value: { title, seq: 11 } };
      },
    },
    async rename(sessionId, title) {
      pickerCalls.push(["rename-legacy", sessionId, title]);
      throw new TypeError("sessions.rename is not a function");
    },
  },
  "remote.session": {
    async rename(request) {
      pickerCalls.push(["rename-remote", request.sessionId, request.title]);
      return { ok: true, value: { title: request.title, seq: 9 } };
    },
  },
  workspaces: {
    list: {
      getSnapshot: () => ({
        items: [{ workspaceId: "w1", sessionIds: [...workspaceSessionIds] }],
        archivedSessionIds: [],
        pinnedSessionIds: ["s1"],
      }),
    },
    async insertSessionBefore(workspaceId, sessionId, beforeSessionId) {
      pickerCalls.push(["insertSessionBefore", workspaceId, sessionId, beforeSessionId]);
    },
    async pinSession(sessionId) {
      pickerCalls.push(["pinSession", sessionId]);
      return { ok: true, value: { pinnedSessionIds: [sessionId] } };
    },
  },
  uiWorkspace: {
    openSession(target) {
      pickerCalls.push(["openSession", target]);
    },
    async archiveSession(sessionId, options) {
      pickerCalls.push(["archiveSession", sessionId, options?.stopActivity]);
    },
  },
};

const roster = {
  presets: [
    { id: "standard", isDefault: true },
    { id: "router", name: "Router", description: "按任务路由" },
    { id: "broken", name: "Broken", broken: true },
  ],
};

const ctx = {
  get(service) {
    return pickerStubs[service];
  },
  sessions: pickerStubs.sessions,
  remote: { agentPresets: { list: async () => ({ ok: true, value: roster }) } },
  inject(deps, callback) {
    const child = { get: (service) => (service === "uiConversation" ? ui : undefined) };
    const cleanup = callback(child);
    return typeof cleanup === "function" ? cleanup : () => {};
  },
  effect(factory, _label) {
    disposers.push(factory());
  },
  sessions: { list: { getSnapshot: () => ({ ids: ["s1"], byId: { s1: { retainedBy: { mainView: 1 } } } }) } },
};

mod.apply(ctx);
check(typeof definition.create === "function" && definition.create !== inner.create, "chat definition.create is wrapped");
check(rebuilds.includes("s1"), "open sessions are rebuilt after install", JSON.stringify(rebuilds));

const builder = definition.create();
check(builder !== inner, "wrapped builder instance is returned");

const command = (key, anchorSeq, marker, turn) => ({
  key,
  kind: "command",
  anchorSeq,
  location: turn === undefined ? undefined : { turn: { turn } },
  data: { name: "clear", outcome: { kind: "success", sourceEventSeq: marker } },
});
const node = (key, kind, anchorSeq, turn) => ({
  key,
  kind,
  anchorSeq,
  visibility: "visible",
  location: turn === undefined ? undefined : { turn: { turn } },
});

// ---- full replace: marker 50 ----
builder.replace({
  nodes: [
    node("u1", "message", 10, 1),
    node("sys", "context", 2, 1),
    command("c1", 40, 50, 2),
    node("t1", "turn-process", 45, 2),
    node("u2", "message", 60, 3),
  ],
  timeline: { turns: [] },
});

const out = replaced.at(-1).nodes;
const byKey = Object.fromEntries(out.map((item) => [item.key, item]));
check(byKey.u1.visibility === "hidden", "pre-clear message is hidden");
check(byKey.sys.visibility === "hidden", "pre-clear context node is hidden");
check(byKey.t1.visibility === "hidden", "pre-clear turn-process is hidden");
check(byKey.c1.visibility !== "hidden", "the /clear command row stays visible");
check(byKey.u2.visibility === "visible", "post-clear message stays visible");
check(replaced.at(-1).timeline !== undefined, "timeline is forwarded", JSON.stringify(replaced.at(-1).timeline));
check(domAttrs.get("data-dsh-clear-visible-turn") === "2", "oldest surviving turn is published for the rail", String(domAttrs.get("data-dsh-clear-visible-turn")));

// ---- incremental apply: a new post-clear message ----
builder.apply({ upserts: [node("u3", "message", 70, 3)], timeline: { turns: [] } });
check(applied.length === 1, "incremental apply is forwarded");
check(applied[0].upserts.length === 1, "only the upsert is forwarded");
check(applied[0].upserts[0].visibility === "visible", "post-clear upsert stays visible");

// ---- incremental apply with a second /clear marker (70) ----
builder.apply({ upserts: [command("c2", 75, 90, 4)], timeline: { turns: [] } });
check(replaced.length === 2, "marker change triggers a full builder replace");
const second = Object.fromEntries(replaced.at(-1).nodes.map((item) => [item.key, item]));
check(second.u2.visibility === "hidden", "rows before the new marker are hidden");
check(second.c2.visibility !== "hidden", "the newest /clear row stays visible");
check(second.u3.visibility === "hidden", "rows between the two markers are hidden by the newest one", second.u3.key);
check(domAttrs.get("data-dsh-clear-visible-turn") === "4", "published cut follows the newest marker", String(domAttrs.get("data-dsh-clear-visible-turn")));

// ---- no marker: nothing is hidden ----
const fresh = definition.create();
fresh.replace({ nodes: [node("a", "message", 1), node("b", "message", 2)], timeline: {} });
check(replaced.at(-1).nodes.every((item) => item.visibility === "visible"), "no /clear marker leaves every row visible");
check(domAttrs.has("data-dsh-clear-visible-turn") === false, "no marker clears the published rail cut");

// ---- /clearview: view-only cut uses the command's own seq ----
const viewBuilder = definition.create();
const viewCmd = (key, seq) => ({
  key,
  kind: "command",
  seq,
  anchorSeq: seq,
  location: { turn: { turn: 5 } },
  data: {
    name: "clearview",
    outcome: { kind: "success", text: "已从视图清除 3 条记录，上下文与记忆保持不变。" },
  },
});
viewBuilder.replace({
  nodes: [node("u1", "message", 10, 1), command("c1", 40, 50, 2), node("u2", "message", 60, 3)],
  timeline: {},
});
viewBuilder.apply({ upserts: [viewCmd("v1", 100)], timeline: {} });
const afterView = Object.fromEntries(replaced.at(-1).nodes.map((item) => [item.key, item]));
check(afterView.u1.visibility === "hidden", "/clearview hides rows before its own seq");
check(afterView.u2.visibility === "hidden", "/clearview hides rows before its own seq (later row)", afterView.u2.visibility);
check(afterView.c1.visibility === "hidden", "a later /clearview hides an earlier /clear row");
check(afterView.v1.visibility !== "hidden", "the /clearview row itself stays visible");
check(domAttrs.get("data-dsh-clear-visible-turn") === "5", "/clearview publishes the surviving turn", String(domAttrs.get("data-dsh-clear-visible-turn")));
viewBuilder.apply({ upserts: [viewCmd("v2", 120)], timeline: {} });
const afterSecond = Object.fromEntries(replaced.at(-1).nodes.map((item) => [item.key, item]));
check(afterSecond.v1.visibility === "hidden", "an earlier /clearview row is hidden by the newest");
check(afterSecond.v2.visibility !== "hidden", "the newest /clearview row stays visible");

// ---- turn-rail hider helpers ----
const helpers = mod.__test;
check(helpers?.parseTurnLabel("跳转到第 3 轮") === 3, "rail label parses the turn number");
check(helpers?.parseTurnLabel("Turn 12") === 12, "rail label parses an english label");
check(helpers?.parseTurnLabel("没有数字") === undefined, "rail label without a number yields undefined");

// ---- rail cut moves forward when the first turn after a clear appears ----
const railBuilder = definition.create();
railBuilder.replace({ nodes: [node("u1", "message", 10, 1), command("c1", 40, 50)], timeline: {} });
check(domAttrs.get("data-dsh-clear-visible-turn") === "none", "only the command row survives a clear", String(domAttrs.get("data-dsh-clear-visible-turn")));
railBuilder.apply({ upserts: [node("u2", "message", 60, 9)], timeline: {} });
check(domAttrs.get("data-dsh-clear-visible-turn") === "9", "the first turn after a clear is published", String(domAttrs.get("data-dsh-clear-visible-turn")));

// ---- preset picker: decoration, roster mapping, and the switch chain ----
const spec = pickerStubs.commandUi.spec;
check(spec?.name === "clear", "picker decorates the host /clear command", String(spec?.name));
check(spec?.ui?.kind === "popupSelect", "picker uses a popupSelect", String(spec?.ui?.kind));
check(spec?.available?.({ sessionId: "s1" }) === true, "picker is available on a real session");
check(spec?.available?.({}) === false, "picker is not available without a session");

const pickerOptions = await spec.ui.options({ sessionId: "s1" });
check(pickerOptions.length === 3, "roster maps to keep + two usable presets", JSON.stringify(pickerOptions.map((option) => option.id)));
check(pickerOptions[0]?.id === "__inplace__", "first row clears in place");
check(pickerOptions[1]?.label === "standard" && pickerOptions[1]?.detail === "默认预设", "default preset falls back to its id", JSON.stringify(pickerOptions[1]));
check(pickerOptions[2]?.label === "Router" && pickerOptions[2]?.detail === "按任务路由", "named preset keeps name and description", JSON.stringify(pickerOptions[2]));
check(mod.__test.isTurnLabel("跳转到第 3 轮"), "zh rail labels are recognised");
check(mod.__test.isTurnLabel("Jump to turn 12"), "en rail labels are recognised");
check(!mod.__test.isTurnLabel("第 1 步"), "an unrelated labelled button is left alone");
check(mod.__test.titleOf({ title: "MISC1" }) === "MISC1", "list-row title is used as-is");
check(mod.__test.titleOf({ projectionValues: { title: "从投影读到的标题" } }) === "从投影读到的标题", "title projection is the fallback");
check(mod.__test.titleOf({ displayTitle: "New session" }) === undefined, "derived displayTitle is never copied");
check(!mod.__test.isTurnLabel("settings"), "buttons without turn wording are left alone");
check(mod.__test.presetOptionsFromRoster(undefined).length === 1, "no roster leaves only the in-place row");
check(mod.__test.presetOptionsFromRoster(undefined, "boom")[0]?.detail === "预设列表读取失败：boom", "a roster failure is surfaced on the in-place row");

const rosterList = pickerStubs["remote.agentPresets"].list;
pickerStubs["remote.agentPresets"].list = async () => ({ ok: false, error: { code: "gateway/invocation-unavailable" } });
const unavailable = await spec.ui.options({ sessionId: "s1" });
check(unavailable.length === 1, "an unavailable gateway falls back to the in-place row");
pickerStubs["remote.agentPresets"].list = async () => ({ ok: false, error: { code: "denied", message: "nope" } });
const refused = await spec.ui.options({ sessionId: "s1" });
check(refused.length === 1 && refused[0]?.detail.includes("nope"), "a refusal is shown on the in-place row", JSON.stringify(refused[0]));
pickerStubs["remote.agentPresets"].list = rosterList;
ctx.remote.agentPresets.list = rosterList;

await spec.ui.onSelect(pickerOptions[2], { sessionId: "s1" });
check(pickerCalls[0]?.[0] === "execute" && pickerCalls[0]?.[2] === "/clear", "picking a preset clears the old session first", JSON.stringify(pickerCalls[0]));
const createCall = pickerCalls.find((call) => call[0] === "create");
check(createCall?.[1]?.workspaceId === "w1" && createCall?.[1]?.agentPreset === "router", "new session is created in the same workspace with the chosen preset", JSON.stringify(createCall?.[1]));
check(pickerCalls.some((call) => call[0] === "rename" && call[1] === "new-1" && call[2] === "MISC1"), "the old title is reused");
check(pickerCalls.some((call) => call[0] === "insertSessionBefore" && call[1] === "w1" && call[2] === "new-1" && call[3] === "s1"), "the new session takes the old sidebar slot");
check(pickerCalls.some((call) => call[0] === "pinSession" && call[1] === "new-1"), "the pinned state carries over to the new session");
check(!pickerCalls.some((call) => call[0] === "rename-legacy"), "title rename never falls back to the list facade");
check(!pickerCalls.some((call) => call[0] === "rename-remote"), "the client SessionManager owns the rename (no extra RPC path)");
check(pickerCalls.some((call) => call[0] === "openSession" && call[1] === "new-1"), "the new session opens");
check(pickerCalls.some((call) => call[0] === "archiveSession" && call[1] === "s1" && call[2] === false), "the old session is archived");

pickerCalls.length = 0;
await spec.ui.onSelect({ id: "__inplace__" }, { sessionId: "s1" });
check(pickerCalls.length === 1 && pickerCalls[0]?.[0] === "execute", "the in-place row only clears", JSON.stringify(pickerCalls));

// ---- dispose restores the definition ----
disposers.forEach((dispose) => dispose?.());

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.label}${r.extra ? `  [${r.extra}]` : ""}`);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) process.exit(1);
