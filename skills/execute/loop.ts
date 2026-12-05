import { createRequire } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { readContextPeak, type CheckpointIntent } from "../../extensions/execute-checkpoint.ts";
import { checkoutEvidence } from "../../extensions/spec-plans.ts";
import { repositoryIdentity } from "../../extensions/board/workspace.ts";
import { EXECUTE_TASK_GATES_MAX } from "../../extensions/execute-cursor.ts";
import { executionStatePath } from "../../extensions/execute-state.ts";
import { readNativeSettlement, workerResumeFromBaseline } from "../../extensions/execute-retained.ts";
import { MAX_GATE_LOG_BYTES, PitakoStore, StoreError, type VerifiedStoreRecord } from "../../extensions/pitako-store.ts";
import { pitakoAgentFamily } from "../agent-names.mjs";
import { workerResumeConflict } from "./halt-evidence.mjs";
import { openBoard, viewEntry, viewBudget, GATE_RESERVE, BINDING_BAND_BYTES, BOARD_VIEW_AUTHORITY, type Board, type Post } from "../../extensions/board/store.ts";
import { ACCEPTANCE_HISTORY_ENTRIES_MAX, ACCEPTANCE_HISTORY_MAX, CANCELLED_SCOPE_MAX, COMPLETED_TASKS_MAX, GATE_TASK_MAX, GROUPED_BOARD_VIEW_MAX,
  SELECTED_TASK_MAX, W_MAX, assertFinalAcceptanceBudget, assertFinalAcceptanceSelectionBudget, decodeExecuteColumn, isContinuationBudgetCode, packTaskProgress, readPackedTaskProgress, selectedTaskBudgetBytes, throwContinuationBudget } from "./budget.ts";

const require = createRequire(import.meta.url);
const { canonicalDigest } = require("../../extensions/canonical.mjs") as { canonicalDigest(value: unknown): string };
const { safePath } = require("../../extensions/hash-ledger.mjs") as { safePath(file: string): string };

export type Command = { id: string; command: string; cwd: string; timeoutMs: number; verifies?: number[] };
export type AcceptanceCommand = Omit<Command, "timeoutMs"> & { exception?: { humanRef: number; reason: string } };
export type Metric = { command: string; unit: string; target: number };
export type Sample = { value: number | null; best: number | null; fingerprint: string; gatesPassed: number; gatesTotal: number };
export type Progress = { nonImproving: number; last5: Sample[]; stalls?: number };
export type Task = {
  id: string; title?: string; goal: string; expectedResult: string; status: "pending" | "done" | "obsolete" | "blocked";
  origin: { kind: "spec" | "director" | "final-phase" | "human"; ref: string };
  specRefs: string[]; dependsOn: string[]; gates: Command[]; metric: Metric | null; parent: string | null;
  remaining: string; progress: Progress;
  history: { invocation: string; loop: number; event: string; reason: string; definitionDigest?: string }[];
};
export type StallDecision = { taskId: string; metricSeries: Sample[]; diagnoses: string[] };
function definitionDigest({ goal, expectedResult, gates, metric, dependsOn }: Task) {
  return canonicalDigest({ goal, expectedResult, gates, metric, dependsOn });
}
function stallDecision(backlog: Backlog, invocation: string, loop: number, taskId?: string): StallDecision | null {
  const task = backlog.tasks.find(t => t.id === taskId);
  return task && (task.progress.stalls ?? 0) >= 2 &&
    task.history.some(h => h.event === "stall" && h.invocation === invocation && h.loop === loop) ? { taskId: task.id, metricSeries: task.progress.last5,
    diagnoses: task.history.filter(h => h.event === "stall").map(h => h.reason) } : null;
}
export type Authority = { specDigest: string; amendmentDigests: string[] };
export type AcceptanceHistory = { invocation: string; loop: number; kind: "init" | "replace" | "human"; reason: string; digest: string };
export type Backlog = { version: 1; acceptanceHistory: AcceptanceHistory[]; specId: string; authority: Authority;
  acceptance: AcceptanceCommand[]; lastApplied: { key: string; requestDigest: string; contentDigest: string } | null; tasks: Task[] };
export const TASK_UPDATE_KEYS = ["goal", "expectedResult", "specRefs", "dependsOn", "gates", "metric", "remaining", "title"] as const;
export type Change = { kind: "add"; task: Task; reason: string } |
  { kind: "split"; id: string; tasks: Task[]; reason: string } |
  { kind: "obsolete"; id: string; reason: string } |
  { kind: "update"; id: string; patch: Partial<Pick<Task, typeof TASK_UPDATE_KEYS[number]>>; reason: string };
export type Selection = { select: string | null; changes: Change[]; reason: string; acceptance?: Backlog["acceptance"] };
export type BoardView = { topicId: number; authority: string; posts: (Pick<Post, "id" | "type" | "content" | "metadata"> & Partial<Pick<Post, "author" | "createdAt">>)[]; omitted: number };
export type GateResult = { id: string; status: "pass" | "fail" | "timeout" | "error"; exit: number | null; ms: number; tail: string; logRef: string };
type WorkerProducer = { key: string; runId: string; lineage?: { key: string; runId: string; observation: { seq: number; digest: string } } };
type AcceptanceGateRef = { loop: number; gateKey: string };
export type FinalAcceptance = AcceptanceGateRef & { candidate: { head: string; fingerprint: string };
  exec: Command[]; results: GateResult[] };
export type GateReceipt = { before: Pick<ReturnType<typeof checkoutEvidence>, "head" | "fingerprint">; after: Pick<ReturnType<typeof checkoutEvidence>, "head" | "fingerprint">;
  mutated: boolean; gates: GateResult[]; metric: { value: number | null; error: string | null; logRef: string } | null;
  progress: Progress; stalled: boolean; contextPeak?: number | null; view: BoardView; reused?: AcceptanceGateRef; rerunOf?: AcceptanceGateRef;
  workerOriginal?: WorkerProducer & { path: string; sha256: string } };
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

// The reserve is what remains after the full binding band and its Board envelope.
// Only the task wire may omit IDs (already bound by the ordered request), tails
// and the worker path (carried by the enclosing transport). Store records keep
// the full diagnostic and blob digests.
// At 16 gates and five samples these two base64 columns cost 920 + 448 bytes,
// leaving the rest of GATE_RESERVE for checkout, metric and scalar fields.
export function taskGateWire<T extends GateReceipt>(receipt: T) {
  const { before, after, mutated, gates, metric, progress, stalled, contextPeak, view, workerOriginal, ...envelope } = receipt;
  const payload = { before, after, mutated, gates, metric, progress, stalled, contextPeak, view };
  const size = bytes({ ...payload, workerOriginal });
  if (gates.length > EXECUTE_TASK_GATES_MAX ||
      size <= viewBudget(0) || size - bytes(view) <= GATE_RESERVE) return receipt;
  const results = Buffer.alloc(43 * gates.length);
  gates.forEach(({ status, exit, ms, logRef }, i) => {
    assert(digest(logRef), "Invalid task gate log digest");
    const offset = 43 * i;
    results[offset] = ["pass", "fail", "timeout", "error"].indexOf(status);
    results.writeInt16BE(exit ?? -1, offset + 1);
    results.writeDoubleBE(ms, offset + 3);
    results.write(logRef, offset + 11, 32, "hex");
  });
  return { ...envelope, ...payload, gates: results.toString("base64"), progress: packTaskProgress(progress) };
}

/** Pure decoder embedded in the workflow sandbox (no Buffer or filesystem). */
export function taskGateWireReader(decode: typeof decodeExecuteColumn, readProgress: typeof readPackedTaskProgress) {
  return function readTaskGateWire<T extends { gates?: unknown; progress?: unknown }>(
    receipt: T, definitions: readonly Pick<Command, "id">[], workerOriginal?: GateReceipt["workerOriginal"],
  ) {
    if (typeof receipt?.gates !== "string") return receipt;
    const hex = (view: DataView, offset: number) => Array.from(
      new Uint8Array(view.buffer, offset, 32), byte => byte.toString(16).padStart(2, "0"),
    ).join("");
    const results = decode(receipt.gates, 920);
    if (results.byteLength !== 0 && results.byteLength !== 43 * definitions.length)
      throw new Error("Invalid packed task gate receipt.");
    const gates = results.byteLength === 0 ? [] : definitions.map(({ id }, i) => {
      const offset = 43 * i, exit = results.getInt16(offset + 1);
      return { id, status: ["pass", "fail", "timeout", "error"][results.getUint8(offset)],
        exit: exit === -1 ? null : exit, ms: results.getFloat64(offset + 3), tail: "", logRef: hex(results, offset + 11) };
    });
    return { ...receipt, gates, progress: readProgress(receipt.progress),
      ...(workerOriginal ? { workerOriginal } : {}) };
  };
}

