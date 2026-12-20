// Restore-path validation: decode the user's real session log, append the /clear
// event produced by the fixed plugin, then run the REAL v4 artifact restorer
// (restoreReleasedV4Artifact) over the whole log.
//
//   node check_restore.mjs <session.v4.jsonl.zstd>
//
// Proves three things the field bug touched:
//   1. the session log is loadable before our command;
//   2. log + the /clear replacement restores cleanly (user/message is not a step event);
//   3. the legacy shape (empty system/message with no turn/step) is rejected on restore.
import { readFileSync } from "node:fs";
import { zstdDecompressSync } from "node:zlib";
import { restoreReleasedV4Artifact } from "./v34.mjs";

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function decodeZstdFrames(raw) {
  const starts = [];
  let index = raw.indexOf(MAGIC, 0);
  while (index !== -1) {
    starts.push(index);
    index = raw.indexOf(MAGIC, index + 4);
  }
  const parts = [];
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i];
    const end = i + 1 < starts.length ? starts[i + 1] : raw.length;
    try {
      parts.push(zstdDecompressSync(raw.subarray(start, end)).toString("utf8"));
    } catch {
      break;
    }
  }
  return parts.join("");
}

// Mirrors the released-v4 decoder (dsh-session-format-v0-to-v1 decodeEvent):
// on disk, sourceEventSeqs may be compacted as [start, end] pairs; the decoder
// expands them to plain seq numbers before the artifact is restored.
function expandReferences(value) {
  if (!Array.isArray(value)) return value;
  const flat = [];
  for (const entry of value) {
    if (Array.isArray(entry) && entry.length === 2) {
      for (let seq = entry[0]; seq <= entry[1]; seq += 1) flat.push(seq);
    } else if (typeof entry === "number") {
      flat.push(entry);
    } else {
      throw new Error(`unexpected sourceEventSeqs entry: ${JSON.stringify(entry)}`);
    }
  }
  return flat;
}

const file = process.argv[2];
if (!file) throw new Error("usage: node check_restore.mjs <session.v4.jsonl.zstd>");
const lines = decodeZstdFrames(readFileSync(file)).split("\n").filter((line) => line.trim().length > 0);
const headerLine = JSON.parse(lines[0]);
const { type: _type, ...header } = headerLine;
const events = lines.slice(1).map((line) => {
  const event = JSON.parse(line);
  if (event.sourceEventSeqs !== undefined) event.sourceEventSeqs = expandReferences(event.sourceEventSeqs);
  return event;
});

console.log(`decoded events=${events.length} header.id=${header.id}`);

const SURFACE_TYPES = new Set(["system/message", "developer/message", "user/message", "assistant/message", "tool/result"]);
function surfaceNodes(seqs) {
  const nodes = [];
  for (const event of seqs) {
    if (!SURFACE_TYPES.has(event.type)) continue;
    if (event.surfaceOp === "append") {
      nodes.push(event.seq);
      continue;
    }
    const op = event.surfaceOp;
    const first = nodes.indexOf(op.startSeq);
    const last = nodes.indexOf(op.endSeq);
    if (first < 0 || last < first) throw new Error(`bad replacement range at seq ${event.seq}`);
    nodes.splice(first, last - first + 1, event.seq);
  }
  return nodes;
}

const nodes = surfaceNodes(events);
const lastEvent = events[events.length - 1];
console.log(`surface nodes=${nodes.length} head=${nodes[0]} tail=${nodes[nodes.length - 1]} lastSeq=${lastEvent.seq}`);
const eventBySeq = new Map(events.map((event) => [event.seq, event]));
const systemNodes = nodes.filter((seq) => eventBySeq.get(seq)?.type === "system/message");
const systemSet = new Set(systemNodes);
const historyNodes = nodes.filter((seq) => !systemSet.has(seq));
console.log(`surface system nodes=${systemNodes.length} clearable nodes=${historyNodes.length}`);
if (historyNodes.length < 1) {
  console.log("SKIP: this session has no history nodes to clear");
  process.exit(0);
}
let expectedRanges = 0;
let previousIndex = -1;
nodes.forEach((seq, index) => {
  if (systemSet.has(seq)) return;
  if (previousIndex === -1 || index !== previousIndex + 1) expectedRanges += 1;
  previousIndex = index;
});

