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
const LoadedReact = {
  Fragment: Symbol("Fragment"),
  createElement(type, props, ...children) { return { type, props: { ...(props ?? {}), children } }; },
  useLayoutEffect() {},
  useEffect() {},
};
const mod = captured.factory((name) => (name === "react" ? LoadedReact : {}));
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
const slotRegistrations = [];
let chatPerformanceUsage = "compact";
const chatSettingsStub = {
  getSnapshot: () => ({ value: { performanceUsage: chatPerformanceUsage } }),
  subscribe: (listener) => {
    chatSettingsStub.listeners.add(listener);
    return () => chatSettingsStub.listeners.delete(listener);
  },
  listeners: new Set(),
};
let pickerClearResponse = { ok: true, value: { result: { kind: "success", sourceEventSeq: 901, text: "已清空 3 条历史消息" } } };
const pickerStubs = {
  slots: {
    inject(name, callback) {
      if (name === "conversation.composer.dock") slotRegistrations.push(callback());
      return () => {};
    },
    register(options, component) { return { options, component }; },
  },
  configForms: {
    get(namespace) { return namespace === "ui-chat" ? chatSettingsStub : undefined; },
  },
  "remote.agentPresets": { list: async () => ({ ok: true, value: roster }) },
  "remote.commands": {
    async execute(sessionId, line, attachments) {
      pickerCalls.push(["execute", sessionId, line, attachments]);
      if (typeof pickerClearResponse === "function") return pickerClearResponse(sessionId, line, attachments);
      if (pickerClearResponse instanceof Error) throw pickerClearResponse;
      return pickerClearResponse;
    },
  },
  commandUi: {
    decorate(spec) {
      pickerStubs.commandUi.spec = spec;
      return () => {};
    },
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
{
  const registration = slotRegistrations.find((entry) => entry?.options?.id === "clear-fresh-stats");
  check(registration !== undefined, "fresh stats registers in the composer dock");
  const hooks = registration?.options?.inject?.()?.hooks;
  const observable = hooks?.performanceUsage;
  check(typeof observable?.getSnapshot === "function" && observable.getSnapshot() === "compact", "fresh stats slot receives the host compact preference");
  let notifications = 0;
  const off = observable?.subscribe(() => { notifications += 1; });
  chatPerformanceUsage = "detailed";
  for (const listener of chatSettingsStub.listeners) listener();
  check(observable?.getSnapshot() === "detailed" && notifications === 1 && chatSettingsStub.listeners.size === 1, "changing the host preference updates the injected hook source");
  off?.();
  check(chatSettingsStub.listeners.size === 0, "the injected hook source stops forwarding after unsubscribe");
}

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
check(Object.keys(domAttrs).length === 0 && domAttrs.size === 0, "the background view builder never writes DOM attributes");

// ---- incremental apply: a new post-clear message ----
builder.apply({ upserts: [node("u3", "message", 70, 3)], timeline: { turns: [] } });
check(applied.length === 1, "incremental apply is forwarded");
check(applied[0].upserts.length === 1, "only the upsert is forwarded");
check(applied[0].upserts[0].visibility === "visible", "post-clear upsert stays visible");

const runningStep = {
  key: "a1",
  kind: "assistant-step",
  anchorSeq: 62,
  visibility: "visible",
  data: { status: "running", finalNode: { turn: 3, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0 } } },
};
builder.apply({ upserts: [runningStep], timeline: { turns: [] } });
check(applied.at(-1).upserts[0].key === "a1", "a running post-clear step is forwarded");
const settledStep = {
  key: "a1",
  kind: "assistant-step",
  anchorSeq: 62,
  visibility: "visible",
  data: {
    status: "done",
    finalNode: {
      turn: 3,
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 90, cacheWriteTokens: 0 },
      timing: { firstTokenTime: 1000, completedTime: 1500 },
    },
  },
};
builder.apply({ upserts: [settledStep], timeline: { turns: [] } });
check(applied.at(-1).upserts[0].data.status === "done", "a settled post-clear step is forwarded");

// ---- incremental apply with a second /clear marker (70) ----
builder.apply({ upserts: [command("c2", 75, 90, 4)], timeline: { turns: [] } });
check(replaced.length === 2, "marker change triggers a full builder replace");
const second = Object.fromEntries(replaced.at(-1).nodes.map((item) => [item.key, item]));
check(second.u2.visibility === "hidden", "rows before the new marker are hidden");
check(second.c2.visibility !== "hidden", "the newest /clear row stays visible");
check(second.u3.visibility === "hidden", "rows between the two markers are hidden by the newest one", second.u3.key);

// ---- no marker: nothing is hidden ----
const fresh = definition.create();
fresh.replace({ nodes: [node("a", "message", 1), node("b", "message", 2)], timeline: {} });
check(replaced.at(-1).nodes.every((item) => item.visibility === "visible"), "no /clear marker leaves every row visible");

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
viewBuilder.apply({ upserts: [viewCmd("v2", 120)], timeline: {} });
const afterSecond = Object.fromEntries(replaced.at(-1).nodes.map((item) => [item.key, item]));
check(afterSecond.v1.visibility === "hidden", "an earlier /clearview row is hidden by the newest");
check(afterSecond.v2.visibility !== "hidden", "the newest /clearview row stays visible");

