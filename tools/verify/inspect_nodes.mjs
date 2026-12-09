import { readFileSync } from "node:fs";
import { zstdDecompressSync } from "node:zlib";
const MAGIC = Buffer.from([0x28,0xb5,0x2f,0xfd]);
function decode(raw){const s=[];let i=raw.indexOf(MAGIC,0);while(i!==-1){s.push(i);i=raw.indexOf(MAGIC,i+4);}const parts=[];for(let k=0;k<s.length;k++){const a=s[k],b=k+1<s.length?s[k+1]:raw.length;try{parts.push(zstdDecompressSync(raw.subarray(a,b)).toString("utf8"));}catch{break;}}return parts.join("");}
const lines=decode(readFileSync(process.argv[2])).split("\n").filter(l=>l.trim());
const events=lines.slice(1).map(l=>JSON.parse(l));
const SURFACE=new Set(["system/message","developer/message","user/message","assistant/message","tool/result"]);
const nodes=[];
for(const e of events){ if(!SURFACE.has(e.type)) continue; if(e.surfaceOp==="append"){nodes.push(e.seq);continue;} const op=e.surfaceOp; const a=nodes.indexOf(op.startSeq), b=nodes.indexOf(op.endSeq); if(a<0||b<a) throw new Error("bad "+e.seq); nodes.splice(a,b-a+1,e.seq); }
console.log("nodes:", nodes.length, "first 5:", nodes.slice(0,5));
for (const seq of nodes.slice(0,3)) { const e = events.find(x=>x.seq===seq); const text = JSON.stringify(e.data).slice(0,180); console.log(`seq=${seq} type=${e.type} op=${JSON.stringify(e.surfaceOp)} data=${text}`); }
