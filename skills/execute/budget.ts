import { StoreError } from "../../extensions/pitako-store.ts";
import { GATE_RESERVE, viewBudget } from "../../extensions/board/store.ts";
import type { Task } from "./loop.ts";

export const EXECUTE_TRANSPORT_MAX = 60 * 1024;
export const FOLDED_GATE_TAIL_MAX = 128;
// UTF-8 bytes of the complete serialized task.gates array, not each command.
export const GATE_TASK_MAX = 4 * 1024;
// Mission task definitions use up to 4,086 B before adding progress and
// remaining. Include full gates and worst-case packed settlement fields.
export const SELECTED_TASK_MAX = 5632;
export const SETTLEMENT_REMAINING_UNITS = 256;
// The standalone observer already budgets 48 KiB for serialized items plus separators.
// Grouped stdout carries one full request page next to P. A maximum validated
// item needs <2.3 KiB even with six JSON bytes per requestId/at code unit;
// 4 KiB fits that item, the page header and the close reconciliation metadata.
export const REQUEST_OBSERVATION_MAX = 48 * 1024;
export const REQUEST_PAGE_MAX = 4 * 1024;
// viewBudget(0) minus the full binding Board view leaves GATE_RESERVE.
// A fresh final receipt needs up to 824 B outside the view and results
// (64-hex heads/fingerprints, one progress sample, optional reused with a
// 128-byte producer key). Charge 177 B per empty-tail result before its JSON
// ID (64-hex logRef, longest status, two 25-byte numbers, and a separator):
// 824 + 6 * 177 + 162 JSON ID bytes fills GATE_RESERVE.
// rerunOf is one byte longer than reused but only carries freshly run results
// (at most 156 B each before the ID, as for timeout renewal below).
// Timeout renewal has no reuse or checkpoint (contextPeak is null) and carries
// up to three progress samples. Allow 19 B per value (the longest pass ratio
// for six gates), although updateProgress leaves the null input value intact.
// Best stays zero for the two prior timeouts and takes at most 19 B in the last
// sample, bounding fixed fields at 938 B. For newly run results, the signed
// Date.now() difference and int32 exit use at most 18 B and 11 B, not 25 B each.
// With the same framing, 938 + 6 * 156 + 162 = 2036 B fits GATE_RESERVE.
export const FINAL_ACCEPTANCE_COUNT_MAX = 6;
export const FINAL_ACCEPTANCE_ID_BYTES_MAX = GATE_RESERVE - 824 - FINAL_ACCEPTANCE_COUNT_MAX * 177;
// Selection and closing advance each carry one serialized acceptance array.
// At the other ASCII caps the grouped selection fixture leaves ~8.1 KiB,
// but live closing advance leaves ~3.25 KiB, including newline framing.
// Round down to 3 KiB; the current five-command list takes 713 B.
export const FINAL_ACCEPTANCE_MAX = 3 * 1024;
// Preserve the producer's last eight audit entries, with 1 KiB per entry on
// average for the reason, invocation, digest and framing. Measure the entire
// array so a longer reason can use room left by shorter entries.
export const ACCEPTANCE_HISTORY_ENTRIES_MAX = 8;
export const ACCEPTANCE_HISTORY_MAX = ACCEPTANCE_HISTORY_ENTRIES_MAX * 1024;
// Advance can batch one pending unit, one settlement/final-gap apply and one
// loop archive. Cancellation and second-stall decisions also have their own drains.
export const ADVANCE_DRAIN_MAX = 3;
// Complete serialized {memo, evidenceLimits, observations}. The retained
// exec-7 l8/l10/l11 originals used 5,175 / 5,113 / 9,036 UTF-8 bytes.
export const DEMAND_OBSERVATION_MAX = 9 * 1024;
// Demand replay adds one native settlement and reference, including paths,
// digests, usage and the surrounding analyses and transition fields.
export const ADVANCE_DEMAND_REPLAY_RESERVE = DEMAND_OBSERVATION_MAX + 4 * 1024;
export const GROUPED_BOARD_VIEW_MAX = 12 * 1024;
// Advance must not publish cancellation history that selection cannot carry.
export const CANCELLED_SCOPE_MAX = 8 * 1024;
export const COMPLETED_TASKS_MAX = 4 * 1024;
// Closing carries cancellation reasons both in the reason and in unresolved.
// Allow two cancelled-scope budgets for the combined JSON, then check the
// actual archive and folded projection together before publication.
export const CLOSING_COMPLIANCE_INVENTORY_MAX = 2 * CANCELLED_SCOPE_MAX;
// Serialized review.unresolved (material assessments only). Six retained
// synthesis originals used up to 6,318 B; the closing envelope allows 8 KiB.
export const CLOSING_REVIEW_INVENTORY_MAX = 8 * 1024;
export const LOOP_SUMMARIES_MAX = 3;
export const LOOP_SUMMARY_TEXT_MAX = 512;
export const EXECUTE_PREVIEW_MAX = 8192;
export const EXECUTE_PREVIEW_TARGET_MIN = 6144;
export const EXECUTE_PREVIEW_TARGET_EXTRA = 2048;
export const BOARD_PREVIEW_ITEMS_MAX = 768;
export const REQUEST_PREVIEW_ITEMS_MAX = 2048;
// Each summary has four bounded JSON strings and fixed status/loop framing.
export const LOOP_SUMMARIES_BYTES_MAX = Buffer.byteLength(JSON.stringify(Array.from({ length: LOOP_SUMMARIES_MAX }, () => ({
  loop: Number.MAX_SAFE_INTEGER, status: "complete",
  gaps: "", review: "", compliance: "", rejection: "",
})))) + LOOP_SUMMARIES_MAX * 4 * (LOOP_SUMMARY_TEXT_MAX - 2);
// W is {value, reference, usage}. Six native samples used 1,585–2,063 B,
// including a 399 B reference and 92–103 B usage. Allow 18 KiB for the eight
// 2 KiB findings plus handoff, 4 KiB for work/remaining, and 1 KiB for the
// reference, accounting, optional 200-character continuation and JSON framing.
export const W_MAX = 23 * 1024;
// At most two {reference, agent, projection} entries cross the recovery wire.
// The original report does not cross that wire and is not subject to this cap.
export const TASK_REVIEW_PROJECTION_MAX = 8 * 1024;