export const readTaskGateWire = taskGateWireReader(decodeExecuteColumn, readPackedTaskProgress);

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
function assert(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
const text = (value: unknown): value is string => typeof value === "string" && !!value.trim() && !value.includes("\0");
const title = (value: unknown): value is string => text(value) && value.length <= 80;
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(text);
const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
function key(value: unknown): asserts value is string { assert(typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) && !value.includes(".."), "Invalid loop key"); }
function command(value: unknown, timed: boolean) {
  assert(record(value) && text(value.id) && text(value.command) && text(value.cwd) && (!timed || Number.isSafeInteger(value.timeoutMs) && Number(value.timeoutMs) > 0 && Number(value.timeoutMs) <= 2147483647), "Invalid gate command");
  assert(value.verifies === undefined || Array.isArray(value.verifies) && value.verifies.every(n => Number.isSafeInteger(n) && Number(n) > 0), "Invalid gate verifies: expected positive criterion integers");
}
function authority(value: unknown) {
  assert(record(value) && digest(value.specDigest) && Array.isArray(value.amendmentDigests) && value.amendmentDigests.every(digest), "Invalid backlog authority");
}
function validateGateTaskBudget(taskId: unknown, gates: unknown) {
  if (typeof taskId !== "string" || !Array.isArray(gates)) return;
  const gateBytes = bytes(gates);
  if (gateBytes > GATE_TASK_MAX)
    throwContinuationBudget("backlog", `Task ${taskId} gate definitions use ${gateBytes} UTF-8 bytes; maximum is ${GATE_TASK_MAX}.`);
}
export function validateSelectionGateBudget(director: unknown) {
  if (!record(director) || !Array.isArray(director.changes)) return;
  const checkTask = (task: unknown) => {
    if (record(task)) validateGateTaskBudget(task.id, task.gates);
  };
  for (const change of director.changes) {
    if (!record(change)) continue;
    if (change.kind === "add") checkTask(change.task);
    else if (change.kind === "split" && Array.isArray(change.tasks)) change.tasks.forEach(checkTask);
    else if (change.kind === "update" && record(change.patch)) validateGateTaskBudget(change.id, change.patch.gates);
  }
}
function validateAcceptanceHistoryBudget(history: AcceptanceHistory[]) {
  if (history.length > ACCEPTANCE_HISTORY_ENTRIES_MAX)
    throwContinuationBudget("backlog", `acceptanceHistory has ${history.length} entries; maximum is ${ACCEPTANCE_HISTORY_ENTRIES_MAX}.`);
  const size = bytes(history);
  if (size > ACCEPTANCE_HISTORY_MAX)
    throwContinuationBudget("backlog", `acceptanceHistory uses ${size} UTF-8 bytes; maximum is ${ACCEPTANCE_HISTORY_MAX}.`);
}
// Used before grouped effects and again at the backlog writer. Preflight and
// publication must account for the same human audit and director replacement.
export function nextAcceptanceHistory(backlog: Backlog | null, input: {
  invocation?: string; loop?: number; director?: Selection; acceptance?: Backlog["acceptance"];
}) {
  const entries = backlog?.acceptanceHistory ?? [];
  const history = [...entries];
  const invocation = input.invocation ?? "prepare", loop = input.loop ?? 1;
  const digest = backlog ? canonicalDigest(backlog.acceptance) : null;
  if (digest && entries.at(-1)?.digest !== digest)
    history.push({ invocation, loop, kind: "human", reason: "Acceptance list edited outside workflow apply", digest });
  const acceptance = input.director?.acceptance ?? input.acceptance;
  const reason = input.director?.reason;
  if (Array.isArray(acceptance) && text(reason)) {
    const replacement = canonicalDigest(acceptance);
    if (replacement !== digest)
      history.push({ invocation, loop, kind: backlog ? "replace" : "init", reason, digest: replacement });
  }
  const retained = history.length === entries.length ? entries : history.slice(-ACCEPTANCE_HISTORY_ENTRIES_MAX);
  validateAcceptanceHistoryBudget(retained);
  return retained;
}
export function validateBacklog(value: unknown): asserts value is Backlog {
  assert(record(value) && value.version === 1, "Expected backlog version 1"); key(value.specId); authority(value.authority);
  assert(value.lastApplied === null || record(value.lastApplied) && text(value.lastApplied.key) && digest(value.lastApplied.requestDigest) && digest(value.lastApplied.contentDigest), "Invalid lastApplied");
  assert(Array.isArray(value.acceptance), "Invalid acceptance commands"); value.acceptance.forEach(c => {
    command(c, false);
    assert(c.exception === undefined || record(c.exception) && Number.isSafeInteger(c.exception.humanRef) && Number(c.exception.humanRef) > 0 && text(c.exception.reason), "Invalid acceptance exception: expected positive humanRef and reason");
  });
  assert(Array.isArray(value.acceptanceHistory), "Invalid acceptanceHistory");
  validateAcceptanceHistoryBudget(value.acceptanceHistory);
  for (const entry of value.acceptanceHistory) assert(record(entry) && text(entry.invocation) && Number.isSafeInteger(entry.loop) && Number(entry.loop) >= 1 &&
    ["init", "replace", "human"].includes(String(entry.kind)) && text(entry.reason) && digest(entry.digest), "Invalid acceptance history entry");
  assert(Array.isArray(value.tasks), "Invalid tasks");
  const ids = new Set<string>();
  for (const task of value.tasks) {
    assert(record(task), "Invalid task"); key(task.id); assert(!ids.has(task.id), `Duplicate task ID ${task.id}`); ids.add(task.id);
    assert(task.title === undefined || title(task.title), `Invalid title for ${task.id}: expected non-empty text of at most 80 characters`);
    assert(text(task.goal) && text(task.expectedResult) && ["pending", "done", "obsolete", "blocked"].includes(String(task.status)), `Invalid task ${task.id}`);
    assert(record(task.origin) && ["spec", "director", "final-phase", "human"].includes(String(task.origin.kind)) && text(task.origin.ref), `Invalid origin for ${task.id}`);
    assert(strings(task.specRefs) && strings(task.dependsOn), `Invalid references for ${task.id}`);
    assert(Array.isArray(task.gates), `Invalid gates for ${task.id}`); task.gates.forEach(c => command(c, true));
    assert(task.gates.length <= EXECUTE_TASK_GATES_MAX,
      `Task ${task.id} has ${task.gates.length} gates; maximum is ${EXECUTE_TASK_GATES_MAX}`);
    assert(new Set(task.gates.map(c => c.id)).size === task.gates.length, `Duplicate gates for ${task.id}`);
    validateGateTaskBudget(task.id, task.gates);
    assert(task.metric === null || record(task.metric) && text(task.metric.command) && text(task.metric.unit) && typeof task.metric.target === "number" && Number.isFinite(task.metric.target), `Invalid metric for ${task.id}`);
    assert(task.parent === null || text(task.parent), `Invalid parent for ${task.id}`);
    assert(typeof task.remaining === "string" && Buffer.byteLength(task.remaining) <= 1024, `Invalid remaining for ${task.id}`);
    const p = task.progress;
    assert(record(p) && Number.isSafeInteger(p.nonImproving) && Number(p.nonImproving) >= 0 && Array.isArray(p.last5) && p.last5.length <= 5, `Invalid progress for ${task.id}`);
    assert(p.stalls === undefined || Number.isSafeInteger(p.stalls) && Number(p.stalls) >= 0, `Invalid stalls for ${task.id}`);
    for (const s of p.last5) assert(record(s) && (s.value === null || typeof s.value === "number" && Number.isFinite(s.value)) &&
      (s.best === null || typeof s.best === "number" && Number.isFinite(s.best)) && digest(s.fingerprint) &&
      Number.isSafeInteger(s.gatesPassed) && Number(s.gatesPassed) >= 0 && Number.isSafeInteger(s.gatesTotal) && Number(s.gatesTotal) >= Number(s.gatesPassed), `Invalid sample for ${task.id}`);
    assert(Array.isArray(task.history) && task.history.length <= 8, `Invalid history for ${task.id}`);
    for (const h of task.history) assert(record(h) && text(h.invocation) && Number.isSafeInteger(h.loop) && Number(h.loop) >= 1 && text(h.event) && text(h.reason) &&
      (h.definitionDigest === undefined || digest(h.definitionDigest)) && (h.event !== "stall" || digest(h.definitionDigest)), `Invalid history entry for ${task.id}`);
    // Tombstones and ungated findings cannot enter the selected-task wire.
    if (task.gates.length && (task.status === "pending" || task.status === "blocked")) {
      const selectedBytes = selectedTaskBudgetBytes(task as unknown as Task);
      if (selectedBytes > SELECTED_TASK_MAX)
        throwContinuationBudget("backlog", `Task ${task.id} uses ${selectedBytes} UTF-8 bytes with settlement reserve; maximum is ${SELECTED_TASK_MAX}.`);
    }
  }
  for (const task of value.tasks as Task[]) {
    for (const entry of task.history.filter(h => ["cancel", "late-cancel"].includes(h.event))) {
      let cancel: unknown; try { cancel = JSON.parse(entry.reason); } catch { throw new Error(`Invalid cancellation history for ${task.id}`); }
      assert(record(cancel) && cancel.taskId === task.id && text(cancel.requestId) && text(cancel.origin) &&
        ["cancel", "delete"].includes(String(cancel.kind)) && text(cancel.reason), `Invalid cancellation history for ${task.id}`);
    }
    assert(task.dependsOn.every(id => ids.has(id) && id !== task.id), `Unknown/self dependency for ${task.id}`);
    assert(task.parent === null || ids.has(task.parent) && task.parent !== task.id, `Unknown/self parent for ${task.id}`);
  }
}
export function backlogPath(root: string, specId: string) { key(specId); return safePath(path.join(root, ".pitako/backlog", `${specId}.json`)); }
export function readBacklog(root: string, specId: string) {
  const file = backlogPath(root, specId);
  try {
    const raw = readFileSync(file, "utf8"), backlog: unknown = JSON.parse(raw);
    validateBacklog(backlog); assert(backlog.specId === specId, "specId mismatch");
    return { path: file, digest: hash(raw), backlog };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path: file, digest: null, backlog: null };
    if (error instanceof StoreError) throw new StoreError(error.code, `${error.message} (${file})`, error.recovery);
    throw new Error(`${file}: ${error instanceof Error ? error.message : error}`);
  }
}
export function topicOwner(root: string, specId: string) { key(specId); return `execute:${specId}:${hash(realpathSync(root)).slice(0, 16)}`; }
function assertViewFits(ok: boolean, message: string, topicId: number): void {
  if (!ok) throw Object.assign(new Error(message), { viewOverflow: true, topicId });
}
export function boardView(board: Board, workspace: string, topicId: number, { taskId, maxBytes = GROUPED_BOARD_VIEW_MAX, doneTaskIds = [] }: { taskId?: string; maxBytes?: number; doneTaskIds?: readonly string[] } = {}): BoardView {
  const posts: Post[] = [];
  let beforePostId: number | undefined;
  do {
    const page = board.readTopic(workspace, topicId, { limit: 100, ...(beforePostId ? { beforePostId } : {}) });
    posts.push(...page.posts); if (!page.hasOlder) break;
    beforePostId = page.posts[0]!.id;
  } while (true);
  posts.sort((a, b) => b.id - a.id);
  const superseded = new Set<number>();
  for (const p of posts) {
    const refs = Array.isArray(p.metadata?.supersedes) ? p.metadata.supersedes : [p.metadata?.supersedes];
    for (const ref of refs) if (posts.some(old => old.id === ref && old.id < p.id && old.type === p.type)) superseded.add(ref as number);
  }
  const relevant = posts.filter(p => !superseded.has(p.id) && (p.type === "HUMAN" || p.type === "DECISION" || p.type === "FINDING" && (taskId ? !p.metadata?.taskId || p.metadata.taskId === taskId : !doneTaskIds.includes(p.metadata?.taskId as string)) || p.type === "HANDOFF" && taskId && p.metadata?.taskId === taskId));
  const project = viewEntry;
  const binding = relevant.filter(p => p.type === "HUMAN" || p.type === "DECISION").map(project);
  assertViewFits(bytes(binding) <= BINDING_BAND_BYTES, "HUMAN + DECISION overflow: ask the human to consolidate current Board HUMAN rulings and decisions", topicId);
  const view: BoardView = { topicId, authority: BOARD_VIEW_AUTHORITY, posts: [...binding], omitted: relevant.length - binding.length };
  assertViewFits(bytes(view) <= maxBytes, "HUMAN + DECISION overflow: Board view cannot retain binding rules; human consolidation required", topicId);
  for (const p of relevant.filter(p => p.type !== "HUMAN" && p.type !== "DECISION")) {
    const entry = project(p); view.posts.push(entry); view.omitted--;
    if (bytes(view) > maxBytes) { view.posts.pop(); view.omitted++; }
  }
  view.posts.sort((a, b) => b.id - a.id);
  return view;
}
async function withBoard<T>(root: string, specId: string, dbPath: string | undefined, run: (board: Board, workspace: string, topicId: number) => T | Promise<T>): Promise<T> {
  const board = await openBoard(dbPath);
  try {
    const workspace = repositoryIdentity(root);
    const topic = board.ensureOwnedTopic(workspace, topicOwner(root, specId), { title: `Execute ${specId}` });
    return await run(board, workspace, topic.id);
  } finally { board.close(); }
}
export async function currentHumanPostIds(input: { root: string; specId: string; dbPath?: string }) {
  return withBoard(input.root, input.specId, input.dbPath, (board, workspace, topicId) =>
    boardView(board, workspace, topicId).posts.filter(post => post.type === "HUMAN").map(post => post.id));
}
export async function selectedBoardView(input: { root: string; specId: string; dbPath?: string }, taskId: string) {
  return withBoard(input.root, input.specId, input.dbPath, (board, workspace, topicId) =>
    boardView(board, workspace, topicId, { taskId }));
}
function validateAcceptanceExceptions(acceptance: Backlog["acceptance"], currentHumanIds: number[] | null = []) {
  try {
    assert(acceptance.some(command => command.exception === undefined), "Acceptance requires at least one blocking command");
    for (const command of acceptance) if (command.exception !== undefined) {
      const exception = command.exception;
      assert(record(exception) && Number.isSafeInteger(exception.humanRef) && exception.humanRef > 0 && text(exception.reason), "Invalid acceptance exception: expected positive humanRef and reason");
      assert(currentHumanIds === null || currentHumanIds.includes(exception.humanRef), `Acceptance exception ${command.id}: humanRef ${exception.humanRef} is not a current HUMAN of this topic`);
    }
  } catch (error) { throw Object.assign(error as Error, { selectionRejected: true }); }
}
export async function prepare(input: { root: string; specId: string; previousConfirmedUnit: string | null; expectedDigest?: string | null;
  dbPath?: string; taskId?: string; invocation?: string; loop?: number }, selectedView?: BoardView) {
  let state = readBacklog(input.root, input.specId);
  assert(input.expectedDigest === undefined || state.digest === input.expectedDigest, `backlog-conflict: ${state.path}`);
  const excluded = state.backlog ? cancelledScope(state.backlog, "advance") : [];
  if (state.backlog) {
    const acceptanceHistory = nextAcceptanceHistory(state.backlog, { invocation: input.invocation, loop: input.loop });
    if (acceptanceHistory !== state.backlog.acceptanceHistory) {
      state.backlog.acceptanceHistory = acceptanceHistory;
      state.backlog.lastApplied = null;
      const written = writeBacklog(input.root, state, state.backlog);
      state = { ...state, ...written };
    }
  }
  const lastConfirmedUnit = state.backlog?.tasks.some(t => t.id === input.previousConfirmedUnit && t.status === "done") ? input.previousConfirmedUnit : null;
  const view = selectedView ?? await withBoard(input.root, input.specId, input.dbPath, (board, workspace, topicId) =>
    boardView(board, workspace, topicId, { taskId: input.taskId, doneTaskIds: state.backlog?.tasks.filter(t => t.status === "done").map(t => t.id) }));
  return { ...state, cancelledScope: excluded, view, lastConfirmedUnit };
}
function selectTask(backlog: Backlog, selected: string | null, currentHumanIds?: number[] | null) {
  assertFinalAcceptanceSelectionBudget(backlog.acceptance);
  if (selected === null) { assert(!backlog.tasks.some(t => t.status === "pending" || t.status === "blocked"), "Invalid final selection: unfinished tasks remain"); assert(backlog.acceptance.length > 0, "Final phase requires non-empty acceptance commands"); validateAcceptanceExceptions(backlog.acceptance, currentHumanIds); return null; }
  const task = backlog.tasks.find(t => t.id === selected);
  assert(task && task.status === "pending", "Selected task must be pending");
  assert(task.gates.length > 0, "Selected task must have focused gates");
  assert(task.dependsOn.every(id => backlog.tasks.find(t => t.id === id)?.status === "done"), "Selected task has unfinished dependencies");
  return task;
}
type ApplyInput = { root: string; specId: string; expectedDigest: string | null; key: string; invocation: string; loop: number;
  authority: Authority; acceptance?: Backlog["acceptance"]; director: Selection; settle?: boolean; recordGaps?: boolean; cancellations?: Cancellation[];
  finalGapOutputs?: ({ key: string; path: string } | { key: string; logRef: string })[]; currentHumanIds?: number[];
  confirmedUnit?: { taskId: string; kind: "unit"; workerStatus: "complete"; receipt: GateReceipt }; progress?: { taskId: string; progress: Progress; remaining: string } };