// ---- fresh footer statistics: only settled steps anchored after the newest /clear ----
const helpers = mod.__test;
const statsNodes = [
  { key: "c1", kind: "command", data: { name: "clear", outcome: { kind: "success", sourceEventSeq: 50 } } },
  { key: "a0", kind: "assistant-step", anchorSeq: 20, visibility: "visible", data: { status: "done", finalNode: { turn: 1, usage: { inputTokens: 1000, outputTokens: 500 }, timing: { firstTokenTime: 0, completedTime: 1000 } } } },
  { key: "aHidden", kind: "assistant-step", anchorSeq: 70, visibility: "hidden", data: { status: "done", finalNode: { turn: 3, usage: { inputTokens: 7, outputTokens: 7 }, timing: { firstTokenTime: 0, completedTime: 1 } } } },
  { key: "aRun", kind: "assistant-step", anchorSeq: 65, visibility: "visible", data: { status: "running", finalNode: { turn: 3, usage: { inputTokens: 9, outputTokens: 9 } } } },
  { key: "a2", kind: "assistant-step", anchorSeq: 80, visibility: "visible", data: { status: "done", finalNode: { turn: 4, usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 900 }, timing: { firstTokenTime: 1000, completedTime: 1500 } } } },
  { key: "a3", kind: "assistant-step", anchorSeq: 90, visibility: "visible", data: { status: "done", finalNode: { turn: 4, usage: { inputTokens: 200, outputTokens: 20, cacheReadTokens: 80 }, timing: { firstTokenTime: 2000, completedTime: 3000 } } } },
  { key: "u4", kind: "message", anchorSeq: 95, visibility: "visible", data: {} },
];
const statsInfo = helpers?.computeFreshStats(statsNodes);
check(statsInfo?.active === true && statsInfo.clearMarker === 50, "fresh stats anchor at the latest /clear marker", JSON.stringify(statsInfo));
check(statsInfo?.activity?.turns === 2 && statsInfo?.activity?.steps === 3, "turns are distinct and post-clear settled steps count even when host-hidden", JSON.stringify(statsInfo?.activity));
check(statsInfo?.activity?.speed === "51", "speed is total output tokens over summed decode windows", String(statsInfo?.activity?.speed));
check(statsInfo?.usage?.uncachedInputTokens === 307 && statsInfo?.usage?.outputTokens === 77 && statsInfo?.usage?.cacheReadTokens === 980, "usage accumulates only post-clear settled steps", JSON.stringify(statsInfo?.usage));
const statsReadings = helpers?.freshFooterReadings(statsInfo);
check(statsReadings?.[0]?.text === "2 轮 3 步 · 51 tok/s", "activity pill mirrors the host wording", JSON.stringify(statsReadings));
check(statsReadings?.[1]?.text === "1.4K tok · 缓存命中 76%", "usage pill mirrors host token formatting and cache share", JSON.stringify(statsReadings));
const viewOnlyInfo = helpers?.computeFreshStats([
  { key: "c1", kind: "command", data: { name: "clear", outcome: { kind: "success", sourceEventSeq: 50 } } },
  { key: "v1", kind: "command", data: { name: "clearview", outcome: { kind: "success" } } },
]);
check(viewOnlyInfo?.active === true && viewOnlyInfo?.clearMarker === 50, "a later /clearview does not move the footer marker", JSON.stringify(viewOnlyInfo));
check(helpers?.freshFooterReadings({ active: false }) === null, "sessions without /clear have no fresh footer");
check(helpers?.formatTokens(999) === "999" && helpers?.formatTokens(1500) === "1.5K" && helpers?.formatTokens(57_900_000) === "57.9M", "token formatter matches host thresholds");
check(helpers?.formatTokensPerSecond(9.94) === "9.9" && helpers?.formatTokensPerSecond(137.4) === "137", "speed formatter matches host thresholds");
check(helpers?.formatCacheHitPercent(0, 100) === "0" && helpers?.formatCacheHitPercent(100, 100) === "100", "cache percentage handles both ends");
const partial = helpers?.formatCacheHitPercent(9999, 10000);
check(partial !== "100" && partial?.startsWith("99.9"), "cache percentage never rounds a partial hit up to 100", String(partial));

// ---- session-scoped fresh overlay: whole-log projections minus the /clear baseline ----
const baselineStats = { turns: 2, steps: 4, decodeMs: 800, decodeTokens: 80, llmMs: 0, toolMs: 0 };
const baselineUsage = { uncachedInputTokens: 500, outputTokens: 200, cacheReadTokens: 1000, cacheWriteTokens: 100 };
const afterStats = { turns: 3, steps: 6, decodeMs: 1800, decodeTokens: 180, llmMs: 0, toolMs: 0 };
const afterUsage = { uncachedInputTokens: 600, outputTokens: 250, cacheReadTokens: 1900, cacheWriteTokens: 100 };
const clearNode = { key: "c1", kind: "command", anchorSeq: 40, location: { turn: { turn: 2 } }, data: { name: "clear", outcome: { kind: "success", sourceEventSeq: 50 } } };
const postNode = { key: "u2", kind: "message", anchorSeq: 60, visibility: "visible", location: { turn: { turn: 3 } } };

helpers.clearMemoryRecords();
const beforeClear = helpers.computeSessionOverlay("s-active", [clearNode, postNode], baselineStats, baselineUsage);
check(beforeClear.footer === true && beforeClear.fresh === false, "a /clear marker activates the footer but no fresh step yet", JSON.stringify(beforeClear));
check(Array.isArray(beforeClear.readings) && beforeClear.readings.length === 0, "baseline step hides the whole-log footer until a post-clear step settles", JSON.stringify(beforeClear.readings));
check(beforeClear.record?.marker === 50 && beforeClear.record?.baseline?.steps === 4, "the /clear baseline is recorded per session", JSON.stringify(beforeClear.record));
check(beforeClear.rail === 2, "the surviving /clear command row sets the oldest visible turn", String(beforeClear.rail));

const afterClear = helpers.computeSessionOverlay("s-active", [clearNode, postNode], afterStats, afterUsage);
check(afterClear.fresh === true, "post-clear delta makes the fresh footer active");
check(afterClear.record?.marker === 50 && afterClear.record?.baseline?.steps === 4, "an existing record is not re-baselined by later steps", JSON.stringify(afterClear.record));
check(afterClear.rail === 2, "rail cut remains stable while the command row survives", String(afterClear.rail));
check(afterClear.readings?.[0]?.text === "1 轮 2 步 · 100 tok/s", "fresh activity is the projection delta, not the whole-log count", JSON.stringify(afterClear.readings));
check(afterClear.readings?.[1]?.text === "1.1K tok · 缓存命中 90%", "fresh usage is the projection delta and cache share", JSON.stringify(afterClear.readings));
const compactEn = helpers.freshFooterReadings(afterClear.info, { compact: true, language: "en-US" });
check(compactEn?.length === 2 && compactEn[0]?.text === "100 tok/s" && compactEn[1]?.text === "cache hit 90%", "compact english footer keeps speed and cache hit", JSON.stringify(compactEn));

// ---- reload / paged-out history: durable record plus whole-log projections ----
const storage = new Map();
globalThis.localStorage = {
  getItem: (key) => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => { storage.set(key, String(value)); },
  removeItem: (key) => { storage.delete(key); },
};
helpers.clearMemoryRecords();
helpers.computeSessionOverlay("s-reload", [clearNode, postNode], baselineStats, baselineUsage);
check(storage.has("dsh-clear-command:v1:s-reload"), "record persists to localStorage for full reloads");
helpers.clearMemoryRecords();
const reloaded = helpers.computeSessionOverlay("s-reload", [postNode], afterStats, afterUsage);
check(reloaded.footer === true && reloaded.fresh === true, "paged-out /clear marker still restores from the durable record");
check(reloaded.readings?.[0]?.text === "1 轮 2 步 · 100 tok/s" && reloaded.readings?.[1]?.text === "1.1K tok · 缓存命中 90%", "reloaded footer uses the saved baseline, not paged-window stats", JSON.stringify(reloaded.readings));
check(reloaded.rail === 3, "reloaded rail cut derives from the oldest visible node after the clear", String(reloaded.rail));
const otherSession = helpers.computeSessionOverlay("s-other", [postNode], afterStats, afterUsage);
check(otherSession.footer === false && otherSession.fresh === false && otherSession.readings === null && otherSession.rail === undefined, "a record from one session never leaks into another", JSON.stringify(otherSession));
delete globalThis.localStorage;

