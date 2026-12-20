// Diagnose which replacement event in the real log trips the v4 fold rule.
import { readFileSync } from "node:fs";
import { zstdDecompressSync } from "node:zlib";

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

const file = process.argv[2];
const lines = decodeZstdFrames(readFileSync(file)).split("\n").filter((line) => line.trim());
const events = lines.slice(1).map((line) => JSON.parse(line));
const SURFACE_TYPES = new Set(["system/message", "developer/message", "user/message", "assistant/message", "tool/result"]);

// On disk the host compacts sourceEventSeqs into inclusive [start, end] pairs.
// Expand them before comparing against the removed surface nodes.
function expandSourceRefs(value) {
  if (!Array.isArray(value)) return [];
  const flat = [];
  for (const entry of value) {
    if (Array.isArray(entry) && entry.length === 2 && Number.isSafeInteger(entry[0]) && Number.isSafeInteger(entry[1]) && entry[1] >= entry[0]) {
      for (let seq = entry[0]; seq <= entry[1]; seq += 1) flat.push(seq);
    } else if (typeof entry === "number" && Number.isSafeInteger(entry)) {
      flat.push(entry);
    }
  }
  return flat;
}

const surface = [];
let protectedHead;
const problems = [];
const typeCounts = new Map();
for (const event of events) {
  if (!SURFACE_TYPES.has(event.type)) continue;
  if (event.surfaceOp === "append") {
    if (event.type === "system/message" && surface.length === 0) protectedHead = event.seq;
    surface.push(event.seq);
    continue;
  }
  const op = event.surfaceOp;
  const first = surface.indexOf(op.startSeq);
  const last = surface.indexOf(op.endSeq);
  typeCounts.set(`${event.type}:replace`, (typeCounts.get(`${event.type}:replace`) ?? 0) + 1);
  if (first < 0 || last < first) {
    problems.push({ event, reason: `range not on surface (${op.startSeq}..${op.endSeq})` });
    continue;
  }
  const removed = surface.slice(first, last + 1);
  const sources = expandSourceRefs(event.sourceEventSeqs);
  const missing = removed.filter((seq) => !sources.includes(seq));
  if (missing.length > 0) {
    problems.push({
      event,
      reason: `missing ${missing.length}/${removed.length} shadowed nodes: ${missing.slice(0, 8).join(",")}${missing.length > 8 ? ",…" : ""}`,
      removedCount: removed.length,
      sourcesCount: sources.length,
    });
  }
  if (protectedHead !== undefined && removed.includes(protectedHead)) {
    if (event.type !== "system/message" || removed.length !== 1) problems.push({ event, reason: "shadows protected head" });
    else protectedHead = event.seq;
  }
  surface.splice(first, removed.length, event.seq);
}

console.log("replace counts:", [...typeCounts.entries()].map(([k, v]) => `${k}=${v}`).join(" "));
console.log(`problems=${problems.length}`);
for (const problem of problems.slice(0, 6)) {
  const e = problem.event;
  console.log(`\nseq=${e.seq} type=${e.type} op=${JSON.stringify(e.surfaceOp)} src=${JSON.stringify(e.sourceEventSeqs)?.slice(0, 200)}`);
  console.log(`data keys=${Object.keys(e.data ?? {})} reason=${problem.reason}`);
}
if (problems.length > 0) process.exitCode = 1;