export function apply(input: ApplyInput, verifyGateLog = (digest: string) => new PitakoStore(input.root).verifyGateLogForWrite(digest)) {
  const current = readBacklog(input.root, input.specId);
  const operation = input.settle || input.recordGaps || input.cancellations ? "advance" : "selection";
  const result = evaluateBacklogApply(input, current, input.currentHumanIds ?? [], verifyGateLog, operation);
  if (!result.replay) writeBacklog(input.root, current, result.backlog);
  return result;
}

// Preview the same backlog bytes without creating a Board topic or publishing
// them. Human authority and gate logs are verified by the actual writer.
export function planBacklogApply(input: ApplyInput, current: ReturnType<typeof readBacklog>,
  operation: "selection" | "advance") {
  return evaluateBacklogApply(input, current, null, () => {}, operation);
}

function evaluateBacklogApply(input: ApplyInput, current: ReturnType<typeof readBacklog>,
  humanIds: number[] | null, verifyGateLog: (digest: string) => void, budgetOp: "selection" | "advance") {
  key(input.key); key(input.invocation); authority(input.authority);
  assert(Number.isSafeInteger(input.loop) && input.loop >= 1, "Invalid loop number");
  if (input.settle) assert((input.confirmedUnit || input.progress) && input.director.select === null && input.director.changes.length === 0, "Settlement requires workflow progress or a confirmed unit, without director changes");
  // Current Board authority is observed afresh, not part of the caller's replay identity.
  const { currentHumanIds: _, ...request } = input;
  const requestDigest = canonicalDigest(JSON.parse(JSON.stringify(request)));
  // Replay may bypass the old CAS only for the same request and unchanged applied content.
  if (current.backlog?.lastApplied?.key === input.key) {
    assert(current.backlog.lastApplied.requestDigest === requestDigest &&
      current.backlog.lastApplied.contentDigest === canonicalDigest({ ...current.backlog, lastApplied: null }), `backlog-conflict: ${current.path} (replay differs)`);
    try {
      if (input.director.acceptance !== undefined || input.acceptance !== undefined) validateAcceptanceExceptions(current.backlog.acceptance, humanIds);
      return { ...current, backlog: current.backlog, completedTasks: completedTasks(current.backlog), cancelledScope: cancelledScope(current.backlog, budgetOp), selected: input.settle || input.recordGaps || input.cancellations ? null : selectTask(current.backlog, input.director.select, humanIds),
        needsDecision: input.settle ? stallDecision(current.backlog, input.invocation, input.loop, input.progress?.taskId) : null, replay: true };
    } catch (error) { throw Object.assign(error as Error, { replayRejected: true }); } // P6e: never retried by a director
  }
  assert(current.digest === input.expectedDigest, `backlog-conflict: ${current.path}`);
  const backlog: Backlog = structuredClone(current.backlog ?? { version: 1, specId: input.specId, authority: input.authority, acceptance: [], acceptanceHistory: [], lastApplied: null, tasks: [] });
  for (const task of backlog.tasks) task.progress.stalls ??= 0;
  const history = (task: Task, event: string, reason: string, digest?: string) => {
    task.history.push({ invocation: input.invocation, loop: input.loop, event, reason, ...(digest ? { definitionDigest: digest } : {}) });
    if (task.history.length > 8) task.history.splice(task.history.findIndex(h => h.event !== "stall"), 1);
  };
  if (input.confirmedUnit) {
    const unit = input.confirmedUnit, task = backlog.tasks.find(t => t.id === unit.taskId);
    assert(unit.kind === "unit" && unit.workerStatus === "complete" && task?.status === "pending" && !unit.receipt.mutated && unit.receipt.gates.length === task.gates.length && task.gates.every(g => unit.receipt.gates.some(r => r.id === g.id && r.status === "pass")), "Done requires workflow-confirmed unit backed by passing focused gates");
    task.status = "done"; history(task, "unit", "Workflow-confirmed gated unit");
  }
  if (input.progress) {
    const task = backlog.tasks.find(t => t.id === input.progress!.taskId); assert(task, "Unknown progress task");
    const stalls = task.progress.stalls ?? 0;
    task.progress = { ...input.progress.progress, stalls }; task.remaining = input.progress.remaining;
    if (input.settle && !input.confirmedUnit && task.progress.nonImproving >= 3 &&
      !task.history.some(h => h.event === "stall" && h.invocation === input.invocation && h.loop === input.loop)) {
      task.progress.stalls = stalls + 1; history(task, "stall", input.director.reason, definitionDigest(task));
    }
  }
  let selected: Task | null;
  try {
    assert(text(input.director.reason) && Array.isArray(input.director.changes), "Director changes and reason required");
    if (canonicalDigest(backlog.authority) !== canonicalDigest(input.authority)) assert(input.director.changes.length > 0, "Authority changed: director must reconcile with reasons");
    const acceptance = input.director.acceptance ?? input.acceptance;
    if (!current.backlog || acceptance !== undefined) {
      assert(Array.isArray(acceptance) && acceptance.length > 0, "Backlog initialization/replacement requires valid non-empty acceptance commands from the director");
      acceptance.forEach(c => command(c, false));
      assertFinalAcceptanceBudget("backlog", acceptance);
      validateAcceptanceExceptions(acceptance, humanIds);
      assert(new Set(acceptance.map(c => c.id)).size === acceptance.length, "Duplicate acceptance command IDs");
      assert(text(input.director.reason), "Acceptance replacement requires a reason");
      backlog.acceptance = structuredClone(acceptance);
    }
    backlog.acceptanceHistory = nextAcceptanceHistory(current.backlog, input);
    if (input.recordGaps) {
      assert(!input.settle && input.director.select === null && !backlog.tasks.some(t => ["pending", "blocked"].includes(t.status)), "Final-phase gaps require a finished implementation backlog");
      assert(input.director.changes.length > 0 && input.director.changes.every(c => c.kind === "add" && c.task.origin.kind === "final-phase"), "Final-phase gaps must add findings without changing tombstones");
    }
    if (input.finalGapOutputs) assert(input.recordGaps && input.finalGapOutputs.length === input.director.changes.length &&
      input.finalGapOutputs.every(output => record(output) && text(output.key) &&
        (("path" in output) !== ("logRef" in output)) && text("path" in output ? output.path : output.logRef)), "Invalid final-gap outputs");
    const add = (task: Task, reason: string, parent: string | null = null) => {
      assert(!backlog.tasks.some(t => t.id === task.id), `Task ID never reused: ${task.id}`);
      assert(task.status === "pending", "New tasks must be pending");
      assert(title(task.title), "New tasks require a non-empty title of at most 80 characters");
      const added = structuredClone(task); added.parent = parent ?? task.parent; added.progress = { nonImproving: 0, last5: [], stalls: 0 }; added.history = []; history(added, "add", reason); backlog.tasks.push(added);
    };
    for (const [index, original] of input.director.changes.entries()) {
      const change = structuredClone(original);
      if (input.finalGapOutputs && change.kind === "add") {
        const output = input.finalGapOutputs[index]!;
        // The workflow VM has no filesystem; hash the original bytes at the atomic backlog-write boundary.
        if ("path" in output)
          change.task.origin.ref = JSON.stringify({ key: output.key, path: output.path,
            sha256: createHash("sha256").update(readFileSync(safePath(output.path))).digest("hex") });
        else {
          verifyGateLog(output.logRef);
          change.task.origin.ref = JSON.stringify(output);
        }
      }
      assert(text(change.reason), "Every backlog change needs a reason");
      if (change.kind === "add") add(change.task, change.reason);
      else {
        const task = backlog.tasks.find(t => t.id === change.id); assert(task && ["pending", "blocked"].includes(task.status), "Cannot change unknown task or tombstone");
        if (change.kind === "obsolete") task.status = "obsolete";
        else if (change.kind === "split") { assert(Array.isArray(change.tasks) && change.tasks.length > 0, "Split needs children"); task.status = "obsolete"; for (const child of change.tasks) add(child, change.reason, task.id); }
        else if (change.kind === "update") {
          assert(record(change.patch) && Object.keys(change.patch).every(k => (TASK_UPDATE_KEYS as readonly string[]).includes(k)), "Invalid update patch (status/identity cannot be changed)");
          Object.assign(task, change.patch);
          assert(title(task.title), "Updated tasks require a non-empty title of at most 80 characters");
        } else throw new Error("Unknown backlog change");
        history(task, change.kind, change.reason);
      }
    }
    if (input.cancellations) {
      assert(input.director.select === null && input.director.changes.length === 0 && !input.confirmedUnit && !input.progress && !input.settle && !input.recordGaps,
        "Cancellation cannot carry director changes or settlement");
      for (const cancel of input.cancellations) {
        assert(record(cancel) && text(cancel.requestId) && text(cancel.taskId) && ["cancel", "delete"].includes(cancel.kind) &&
          /^[a-z][a-z0-9_-]{0,31}$/.test(cancel.origin) && bytes(cancel) <= 2048, "Invalid cancellation request");
        const task = backlog.tasks.find(t => t.id === cancel.taskId); assert(task, "Unknown cancelled task");
        if (task.history.some(h => ["cancel", "late-cancel"].includes(h.event))) continue;
        const late = task.status === "done";
        if (task.status === "obsolete") continue;
        if (!late) { task.status = "obsolete"; task.origin = { kind: "human", ref: cancel.requestId }; }
        history(task, late ? "late-cancel" : "cancel", JSON.stringify({ ...cancel,
          reason: late ? "cancellation arrived after settlement" : `cancelled by main-session request (origin: ${cancel.origin}; ${cancel.kind})` }));
      }
    }
    if (!input.settle && !input.recordGaps && !input.cancellations && input.director.select !== null) {
      const task = backlog.tasks.find(t => t.id === input.director.select);
      const previous = current.backlog?.tasks.find(t => t.id === task?.id);
      if (task && previous && previous.progress.nonImproving >= 3 && previous.history.some(h => h.event === "stall")) {
        const stalled = previous.history.filter(h => h.event === "stall").at(-1)!;
        assert(input.director.changes.some(c => c.kind === "update" && c.id === task.id) &&
          definitionDigest(task) !== stalled.definitionDigest && definitionDigest(task) !== definitionDigest(previous),
          "stalled task re-selected without a changed definition");
        task.progress = { nonImproving: 0, last5: [], stalls: previous.progress.stalls ?? 0 };
      }
    }
    backlog.authority = input.authority; backlog.lastApplied = null;
    backlog.lastApplied = { key: input.key, requestDigest, contentDigest: canonicalDigest(backlog) };
    validateBacklog(backlog);
    for (const task of backlog.tasks) {
      const previous = current.backlog?.tasks.find(existing => existing.id === task.id);
      if (!previous || canonicalDigest(previous.origin) !== canonicalDigest(task.origin))
        assert(Buffer.byteLength(task.origin.ref, "utf8") <= 512, `origin.ref for ${task.id} exceeds 512 UTF-8 bytes`);
    }
    selected = input.settle || input.recordGaps || input.cancellations ? null : selectTask(backlog, input.director.select, humanIds);
  } catch (error) {
    if (!input.settle && !input.recordGaps && !input.cancellations &&
        !isContinuationBudgetCode((error as StoreError).code) && !(error as Error).message.startsWith("Final phase requires"))
      Object.assign(error as Error, { selectionRejected: true });
    throw error;
  }
  const excluded = cancelledScope(backlog, budgetOp);
  return { path: current.path, digest: hash(backlogBytes(backlog)), backlog, completedTasks: completedTasks(backlog),
    cancelledScope: excluded, selected, needsDecision: input.settle ? stallDecision(backlog, input.invocation, input.loop, input.progress?.taskId) : null, replay: false };
}
export type Cancellation = { taskId: string; requestId: string; kind: "cancel" | "delete"; origin: string };
export function cancelledScope(backlog: Backlog, budgetOp: "selection" | "advance" = "advance") {
  const excluded = new Map<string, { id: string; goal: string; expectedResult: string; completed: boolean; cancel: Cancellation & { reason: string; cascadeFrom?: string } }>();
  for (const task of backlog.tasks) {
    const event = task.history.find(h => ["cancel", "late-cancel"].includes(h.event));
    if (event) excluded.set(task.id, { id: task.id, goal: task.goal, expectedResult: task.expectedResult,
      completed: task.status === "done", cancel: JSON.parse(event.reason) });
    else if (task.status === "obsolete") excluded.set(task.id, { id: task.id, goal: task.goal, expectedResult: task.expectedResult,
      completed: false, cancel: { taskId: task.id, requestId: task.origin.ref, origin: task.origin.kind, kind: "cancel",
        reason: task.history.at(-1)?.reason ?? "Obsolete prerequisite" } });
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const task of backlog.tasks.filter(t => t.status === "pending" && !excluded.has(t.id))) {
      const dependency = task.dependsOn.find(id => excluded.has(id));
      if (!dependency) continue;
      const source = excluded.get(dependency)!.cancel;
      excluded.set(task.id, { id: task.id, goal: task.goal, expectedResult: task.expectedResult, completed: false,
        cancel: { ...source, cascadeFrom: dependency,
          reason: `cancelled by main-session request (origin: ${source.origin}; dependency: ${dependency})` } });
      changed = true;
    }
  }
  const summary = [...excluded.values()].filter(item => item.cancel.cascadeFrom || backlog.tasks.find(t => t.id === item.id)!.history.some(h => ["cancel", "late-cancel"].includes(h.event)));
  if (bytes(summary) > CANCELLED_SCOPE_MAX)
    throwContinuationBudget(budgetOp, `Cancelled scope exceeds ${CANCELLED_SCOPE_MAX} UTF-8 bytes.`);
  return summary;
}
const COMPLETED_TEXT_BYTES = 240;
function clip(value: string) {
  if (Buffer.byteLength(value) <= COMPLETED_TEXT_BYTES) return value;
  let clipped = "";
  for (const char of value) {
    if (Buffer.byteLength(clipped + char) > COMPLETED_TEXT_BYTES - 3) break;
    clipped += char;
  }
  return clipped + "…";
}
// HUMAN #2391 (topic #197): this summary crosses loop-io stdout and prompts, so it is bounded
// regardless of backlog size. Complete goals and histories remain in the backlog file.
function completedTasks(backlog: Backlog) {
  const tasks: { id: string; status: Task["status"]; summary: string; reason: string }[] = [];
  let omitted = 0, size = bytes({ tasks, omitted: Number.MAX_SAFE_INTEGER });
  for (const task of backlog.tasks.filter(task => ["done", "obsolete"].includes(task.status))) {
    const entry = { id: task.id, status: task.status, summary: clip(task.title ?? task.goal), reason: clip(task.history.at(-1)?.reason ?? "") };
    const added = bytes(entry) + (tasks.length ? 1 : 0);
    if (omitted || size + added > COMPLETED_TASKS_MAX) omitted++;
    else { tasks.push(entry); size += added; }
  }
  return { tasks, omitted };
}
const backlogBytes = (backlog: Backlog) => JSON.stringify(backlog, null, 2) + "\n";
function writeBacklog(root: string, current: { path: string; digest: string | null }, backlog: Backlog) {
  const raw = backlogBytes(backlog), directory = path.dirname(current.path);
  safePath(directory); mkdirSync(directory, { recursive: true });
  const temporary = path.join(directory, `.${backlog.specId}.${randomUUID()}.tmp`);
  try {
    const fd = openSync(temporary, "wx", 0o600);
    try { writeFileSync(fd, raw); fsyncSync(fd); } finally { closeSync(fd); }
    assert(readBacklog(root, backlog.specId).digest === current.digest, `backlog-conflict: ${current.path}`);
    renameSync(temporary, current.path);
    const dirFd = openSync(directory, "r"); try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
  } finally { if (existsSync(temporary)) unlinkSync(temporary); }
  return { path: current.path, digest: hash(raw) };
}