// ---- a later /clearview moves only the view cut, never the footer baseline ----
helpers.clearMemoryRecords();
helpers.computeSessionOverlay("s-view", [clearNode, postNode], baselineStats, baselineUsage);
const viewNode = { key: "v1", kind: "command", seq: 100, anchorSeq: 100, location: { turn: { turn: 5 } }, data: { name: "clearview", outcome: { kind: "success" } } };
const afterViewOnly = helpers.computeSessionOverlay("s-view", [clearNode, postNode, viewNode], afterStats, afterUsage);
check(afterViewOnly.rail === 5, "/clearview publishes the newest surviving command turn", String(afterViewOnly.rail));
check(afterViewOnly.record?.marker === 50 && afterViewOnly.fresh === true, "/clearview does not reset the /clear baseline", JSON.stringify(afterViewOnly.record));

// ---- owner-scoped DOM handoff: an old session cleanup cannot clear the new session ----
helpers.publishOverlay("s1", { rail: 2, footer: true, fresh: false });
check(domAttrs.get("data-dsh-clear-owner") === "s1" && domAttrs.get("data-dsh-clear-visible-turn") === "2" && domAttrs.get("data-dsh-clear-footer") === "1" && domAttrs.get("data-dsh-clear-fresh") === "0", "publishOverlay writes the active session owner and footer state", JSON.stringify([...domAttrs]));
helpers.publishOverlay("s2", { rail: undefined, footer: false, fresh: false });
check(domAttrs.get("data-dsh-clear-owner") === "s2" && !domAttrs.has("data-dsh-clear-visible-turn") && !domAttrs.has("data-dsh-clear-footer") && !domAttrs.has("data-dsh-clear-fresh"), "a session without /clear clears the old cut and footer on switch", JSON.stringify([...domAttrs]));
helpers.releaseOverlay("s1");
check(domAttrs.get("data-dsh-clear-owner") === "s2", "releasing a stale session leaves the active owner untouched");
helpers.publishOverlay("s1", { rail: 3, footer: true, fresh: true });
helpers.releaseOverlay("s1");
check(!domAttrs.has("data-dsh-clear-owner") && !domAttrs.has("data-dsh-clear-visible-turn") && !domAttrs.has("data-dsh-clear-footer") && !domAttrs.has("data-dsh-clear-fresh"), "releasing the owner removes every published attribute");

// ---- dock slot component: hidden session anchor, hook wiring, and cleanup ----
{
  helpers.clearMemoryRecords();
  const effects = [];
  const FakeReact = {
    Fragment: Symbol("Fragment"),
    createElement(type, props, ...children) {
      return {
        type,
        props: {
          ...(props ?? {}),
          children: children.length === 0 ? props?.children : children.length === 1 ? children[0] : children,
        },
      };
    },
    useLayoutEffect(fn, deps) { effects.push({ fn, deps }); },
  };
  const collectText = (node, out = []) => {
    if (typeof node === "string") out.push(node);
    else if (Array.isArray(node)) for (const child of node) collectText(child, out);
    else if (node && typeof node === "object") collectText(node.props?.children, out);
    return out;
  };
  const FreshStats = helpers.createFreshStatsComponent(FakeReact);
  const makeProps = (stats, usage) => ({
    sessionId: "s-comp",
    language: "zh",
    useChat: (selector) => selector({ nodes: new Map([[clearNode.key, clearNode], [postNode.key, postNode]]) }),
    useProjection: (name) => (name === "sessionStats" ? stats : name === "tokenUsage" ? usage : undefined),
    usePerformanceUsage: (selector) => selector(undefined),
  });
  const firstTree = FreshStats(makeProps(baselineStats, baselineUsage));
  check(firstTree?.type === "span" && firstTree.props?.["data-dsh-clear-session"] === "s-comp" && firstTree.props?.style?.display === "none", "every cleared composer carries a hidden anchor naming its own session", JSON.stringify(firstTree?.props));
  check(collectText(firstTree).length === 0, "baseline renders only the hidden anchor, no stats");
  const firstCleanup = effects.at(-1).fn();
  check(domAttrs.get("data-dsh-clear-owner") === "s-comp" && domAttrs.get("data-dsh-clear-visible-turn") === "2" && domAttrs.get("data-dsh-clear-footer") === "1" && domAttrs.get("data-dsh-clear-fresh") === "0", "layout effect publishes the component session state", JSON.stringify([...domAttrs]));
  firstCleanup();
  check(!domAttrs.has("data-dsh-clear-owner") && !domAttrs.has("data-dsh-clear-footer"), "layout cleanup releases only its own session state");
  const secondTree = FreshStats(makeProps(afterStats, afterUsage));
  const rendered = collectText(secondTree);
  check(rendered.includes("1 轮 2 步 · 100 tok/s") && rendered.includes("1.1K tok · 缓存命中 90%"), "slot renders the plugin's delta-based pills", JSON.stringify(rendered));
  const secondCleanup = effects.at(-1).fn();
  check(domAttrs.get("data-dsh-clear-fresh") === "1", "post-clear layout effect flips the fresh flag");
  secondCleanup();
  const emptyTree = FreshStats({
    sessionId: undefined,
    language: "zh",
    useChat: (selector) => selector({ nodes: new Map() }),
    useProjection: () => undefined,
    usePerformanceUsage: (selector) => selector(undefined),
  });
  check(emptyTree === null, "a session without history or clear markers renders nothing");
}