// The incident drive's unladen launch projections are about 9.6, 18.5 and
// 25–27 KiB (a1, grouped a2 and a3). The ~8 KiB/attempt growth is report,
// usage and restore state, not inline intent bodies. A fourth such increment
// plus the 23 KiB worker and gate receipt exceeds the 60 KiB envelope.
export const A_max = 3;
const GATE_PAYLOAD_MAX = viewBudget(0); // Board view and packed gate evidence share this limit.
// Gate padding: 512 B for the receipt locator, head and store UUID (64-hex
// digests and a safe-integer sequence), plus 1 KiB for the fresh 768-byte
// Board preview page and its counters. Gate task and post IDs are sized below.
const GATE_OUT = GATE_PAYLOAD_MAX + 512 + 1024;
const maxSequence = Number.MAX_SAFE_INTEGER;
const maxStoreId = "f".repeat(36), maxHash = "f".repeat(64);
const maxHead = { seq: maxSequence, hash: maxHash };
// Repair gate replay carries the context locator. First-attempt replay also
// needs room for the original delta, without another child or script input.
const GATE_REPLAY_OUT = GATE_OUT + continuationBytes({ reviewContext: {
  deltaRef: { seq: maxSequence, digest: maxHash, contentDigest: maxHash },
  requestObservation: maxSequence,
} });
// The standalone delta has the gate payload's room because it carries no
// gate evidence. Both the patch and netChanged overflow can have locators.
const emptyDeltaPaths = { touched: [], netChanged: [] };
const maxTaskDeltaRef = {
  store: { storeId: maxStoreId, scope: `exec:${"f".repeat(128)}.e${maxSequence}`, seq: maxSequence },
  digest: maxHash,
};
const TASK_DELTA_OUT_FRAMING = continuationBytes({ ...emptyDeltaPaths, overflow: maxTaskDeltaRef,
  diff: { ...maxTaskDeltaRef, sha256: maxHash, bytes: maxSequence, lines: maxSequence, omitted: maxSequence },
  head: maxHead, storeId: maxStoreId, P: null,
}) - continuationBytes(emptyDeltaPaths);
export const TASK_DELTA_PATHS_MAX = GATE_PAYLOAD_MAX - TASK_DELTA_OUT_FRAMING;
// Close adds one 4 KiB wire request page (the early page is count-only).
// The extra 2 KiB is framing for the six grouped step keys (128 ASCII bytes
// each), the receipt and drain locators, seal/outcome and next baseline
// candidate/intent. Append validation measures the actual grouped projection.
const CLOSE_OUT = GATE_PAYLOAD_MAX + REQUEST_PAGE_MAX + 2048;
// The fold adds {id,tokens}: 36 UUID bytes plus ":0", up to 24 bytes for
// a finite token total (or null), and <34 bytes for property names/framing.
const USAGE_ENTRY = 96;
// Close replaces its predecessor fold. Allow 3 KiB for closeAttemptInput's
// checkpoint/intent, launch identity and attempt fields, and 2 KiB for the
// seal and drained unit result references. Gate evidence is in CLOSE_OUT,
// not here. Variable content already in P is measured; the append backstop
// and the staged pending-close sizing check use the actual producer output.
const FOLD_GROWTH = 3 * 1024 + 2 * 1024;
export const RESERVE: Readonly<Record<string, number>> = {
  // captureBaseline returns two candidate hashes; replay adds the intent and
  // head (safe-integer seq + 64-hex digest each), store UUID and discriminator.
  // Those fields and JSON framing fit in 512 B without another intent body.
  baseline: 512, gate: GATE_REPLAY_OUT, close: CLOSE_OUT,
  // Operation-row reserves cover these capped producers. Grouped preflight
  // measures the backlog/drain fields and wire framing together with the future P.
  selection: GROUPED_BOARD_VIEW_MAX + CANCELLED_SCOPE_MAX + REQUEST_PAGE_MAX + ACCEPTANCE_HISTORY_MAX +
    Math.max(GATE_TASK_MAX, COMPLETED_TASKS_MAX) + FINAL_ACCEPTANCE_MAX,
  // Ordinary advance drops acceptance; the closing archive budgets it separately.
  advance: GROUPED_BOARD_VIEW_MAX + CANCELLED_SCOPE_MAX + REQUEST_PAGE_MAX +
    LOOP_SUMMARIES_BYTES_MAX + ADVANCE_DEMAND_REPLAY_RESERVE,
  "task-review-recovery": GATE_OUT, // This projection already carries the delta in P.
};