export function parseMetric(stdout: string): number | null {
  const last = stdout.split(/\r?\n/).filter(s => s.trim()).at(-1)?.trim();
  if (!last) return null;
  const value = Number(last); return Number.isFinite(value) ? value : null;
}
export function metricBefore(progress: Progress, fingerprint: string): number | null {
  const last = progress.last5.at(-1); return last?.fingerprint === fingerprint ? last.value : null;
}
export function updateProgress(previous: Progress, sample: Omit<Sample, "best">, target: number | null, timeout = false): Progress {
  const old = previous.last5.at(-1)?.best ?? (target === null ? 0 : null);
  const value = target === null ? sample.gatesPassed / Math.max(1, sample.gatesTotal) : sample.value;
  const objective = target ?? 1;
  const improved = !timeout && value !== null && (old === null || Math.abs(value - objective) < Math.abs(old - objective));
  const next: Sample = { ...sample, best: improved ? value : old };
  return { stalls: previous.stalls ?? 0, nonImproving: improved ? 0 : previous.nonImproving + 1, last5: [...previous.last5, next].slice(-5) };
}

function clipped(value: string, maxBytes: number): string {
  while (Buffer.byteLength(value) > maxBytes) value = value.slice(Math.max(1, Math.ceil((Buffer.byteLength(value) - maxBytes) / 4)));
  return value;
}
/** Command groups are separate so a timeout can kill the tree without killing its receipt producer. */
export async function runCommand(root: string, cmd: Command, store: PitakoStore<any>, scope?: string): Promise<{ result: GateResult; stdout: string }> {
  command(cmd, true);
  const start = Date.now(), half = MAX_GATE_LOG_BYTES / 2;
  const first = Buffer.alloc(half), last = Buffer.alloc(half);
  let total = 0, tail = "", pendingLine = "", lastLine = "", timedOut = false, errorMessage = "";
  let childPid: number | undefined;
  let groupSignalError: NodeJS.ErrnoException | undefined;
  const killGroup = (signal: NodeJS.Signals) => {
    if (!childPid) return;
    try { process.kill(-childPid, signal); }
    catch (caught) {
      const error = caught as NodeJS.ErrnoException;
      if (error.code === "ESRCH") {
        childPid = undefined;
        // Darwin can return EPERM for a group that has exited but is not yet reaped.
        if (groupSignalError?.code === "EPERM") groupSignalError = undefined;
      } else if (!groupSignalError || groupSignalError.code === "EPERM") {
        groupSignalError = error;
      }
    }
  };
  const stopped = (signal: NodeJS.Signals) => { killGroup("SIGKILL"); process.exit(128 + ({ SIGINT: 2, SIGTERM: 15, SIGHUP: 1 }[signal as "SIGINT"] ?? 15)); };
  const onTerm = () => stopped("SIGTERM"), onInt = () => stopped("SIGINT"), onHup = () => stopped("SIGHUP");
  const forceKillAndReport = () => {
    killGroup("SIGKILL");
    if (groupSignalError) console.error(`Gate process group signal failed: ${groupSignalError.message}`);
  };
  process.on("SIGTERM", onTerm); process.on("SIGINT", onInt); process.on("SIGHUP", onHup); process.on("exit", forceKillAndReport);
  // The shell can publish readiness before spawn returns; protect it before it exists.
  const child = spawn("sh", ["-c", cmd.command], { cwd: path.resolve(root, cmd.cwd), detached: true, stdio: ["ignore", "pipe", "pipe"] });
  childPid = child.pid;
  let hardKill: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => { timedOut = true; killGroup("SIGTERM"); hardKill = setTimeout(() => killGroup("SIGKILL"), 100); }, cmd.timeoutMs);
  function consume(data: Buffer, isStdout: boolean) {
    const prefix = Math.min(data.length, Math.max(0, half - total));
    if (prefix) data.copy(first, total, 0, prefix);
    const end = total + data.length;
    const suffix = data.subarray(Math.max(prefix, data.length - half));
    if (suffix.length) {
      const offset = (end - suffix.length - half) % half;
      suffix.copy(last, offset);
      if (offset + suffix.length > half) suffix.copy(last, 0, half - offset);
    }
    total = end;
    tail = clipped(tail + data.toString("utf8"), 2048);
    // Retain the last non-empty stdout line, independently of stderr and log truncation.
    if (isStdout) {
      const lines = (pendingLine + data.toString("utf8")).split("\n");
      pendingLine = lines.pop()!;
      for (const line of lines) if (line.trim()) lastLine = line;
    }
  }
  child.stdout.on("data", data => consume(data, true)); child.stderr.on("data", data => consume(data, false));
  let exit: number | null;
  try {
    exit = await new Promise<number | null>(resolve => {
      child.on("error", error => { errorMessage = error.message; });
      // A shell may exit while a background descendant still holds its output pipes.
      child.on("exit", () => killGroup("SIGKILL"));
      child.on("close", code => resolve(code));
    });
  } finally {
    clearTimeout(timer); if (hardKill) clearTimeout(hardKill); killGroup("SIGKILL");
    process.off("SIGTERM", onTerm); process.off("SIGINT", onInt); process.off("SIGHUP", onHup); process.off("exit", forceKillAndReport);
  }
  const ms = Date.now() - start;
  const end = total > MAX_GATE_LOG_BYTES ? total % half : 0;
  const log = Buffer.concat([first.subarray(0, total), last.subarray(end, Math.max(0, total - half)), last.subarray(0, end)]);
  const logRef = store.writeGateLog(log, total, scope);
  const status = groupSignalError ? "error" : timedOut ? "timeout" : errorMessage ? "error" : exit === 0 ? "pass" : "fail";
  return { result: { id: cmd.id, status, exit, ms, logRef,
    tail: groupSignalError ? `Gate process group signal failed: ${groupSignalError.message}` : errorMessage || tail },
    stdout: pendingLine.trim() ? pendingLine : lastLine };
}
export type GateInput = { root: string; specId: string; invocation: string; loop: number; attempt: number; key: string;
  task: Pick<Task, "id" | "gates" | "metric" | "progress">; workerStatus: string; writerSettled: true;
  checkpoint?: CheckpointIntent; worker?: WorkerProducer; revival?: { decision: string };
  dbPath?: string; metricTimeoutMs?: number; reuse?: FinalAcceptance };