// ---- host performance/usage preference is bridged into the dock slot ----
{
  let preference = "compact";
  let listener;
  let unsubscribed = false;
  const form = {
    getSnapshot: () => ({ value: { performanceUsage: preference } }),
    subscribe: (fn) => {
      listener = fn;
      return () => { unsubscribed = true; };
    },
  };
  const observable = helpers.performanceUsageObservable(form);
  check(observable.getSnapshot() === "compact", "host compact preference reaches the fresh stats slot");
  let notifications = 0;
  const off = observable.subscribe(() => { notifications += 1; });
  preference = "detailed";
  listener();
  check(observable.getSnapshot() === "detailed" && notifications === 1, "preference changes notify the slot");
  off();
  check(unsubscribed === true, "slot unsubscribes from the host preference form");
  const fallback = helpers.performanceUsageObservable(undefined);
  check(fallback.getSnapshot() === "detailed", "missing host settings fall back to detailed stats");
  const stop = fallback.subscribe(() => {});
  stop();
}

// ---- turn-rail hider helpers ----
check(helpers?.parseTurnLabel("跳转到第 3 轮") === 3, "rail label parses the turn number");
check(helpers?.parseTurnLabel("Turn 12") === 12, "rail label parses an english label");
check(helpers?.parseTurnLabel("没有数字") === undefined, "rail label without a number yields undefined");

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
pickerClearResponse = { ok: true, value: { result: { kind: "error", text: "清空失败：boom" } } };
await spec.ui.onSelect(pickerOptions[2], { sessionId: "s1" });
check(pickerCalls.length === 1 && pickerCalls[0]?.[0] === "execute" && pickerCalls[0]?.[2] === "/clear" && Array.isArray(pickerCalls[0]?.[3]), "a handler error result aborts before any create/open/archive", JSON.stringify(pickerCalls));

pickerCalls.length = 0;
pickerClearResponse = new Error("rpc down");
await spec.ui.onSelect(pickerOptions[2], { sessionId: "s1" });
check(pickerCalls.length === 1 && pickerCalls[0]?.[0] === "execute", "an execute rejection aborts before any create/open/archive", JSON.stringify(pickerCalls));

pickerCalls.length = 0;
pickerClearResponse = { ok: false, error: { message: "denied" } };
await spec.ui.onSelect(pickerOptions[2], { sessionId: "s1" });
check(pickerCalls.length === 1 && pickerCalls[0]?.[0] === "execute", "an RPC refusal aborts before any create/open/archive", JSON.stringify(pickerCalls));

pickerClearResponse = { ok: true, value: { result: { kind: "success", sourceEventSeq: 901, text: "已清空 3 条历史消息" } } };
pickerCalls.length = 0;
await spec.ui.onSelect({ id: "__inplace__" }, { sessionId: "s1" });
check(pickerCalls.length === 1 && pickerCalls[0]?.[0] === "execute", "the in-place row only clears", JSON.stringify(pickerCalls));

// ---- DSH 0.4.0+ canonical `remote:<namespace>` service keys ----
{
  const savedResponses = pickerClearResponse;
  const savedStubs = {
    "remote.agentPresets": pickerStubs["remote.agentPresets"],
    "remote.commands": pickerStubs["remote.commands"],
    "remote.session": pickerStubs["remote.session"],
  };
  const canonicalCommands = {
    async execute(sessionId, line, attachments) {
      pickerCalls.push(["execute-canonical", sessionId, line, attachments]);
      return { ok: true, value: { result: { kind: "success", sourceEventSeq: 902, text: "已清空" } } };
    },
  };
  const canonicalSession = { rename: async (request) => ({ ok: true, value: { title: request.title, seq: 1 } }) };
  const dottedSession = { rename: async (request) => ({ ok: true, value: { title: request.title, seq: 2 } }) };
  const fakeCtx = (services) => ({ get: (key) => services[key] });
  try {
    const { tryRemoteService } = mod.__test;
    check(typeof tryRemoteService === "function", "tryRemoteService helper is exposed for tests");
    check(tryRemoteService(fakeCtx({ "remote:session": canonicalSession }), "session") === canonicalSession,
      "tryRemoteService resolves the canonical remote:<ns> key when remote.<ns> is absent");
    check(tryRemoteService(fakeCtx({ "remote.session": dottedSession }), "session") === dottedSession,
      "tryRemoteService falls back to the dotted remote.<ns> key");
    check(tryRemoteService(fakeCtx({ "remote:session": canonicalSession, "remote.session": dottedSession }), "session") === canonicalSession,
      "tryRemoteService prefers the canonical remote:<ns> key over the dotted one");

    // End-to-end: dotted namespace keys absent, colon keys present.
    delete pickerStubs["remote.agentPresets"];
    delete pickerStubs["remote.commands"];
    delete pickerStubs["remote.session"];
    pickerStubs["remote:agentPresets"] = { list: async () => ({ ok: true, value: roster }) };
    pickerStubs["remote:commands"] = canonicalCommands;
    pickerStubs["remote:session"] = canonicalSession;

    const colonOptions = await spec.ui.options({ sessionId: "s1" });
    check(colonOptions.length === 3 && colonOptions[2]?.label === "Router",
      "the preset roster is read through remote:agentPresets when the dotted key is absent",
      JSON.stringify(colonOptions.map((option) => option.id)));

    pickerCalls.length = 0;
    await spec.ui.onSelect({ id: "__inplace__" }, { sessionId: "s1" });
    check(pickerCalls.length === 1 && pickerCalls[0]?.[0] === "execute-canonical" && pickerCalls[0]?.[2] === "/clear",
      "the clear command is executed through remote:commands when the dotted key is absent",
      JSON.stringify(pickerCalls));
  } finally {
    delete pickerStubs["remote:agentPresets"];
    delete pickerStubs["remote:commands"];
    delete pickerStubs["remote:session"];
    for (const [key, value] of Object.entries(savedStubs)) pickerStubs[key] = value;
    pickerClearResponse = savedResponses;
    pickerCalls.length = 0;
  }
}

