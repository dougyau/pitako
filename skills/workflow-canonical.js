// Trusted sandbox prelude: prepend in full to workflow scripts; no imports or host globals.
function canonicalJSON(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + Array.from(value, canonicalJSON).join(",") + "]";
  if (value && Object.getPrototypeOf(value) === Object.prototype)
    return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonicalJSON(value[key])).join(",") + "}";
  throw new Error("Canonical JSON requires JSON values only.");
}
// Pure JS: the workflow VM deliberately has no crypto, imports or host globals.
function canonicalDigest(value) {
  return workflowSha256(canonicalJSON(value));
}
function workflowSha256(value) {
  const input = unescape(encodeURIComponent(value.toWellFormed()));
  const bytes = Array.from(input, char => char.charCodeAt(0));
  const bits = bytes.length * 8;
  bytes.push(128);
  while (bytes.length % 64 !== 56) bytes.push(0);
  for (let i = 7; i >= 0; i--) bytes.push(Math.floor(bits / 2 ** (8 * i)) & 255);
  const k = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
  const h = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
  const r = (n, b) => (n >>> b) | (n << (32 - b));
  for (let offset = 0; offset < bytes.length; offset += 64) {
    const w = [];
    for (let i = 0; i < 16; i++) w[i] = (bytes[offset+i*4]<<24) | (bytes[offset+i*4+1]<<16) | (bytes[offset+i*4+2]<<8) | bytes[offset+i*4+3];
    for (let i = 16; i < 64; i++) {
      const x = w[i-15], y = w[i-2];
      w[i] = (w[i-16] + (r(x,7)^r(x,18)^(x>>>3)) + w[i-7] + (r(y,17)^r(y,19)^(y>>>10))) | 0;
    }
    let [a,b,c,d,e,f,g,j] = h;
    for (let i = 0; i < 64; i++) {
      const t = (j + (r(e,6)^r(e,11)^r(e,25)) + ((e&f)^(~e&g)) + k[i] + w[i]) | 0;
      const u = ((r(a,2)^r(a,13)^r(a,22)) + ((a&b)^(a&c)^(b&c))) | 0;
      j=g; g=f; f=e; e=(d+t)|0; d=c; c=b; b=a; a=(t+u)|0;
    }
    [a,b,c,d,e,f,g,j].forEach((n,i) => { h[i]=(h[i]+n)|0; });
  }
  return h.map(n => (n>>>0).toString(16).padStart(8,"0")).join("");
}

// Hosts such as T3 show only a child's native agent name, so launches use role names.
// Checks compare families: one shared name never proved more than the family.
const PITAKO_REVIEWER_AGENTS = ["pitako.review-director", "pitako.review-angle", "pitako.task-review",
  "pitako.task-synthesis", "pitako.compliance", "pitako.demand-observer"];
const PITAKO_LOOP_OPERATIONS = ["advance", "selection", "close", "drain", "gate", "baseline", "taskDelta",
  "reviewOriginals", "verifySelection", "verifyTimeout"];
function executeAnalysisSlot(key) {
  const match = typeof key === "string" && /^(.*?)(\.g[23])?\.(task-reviewer|task-synthesis|compliance)(?:\.c([12]))?$/.exec(key);
  if (!match) return null;
  const [, base, renewal, role, correction] = match;
  return { base, role, generation: renewal ? Number(renewal[2]) : 1,
    correction: Number(correction ?? 0), logicalKey: `${base}${renewal ?? ""}.${role}` };
}
function reviewSlot(key) {
  const match = typeof key === "string" &&
    /^(.*(?:director-prepare|director-synthesis|independent-[A-Za-z0-9][A-Za-z0-9_-]{0,28}-r[12]))(?:\.c([12]))?$/.exec(key);
  return match ? { logicalKey: match[1], correction: Number(match[2] ?? 0) } : null;
}
function reviewValidationPublisher(base, key, retry = false) {
  return `${base}.rv-${canonicalDigest(key).slice(0, 16)}${retry ? "-retry" : ""}`;
}
function reviewLaunchPrefix(rootKey, loop, generation) {
  const suffix = `.l${loop}${generation === 1 ? "" : `.g${generation}`}.review.`;
  // Leave room for a 29-character angle, the reviewer lane and .c2.
  const limit = 81;
  return rootKey.length + suffix.length <= limit ? rootKey + suffix
    : `${rootKey.slice(0, limit - suffix.length - 13)}-${canonicalDigest(rootKey).slice(0, 12)}${suffix}`;
}
function pitakoReviewerAgent(key) {
  if (typeof key !== "string") return undefined;
  key = executeAnalysisSlot(key)?.logicalKey ?? reviewSlot(key)?.logicalKey ?? key;
  // Synthesis resumes the prepare session, so both carry the director's name.
  if (/director-(?:prepare|synthesis)$/.test(key)) return "pitako.review-director";
  if (/independent-[A-Za-z0-9][A-Za-z0-9_-]{0,28}-r[12]$/.test(key)) return "pitako.review-angle";
  if (/\.task-reviewer$/.test(key)) return "pitako.task-review";
  if (/\.task-synthesis$/.test(key)) return "pitako.task-synthesis";
  if (/\.compliance$/.test(key)) return "pitako.compliance";
  if (/\.demand-observation$/.test(key)) return "pitako.demand-observer";
  return undefined;
}
function pitakoLoopAgent(operation) {
  if (!PITAKO_LOOP_OPERATIONS.includes(operation)) throw new Error(`Unknown loop-io operation ${operation}.`);
  return `pitako.loop-${operation.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}`;
}
function pitakoAgentFamily(agent) {
  if (typeof agent !== "string") return undefined;
  if (PITAKO_REVIEWER_AGENTS.includes(agent)) return "reviewer";
  if (PITAKO_LOOP_OPERATIONS.some(operation => pitakoLoopAgent(operation) === agent)) return "loop-io";
  if (agent === "pitako.access-verifier") return "originals-verifier";
  if (agent === "pitako.store-io") return "review-store";
  return agent.startsWith("pitako.") ? agent.slice("pitako.".length) : undefined;
}