type GateIdentity = { attemptKey: string; commandsDigest: string; workerStatus: string; progressInputDigest: string;
  workerOriginalDigest?: string; after: GateReceipt["after"] };
type SavedGateReceipt = GateReceipt & { identity: GateIdentity; receiptDigest: string };

export function nativeSettlementMatchesAgent(settlement: Record<string, unknown>, agent: string) {
  return settlement.agent === agent &&
    !(Array.isArray(settlement.results) && settlement.results.some(result =>
      record(result) && result.agent !== undefined && result.agent !== agent));
}

function workerCorrectionProof(records: readonly VerifiedStoreRecord[], worker: WorkerProducer,
  checkpoint: CheckpointIntent, children: readonly Record<string, unknown>[]) {
  const base = worker.lineage ?? worker, op = `worker-correction:${base.key}`;
  const start = records.find(row => row.opKey === op);
  if (!start && !worker.lineage) return;
  const before = records.find(row => row.opKey === `${op}:o1`), after = records.find(row => row.opKey === `${op}:o2`);
  assert(start && before && after, "Incomplete worker correction observation");
  const valid = (row: VerifiedStoreRecord) => record(row.body) && row.kind === "marker" &&
    row.requestDigest === canonicalDigest(row.body) && row.prev === row.body.prev;
  const matches = (row: VerifiedStoreRecord, next: Record<string, unknown>) =>
    isDeepStrictEqual(next.predecessor, { seq: row.seq, digest: row.digest });
  assert(valid(start) && valid(before) && valid(after) && record(start.body) && record(before.body) && record(after.body) &&
    start.seq < before.seq && before.seq < after.seq &&
    matches(start, before.body) && matches(before, after.body) && record(start.body.rejected) &&
    start.body.rejected.key === base.key && start.body.rejected.runId === base.runId &&
    record(after.body.correction) && after.body.correction.key === `${base.key}.c1` &&
    text(after.body.correction.runId) && digest(after.body.correction.digest) &&
    record(after.body.candidate) && isDeepStrictEqual(before.body.candidate, after.body.candidate),
  "Worker correction observation integrity mismatch");
  const { intent, anchor } = start.body;
  assert(record(intent) && typeof intent.seq === "number" && record(anchor) && typeof anchor.seq === "number" &&
    anchor.seq < start.seq && intent.seq < start.seq && records[anchor.seq - 1]?.digest === anchor.digest &&
    records[intent.seq - 1]?.digest === intent.digest &&
    isDeepStrictEqual(records[intent.seq - 1]?.body, checkpoint), "Worker correction checkpoint provenance mismatch");
  for (const [stage, witness] of [["intent", start.body], ["o1", before.body], ["o2", after.body]] as const) {
    const publisher = witness.publisher, key = `${base.key}.report-${stage}`;
    const matches = children.filter(child => child.key === key);
    assert(record(publisher) && publisher.key === key && matches.length === 1 &&
      matches[0]!.agent === "pitako.loop-verify-selection" && matches[0]!.workflowRunId === publisher.workflowRunId &&
      text(matches[0]!.runId), "Worker correction publisher integrity mismatch");
    const child = matches[0]!, runId = child.runId as string, workflowRunId = child.workflowRunId;
    const dirs = Array.isArray(child.artifactPaths) ? child.artifactPaths.filter((file: unknown): file is string =>
      text(file) && path.isAbsolute(file) && path.basename(file) === runId) : [];
    assert(dirs.length === 1 && text(workflowRunId) && path.basename(workflowRunId) === workflowRunId,
      "Missing worker correction publisher provenance");
    const published = readNativeSettlement(path.join(path.dirname(dirs[0]!), workflowRunId, "workflow-children.jsonl"),
      key, runId, "pitako.loop-verify-selection");
    assert(published.ok === true && text(published.output) && Array.isArray(published.results) &&
      published.results.length === 1 && published.results[0].exitCode === 0,
    "Worker correction publisher lacks a terminal receipt");
    const receipt = JSON.parse(published.output.trim().split("\n").at(-1)!);
    const row = stage === "intent" ? start : stage === "o1" ? before : after;
    assert(isDeepStrictEqual(receipt.witness, witness) && isDeepStrictEqual(receipt.head, {seq: row.seq, hash: row.digest}),
      "Worker correction publisher receipt differs from its committed observation");
  }
  const correction: WorkerProducer = { key: after.body.correction.key, runId: after.body.correction.runId,
    lineage: { key: base.key, runId: base.runId, observation: { seq: after.seq, digest: after.digest } } };
  assert(!worker.lineage || isDeepStrictEqual(worker, correction), "Worker correction lineage conflicts with its observation");
  const { head, fingerprint } = after.body.candidate;
  assert(text(head) && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(head) && digest(fingerprint), "Invalid worker correction candidate");
  return { worker: correction, settlementDigest: after.body.correction.digest, candidate: { head, fingerprint } };
}