// ---- rail/footer DOM hider is scoped to the active session dock and rail ----
{
  class FakeEl {
    constructor(tag, attrs = {}) {
      this.tagName = tag.toUpperCase();
      this.attrs = new Map(Object.entries(attrs));
      this.style = { display: "inline" };
      this.children = [];
      this.parentElement = null;
    }
    append(...nodes) {
      for (const node of nodes) {
        node.parentElement = this;
        this.children.push(node);
      }
      return this;
    }
    get isConnected() {
      let node = this;
      while (node.parentElement) node = node.parentElement;
      return node === globalThis.document.body;
    }
    getAttribute(key) { return this.attrs.has(key) ? this.attrs.get(key) : null; }
    hasAttribute(key) { return this.attrs.has(key); }
    setAttribute(key, value) { this.attrs.set(key, String(value)); }
    removeAttribute(key) { this.attrs.delete(key); }
    matches(selector) {
      if (selector === "button[data-index][aria-label]") {
        return this.tagName === "BUTTON" && this.hasAttribute("data-index") && this.hasAttribute("aria-label");
      }
      if (selector === 'button[aria-haspopup="dialog"]') {
        return this.tagName === "BUTTON" && this.getAttribute("aria-haspopup") === "dialog";
      }
      if (selector === "svg circle") {
        return this.tagName === "CIRCLE" && this.parentElement?.tagName === "SVG";
      }
      const attr = /^\[([^\]]+)\]$/.exec(selector)?.[1];
      return attr !== undefined && this.hasAttribute(attr);
    }
    querySelectorAll(selector) {
      const found = [];
      const visit = (node) => {
        for (const child of node.children) {
          if (child.matches(selector)) found.push(child);
          visit(child);
        }
      };
      visit(this);
      return found;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    closest(selector) {
      let node = this;
      while (node) {
        if (node.matches(selector)) return node;
        node = node.parentElement;
      }
      return null;
    }
  }
  const el = (tag, attrs) => new FakeEl(tag, attrs);
  const meter = () => el("span").append(el("button", { "aria-haspopup": "dialog" }).append(el("svg").append(el("circle"))));
  const railButton = (turn) => el("button", { "data-index": String(turn), "aria-label": `跳转到第 ${turn} 轮` });
  const body = el("body");
  globalThis.document.body = body;
  const paneA = el("div");
  const railA = el("div");
  const railAButtons = [railButton(1), railButton(2), railButton(3)];
  railA.append(...railAButtons);
  const dockA = el("div", { "data-composer-dock": "" });
  const anchorA = el("span", { "data-dsh-clear-session": "sA" });
  const hostPillsA = [el("span", { "data-composer-stat": "activity" }), el("span", { "data-composer-stat": "usage" })];
  const freshPillA = el("span", { "data-dsh-clear-stat": "activity" });
  const meterA = meter();
  dockA.append(anchorA, ...hostPillsA, freshPillA, meterA);
  paneA.append(railA, dockA);

  const paneB = el("div");
  const railB = el("div");
  const railBButtons = [railButton(1), railButton(2), railButton(3), railButton(4)];
  railB.append(...railBButtons);
  const dockB = el("div", { "data-composer-dock": "" });
  const anchorB = el("span", { "data-dsh-clear-session": "sB" });
  const hostPillB = el("span", { "data-composer-stat": "usage" });
  const meterB = meter();
  dockB.append(anchorB, hostPillB, meterB);
  paneB.append(railB, dockB);
  body.append(paneA, paneB);

  let observerCallback;
  let disconnected = false;
  const originalObserver = globalThis.MutationObserver;
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;
  globalThis.MutationObserver = class {
    constructor(callback) { observerCallback = callback; }
    observe() {}
    disconnect() { disconnected = true; }
  };
  const queue = [];
  globalThis.requestAnimationFrame = (callback) => { queue.push(callback); return queue.length; };
  globalThis.cancelAnimationFrame = () => {};
  const tick = () => {
    observerCallback?.();
    while (queue.length > 0) queue.shift()();
  };
  const hidden = (node) => node.style.display === "none";

  helpers.publishOverlay("sA", { rail: 2, footer: true, fresh: false });
  const stopHider = helpers.installTurnRailHider();
  check(hidden(railAButtons[0]) && !hidden(railAButtons[1]) && !hidden(railAButtons[2]), "active rail hides only marks older than the cut", JSON.stringify(railAButtons.map(hidden)));
  check(railBButtons.every((button) => !hidden(button)), "inactive session rail is untouched while A is active");
  check(hostPillsA.every(hidden) && !hidden(freshPillA) && hidden(meterA), "active dock hides host footer and old context meter but keeps the plugin pill");
  check(!hidden(hostPillB) && !hidden(meterB), "inactive session footer and meter are untouched while A is active");

  helpers.publishOverlay("sB", { rail: 3, footer: true, fresh: true });
  tick();
  check(railAButtons.every((button) => !hidden(button)), "switching to B restores every mark in A's rail");
  check(hidden(railBButtons[0]) && hidden(railBButtons[1]) && !hidden(railBButtons[2]) && !hidden(railBButtons[3]), "B's rail uses B's cut", JSON.stringify(railBButtons.map(hidden)));
  check(hidden(hostPillB) && !hidden(meterB), "B hides its own host footer; fresh B reveals its own context meter");
  check(hostPillsA.every((pill) => !hidden(pill)) && !hidden(meterA), "switching to B restores A's host footer and meter");

  helpers.publishOverlay("sA", { rail: "none", footer: true, fresh: true });
  tick();
  check(railAButtons.every(hidden), "rail cut none hides every mark in A's rail");
  check(railBButtons.every((button) => !hidden(button)), "switching back restores every mark in B's rail");
  check(hostPillsA.every(hidden) && !hidden(meterA), "fresh A reveals its refreshed context meter");
  check(!hidden(hostPillB) && !hidden(meterB), "switching back restores B's footer and meter");

  helpers.publishOverlay("s-unmounted", { rail: 2, footer: true, fresh: false });
  tick();
  check([...railAButtons, ...railBButtons, ...hostPillsA, hostPillB, meterA, meterB].every((node) => !hidden(node)), "an owner without a mounted anchor never touches other sessions' rails or footers");

  helpers.publishOverlay("sA", { rail: undefined, footer: false, fresh: false });
  tick();
  check([...railAButtons, ...railBButtons, ...hostPillsA, hostPillB, meterA, meterB, freshPillA].every((node) => !hidden(node)), "clearing the overlay restores every touched node");
  stopHider();
  check(disconnected === true, "hider cleanup disconnects its observer");
  helpers.releaseOverlay("sA");
  delete globalThis.document.body;
  if (originalObserver === undefined) delete globalThis.MutationObserver;
  else globalThis.MutationObserver = originalObserver;
  if (originalRaf === undefined) delete globalThis.requestAnimationFrame;
  else globalThis.requestAnimationFrame = originalRaf;
  if (originalCancel === undefined) delete globalThis.cancelAnimationFrame;
  else globalThis.cancelAnimationFrame = originalCancel;
}

