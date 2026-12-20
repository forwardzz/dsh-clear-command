// Write-path validation: run the fixed /clear handler against a stub session and
// pass EVERY produced row through the real v4 row admission extracted from app.asar
// (assertV4RowAdmission is the function that threw in the field).
//
//   node check.mjs
import { assertV4RowAdmission } from "./v34.mjs";

const pluginUrl = new URL("../../lib/index.js", import.meta.url).href;
const mod = await import(pluginUrl);

const results = [];
const check = (ok, label, extra = "") => results.push({ ok, label, extra });

// ---- capture the registered command ----
const registered = new Map();
const ctx = {
  effect(factory) {
    return factory();
  },
  commands: {
    register(definition) {
      registered.set(definition.name, definition);
      return () => {};
    },
  },
};
mod.apply(ctx);
check(typeof registered.get("clear")?.handler === "function", "clear handler captured");
check(typeof registered.get("clearview")?.handler === "function", "clearview handler captured");

// ---- stub agent/session with a real-looking surface ----
const appended = [];
const agent = {
  status: "idle",
  inbox: { nextStep: [] },
  cancelled: false,
  cancel(kind, opts) {
    this.cancelled = true;
    this.status = "idle";
    return { kind, opts };
  },
  async whenIdle() {},
  session: {
    surface: { nodes: [8, 9, 14, 33] },
    seq: 34,
    append(type, data, opts) {
      const event = {
        type,
        seq: 34 + appended.length,
        time: 1_700_000_000_100,
        data,
        ...(opts?.surfaceOp === undefined ? {} : { surfaceOp: opts.surfaceOp }),
        ...(opts?.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: opts.sourceEventSeqs }),
      };
      appended.push(event);
      return event;
    },
  },
};

const result = await registered.get("clear").handler({ agent, rawInput: "", signal: undefined, commandId: "cmd-offline" });
check(result.kind === "success", "handler returns success", JSON.stringify(result));
check(appended.length === 1, "handler appends exactly one event", String(appended.length));

// ---- every row must pass the real V4 row admission ----
for (const event of appended) {
  let error = "";
  try {
    assertV4RowAdmission(JSON.parse(JSON.stringify(event)));
  } catch (caught) {
    error = caught instanceof Error ? `${caught.name}: ${caught.message}` : String(caught);
  }
  check(error === "", `assertV4RowAdmission accepts ${event.type}`, error);
}

// ---- the replacement event keeps the designed shape ----
const replace = appended[0];
check(replace?.type === "user/message", "replacement is a user/message (step-free surface event)", replace?.type);
check(replace?.surfaceOp?.op === "replace" && replace?.surfaceOp?.startSeq === 9 && replace?.surfaceOp?.endSeq === 33, "replacement shadows nodes[1..last]", JSON.stringify(replace?.surfaceOp));
check(JSON.stringify(replace?.sourceEventSeqs) === JSON.stringify([9, 14, 33]), "sourceEventSeqs covers every shadowed node", JSON.stringify(replace?.sourceEventSeqs));
check(replace?.data?.role === "user" && Array.isArray(replace?.data?.content), "marker message shape valid", JSON.stringify(replace?.data?.content));
check(!("turn" in (replace?.data ?? {})), "marker is not a step event (no turn)");

// ---- the legacy shape must still reproduce the reported failure ----
const legacy = {
  type: "system/message",
  seq: 34,
  time: 1_700_000_000_100,
  data: { message: { id: "legacy-id", role: "system", content: [], source: { kind: "system-prompt" } } },
  surfaceOp: { op: "replace", startSeq: 9, endSeq: 33 },
  sourceEventSeqs: [9, 14, 33],
};
let legacyError = "";
try {
  assertV4RowAdmission(legacy);
} catch (error) {
  legacyError = error instanceof Error ? error.message : String(error);
}
check(
  legacyError === "system/message turn must be a non-negative safe integer",
  "legacy empty system/message shape still reproduces the reported failure",
  legacyError,
);

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.label}${r.extra ? `  [${r.extra}]` : ""}`);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) process.exit(1);