/** Resolve only the exact native producer, never a key-only lookup or an inline root copy. */
export function readWorkerOriginal(input: Pick<GateInput, "root" | "checkpoint" | "worker">, accounting = true,
  recoveryRecords?: readonly VerifiedStoreRecord[]) {
  const { agent, ...original } = readNativeOriginal(input.root, input.checkpoint!, input.worker!, "pitako.worker", accounting, recoveryRecords);
  return original;
}
export function admitWorkerOriginal(input: Parameters<typeof readWorkerOriginal>[0], recoveryRecords?: readonly VerifiedStoreRecord[]) {
  const original = readWorkerOriginal(input, true, recoveryRecords);
  const size = bytes(original);
  if (size > W_MAX)
    throwContinuationBudget("worker", `Worker original uses ${size} UTF-8 bytes; limit is ${W_MAX}.`);
  return original;
}

export function readNativeOriginal(root: string, checkpoint: CheckpointIntent,
  worker: WorkerProducer, agent: "pitako.worker" | "pitako.reviewer", accounting: boolean | "settlement" = true,
  recoveryRecords?: readonly VerifiedStoreRecord[]) {
  assert(worker && checkpoint && (agent === "pitako.reviewer" ||
    (worker.lineage ? worker.lineage.key === checkpoint.key && worker.key === `${checkpoint.key}.c1` &&
      text(worker.lineage.runId) && worker.lineage.runId !== worker.runId : worker.key === checkpoint.key)) &&
    text(worker.runId), "Missing gate worker producer");
  key(worker.key);
  const mission = JSON.parse(readFileSync(safePath(checkpoint.association.missionPath), "utf8"));
  assert(mission.id === checkpoint.association.missionId && Array.isArray(mission.workflowChildren), "Worker mission identity mismatch");
  let correction;
  if (agent === "pitako.worker" && (worker.lineage ||
      mission.workflowChildren.some((child: {key?: string}) => child.key === `${checkpoint.key}.c1`))) {
    const { invocation } = checkpoint.association;
    const epoch = checkpoint.key.slice(`invoke-${invocation}`.length).match(/^\.e([1-9]\d*)\./)?.[1] ?? "0";
    const cursor = JSON.parse(readFileSync(safePath(executionStatePath(checkpoint.association)), "utf8"))["pitako-execute"];
    assert(cursor.invocation === invocation && cursor.root === root && cursor.epoch === Number(epoch) &&
      cursor.associationDigest === canonicalDigest(checkpoint.association), "Worker correction cursor identity mismatch");
    const { records } = new PitakoStore(root, () => null, { root, storeId: cursor.storeId })
      .readRecords(`exec:${invocation}.e${epoch}`, cursor.head, true);
    correction = workerCorrectionProof(records, worker, checkpoint, mission.workflowChildren);
    assert(correction, "Missing worker correction observation");
    worker = correction.worker;
  }
  const children = mission.workflowChildren.filter((child: any) => child.key === worker.key && child.runId === worker.runId);
  const family = pitakoAgentFamily(agent);
  assert(children.length === 1 && pitakoAgentFamily(children[0].agent) === family, "Worker native producer identity mismatch");
  const producerAgent: string = children[0].agent;
  const artifacts: unknown[] = children[0].artifactPaths;
  assert(Array.isArray(artifacts), "Worker native artifact references unavailable");
  const directories = artifacts.filter((file): file is string => text(file) && path.isAbsolute(file) && path.basename(file) === worker.runId);
  const originals = artifacts.filter((file): file is string => text(file) && path.isAbsolute(file) && path.basename(file) === `${worker.key}.json`);
  assert(directories.length === 1 && originals.length === 1, "Worker native original unavailable or ambiguous");
  const native = JSON.parse(readFileSync(safePath(path.join(directories[0]!, "status.json")), "utf8"));
  assert(native.runId === worker.runId && native.cwd === root && native.workflowKey === worker.key &&
    native.state === "complete" && Array.isArray(native.steps) && native.steps.length === 1, "Worker native status conflicts with its original");
  const step = native.steps[0];
  assert(step.agent === producerAgent && step.exitCode === 0 && !step.stopped && !step.interrupted &&
    !step.detached && !step.timedOut && !step.outputSaveError && !step.outputPartial && !step.truncation,
  "Worker native original has a terminal barrier");
  const file = safePath(originals[0]!);
  const bytes = readFileSync(file), value = JSON.parse(bytes.toString("utf8"));
  const digest = canonicalDigest(value);
  // Checkpoint recovery may downgrade the root's admitted status; the native original stays unchanged.
  assert(record(value) && record(step.structuredOutput) &&
    digest === canonicalDigest(step.structuredOutput), "Worker native original digest mismatch");
  // Status steps omit usage; the native workflow settlement retains the aggregate SingleResult.
  const resume = agent === "pitako.worker" && recoveryRecords && !worker.lineage
    ? workerResumeFromBaseline(recoveryRecords, worker.key) : undefined;
  let usage, settled;
  if (correction || accounting && (accounting === "settlement" || agent === "pitako.reviewer" && /\.compliance(?:\.c[12])?$/.test(worker.key) ||
      resume || text(native.parentWorkflowRunId))) {
    assert(text(native.parentWorkflowRunId) && path.basename(native.parentWorkflowRunId) === native.parentWorkflowRunId,
      "Reviewer native workflow identity unavailable");
    const journal = safePath(path.join(path.dirname(directories[0]!), native.parentWorkflowRunId, "workflow-children.jsonl"));
    // A reattached child may settle in a newer parent's journal; missing accounting is unknown usage.
    for (const line of (existsSync(journal) ? readFileSync(journal, "utf8") : "").split("\n").reverse()) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry?.type === "settle" && entry.key === worker.key && entry.result?.runId === worker.runId) {
        const result = entry.result;
        assert(nativeSettlementMatchesAgent(result, producerAgent) && result.ok === true &&
          Array.isArray(result.results) && result.results.length === 1 && result.results[0]?.exitCode === 0 &&
          canonicalDigest(result.structuredOutput) === digest && (!settled || isDeepStrictEqual(result, settled)),
        "Reviewer native settlement conflicts with its original");
        settled ??= entry.result;
      }
    }
  }
  const conflict = workerResumeConflict(settled, resume, isDeepStrictEqual);
  if (conflict) throw new StoreError("execute-continuation-integrity", conflict);
  if (settled) {
    if (worker.lineage)
      assert(isDeepStrictEqual(settled.continuation?.runIds?.slice(-2), [worker.lineage.runId, worker.runId]),
        "Worker correction native predecessor mismatch");
    if (agent === "pitako.worker" && typeof settled.output === "string" && /^\s*\{/.test(settled.output)) {
      let binding;
      try { binding = JSON.parse(settled.output); } catch { throw new Error("Invalid complete worker binding JSON."); }
      assert(canonicalDigest(binding) === digest, "Changed/conflicting worker binding.");
    }
    usage = settled.results[0].usage;
  }
  if (correction)
    assert(settled && canonicalDigest(settled) === correction.settlementDigest, "Worker correction settlement differs from its observation");
  if (accounting === "settlement") assert(settled, "Native analysis settlement unavailable");
  return { value, agent: producerAgent, ...(usage ? { usage } : {}), ...(accounting === "settlement" ? { settlement: settled } : {}),
    ...(correction ? { observedCorrection: correction.candidate } : {}),
    reference: { ...worker, path: file, sha256: createHash("sha256").update(bytes).digest("hex") } };
}