// ---- right-hand panel deltas (dsh-claude-style sections) ----
{
  const h = helpers;
  check(h.panelContextPercent(0, 1_000_000) === "0", "panel percent is zero with no usage");
  check(h.panelContextPercent(142_792, 1_000_000) === "14", "panel percent rounds to integer at or above ten", h.panelContextPercent(142_792, 1_000_000));
  check(h.panelContextPercent(5_000, 1_000_000) === "0.5", "panel percent keeps one decimal below ten", h.panelContextPercent(5_000, 1_000_000));
  check(h.panelContextPercent(999_600, 1_000_000) === "100", "panel percent never shows 99.9 when it rounded to full", h.panelContextPercent(999_600, 1_000_000));
  check(h.panelContextPercent(1_200_000, 1_000_000) === "100", "panel percent is clamped at one hundred");

  check(h.panelContextValue(142_792) === "142.8k", "panel context value uses lowercase compact units", h.panelContextValue(142_792));
  check(h.panelContextValue(1_000_000) === "1M", "panel context value compacts millions", h.panelContextValue(1_000_000));
  check(h.panelContextValue(0) === "0", "panel context value keeps zero plain");
  check(h.panelCost(3_756_000) === "3.756", "panel cost trims trailing zeros when shorter", h.panelCost(3_756_000));
  check(h.panelCost(12_280_000) === "12.28", "panel cost keeps two decimals when shorter", h.panelCost(12_280_000));
  check(h.panelCost(0) === "0.000" && h.panelCost(57_701) === "0.0577" && h.panelCost(16_001) === "0.0160",
    "panel cost matches the side panel's significant-or-fixed formatting", `${h.panelCost(0)} | ${h.panelCost(57_701)} | ${h.panelCost(16_001)}`);
  check(h.panelDuration(1_500, true) === "1.5秒" && h.panelDuration(1_500, false) === "1.5s", "panel duration formats sub-minute values");
  check(h.panelDuration(65_000, true) === "1分5秒" && h.panelDuration(65_000, false) === "1m5s", "panel duration formats minutes");
  check(h.panelTokenText(1_700) === "1.7K tok" && h.panelTokenText(1_000) === "1.0K tok" && h.panelTokenText(999) === "999 tok",
    "panel token text matches the panel's fixed-decimal uppercase tokens", `${h.panelTokenText(1_700)} | ${h.panelTokenText(1_000)} | ${h.panelTokenText(999)}`);
  check(h.panelContextValue(999_999) === "1M", "panel context value promotes when rounded tenths reach the next unit", h.panelContextValue(999_999));

  const pressure = h.pressureOf({ projectedTokens: 142_792, contextWindow: 1_000_000 });
  check(pressure?.used === 142_792 && pressure?.window === 1_000_000, "pressureOf reads the host contextPressure projection", JSON.stringify(pressure));
  const wrapped = h.pressureOf({ getSnapshot: () => ({ value: { pressureTokens: 500, window: 2_000 } }) });
  check(wrapped?.used === 500 && wrapped?.window === 2_000, "pressureOf unwraps observable values", JSON.stringify(wrapped));

  const parts = h.panelAggregateParts([
    { kind: "system", tokens: 100 },
    { kind: "tools", tokens: 30 },
    { kind: "skills", tokens: 20 },
    { kind: "conversation", tokens: 200 },
    { kind: "injection", tokens: 10 },
  ], 360);
  check(parts.get("system") === 100 && parts.get("capability") === 50 && parts.get("conversation") === 200
    && parts.get("injection") === 10 && !parts.has("reasoning"), "panel legend buckets tools/skills into capability and keeps totals", JSON.stringify([...parts]));
  const rounded = h.panelAggregateParts([{ kind: "system", tokens: 1 }, { kind: "conversation", tokens: 1 }, { kind: "reasoning", tokens: 1 }], 10);
  check([...rounded.values()].reduce((sum, value) => sum + value, 0) === 10, "rounded legend buckets add up to the rounded used total", JSON.stringify([...rounded]));

  const recordWith = (over = {}) => ({ v: 2, marker: 100, cutTurn: null, baseline: {
    turns: 2, steps: 4, decodeMs: 19_000, decodeTokens: 80, llmMs: 30_000, toolMs: 5_000,
    ttftMs: 2_000, ttftSteps: 2, uncachedInputTokens: 500, outputTokens: 200,
    cacheReadTokens: 3_000, cacheWriteTokens: 300,
  }, context: { used: 132_500, window: 1_000_000 }, cost: { cny: 4_000_000, usd: 600_000 }, ...over });
  const normalized = h.normalizeClearRecord(recordWith({ marker: 101, extra: "drop me" }));
  check(normalized?.v === 2 && normalized.context?.used === 132_500 && normalized.cost?.cny === 4_000_000,
    "v2 clear records persist context and cost baselines", JSON.stringify(normalized));
  const legacy = h.normalizeClearRecord(recordWith({ v: 1 }));
  check(legacy?.v === 1 && legacy.context === undefined && legacy.cost === undefined,
    "v1 records stay compatible and do not leak v2 fields");
  check(h.panelCostText(recordWith(), { marker: 100, cost: { cny: 4_500_000, usd: 750_000 } }) === "¥0.5000",
    "panel cost shows the post-clear CNY delta", h.panelCostText(recordWith(), { marker: 100, cost: { cny: 4_500_000 } }));
  check(h.panelCostText(recordWith({ currency: "USD" }), { marker: 100, cost: { cny: 4_500_000, usd: 750_000 } }) === "$0.1500",
    "panel cost follows the currency captured from the panel");
  check(h.panelCostText(recordWith(), undefined) === "¥0.000", "panel cost is zero right after clear");
  check(h.panelCostText({ cost: { usd: 12_300_000 } }, undefined) === "$0.000", "panel cost falls back to USD");

  class FakePanelEl {
    constructor(tag, className = "", text = "", attrs = {}) {
      this.tag = tag; this.className = className; this.textContent = text; this.style = {};
      this.attrs = { ...attrs }; this.children = []; this.parent = null; this.sectionOwner = undefined;
    }
    append(child) { child.parent = this; this.children.push(child); return child; }
    get firstElementChild() { return this.children[0]; }
    getAttribute(name) { return this.attrs[name] ?? null; }
    setAttribute(name, value) { this.attrs[name] = String(value); }
    closest(selector) {
      if (selector === "[data-session-panel-section]" && this.sectionOwner !== undefined) return this.sectionOwner;
      return null;
    }
    matches(selector) {
      if (selector.startsWith(".")) return this.className.split(/\s+/).includes(selector.slice(1));
      if (selector.startsWith("[")) {
        const m = selector.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
        if (!m) return false;
        return m[2] === undefined ? Object.prototype.hasOwnProperty.call(this.attrs, m[1]) : this.attrs[m[1]] === m[2];
      }
      if (selector === "dd:not(.dsh-claude-panel-share)") return this.tag === "dd" && !this.matches(".dsh-claude-panel-share");
      return this.tag === selector;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (child.matches(selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0]; }
  }
  const el = (tag, cls = "", text = "") => new FakePanelEl(tag, cls, text);
  const stat = (label, value) => {
    const row = el("div", "dsh-claude-panel-stat");
    row.append(el("dt", "", label)); row.append(el("dd", "", value));
    return row;
  };
  const aside = el("aside", "", "");
  aside.id = "dsh-session-panel-session-s-panel";
  const section = (id) => { const s = el("section", "", ""); s.setAttribute("data-session-panel-section", id); aside.append(s); return s; };
  const contextSection = section("claude-style-context");
  const percent = contextSection.append(el("span", "dsh-claude-panel-percent", "已用 14%"));
  const figures = contextSection.append(el("span", "dsh-claude-panel-figures", "132.5k / 1M"));
  const bar = contextSection.append(el("div", "dsh-claude-panel-bar", ""));
  bar.setAttribute("aria-label", "已用 14%");
  const segment = (kind) => bar.append(el("div", `dsh-claude-panel-segment is-${kind}`, ""));
  const segments = { system: segment("system"), capability: segment("capability"), conversation: segment("conversation"), free: segment("free") };
  const legendRow = (kind) => {
    const row = contextSection.append(el("div", "dsh-claude-panel-legend-row", ""));
    row.append(el("i", `dsh-claude-panel-dot is-${kind}`, ""));
    row.append(el("dt", "", kind));
    const tokens = row.append(el("dd", "", ""));
    const share = row.append(el("dd", "dsh-claude-panel-share", ""));
    return { row, tokens, share };
  };
  const legend = { system: legendRow("system"), capability: legendRow("capability"), conversation: legendRow("conversation"), free: legendRow("free") };
  const contextMini = contextSection.append(el("span", "dsh-claude-panel-context-mini", ""));
  const miniFill = contextMini.append(el("span", "", ""));
  const contextReading = contextSection.append(el("span", "dsh-claude-panel-section-reading", ""));
  contextReading.sectionOwner = contextSection;
  contextReading.append(el("span", "", "14%"));
  contextReading.append(contextMini);
  const statsSection = section("claude-style-stats");
  const statsRows = {
    turns: statsSection.append(stat("回合", "2")), steps: statsSection.append(stat("步骤", "4")),
    speed: statsSection.append(stat("输出速度", "—")), ttft: statsSection.append(stat("首 token 平均", "—")),
    model: statsSection.append(stat("模型用时", "—")), tool: statsSection.append(stat("工具调用用时", "—")),
  };
  const statsReading = statsSection.append(el("span", "dsh-claude-panel-section-reading", ""));
  statsReading.sectionOwner = statsSection;
  const tokensSection = section("claude-style-tokens");
  const tokenRows = {
    cost: tokensSection.append(stat("费用", "—")), cacheHit: tokensSection.append(stat("缓存命中", "—")),
    uncached: tokensSection.append(stat("未缓存输入", "—")), cacheRead: tokensSection.append(stat("缓存读取", "—")),
    cacheWrite: tokensSection.append(stat("缓存写入", "—")), output: tokensSection.append(stat("输出", "—")),
  };
  const tokensReading = tokensSection.append(el("span", "dsh-claude-panel-section-reading", ""));
  tokensReading.sectionOwner = tokensSection;
  const fakeDocument = { querySelector: (sel) => (sel === "[data-session-panel]" ? aside : null) };
  const originalDocument = globalThis.document;
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const setLanguage = (language) => Object.defineProperty(globalThis, "navigator", { value: { language }, configurable: true });
  const read = (row) => row.children.find((child) => child.tag === "dd")?.textContent;

  try {
    setLanguage("zh-CN");
    globalThis.document = fakeDocument;
    h.clearMemoryRecords();
    h.saveClearRecord("session-s-panel", recordWith());
    h.noteRightPanelSnapshot("session-s-panel", {
      turns: 2, steps: 4, decodeMs: 19_000, decodeTokens: 80, llmMs: 30_000, toolMs: 5_000, ttftMs: 2_000, ttftSteps: 2,
    }, {
      uncachedInputTokens: 500, outputTokens: 200, cacheReadTokens: 3_000, cacheWriteTokens: 300,
    }, { projectedTokens: 132_500, contextWindow: 1_000_000 }, false);
    h.syncRightPanelDom({});
    check(percent.textContent === "已用 0%" && figures.textContent === "0 / 1M",
      "right panel context resets to zero immediately after clear", `${percent.textContent} | ${figures.textContent}`);
    check(segments.system.style.width === "0.00%" && legend.system.tokens.textContent === "0" && legend.free.share.textContent === "100.0%",
      "right panel context bar and legend reset after clear", `${segments.system.style.width} | ${legend.system.tokens.textContent} | ${legend.free.share.textContent}`);
    check(miniFill.style.width === "0%" && contextReading.querySelector("span").textContent === "0%",
      "right panel collapsed summary resets after clear", `${miniFill.style.width} | ${contextReading.querySelector("span").textContent}`);
    check(read(statsRows.turns) === "0" && read(statsRows.steps) === "0" && read(statsRows.speed) === "—"
      && read(statsRows.ttft) === "—" && read(statsRows.model) === "0秒" && read(statsRows.tool) === "0秒",
      "right panel session stats reset after clear", JSON.stringify(Object.values(statsRows).map(read)));
    check(statsReading.textContent === "0 回合", "right panel stats summary resets after clear", statsReading.textContent);
    check(read(tokenRows.uncached) === "0 tok" && read(tokenRows.cacheRead) === "0 tok" && read(tokenRows.cacheWrite) === "0 tok"
      && read(tokenRows.output) === "0 tok" && read(tokenRows.cacheHit) === "—" && read(tokenRows.cost) === "¥0.000",
      "right panel token rows reset after clear", JSON.stringify(Object.values(tokenRows).map(read)));
    check(tokensReading.textContent === "¥0.000" || tokensReading.textContent === "0 tok", "right panel token summary resets after clear", tokensReading.textContent);

    h.noteRightPanelSnapshot("session-s-panel", {
      turns: 3, steps: 6, decodeMs: 20_000, decodeTokens: 180, llmMs: 35_000, toolMs: 6_500, ttftMs: 2_500, ttftSteps: 3,
    }, {
      uncachedInputTokens: 1_100, outputTokens: 700, cacheReadTokens: 3_500, cacheWriteTokens: 400,
    }, { projectedTokens: 140_000, contextWindow: 1_000_000 }, false);
    h.syncRightPanelDom({});
    check(percent.textContent === "已用 14%" && figures.textContent === "140k / 1M",
      "right panel context follows the fresh contextPressure projection", `${percent.textContent} | ${figures.textContent}`);
    check(bar.getAttribute("aria-label") === "已用 14%", "right panel context bar label follows fresh usage", bar.getAttribute("aria-label"));
    check(read(statsRows.turns) === "1" && read(statsRows.steps) === "2" && read(statsRows.speed) === "100 tok/s",
      "right panel session stats show post-clear deltas", JSON.stringify([read(statsRows.turns), read(statsRows.steps), read(statsRows.speed)]));
    check(read(statsRows.ttft) === "0.5秒" && read(statsRows.model) === "5秒" && read(statsRows.tool) === "1.5秒",
      "right panel timing rows use post-clear deltas", JSON.stringify([read(statsRows.ttft), read(statsRows.model), read(statsRows.tool)]));
    check(statsReading.textContent === "100 tok/s", "right panel stats summary follows fresh speed", statsReading.textContent);
    check(read(tokenRows.cacheHit) === "42%" && read(tokenRows.uncached) === "600 tok" && read(tokenRows.cacheRead) === "500 tok"
      && read(tokenRows.cacheWrite) === "100 tok" && read(tokenRows.output) === "500 tok",
      "right panel token rows use post-clear deltas", JSON.stringify(Object.values(tokenRows).map(read)));
    check(tokensReading.textContent === "¥0.000", "right panel token summary keeps the known cost baseline until fresh cost loads", tokensReading.textContent);
    {
      let writes = 0;
      const style = {
        _width: "4.1%",
        get width() { return this._width; },
        set width(value) { writes += 1; this._width = value; },
      };
      h.panelSetWidth({ style }, "4.10%");
      check(writes === 0, "panel width skips CSSOM-normalized equal percentages", `writes=${writes}`);
      h.panelSetWidth({ style }, "5.00%");
      check(writes === 1 && style.width === "5.00%", "panel width still updates real changes", `writes=${writes} width=${style.width}`);
    }
  } finally {
    globalThis.document = originalDocument;
    if (navigatorDescriptor !== undefined) Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
    else delete globalThis.navigator;
    h.clearMemoryRecords();
  }

  // ---- panel element id parsing: session-* and legacy bare ids, never toggle ----
  check(h.panelSessionId({ id: "dsh-session-panel-session-abc-123" }) === "session-abc-123",
    "panel id keeps the session-* session id", h.panelSessionId({ id: "dsh-session-panel-session-abc-123" }));
  check(h.panelSessionId({ id: "dsh-session-panel-550e8400-e29b-41d4-a716-446655440000" }) === "550e8400-e29b-41d4-a716-446655440000",
    "panel id accepts a legacy bare UUID session id", h.panelSessionId({ id: "dsh-session-panel-550e8400-e29b-41d4-a716-446655440000" }));
  check(h.panelSessionId({ id: "dsh-session-panel-toggle-session-abc" }) === "",
    "panel toggle elements are never treated as sessions", h.panelSessionId({ id: "dsh-session-panel-toggle-session-abc" }));
  check(h.panelSessionId({ id: "dsh-session-panel-" }) === "",
    "an empty panel session id is rejected", h.panelSessionId({ id: "dsh-session-panel-" }));
  check(h.panelSessionId(null) === "" && h.panelSessionId(undefined) === "" && h.panelSessionId({ id: 42 }) === ""
    && h.panelSessionId({ id: "other-session-abc" }) === "",
    "null, non-string, and unprefixed panel ids are rejected");
}

// ---- DSH 0.4.0+ assistant-step finalNode without timing degrades safely ----
{
  const noTimingNodes = [
    { key: "c1", kind: "command", data: { name: "clear", outcome: { kind: "success", sourceEventSeq: 50 } } },
    { key: "n1", kind: "assistant-step", anchorSeq: 70, visibility: "visible", data: { status: "done", finalNode: { turn: 3, usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 900 } } } },
    { key: "n2", kind: "assistant-step", anchorSeq: 80, visibility: "visible", data: { status: "done", finalNode: { turn: 3, usage: { inputTokens: 200, outputTokens: 30, cacheReadTokens: 100 } } } },
    { key: "n3", kind: "assistant-step", anchorSeq: 90, visibility: "visible", data: { status: "done", finalNode: { turn: 4, usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0 } } } },
  ];
  const noTimingInfo = helpers?.computeFreshStats(noTimingNodes);
  check(noTimingInfo?.active === true && noTimingInfo?.clearMarker === 50,
    "DSH 0.4.0 steps without finalNode.timing still anchor at /clear", JSON.stringify(noTimingInfo));
  check(noTimingInfo?.activity?.turns === 2 && noTimingInfo?.activity?.steps === 3 && noTimingInfo?.activity?.speed === null,
    "steps without timing count turns/steps but report no speed", JSON.stringify(noTimingInfo?.activity));
  check(noTimingInfo?.usage?.uncachedInputTokens === 400 && noTimingInfo?.usage?.outputTokens === 100 && noTimingInfo?.usage?.cacheReadTokens === 1000,
    "steps without timing still aggregate token usage", JSON.stringify(noTimingInfo?.usage));
  let detailedNoTiming;
  let compactNoTiming;
  let footerError = "";
  try {
    detailedNoTiming = helpers?.freshFooterReadings(noTimingInfo);
    compactNoTiming = helpers?.freshFooterReadings(noTimingInfo, { compact: true });
  } catch (error) {
    footerError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  }
  check(footerError === "", "freshFooterReadings does not throw for DSH 0.4.0 steps without timing", footerError);
  check(detailedNoTiming?.[0]?.text === "2 轮 3 步" && !String(detailedNoTiming?.[0]?.text).includes("tok/s"),
    "detailed footer omits speed when host timing is unavailable", JSON.stringify(detailedNoTiming));
  check(detailedNoTiming?.[1]?.text === "1.5K tok · 缓存命中 71%",
    "detailed footer keeps token and cache readings without timing", JSON.stringify(detailedNoTiming?.[1]));
  check(Array.isArray(compactNoTiming) && compactNoTiming.every((part) => !String(part?.text).includes("tok/s")),
    "compact footer never fabricates a tok/s reading without timing", JSON.stringify(compactNoTiming));
  check(compactNoTiming?.length === 1 && compactNoTiming[0]?.text === "缓存命中 71%",
    "compact footer keeps only the cache-hit pill without timing", JSON.stringify(compactNoTiming));
}


// ---- dispose restores the definition ----
disposers.forEach((dispose) => dispose?.());

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.label}${r.extra ? `  [${r.extra}]` : ""}`);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) process.exit(1);