export function continuationBytes(value: unknown) {
  return Buffer.byteLength(JSON.stringify(value));
}

export const progressHeaderBytes = 16, progressSampleBytes = 64;
export const taskProgressColumnMax = Math.ceil((progressHeaderBytes + 5 * progressSampleBytes) / 3) * 4;
export function packTaskProgress(progress: Task["progress"]) {
  const series = Buffer.alloc(progressHeaderBytes + progressSampleBytes * progress.last5.length);
  series.writeDoubleBE(progress.stalls ?? 0);
  series.writeDoubleBE(progress.nonImproving, 8);
  progress.last5.forEach(({ fingerprint, value, best, gatesPassed, gatesTotal }, i) => {
    if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error("Invalid task gate sample fingerprint");
    const offset = progressHeaderBytes + progressSampleBytes * i;
    series.write(fingerprint, offset, 32, "hex");
    [value, best, gatesPassed, gatesTotal].forEach((n, j) => series.writeDoubleBE(n ?? NaN, offset + 32 + 8 * j));
  });
  return series.toString("base64");
}

function packRemaining(value: string) {
  const packed = [Buffer.from(value, "utf16le").toString("base64")];
  return continuationBytes(packed) < continuationBytes(value) ? packed : value;
}
const settlementRemaining = "\x01".repeat(SETTLEMENT_REMAINING_UNITS); // Six JSON bytes per UTF-16 code unit.
const settlementRemainingBytes = continuationBytes(packRemaining(settlementRemaining));

function canPackProgress(progress: Task["progress"]) {
  return Object.keys(progress).every(key => ["last5", "stalls", "nonImproving"].includes(key)) &&
    progress.last5.every(sample => Object.keys(sample).length === 5);
}

export function selectedTaskProjection({ history: _history, progress, remaining, ...task }: Task) {
  // Director audit and stall decisions use the full backlog, not the task wire.
  // Optional or extended historical progress stays inline so its shape is exact.
  const packedProgress = progress.stalls !== undefined && canPackProgress(progress);
  return { ...task, progress: packedProgress ? packTaskProgress(progress) : progress, remaining: packRemaining(remaining) };
}