export function postWorkerKnowledge(board: Board, workspace: string, topicId: number,
  input: Pick<GateInput, "invocation" | "loop" | "attempt" | "task">, knowledge: unknown) {
  const prefix = `execute:${input.invocation}:l${input.loop}:a${input.attempt}`;
  const metadata = { taskId: input.task.id };
  const findings = record(knowledge) && Array.isArray(knowledge.findings) ? knowledge.findings.filter(text).slice(0, 8) : [];
  findings.forEach((finding, n) => {
    board.postOnce(workspace, `${prefix}:FINDING:${n}`, { topicId, type: "FINDING", content: clipped(finding, 2048), metadata });
  });
  if (record(knowledge) && text(knowledge.handoff))
    board.postOnce(workspace, `${prefix}:HANDOFF`, { topicId, type: "HANDOFF", content: clipped(knowledge.handoff, 2048), metadata });
}

export async function gate(input: GateInput, finalRequest?: { digest: string; producer: string },
  admittedOriginal?: ReturnType<typeof readWorkerOriginal>): Promise<GateReceipt> {
  assert(input.writerSettled === true, "Gate requires a settled worker and no active writer");
  key(input.invocation); key(input.key); key(input.task.id);
  assert(Number.isSafeInteger(input.loop) && input.loop > 0 && Number.isSafeInteger(input.attempt) && input.attempt > 0, "Invalid gate attempt");
  if (input.checkpoint) assert(input.checkpoint.association.root === input.root &&
    input.checkpoint.association.invocation === input.invocation && input.checkpoint.loop === input.loop &&
    input.checkpoint.attempt === input.attempt && input.checkpoint.taskId === input.task.id, "Gate checkpoint attempt mismatch");
  const original = input.checkpoint ? admittedOriginal ?? admitWorkerOriginal(input) : undefined;
  assert(!input.worker || original, "Gate worker requires a checkpoint");
  const knowledge = original?.value.knowledge;
  const contextPeak = input.checkpoint ? readContextPeak(input.checkpoint) : null;
  const current = checkoutEvidence(input.root), gates: GateResult[] = [];
  const executed = (commands: Command[]) => commands.map(({ id, command, cwd, timeoutMs }) => ({ id, command, cwd, timeoutMs }));
  input.task.gates.forEach(cmd => command(cmd, true));
  // Workflow transport retries append .rN to the gate key, not to the worker's attempt identity.
  const attemptKey = input.key.replace(/\.gate(?:\.r\d+)?$/, "");
  const identityInput = { attemptKey, workerStatus: input.workerStatus,
    ...(original ? { workerOriginalDigest: canonicalDigest(original.reference) } : {}),
    commandsDigest: canonicalDigest({ gates: executed(input.task.gates), metric: input.task.metric ?
      { command: input.task.metric.command, timeoutMs: input.metricTimeoutMs ?? 30 * 60 * 1000, cwd: "." } : null }),
    progressInputDigest: canonicalDigest({ progress: input.task.progress, target: input.task.metric?.target ?? null }) };
  const parent = safePath(path.join(input.root, ".pi/subagents/execute", input.invocation, "gates"));
  const { executeStore, commitExecute, finalGateSelectionRow, finalGateSelectionResult } = await import("./ledger.mjs");
  const finalAcceptance = finalRequest !== undefined;
  const { store, scope } = executeStore(input.root, input.invocation, !finalAcceptance);
  const retained = finalAcceptance && !existsSync(store.file) ? [] : store.readRecords(scope).records;
  if (!finalAcceptance) mkdirSync(parent, { recursive: true });
  let directory = "", cached: SavedGateReceipt | undefined;
  for (let retry = 0; ; retry++) {
    directory = safePath(path.join(parent, `${attemptKey}.gate${retry ? `.r${retry}` : ""}`));
    const saved = retained.find(row => row.opKey === `gate:${path.basename(directory)}`)?.body as SavedGateReceipt | undefined;
    if (!saved) {
      if (original?.observedCorrection)
        assert(current.head === original.observedCorrection.head && current.fingerprint === original.observedCorrection.fingerprint,
          "Candidate changed after worker correction; no gates authorized");
      if (finalAcceptance) {
        // Use the committed definitions before execution fills in or raises timeouts.
        // Cached gate evidence does not enter the fresh branch.
        const selection = finalGateSelectionRow(retained, input.key);
        const definitions = selection ? finalGateSelectionResult(retained, selection).applied.acceptance : input.task.gates;
        assertFinalAcceptanceBudget("gate", definitions);
        if (selection && !isDeepStrictEqual(input.task.gates,
          definitions.map((definition, i) => ({ ...definition, timeoutMs: input.task.gates[i]?.timeoutMs }))))
          assertFinalAcceptanceBudget("gate", input.task.gates);
        executeStore(input.root, input.invocation, true);
        mkdirSync(parent, { recursive: true });
      }
      try { mkdirSync(directory); break; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      continue;
    }
    const { receiptDigest, ...body } = saved;
    assert(receiptDigest === canonicalDigest(body), "Completed gate receipt integrity mismatch");
    assert(!original || body.identity.workerOriginalDigest === identityInput.workerOriginalDigest,
      "Completed gate worker original changed");
    if (canonicalDigest(body.identity) === canonicalDigest({ ...identityInput, after: { head: current.head, fingerprint: current.fingerprint } }) &&
        body.after.head === current.head && body.after.fingerprint === current.fingerprint) {
      cached = { ...body, receiptDigest }; break;
    }
  }
  const before = cached?.before ?? current;
  const reuse = input.reuse;
  const qualifiesForReuse = !cached && input.task.id === "final-acceptance" && !input.task.metric && reuse &&
    Number.isSafeInteger(reuse.loop) && reuse.loop > 0 && reuse.loop < input.loop && text(reuse.gateKey) &&
    reuse.candidate?.head === before.head && reuse.candidate?.fingerprint === before.fingerprint &&
    Array.isArray(reuse.exec) && canonicalDigest(executed(reuse.exec)) === canonicalDigest(executed(input.task.gates));
  let reused = cached?.reused, rerunOf = cached?.rerunOf;
  if (cached) gates.push(...structuredClone(cached.gates));
  else if (qualifiesForReuse) {
    assert(Array.isArray(reuse.results) && reuse.results.length === input.task.gates.length &&
      reuse.results.every((result, index) => result.id === input.task.gates[index]?.id &&
        ["pass", "fail", "timeout", "error"].includes(result.status) && (result.exit === null || Number.isInteger(result.exit)) &&
        Number.isFinite(result.ms) && result.ms >= 0 && typeof result.tail === "string" && text(result.logRef)), "Invalid reused acceptance results");
    const source = { loop: reuse.loop, gateKey: reuse.gateKey };
    if (reuse.results.every(result => result.status === "pass" && result.exit === 0)) {
      reused = source;
      gates.push(...structuredClone(reuse.results));
    } else rerunOf = source;
  }
  let metric: GateReceipt["metric"] = cached?.metric ?? null;
  const priorGates = cached?.gates ?? (qualifiesForReuse ? reuse.results : undefined);
  if (priorGates) {
    const refs = [...priorGates.map(g => g.logRef), ...(metric ? [metric.logRef] : [])];
    for (const ref of new Set(refs)) store.verifyGateLogForWrite(ref, scope);
  }
  if (!cached && input.task.metric) {
    const result = await runCommand(input.root, { id: "metric", command: input.task.metric.command, cwd: ".", timeoutMs: input.metricTimeoutMs ?? 30 * 60 * 1000 }, store, scope);
    const value = result.result.status === "timeout" || result.result.status === "error" ? null : parseMetric(result.stdout);
    metric = { value, error: value === null ? `Metric ${result.result.status}: no finite value; ${result.result.logRef}` : null, logRef: result.result.logRef };
  }
  if (!cached && !reused && (input.workerStatus === "complete" || !input.task.metric)) {
    for (const cmd of input.task.gates) gates.push((await runCommand(input.root, cmd, store, scope)).result);
  }
  const after = cached?.after ?? checkoutEvidence(input.root), mutated = before.head !== after.head || before.fingerprint !== after.fingerprint;
  const progress = cached?.progress ?? updateProgress(input.task.progress, { value: metric?.value ?? null, fingerprint: after.fingerprint,
    gatesPassed: gates.filter(g => g.status === "pass").length, gatesTotal: input.task.gates.length }, input.task.metric?.target ?? null,
    mutated || gates.some(g => g.status === "timeout") || !!metric?.error);
  return withBoard(input.root, input.specId, input.dbPath, (board, workspace, topicId) => {
    postWorkerKnowledge(board, workspace, topicId, input, knowledge);
    const receipt: GateReceipt = { before: { head: before.head, fingerprint: before.fingerprint },
      after: { head: after.head, fingerprint: after.fingerprint }, mutated, gates, metric, progress, contextPeak, stalled: progress.nonImproving >= 3,
      ...(original ? { workerOriginal: original.reference } : {}),
      view: boardView(board, workspace, topicId, { taskId: input.task.id }),
      ...(reused ? { reused } : {}), ...(rerunOf ? { rerunOf } : {}) };
    // Keep the full diagnostic even when the wire representation needs smaller tails/views.
    const diagnostic = { ...receipt, gates: finalRequest ? structuredClone(gates) : gates, before, after,
      identity: { ...identityInput, after: receipt.after } };
    const publish = () => {
      const body = finalRequest ? { ...diagnostic, finalRequest, wireReceipt: receipt } : diagnostic;
      commitExecute(input.root, input.invocation, `gate:${path.basename(directory)}`, canonicalDigest(body.identity),
        "gate", { ...body, receiptDigest: canonicalDigest(body) });
    };
    if (!cached && !finalRequest) publish();
    for (const g of receipt.gates) { while (bytes(g.tail) > 2048) g.tail = g.tail.slice(Math.max(1, Math.ceil(g.tail.length / 8))); }
    while (bytes(receipt) > viewBudget(0) && receipt.gates.some(g => g.tail.length > 0)) {
      for (const g of receipt.gates) g.tail = g.tail.slice(Math.ceil(g.tail.length / 2));
    }
    const wire = () => input.task.id === "final-acceptance" ? receipt : taskGateWire(receipt);
    if (bytes(wire()) > viewBudget(0)) {
      const overhead = bytes(wire()) - bytes(receipt.view);
      receipt.view = boardView(board, workspace, topicId, { taskId: input.task.id, maxBytes: viewBudget(overhead) });
    }
    if (!cached && finalRequest) publish();
    assertViewFits(bytes(wire()) <= viewBudget(0), `Gate receipt exceeds 8 KiB; see ${scope} opKey gate:${path.basename(directory)}`, topicId);
    return receipt;
  });
}


// Completed review values leave mission state only after their published bytes agree.
export function readReviewOriginal(original: { id?: string; key: string; path: string; sha256: string }) {
  const expected = original.sha256;
  let bytes: Buffer;
  try { bytes = readFileSync(safePath(original.path)); }
  catch { throw new Error(`Retained review original ${original.key} missing at ${original.path}; expected SHA-256 ${expected}.`); }
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expected) throw new Error(`Retained review original ${original.key} at ${original.path}; expected SHA-256 ${expected}, observed ${actual}.`);
  return JSON.parse(bytes.toString("utf8"));
}
type ReviewOriginalReference = { id: string; key: string; runId: string; path: string; sha256: string };
export function reviewOriginals(input: { originals: (ReviewOriginalReference | {
  id: string; key: string; runId: string; path: string; digest: string; sha256?: undefined;
})[] }) {
  assert(Array.isArray(input.originals) && input.originals.every(original => record(original) &&
    [original.id, original.key, original.path].every(text) && path.isAbsolute(original.path) &&
    (original.sha256 ? /^[a-f0-9]{64}$/.test(original.sha256) : text(original.runId) && "digest" in original && digest(original.digest))),
  "Invalid retained review originals");
  return { originals: input.originals.map(original => {
    if (original.sha256 !== undefined) { readReviewOriginal(original); return original; }
    let bytes: Buffer;
    try { bytes = readFileSync(safePath(original.path)); }
    catch { throw new Error(`Retained review original ${original.key} missing at ${original.path}.`); }
    if (canonicalDigest(JSON.parse(bytes.toString("utf8"))) !== original.digest)
      throw new Error(`Published review original integrity conflict with admitted digest: ${original.key} at ${original.path}.`);
    return { id: original.id, key: original.key, runId: original.runId, path: original.path,
      sha256: createHash("sha256").update(bytes).digest("hex") };
  }) };
}