// ---- run the fixed plugin handler against a stub session backed by the real log ----
const mod = await import(new URL("../../lib/index.js", import.meta.url).href);
const registered = new Map();
mod.apply({
  effect: (factory) => factory(),
  commands: { register: (definition) => { registered.set(definition.name, definition); return () => {}; } },
});

const appended = [];
const session = {
  surface: { nodes: [...nodes], systemNodes },
  seq: events.length,
  append(type, data, opts) {
    const event = {
      type,
      seq: events.length + appended.length,
      time: lastEvent.time + 1,
      data,
      ...(opts?.surfaceOp === undefined ? {} : { surfaceOp: opts.surfaceOp }),
      ...(opts?.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: opts.sourceEventSeqs }),
    };
    appended.push(event);
    return event;
  },
};
const agent = {
  status: "idle",
  inbox: { nextStep: [] },
  session,
  cancelled: false,
  cancel(kind, opts) {
    this.cancelled = true;
    this.status = "idle";
    return { kind, opts };
  },
  async whenIdle() {},
};
const result = await registered.get("clear").handler({ agent, rawInput: "", signal: undefined, commandId: "cmd-restore" });
console.log(`/clear -> ${result.kind}: ${result.text}`);
for (const event of appended) {
  console.log(`  + seq=${event.seq} ${event.type}${event.surfaceOp ? ` op=${JSON.stringify(event.surfaceOp)} shadowed=${event.sourceEventSeqs?.length}` : ""}`);
}

const results = [];
const check = (ok, label, extra = "") => results.push({ ok, label, extra });
check(result.kind === "success", "fixed /clear handler returns success", `${result.kind}: ${result.text}`);
check(appended.length === expectedRanges && appended.length > 0, "handler appends one replace per clearable range", `appended=${appended.length} expected=${expectedRanges}`);
check(appended.every((event) => (event.sourceEventSeqs ?? []).every((seq) => !systemSet.has(seq))), "no system node is listed as shadowed");
check(appended.every((event) => {
  const start = nodes.indexOf(event.surfaceOp?.startSeq);
  const end = nodes.indexOf(event.surfaceOp?.endSeq);
  if (start < 0 || end < start) return false;
  return nodes.slice(start, end + 1).every((seq) => !systemSet.has(seq));
}), "no replacement range spans a system node");

const knownEventTypes = new Set([...events.map((item) => item.type), "system/message", "user/message"]);

function tryRestore(extraEvents) {
  const artifact = { header, inheritedEventCount: 0, events: [...events, ...extraEvents] };
  try {
    restoreReleasedV4Artifact(artifact, knownEventTypes);
    return { ok: true, error: "" };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

const baseline = tryRestore([]);
check(baseline.ok, "baseline log restores without our events", baseline.error);

const fixed = tryRestore(appended);
check(fixed.ok, "log + fixed /clear replacement restores cleanly", fixed.error);

// The v1 field shape: an empty system/message replacement with no turn/step.
const legacyEvent = {
  type: "system/message",
  seq: events.length,
  time: lastEvent.time + 1,
  data: { message: { id: "legacy-id", role: "system", content: [], source: { kind: "system-prompt" } } },
  surfaceOp: appended[0]?.surfaceOp ?? { op: "replace", startSeq: nodes[1], endSeq: nodes[nodes.length - 1] },
  sourceEventSeqs: appended[0]?.sourceEventSeqs ?? nodes.slice(1),
};
const legacy = tryRestore([legacyEvent]);
check(!legacy.ok, "legacy /clear event shape is rejected on restore", legacy.error);

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.label}${r.extra ? `  [${r.extra}]` : ""}`);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) process.exit(1);