const largestSample = { value: -1.2345678901234567e-6, best: -1.2345678901234567e-6, // 25 JSON bytes per finite Number.
  fingerprint: "f".repeat(64), gatesPassed: Number.MAX_SAFE_INTEGER, gatesTotal: Number.MAX_SAFE_INTEGER };
const largestSampleBytes = continuationBytes(largestSample);

export function selectedTaskBudgetBytes(task: Task) {
  const selected = selectedTaskProjection(task);
  const { progress, remaining } = selected;
  const progressMax = canPackProgress(task.progress) ? taskProgressColumnMax + 2 :
    continuationBytes({ ...task.progress, nonImproving: Number.MAX_SAFE_INTEGER, stalls: Number.MAX_SAFE_INTEGER,
      last5: Array.from({ length: 5 }, (_, i) => {
        const sample = task.progress.last5[i];
        return sample && continuationBytes(sample) > largestSampleBytes ? sample : largestSample;
      }) });
  return continuationBytes(selected) + Math.max(0, settlementRemainingBytes - continuationBytes(remaining)) +
    Math.max(0, progressMax - continuationBytes(progress));
}

// Both task progress fields share the existing fixed-width gate wire. These
// decoders also run in the sandbox, which has neither Buffer nor atob.
export function decodeExecuteColumn(encoded: unknown, max: number) {
  if (typeof encoded !== "string" || encoded.length > max ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 !== 0)
    throw new Error("Invalid packed task column.");
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const data = new Uint8Array(Math.floor(encoded.replace(/=+$/, "").length * 6 / 8));
  let pending = 0, bits = 0, i = 0;
  for (const char of encoded.replace(/=+$/, "")) {
    pending = (pending << 6) | alphabet.indexOf(char);
    bits += 6;
    if (bits >= 8) data[i++] = pending >> (bits -= 8);
  }
  return new DataView(data.buffer);
}

export function readPackedTaskProgress(encoded: unknown): Task["progress"] {
  const series = decodeExecuteColumn(encoded, taskProgressColumnMax);
  if (series.byteLength < progressHeaderBytes || (series.byteLength - progressHeaderBytes) % progressSampleBytes)
    throw new Error("Invalid packed task progress.");
  const last5 = [];
  for (let offset = progressHeaderBytes; offset < series.byteLength; offset += progressSampleBytes) {
    const fingerprint = Array.from(new Uint8Array(series.buffer, offset, 32), byte => byte.toString(16).padStart(2, "0")).join("");
    const value = series.getFloat64(offset + 32), best = series.getFloat64(offset + 40);
    last5.push({ fingerprint, value: Number.isNaN(value) ? null : value, best: Number.isNaN(best) ? null : best,
      gatesPassed: series.getFloat64(offset + 48), gatesTotal: series.getFloat64(offset + 56) });
  }
  return { stalls: series.getFloat64(0), nonImproving: series.getFloat64(8), last5 };
}

export function unpackSelectedTask<T extends { progress?: unknown; remaining?: unknown }>(task: T | null | undefined) {
  if (!task) return task;
  let { progress, remaining } = task;
  if (typeof progress === "string") progress = readPackedTaskProgress(progress);
  if (Array.isArray(remaining)) {
    const data = decodeExecuteColumn(remaining[0], SELECTED_TASK_MAX);
    if (remaining.length !== 1 || data.byteLength % 2) throw new Error("Invalid packed task remaining.");
    remaining = Array.from({ length: data.byteLength / 2 }, (_, i) => String.fromCharCode(data.getUint16(2 * i, true))).join("");
  }
  return progress === task.progress && remaining === task.remaining ? task : { ...task, progress, remaining };
}

export function sharedCloseReserve(view: unknown, gateLink: unknown) {
  // P already carries the folded gate. Charge the exact fresh view and link;
  // the raw gate metadata can be larger than standalone gate's packed wire.
  return CLOSE_OUT - GATE_PAYLOAD_MAX + continuationBytes(view) + continuationBytes(gateLink);
}

export function assertContinuationFits(operation: string, projection: unknown, reserve = RESERVE[operation] ?? 0) {
  const total = continuationBytes(projection) + reserve;
  if (total > EXECUTE_TRANSPORT_MAX)
    throwContinuationBudget(operation, `Projection and reserved output use ${total} UTF-8 bytes; limit is ${EXECUTE_TRANSPORT_MAX}.`);
  return total;
}

export function assertAttemptBudget(attempt: number) {
  if (attempt > A_max) throwContinuationBudget("baseline", `Attempt ${attempt} exceeds the slot maximum of ${A_max}.`);
}

export function successorCloseReserve(folded: Record<string, unknown> | undefined, baseline?: {
  view?: unknown; intentions?: unknown; receiptReference?: unknown;
}) {
  // Close replaces the preceding fold's attempt/gate/seal evidence, or the
  // standalone baseline's view, pending drain and predecessor receipt reference.
  const replaced = folded ? ["gate", "worker", "seal", "attempt", "drained"].map(key => folded[key]) :
    [baseline?.view, baseline?.intentions, baseline?.receiptReference];
  return FOLD_GROWTH + CLOSE_OUT - replaced.reduce<number>((sum, value) =>
    sum + (value === undefined ? 0 : continuationBytes(value)), 0);
}

type WorkerLaunchProjection = {
  prompt: { selectedTask?: { id: string; gates?: { id: string; timeoutMs?: number }[]; metric?: unknown; progress?: unknown } | null; execution?: {
    continuation?: { view?: { posts: { id: number }[] }; intentions?: unknown; metricSeries?: unknown; receiptReference?: unknown };
    foldedContinuation?: Record<string, unknown>;
  } };
};

export function gateTaskProgressSource(P: WorkerLaunchProjection | undefined) {
  const { selectedTask, execution } = P?.prompt ?? {};
  const folded = (execution?.foldedContinuation?.gate as { receipt?: { progress?: unknown } } | undefined)?.receipt?.progress;
  if (folded !== undefined) return { path: ["P", "prompt", "execution", "foldedContinuation", "gate", "receipt", "progress"], value: folded };
  if (execution?.continuation?.metricSeries !== undefined)
    return { path: ["P", "prompt", "execution", "continuation", "metricSeries"], value: execution.continuation.metricSeries };
  return { path: ["P", "prompt", "selectedTask", "progress"], value: unpackSelectedTask(selectedTask)?.progress };
}

export function assertWorkerLaunchBudget(attempt: number, projection: WorkerLaunchProjection,
  launchView?: { posts: { id: number }[] }, gateWorkerCredit = 0) {
  assertAttemptBudget(attempt);
  const { selectedTask, execution } = projection.prompt;
  const gateDefinitions = selectedTask?.gates ?? [];
  const baseline = execution?.continuation;
  const folded = execution?.foldedContinuation;
  const progress = gateTaskProgressSource(projection);
  // The successor takes its metric from the selected task and its starting
  // progress from the preceding close, standalone baseline, or selection.
  // Gate replay shares those inputs and its definitions by digest.
  // The standalone delta's head and store framing already pay for the inline member.
  const gate = GATE_REPLAY_OUT + (attempt === 1 ? GATE_PAYLOAD_MAX : 0) + continuationBytes({
    gateTask: { id: selectedTask?.id,
      gates: { same: ["P", "prompt", "selectedTask", "gates", "withTimeouts"], digest: "f".repeat(64) },
      timeouts: gateDefinitions.map(() => Number.MAX_SAFE_INTEGER),
      metric: selectedTask?.metric == null ? selectedTask?.metric :
        { same: ["P", "prompt", "selectedTask", "metric"], digest: "f".repeat(64) },
      progress: progress.value === undefined ? undefined : { same: progress.path, digest: "f".repeat(64) } },
    boardPostIds: (launchView ?? baseline?.view)?.posts?.map(post => post.id) ?? [],
  });
  // A successor's gate replaces the predecessor decision with its close reference.
  return assertContinuationFits("baseline", projection, W_MAX + USAGE_ENTRY +
    Math.max(gate - gateWorkerCredit, successorCloseReserve(folded, baseline)));
}

export const CONTINUATION_BUDGET_PREFIX = "execute-continuation-budget:";
export type ContinuationBudgetCode = `${typeof CONTINUATION_BUDGET_PREFIX}${string}`;
const OP_MAX = 32;
export const CONTINUATION_BUDGET_CODE_MAX = CONTINUATION_BUDGET_PREFIX.length + OP_MAX;
export const CONTINUATION_BUDGET_CODE_PATTERN = `^${CONTINUATION_BUDGET_PREFIX}[a-z][a-z0-9-]{0,${OP_MAX - 1}}(?![\\s\\S])`;

export function isContinuationBudgetCode(code: unknown): code is ContinuationBudgetCode {
  return typeof code === "string" && new RegExp(CONTINUATION_BUDGET_CODE_PATTERN).test(code);
}

export function continuationBudgetThrower(ErrorType: typeof StoreError) {
  return function throwContinuationBudget(op: string, reason: string): never {
    const code = `${CONTINUATION_BUDGET_PREFIX}${op}` as const;
    throw new ErrorType(code, `${code}: ${reason}`);
  };
}
export const throwContinuationBudget: (op: string, reason: string) => never = continuationBudgetThrower(StoreError);

function* finalAcceptanceBudgetViolations(commands: readonly { id?: unknown }[]) {
  if (commands.length > FINAL_ACCEPTANCE_COUNT_MAX)
    yield `Final acceptance has ${commands.length} commands; maximum is ${FINAL_ACCEPTANCE_COUNT_MAX}`;
  // Only IDs reach the final gate receipt; selection and closing advance carry
  // the definitions, including their metadata.
  const idBytes = commands.reduce((sum, command) => sum +
    (typeof command?.id === "string" ? continuationBytes(command.id) : 0), 0);
  if (idBytes > FINAL_ACCEPTANCE_ID_BYTES_MAX)
    yield `Final acceptance IDs use ${idBytes} serialized UTF-8 bytes; maximum is ${FINAL_ACCEPTANCE_ID_BYTES_MAX}`;
  const bytes = continuationBytes(commands);
  if (bytes > FINAL_ACCEPTANCE_MAX)
    yield `Final acceptance definitions use ${bytes} serialized UTF-8 bytes; maximum is ${FINAL_ACCEPTANCE_MAX}`;
}

export function assertFinalAcceptanceBudget(op: "backlog" | "gate", commands: readonly { id?: unknown }[]) {
  for (const reason of finalAcceptanceBudgetViolations(commands)) throwContinuationBudget(op, `${reason}.`);
}

export function assertFinalAcceptanceSelectionBudget(commands: readonly { id?: unknown }[]) {
  const reasons = [...finalAcceptanceBudgetViolations(commands)];
  if (reasons.length)
    throw Object.assign(new Error(`${reasons.join("; ")}; replace acceptance within these limits (merge commands).`), { selectionRejected: true });
}

export function finalAcceptanceSelectionBudgetScript() {
  return `const FINAL_ACCEPTANCE_COUNT_MAX = ${FINAL_ACCEPTANCE_COUNT_MAX};
const FINAL_ACCEPTANCE_ID_BYTES_MAX = ${FINAL_ACCEPTANCE_ID_BYTES_MAX};
const FINAL_ACCEPTANCE_MAX = ${FINAL_ACCEPTANCE_MAX};
const continuationBytes = value => utf8Bytes(JSON.stringify(value));
${finalAcceptanceBudgetViolations.toString()}
${assertFinalAcceptanceSelectionBudget.toString()}`;
}

export function assertClosingComplianceBudget({ reason, unresolved }: { reason?: unknown; unresolved?: unknown }) {
  // This check also runs in the workflow sandbox, which has no Buffer.
  const bytes = encodeURIComponent(JSON.stringify({ reason, unresolved })).replace(/%[0-9A-F]{2}|[^%]/g, "x").length;
  if (bytes > CLOSING_COMPLIANCE_INVENTORY_MAX)
    throwContinuationBudget("advance", `Closing compliance inventory uses ${bytes} UTF-8 bytes; limit is ${CLOSING_COMPLIANCE_INVENTORY_MAX}.`);
}

export function assertDemandObservationBudget(bytes: number) {
  if (bytes > DEMAND_OBSERVATION_MAX)
    throwContinuationBudget("advance", `Demand observation uses ${bytes} UTF-8 bytes; limit is ${DEMAND_OBSERVATION_MAX}.`);
}

export function assertTaskReviewProjectionBudget(bytes: number) {
  if (bytes > TASK_REVIEW_PROJECTION_MAX)
    throwContinuationBudget("task-review-recovery", `Task review recovery projection uses ${bytes} UTF-8 bytes; limit is ${TASK_REVIEW_PROJECTION_MAX}.`);
}
