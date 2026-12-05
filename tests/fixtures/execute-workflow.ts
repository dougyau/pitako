import { afterEach, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { processBudget, expectProcessBudget, type Processes } from "./process-budget.ts";
import type { createGitFake } from "./git-fake.ts";
import { gitFakeBootstrap } from "./git-fake-env.ts";
import { gitFakeFixture } from "./git-fake-fixture.ts";
import { childResponse, controlledWorkflow } from "./plan-execute-composition.ts";
const { admitExecuteRoot, appendLedger, verifyLedger, loopSummaries, ledgerProjection, summarizeLoops, committedIntent, commitExecute, executeEpoch, executeScope, executeStore, resolveSealerIntents, withExecuteStore } =
  await import(path.resolve("skills/execute/ledger.mjs"));
const { runOperation, resolveStoredGroupedInput, verifyRetainedDirectorRejections, recoverStoredWorker, receiptTransport, receiptData, transportOutput, commitStoredGate, commitFinalGate, publishFinalReview, commitTaskReviewContext, taskDeltaIntents, recordBaselineInput, closeContinuation, groupedBaselineBudget, recordFinalDrainInput, retainSelectionRejection, replaySelectionRejection } = await import("../../skills/execute/loop-io.mjs");
const { commitRequestObservation } = await import(path.resolve("skills/execute/observe.mjs"));
import { canonicalDigest, canonicalJSON as canonicalViewJSON } from "../../extensions/canonical.mjs";
import { BOARD_VIEW_AUTHORITY, viewBudget } from "../../extensions/board/store.ts";
import { openSqliteSync, type SqlDatabase } from "../../extensions/board/sqlite.ts";
import { captureBaseline, captureCheckpoint } from "../../extensions/execute-checkpoint.ts";
import { EXECUTE_TASK_GATES_MAX } from "../../extensions/execute-cursor.ts";
import { readExecuteIntentContext } from "../../extensions/execute-intent.ts";
import { A_max, CONTINUATION_BUDGET_CODE_PATTERN, CONTINUATION_BUDGET_PREFIX, GATE_TASK_MAX,
  GROUPED_BOARD_VIEW_MAX, SELECTED_TASK_MAX, SETTLEMENT_REMAINING_UNITS, continuationBytes, isContinuationBudgetCode,
  selectedTaskProjection } from "../../skills/execute/budget.ts";
import { boundClosingArchiveSource, boundEpochAdvanceReplay, boundExecuteBaselineHistory, boundExecuteHostHalt, readExecuteAdmission, readExecuteSelectionReplay, readExecuteTimeoutProjection, readInitialAdvanceReplay } from "../../extensions/execute-progress.ts";
import { StoreError, type VerifiedStoreRecord } from "../../extensions/pitako-store.ts";
import { boundRetainedAnalyses, earlyAnalysisReplayGap, earlyAnalysisReplayRole, retainedExecuteHalt, verifyIntegratedReviewChain } from "../../extensions/execute-retained.ts";
import { checkoutEvidence, digest, inspectionSnapshot, specBinding, specChunks } from "../../extensions/spec-plans.ts";
import { updateProgress, apply, backlogPath, reviewOriginals, readReviewOriginal, readWorkerOriginal, cancelledScope, readBacklog, taskGateWireReader, type GateResult, type Selection } from "../../skills/execute/loop.ts";
import { closingCompliance, closingArchive, resolveClosingPublication } from "../../skills/execute/closing.mjs";
import { correctionSource } from "../../skills/correction.mjs";
import { reviewSynthesisScript } from "../../skills/review/synthesis.mjs";
import { directorValidationSource, planConflictReason, checkpointMismatchReason, settledBarrier, inspectorConflictReason,
  viewOverflowReason, checkpointWitnessIssue, nativeReference } from "../../skills/execute/halt-evidence.mjs";
import { reviewModels } from "../../extensions/review-settings.ts";
import { closeSuccessorRefusal, EXECUTE_STATE_VERSION, executeContinuationScript, executionStatePath } from "../../extensions/execute-state.ts";
import { executionResource } from "../../extensions/plan-execute.ts";
import { executeCursorValidationScript } from "../../extensions/execute-cursor.ts";
import { DEFAULT_TASK_REVIEWER, DEFAULT_TASK_SYNTHESIS } from "../../extensions/execute-settings.ts";
import { verifyGate } from "../../extensions/access-receipts.mjs";
import { MISSION_STATE_MAX_BYTES } from "../../node_modules/pi-subagents/src/missions/workflow-state.js";
import { runWorkflowScript, type WorkflowScriptChildResult } from "../../node_modules/pi-subagents/src/workflows/scripted-workflow.js";
import { executeAnalysisSlot, pitakoAgentFamily, pitakoReviewerAgent, reviewSlot } from "../../skills/agent-names.mjs";

const executeSource = readFileSync(new URL("../../skills/execute/workflow.js", import.meta.url), "utf8");
const canonicalSource = readFileSync(new URL("../../skills/workflow-canonical.js", import.meta.url), "utf8");
const reviewSource = canonicalSource + "\n" + reviewSynthesisScript +
  readFileSync(new URL("../../skills/review/workflow.js", import.meta.url), "utf8");

export function continuationCodec(script = executeContinuationScript(), sources: NonNullable<ReturnType<typeof boundExecuteBaselineHistory>>["sources"] = []) {
  return new Function("sources", `${canonicalSource}
${directorValidationSource}
${script}
const config = { stateVersion: ${EXECUTE_STATE_VERSION} };
const clone = value => JSON.parse(JSON.stringify(value));
const text = value => typeof value === "string" && value.trim().length > 0;
${executeSource.slice(executeSource.indexOf("function same("), executeSource.indexOf("// Pure policy:"))}
retainedBaselineHistory = { sources: clone(sources) };
return { encodeContinuation, decodeLoopIOOutput, admitTaskReviewProjection, StoreError };`)(sources);
}

// Shared by tests/execute-workflow-*.test.ts. Mutable state lives in the per-file
// factory below: each test file owns its roots and settlements, even when Bun
// loads several files in one process.
export const source = `${correctionSource}${directorValidationSource}${closingCompliance.toString()}\n${closingArchive.toString()}\nconst readTaskGateWire = (${taskGateWireReader})(decodeExecuteColumn, readPackedTaskProgress);\n${planConflictReason.toString()}\n${checkpointMismatchReason.toString()}\n${settledBarrier.toString()}\n${inspectorConflictReason.toString()}\n${viewOverflowReason.toString()}\n${checkpointWitnessIssue.toString()}\n${nativeReference.toString()}\n${executeCursorValidationScript()}\n${executeContinuationScript()}\nconst pitakoReviewLibraryMode = true;\n${reviewSource}\n${executeSource}`;
const globalConfig = {
  root: "/owned/designated", id: "spec", invocation: "human-1", missionId: "native.mission-1", missionPath: "/native/exact-mission",
  inspections: ["initial", "loop-1", "loop-2", "loop-3", "loop-4", "initial.r1", "initial.r2"].map(phase => ({ key: `inspect-${phase}`, command: "READ" })),
  settings: { key: "execute-settings", command: "SETTINGS" }, sourceRefs: [], stateVersion: EXECUTE_STATE_VERSION,
  chunks: Array.from({ length: 26 }, (_, index) => ({ key: `input-${index}`, command: "CHUNK" })),
};
export const config = globalConfig;
// Populate every branch and array; escaping and maximal counters count toward the native envelope.
export function maximalCursor(schema: any): any {
  if (schema.const !== undefined) return schema.const;
  if (schema.anyOf) return schema.anyOf.map(maximalCursor)
    .sort((a: any, b: any) => JSON.stringify(b, null, 2).length - JSON.stringify(a, null, 2).length)[0];
  if (schema.type === "object") return {
    ...Object.fromEntries(Object.entries(schema.properties).map(([key, value]) =>
      [key, maximalCursor(key === "halt" ? schema.properties.halt.anyOf[0].anyOf[0] : value)])),
    ...(schema.properties.gateTimeouts ? { op: "gate" } : {}),
  };
  if (schema.type === "array") return Array.from({ length: schema.maxItems }, () => maximalCursor(schema.items));
  if (schema.type === "integer") return schema.maximum;
  if (schema.type === "boolean") return false;
  if (schema.type === "null") return null;
  if (schema.type === "string") {
    if (schema.pattern === "^[\\s\\S]*(?![\\s\\S])") return "界".repeat(schema.maxLength);
    if (schema.pattern === CONTINUATION_BUDGET_CODE_PATTERN)
      return CONTINUATION_BUDGET_PREFIX + "a".repeat(schema.maxLength - CONTINUATION_BUDGET_PREFIX.length);
    if (schema.pattern.includes("{8}")) return "ffffffff-ffff-ffff-ffff-ffffffffffff";
    if (schema.pattern.includes("{64}")) return "f".repeat(schema.maxLength);
    if (schema.pattern.includes("[^/")) return "\0".repeat(schema.maxLength - 2) + "/\0";
    return (schema.pattern.includes("\\u0000") ? "\\" : "a").repeat(schema.maxLength);
  }
  throw new Error(`Unhandled cursor schema: ${JSON.stringify(schema)}`);
}

export type Candidate = { head: string; fingerprint: string };
export function executeRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected execute fixture record.");
  const entries: [string, unknown][] = Object.entries(value);
  return Object.fromEntries(entries);
}
export function executeField(value: unknown, ...fields: string[]): unknown {
  return fields.reduce<unknown>((record, field) => executeRecord(record)[field], value);
}
export function executeString(value: unknown): string {
  if (typeof value !== "string") throw new Error("Expected execute fixture string.");
  return value;
}
type Request = { key: string; agent?: string; resume?: string; context?: string; cwd?: string; task: string;
  model?: string;
  label?: string; phase?: string; skill?: string[];
  output?: string | boolean; outputMode?: string; outputSchema?: any; timeoutMs?: number; reads?: boolean; progress?: boolean; acceptance?: any; async?: boolean };
export type Result = Omit<Partial<WorkflowScriptChildResult>, "state" | "results"> & {
  ok: boolean; state?: string; structuredOutput?: any; [key: string]: any;
  results?: Partial<NonNullable<WorkflowScriptChildResult["results"]>[number]>[];
};
export function realisticDirectorPublication(root: string, key: string, result: Result, nested: string[] = []) {
  const originals = path.join(root, ".pi/agent/sessions", "--retained-execution-session-with-an-absolute-worktree-path--",
    ...nested, "subagent-artifacts", "outputs", "e938c539-5985-4fb2-b319-a5d8c9606af2", key);
  const nativeDir = path.join(root, ".pi/async-subagent-runs", "eef74a19-ac49-4f05-b8e3-48dcaba39c25");
  Object.assign(result, {
    asyncDir: nativeDir,
    outputReference: `${originals}.json`, outputArtifactPath: `${originals}-director_output.md`,
    outputPathMapping: { requestedPath: `${originals}.json`, savedPath: `${originals}.json` },
    artifactPaths: [nativeDir, `${originals}.json`, `${originals}/run-0/session.jsonl`],
  });
  result.results![0]!.structuredOutputPath = path.join(nativeDir, "structured-output", "pi-subagent-structured-XU3ix1", "output.json");
}
export type Outcome = { status: string; reason: string; loopsConsumed: number; loopReport: any; tokens: any; elapsedMs: number; [key: string]: any };
export const copy = <T>(value: T): T => structuredClone(value);
export function nativeRunId(key: string) {
  const hash = digest(key);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}
// Assert the retained review witness against the original native witness; never
// use it to manufacture child results or publication evidence.
export function publicationWitness(retained: any, native: any) {
  const witness = { ...retained };
  for (const field of Object.keys(witness)) expect(witness[field]).toEqual(native[field]);
  expect(witness.savedOutputPath).toBe(native.savedOutputPath);
  expect(witness.outputReference).toEqual(native.outputReference);
  return witness;
}
export const candidate = (version = 0): Candidate => ({ head: "a".repeat(40), fingerprint: String(version).padStart(64, "0") });
const task = (id: string, kind = "implementation") => ({ id, kind, goal: `Goal ${id}`, contextRefs: ["shared"], sourceRefs: ["spec:criterion-1"],
  scope: [`src/${id}.ts`], allowedEffects: kind === "verification" ? ["read/check"] : ["edit assigned path"], expectedResult: `Result ${id}`,
  dependsOn: [] as { taskId: string; reason: string }[],
  checks: [{ id: `${id}-check`, requirement: "spec:criterion-1", command: `bun test ${id}`, cwd: config.root }] });
type FixtureOptions = { humanPosts?: any[]; metadataPadding?: number; taskCount?: number; findings?: boolean; readOnly?: boolean;
  realCheckout?: boolean; retainSnapshots?: boolean; rawWorkerReceipts?: boolean;
  keepWalOpen?: boolean; controlledRegisteredWorkflow?: boolean;
  rootPrefixBytes?: number;
  gateTail?: (key: string, id: string) => string | undefined;
  boardAuthority?: string;
  gatePosts?: (key: string, receipt: Record<string, unknown> & { gates: GateResult[] }) => unknown[] };

export function maximalExecuteView(many: boolean, limit = GROUPED_BOARD_VIEW_MAX) {
  const post = { id: 1, type: "FINDING", content: "x", metadata: null };
  const view = { topicId: 1, authority: BOARD_VIEW_AUTHORITY, posts: [{ ...post }], omitted: 0 };
  let room = limit - continuationBytes(view);
  if (many) {
    for (let id = 2; ; id++) {
      const next = { ...post, id };
      const size = continuationBytes(next) + 1;
      if (size > room) break;
      view.posts.push(next);
      room -= size;
    }
  }
  view.posts.at(-1)!.content += "界".repeat(Math.floor(room / 3)) + "x".repeat(room % 3);
  expect(continuationBytes(view)).toBe(limit);
  return view;
}

export function maximalExecuteViewOptions(many: boolean) {
  const view = maximalExecuteView(many);
  return { humanPosts: view.posts, boardAuthority: view.authority,
    gatePosts: (_key, evidence) => {
      // A gate view and gate evidence share one payload cap, not two independent caps.
      const limit = viewBudget(continuationBytes({ ...evidence, view: null }) - 4);
      return maximalExecuteView(many, limit).posts;
    } } satisfies FixtureOptions;
}

export function seedMaximalExecuteTask(host: ControllerHost, spec: string, id = "change1") {
  const plan = host.plan();
  const tasks = plan.changes.flatMap(change => change.kind === "add" ? [change.task] : []);
  const task = tasks.find(task => task.id === id)!;
  task.history = [{ invocation: "prior", loop: 1, event: "add", reason: "Initial work retained in the backlog." }];
  task.remaining = "\x01".repeat(SETTLEMENT_REMAINING_UNITS);
  task.progress = { nonImproving: 0, stalls: 0, last5: Array.from({ length: 5 }, (_, i) => ({
    value: null, best: null, fingerprint: canonicalDigest(i), gatesPassed: 0, gatesTotal: 1,
  })) };
  task.gates = Array.from({ length: EXECUTE_TASK_GATES_MAX }, (_, i) => ({
    id: `check-${i}`, command: `true # Check required route ${i}`, cwd: ".", timeoutMs: 1_800_000,
  }));
  task.gates[0]!.command += " ".repeat(GATE_TASK_MAX - continuationBytes(task.gates));
  const room = SELECTED_TASK_MAX - continuationBytes(selectedTaskProjection(task));
  task.goal += "界".repeat(Math.floor(room / 3)) + "x".repeat(room % 3);
  expect(continuationBytes(selectedTaskProjection(task))).toBe(SELECTED_TASK_MAX);
  const file = backlogPath(host.root, "spec");
  mkdirSync(path.dirname(file), { recursive: true });
  const acceptance = plan.acceptance!;
  writeFileSync(file, JSON.stringify({ version: 1, specId: "spec",
    authority: { specDigest: digest(spec), amendmentDigests: [] }, acceptance,
    acceptanceHistory: [{ invocation: "prior", loop: 1, kind: "init", reason: "Initial acceptance", digest: canonicalDigest(acceptance) }],
    tasks, lastApplied: null }));
}

type OwnedResources = { roots: string[]; settlements: Promise<unknown>[]; controlledProcesses: (() => Processes)[];
  walReaders: Map<string, SqlDatabase> };
export function executeControllerFixture(fake?: ReturnType<typeof createGitFake>) {
  const owned: OwnedResources = { roots: [], settlements: [], controlledProcesses: [], walReaders: new Map() };
  let ownedFake: ReturnType<typeof gitFakeFixture> | undefined;
  afterEach(async () => {
    await Promise.all(owned.settlements.splice(0));
    try {
      const total: Processes = { sealer: 0, loopIO: 0, gates: 0, other: 0 };
      for (const processes of owned.controlledProcesses.splice(0))
        for (const [key, count] of Object.entries(processes())) total[key as keyof Processes] += count;
      // All controlled fixtures in this test measured zero processes; allow +2.
      expectProcessBudget(total, 2);
    } finally {
      const errors: unknown[] = [];
      try { ownedFake?.dispose(); } catch (error) { errors.push(error); }
      ownedFake = undefined;
      for (const root of owned.roots.splice(0)) {
        const reader = owned.walReaders.get(root);
        owned.walReaders.delete(root);
        try { reader?.close(); }
        catch (cause) {
          errors.push(new Error(`Could not close WAL reader; retained ${root}`, { cause }));
          continue;
        }
        try { rmSync(root, { recursive: true, force: true }); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, "Controller fixture cleanup failed");
    }
  });
  return { fixture: (content?: string, options?: FixtureOptions) =>
    ownedFixture(owned, content, options, fake ?? (ownedFake ??= gitFakeFixture())) };
}
export type ControllerHost = ReturnType<typeof ownedFixture>;
function ownedFixture({ roots, settlements, controlledProcesses, walReaders }: OwnedResources, content = "COMPLETE IMMUTABLE SPECS", options: FixtureOptions = {}, fake?: ReturnType<typeof createGitFake>) {
  // Controller protocol tests use controlled candidates/checkpoints. Opt into
  // realCheckout for byte, drift, restoration or command-execution assertions.
  const { rootPrefixBytes } = options;
  // Use the physical system temp path when the launch budget counts path bytes.
  const prefix = path.join(rootPrefixBytes === undefined ? tmpdir() : realpathSync("/tmp"), "pitako-execute-controller-");
  const padding = rootPrefixBytes === undefined ? "" : "x".repeat(rootPrefixBytes - Buffer.byteLength(prefix));
  const root = mkdtempSync(prefix + padding);
  roots.push(root);
  const budget = processBudget();
  if (fake) fake.fakeRepo(root, { paths: ["src/change1.ts", "src/change2.ts", "candidate-drift", "late.ts"] });
  const config = { ...globalConfig, root, missionPath: path.join(root, ".pi/subagents/native-missions/native-mission.json"), preliminary: undefined as any };
  const observedCandidate = (): Candidate => {
    if (!options.realCheckout) return copy(checkout);
    const { head, fingerprint } = checkoutEvidence(root); return { head, fingerprint };
  };
  function controlledGate(key: string, id: string, pass: boolean, defaultTail: string): GateResult {
    const tail = options.gateTail?.(key, id);
    const logRef = tail === undefined ? `/native/gates/${key}/${id}.log`
      : executeStore(root, config.invocation).store.writeGateLog(Buffer.from(tail), Buffer.byteLength(tail));
    return { id, status: pass ? "pass" : "fail", exit: pass ? 0 : 1, ms: 1, tail: tail ?? defaultTail, logRef };
  }
  let checkout = candidate(), clock = 1000;
  if (options.realCheckout) checkout = observedCandidate();
  if (!options.realCheckout) controlledProcesses.push(budget.processes);
  // calls observes logical operation boundaries for fault injection; launches is
  // the actual native dispatch inventory, including grouped launches only once.
  const calls: Request[] = [], launches: Request[] = [], hostCalls: string[] = [], statusCalls: string[] = [], emits: any[] = [];
  const storage = new Map<string, any>(), native = new Map<string, Result>();
  const admittedCloses = new Map<string, string>();
  const snapshots: any[] = [];
  const publish = (request: any) => appendLedger(root, config.invocation, request);
  const summaries = (anchor: any) => loopSummaries(root, config.invocation, anchor);
  let saveObserver: ((value: any, bytes: number, serialized: string) => void) | undefined;
  const chunks = specChunks(content);
  const specSource = path.join(root, ".pitako/plans/spec.md");
  mkdirSync(path.dirname(specSource), { recursive: true });
  writeFileSync(specSource, content);
  mkdirSync(path.dirname(config.missionPath), { recursive: true });
  const selected = { source: specSource, digest: digest(content), chunks: chunks.length };
  const metadata = { root: config.root, commonDir: path.join(root, ".git"), selected, candidates: [] };
  const transported = Buffer.byteLength(JSON.stringify({ ...metadata, checkout })) > 4096 ? inspectionSnapshot(metadata, content) : null;
  config.preliminary = { ...specBinding("spec", root, metadata.commonDir, selected), content };
  let admittedLimit = 3;
  let failSave: ((value: any) => boolean) | undefined;
  let status: (ref: string) => Result | Promise<Result> = ref =>
    copy(native.has(ref) ? { ...native.get(ref)!,
      output: `Run: ${native.get(ref)!.runId}\nState: complete\n` } : /\.c[12]$/.test(ref)
      ? { ok: false, output: `Status target: run ${ref}\nSpawn budget: 2/64 used\nActive async capacity: 1/4 used\nAsync run not found. Provide id or dir.`, results: [] }
      : { ok: true, output: "", results: [] });
  let responder: ((request: Request, normal: () => Result) => Result | Promise<Result>) | undefined;
  let taskGatePass: ((key: string, id: string) => boolean) | undefined;
  let launchResponder: ((request: Request, normal: () => Promise<Result>) => Result | Promise<Result>) | undefined;
  let hostResponse: ((key: string, value: any) => any) | undefined;
  let observationResponse: ((key: string, value: any) => any) | undefined;
  let admission: ((calls: { key: string }[]) => void) | undefined;
  const association = (loop: number) => ({ missionId: config.missionId, missionPath: config.missionPath, invocation: config.invocation,
    root: config.root, commonDir: metadata.commonDir, source: selected.source, digest: selected.digest, maxCycles: admittedLimit, sourceRefs: [], loop });
  const backlogTask = (id: string) => ({ id, title: `Title ${id}`, goal: `Goal ${id}`, expectedResult: `Result ${id}`, status: "pending" as const,
    origin: { kind: "spec" as const, ref: "spec:criterion-1" }, specRefs: ["spec:criterion-1"], dependsOn: [],
    gates: [{ id: `${id}-check`, command: `bun test ${id}`, cwd: root, timeoutMs: 1800000 }], metric: null,
    parent: null, remaining: "", progress: { nonImproving: 0, last5: [] }, history: [] });
  const plan = (loop = 1): Selection => {
    const existing = readBacklog(root, "spec").backlog;
    const tasks = existing?.tasks ?? Array.from({ length: options.taskCount ?? 1 }, (_, index) => backlogTask(`change${index + 1}`));
    return { select: tasks.find(t => t.status === "pending")?.id ?? null,
      changes: existing ? tasks.filter(t => t.status === "pending" && !t.gates.length).map(t => ({ kind: "update", id: t.id, patch: { gates: backlogTask(t.id).gates }, reason: "Assign focused repair gates" })) : tasks.map(task => ({ kind: "add", task, reason: "From complete spec" })),
      reason: "Most important eligible backlog task", ...(!existing ? { acceptance: [{ id: "full", command: "true", cwd: root }] } : {}) };
  };
  const captures = new Map<string, any>();
  const verifications: { key: string; request: any; output: any }[] = [];
  const worker = (request: Request, _checkpointKind: "unit" | "pause" = "unit") => {
    const checkpoint = request.resume ? readExecuteIntentContext(root, storage.get("pitako-execute")).intent
      : JSON.parse(request.task.split("PRE-WRITE CHECKPOINT INTENTION (not a backup until published):\n")[1]!.split("\n")[0]!);
    const descriptor = { key: checkpoint.key, taskId: checkpoint.taskId, checkpoint };
    const selectedTask = request.resume ? { kind: "implementation", ...readBacklog(root, "spec").backlog!.tasks.find(task => task.id === checkpoint.taskId)! }
      : JSON.parse(request.task.split("COMPLETE SELECTED TASK:\n")[1]!.split("\nTASK CONTINUATION")[0]!);
    if (selectedTask.kind === "implementation" && descriptor.checkpoint?.progress) {
      captures.set(descriptor.key, copy(descriptor.checkpoint));
      if (options.realCheckout && !existsSync(path.join(root, ".pi/subagents/checkpoints", descriptor.key, "manifest.json")))
        captureCheckpoint(descriptor.checkpoint, ["src/" + descriptor.taskId + ".ts"]);
    }
    return { status: "complete", work: `Implemented ${selectedTask.goal}`,
      remaining: [], knowledge: { findings: [], handoff: "Current assigned source has no pending defects." } };
  };
  function result(request: Request, value: any): Result {
    if (request.resume && /\.t\d+\.a\d+(?:\.c1)?$/.test(request.key)) request = { ...request, agent: "pitako.worker" };
    if (request.resume && /\.director\.c[12]$/.test(request.key))
      request = { ...request, agent: native.get(request.resume)?.agent };
    let savedOutputPath: string | undefined;
    if (request.phase?.startsWith("review-")) {
      const required = JSON.parse(request.task.split("ESSENTIAL ORIGINALS (data): ")[1]!.split("\n")[0]!);
      for (const entry of required) {
        const original = JSON.parse(readFileSync(entry.results.find((item: any) => item.savedOutputPath).savedOutputPath, "utf8"));
        expect(canonicalDigest(original)).toBe(entry.digest);
      }
    }
    if (request.phase?.startsWith("review-") || request.phase?.startsWith("task-") ||
        request.agent === "pitako.execution-director" || request.agent === "pitako.execution-inspector" ||
        request.key.endsWith(".demand-observation")) {
      savedOutputPath = path.join(root, ".pi/subagents/review-originals", request.key + ".json");
      mkdirSync(path.dirname(savedOutputPath), { recursive: true });
      writeFileSync(savedOutputPath, JSON.stringify(value));
    }
    let structuredOutputPath = `/native/witness/${request.key}.json`;
    if (/\.compliance(?:\.c[12])?$/.test(request.key)) {
      structuredOutputPath = path.join(root, ".pi/subagents/compliance-originals", request.key + ".json");
      mkdirSync(path.dirname(structuredOutputPath), { recursive: true });
      writeFileSync(structuredOutputPath, JSON.stringify(value));
      savedOutputPath = structuredOutputPath;
    }
    return { ok: true, agent: request.agent ?? pitakoReviewerAgent(request.key) ?? "pitako.reviewer", runId: nativeRunId(request.key), output: "Output saved to: /not-the-binding/preview.md",
      ...(request.phase?.startsWith("review-") ? {key: request.key} : {}),
      ...(request.resume && /\.t\d+\.a\d+$/.test(request.key)
        ? {continuation: {runIds: [request.resume, nativeRunId(request.key)]}} : {}),
      ...(request.model ? { model: request.model } : {}),
      outputReference: `/native/output/${request.key}.json`, outputArtifactPath: `/native/binding/${request.key}.json`,
      outputPathMapping: { requestedPath: String(request.output), savedPath: `/native/remapped/${request.key}.json` },
      artifactPaths: [`/native/debug/${request.key}/`], results: [{ index: 0, agent: request.agent ?? pitakoReviewerAgent(request.key) ?? "pitako.reviewer",
        task: request.task, exitCode: 0, ...(savedOutputPath ? { savedOutputPath, outputReference: { path: savedOutputPath, bytes: Buffer.byteLength(JSON.stringify(value)), lines: 1, message: "Saved" } } : {}), structuredOutputPath,
        usage: { input: 10, output: 5, cacheRead: 3, cacheWrite: 2, cost: 0, turns: 1 } }], structuredOutput: value };
  }
  function normal(request: Request, grouped = false): Result {
    const loop = Number(request.key.match(/\.l(\d+)\./)?.[1] ?? 1);
    let value: any;
    if (/\.task-(reviewer|synthesis)(?:\.c[12])?$/.test(request.key)) {
      const answer = { verdict: "Satisfied", score: 10, findings: [] };
      return result(request, { completeness: answer, correctness: answer, scope: answer, conflict: false });
    }
    if (request.resume && /\.t\d+\.a\d+$/.test(request.key)) return result(request, worker(request));
    if (request.resume && /\.t\d+\.a\d+\.c1$/.test(request.key)) return {
      ...result(request, {status: "complete", work: "Corrected worker report", remaining: []}),
      key: request.key, continuation: {runIds: [request.resume, nativeRunId(request.key)]},
    };
    if (request.agent === "pitako.request-observer") {
      const input = JSON.parse(request.task);
      const page = { version: 1, ok: true, invocation: input.invocation, requests: [], next: null };
      return { ok: true, agent: request.agent,
        runId: `native-${request.key}`, output: JSON.stringify(page),
        results: [{ index: 0, agent: request.agent!, task: request.task, exitCode: 0,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 } }] };
    }
    if (request.agent === "pitako.originals-verifier") {
      // Controlled boundary: the real verifier over actual published originals; the
      // fixture mission record lives in the owned root instead of /native.
      const input = JSON.parse(request.task);
      const observed = verifyGate(input, root);
      verifications.push({ key: request.key, request: input, output: observed });
      return { ok: true, key: request.key, agent: request.agent, runId: `native-${request.key}`, output: JSON.stringify(observed),
        results: [{ exitCode: 0 }] } as Result;
    }
    if (pitakoAgentFamily(request.agent) === "loop-io") {
      let input = JSON.parse(request.task);
      const storedInput = ["gate", "baseline"].includes(input.operation) && input.refs;
      if (storedInput) {
        const { operation, ...stored } = input;
        try {
          input = { operation, ...resolveStoredGroupedInput(operation, stored) };
          if (input.replay?.finalGate)
            return { ...normalExternal(request), output: transportOutput(operation, input.replay) };
        } catch (error) {
          if (!(error instanceof StoreError)) throw error;
          return { ...normalExternal(request), ok: false, results: [{ exitCode: 1 }],
            output: JSON.stringify({ error: "loop-io", reason: error.message, code: error.code, recovery: error.recovery }) };
        }
      }
      if (input.replay) {
        input = copy(input);
        if (!options.realCheckout && input.replay.P?.prompt.execution?.taskReviewRecovery) {
          const seal = native.get(`${input.replay.P.prompt.execution.checkpoint.key}.seal`);
          input.replay.P.prompt.execution.taskReviewRecovery.seal = seal?.ok && seal.runId
            ? JSON.parse(seal.output!) : null;
        }
        return { ...normalExternal(request), output: input.operation === "baseline"
          ? transportOutput("baseline", input.replay) : JSON.stringify(input.replay) };
      }
      if (input.finalAcceptanceReplay) {
        const { request: frozen, envelope } = input.finalAcceptanceReplay;
        const result = normal({ ...request, task: JSON.stringify({ operation: "gate", ...frozen }) });
        if (!result.ok) return result;
        commitFinalGate(frozen, JSON.parse(result.output!), envelope.key);
        return { ...result, output: JSON.stringify(resolveStoredGroupedInput("gate", envelope).replay) };
      }
      if (input.operation === "taskDelta") {
        if (!options.realCheckout) {
          const touched = captures.has(taskDeltaIntents(input).at(-1)!.key) ? ["src/change1.ts"] : [];
          const scope = executeScope(input.invocation);
          const patch = "Controlled patch\n";
          const body = { patch, overflow: [] }, requestDigest = canonicalDigest(body);
          const record = touched.length ? commitExecute(root, input.invocation,
            `task-delta:${requestDigest}`, requestDigest, "task-delta", body) : null;
          const delta = { touched, netChanged: [], overflow: null, diff: record ? {
            store: { storeId: record.identity.storeId, scope, seq: record.head.seq }, digest: record.head.hash,
            sha256: digest(patch), bytes: Buffer.byteLength(patch), lines: 1, omitted: 0,
          } : null };
          return { ok: true, key: request.key, agent: request.agent, runId: `native-${request.key}`,
            output: JSON.stringify(commitTaskReviewContext(input, delta)), results: [{ exitCode: 0 }] } as Result;
        }
        budget.counts.loopIO++;
        // Run the CLI in its real cwd without cold Node TypeScript transformation per review.
        const response = spawnSync(process.execPath, ["--eval", `
          Bun.plugin({name:"controlled-typescript-loader",setup(build){
            build.onLoad({filter:/\\/skills\\/execute\\/loader\\.mjs$/},()=>({contents:"",loader:"js"}));
          }});
          await import(${JSON.stringify(gitFakeBootstrap)});
          process.argv[1] = ${JSON.stringify(path.resolve("skills/execute/loop-io.mjs"))};
          await import(process.argv[1]);
        `],
          { cwd: root, env: process.env, input: request.task, encoding: "utf8" });
        if (response.status === null || !response.stdout)
          throw new Error(String(response.error ?? response.stderr));
        return { ...normalExternal(request), ok: response.status === 0,
          output: response.stdout, results: [{ exitCode: response.status }] };
      }
      if (input.operation === "gate" && native.get(request.key)?.ok) return copy(native.get(request.key)!);
      const view = { topicId: 1, authority: options.boardAuthority ??
        "spec and frozen amendments > DECISION > FINDING > HANDOFF; code wins over any map", posts: options.humanPosts ?? [], omitted: 0 };
      if (input.operation !== "gate") {
        try {
          if (input.operation === "reviewOriginals" && input.refs) {
            const { operation, ...requestInput } = input;
            return { ...normalExternal(request), output: JSON.stringify(publishFinalReview(requestInput, observedCandidate)) };
          }
          if (input.operation === "baseline") recordBaselineInput(input);
          const current = readBacklog(root, "spec");
          const value = input.operation === "baseline" ? { ...(options.realCheckout ? captureBaseline(input) : { candidate: copy(checkout) }), backlog: undefined } : input.operation === "reviewOriginals" ? { ...reviewOriginals(input), backlog: undefined } : input.operation === "prepare" ? { ...current, cancelledScope: current.backlog ? cancelledScope(current.backlog) : [], view, lastConfirmedUnit: null }
            : { ...apply({ ...input, currentHumanIds: view.posts.filter(post => post.type === "HUMAN").map(post => post.id) }), view };
          const { backlog, ...receipt } = value;
          if ("candidate" in receipt) {
            const intent = committedIntent(input.intent, receipt.candidate);
            const expected = { seq: intent.seq, hash: intent.digest };
            const { store, scope } = executeStore(root, config.invocation);
            const { head, P, identity } = store.read(scope, expected);
            Object.assign(receipt, { intent, head, P, storeId: identity.storeId });
          }
          if ("originals" in receipt && input.invocation) {
            const originals = receipt.originals.map(original => ({
              ...original, body: readReviewOriginal(original),
            }));
            const saved = commitExecute(root, input.invocation, `review-originals:${input.key}`,
              canonicalDigest(input), "review-originals", { originals });
            Object.assign(receipt, { head: saved.head, P: saved.P, storeId: saved.identity.storeId });
          }
          if (input.operation === "prepare" || input.operation === "apply") Object.assign(receipt, {
            viewDigest: canonicalDigest(view), viewBytes: Buffer.byteLength(canonicalViewJSON(view)),
          });
          return { ok: true, key: request.key, agent: request.agent, runId: `native-${request.key}`,
            output: JSON.stringify({ ...receipt, ...(backlog ? { acceptance: backlog.acceptance, acceptanceHistory: backlog.acceptanceHistory } : {}) }), results: [{ exitCode: 0 }] } as Result;
        } catch (error) {
          return { ok: false, key: request.key, agent: request.agent, runId: `native-${request.key}`,
            output: JSON.stringify({ error: "loop-io", reason: String((error as Error).message),
              ...(error instanceof StoreError ? { code: error.code, recovery: error.recovery } : {}),
              selectionRejected: (error as { selectionRejected?: boolean }).selectionRejected === true,
              replayRejected: (error as { replayRejected?: boolean }).replayRejected === true }), results: [{ exitCode: 1 }] } as Result;
        }
      }
      gateExecutions++;
      if (input.task.id === "final-acceptance") {
        const before = observedCandidate();
        const reused = input.reuse && input.reuse.candidate.head === before.head && input.reuse.candidate.fingerprint === before.fingerprint;
        const gates = reused ? copy(input.reuse.results) : input.task.gates.map((gate: any) => {
          if (!options.realCheckout) return controlledGate(request.key, gate.id, true, "Controlled gate passed");
          const start = Date.now();
          budget.counts.gates++;
          const command = spawnSync("sh", ["-c", gate.command], { cwd: path.resolve(root, gate.cwd), env: process.env,
            encoding: "utf8", timeout: gate.timeoutMs });
          const output = (command.stdout ?? "") + (command.stderr ?? "");
          const logRef = executeStore(root, config.invocation).store.writeGateLog(Buffer.from(output), Buffer.byteLength(output));
          return { id: gate.id, status: command.error ? "error" : command.status === 0 ? "pass" : "fail",
            exit: command.status, ms: Date.now() - start, tail: output.slice(-2048), logRef };
        });
        checkout = observedCandidate();
        const progress = updateProgress(input.task.progress, { value: null, fingerprint: checkout.fingerprint,
          gatesPassed: gates.filter((gate: any) => gate.status === "pass").length, gatesTotal: gates.length }, null);
        return { ok: true, key: request.key, agent: request.agent, runId: `native-${request.key}`,
          output: JSON.stringify({ before, after: copy(checkout),
            mutated: before.fingerprint !== checkout.fingerprint || before.head !== checkout.head,
            gates, metric: null, progress, stalled: progress.nonImproving >= 3, view,
            ...(reused ? { reused: { loop: input.reuse.loop, gateKey: input.reuse.gateKey } } : {}) }), results: [{ exitCode: 0 }] } as Result;
      }
      checkout = observedCandidate();
      const previous = input.task.progress;
      const shouldRun = input.workerStatus === "complete" || !input.task.metric;
      const gates = shouldRun ? input.task.gates.map((gate: { id: string }) => {
        const pass = taskGatePass?.(request.key, gate.id) ?? true;
        return controlledGate(request.key, gate.id, pass, pass ? "Focused gate passed" : "Focused gate failed");
      }) : [];
      const passed = gates.filter((gate: { status: string }) => gate.status === "pass").length;
      const progress = updateProgress(previous, { value: input.task.metric?.target ?? null,
        fingerprint: checkout.fingerprint, gatesPassed: passed, gatesTotal: input.task.gates.length }, input.task.metric?.target ?? null);
      const evidence = { before: copy(checkout), after: copy(checkout), mutated: false,
        ...(input.worker ? { workerOriginal: readWorkerOriginal(input).reference } : {}),
        gates,
        metric: input.task.metric ? { value: input.task.metric.target, error: null } : null,
        progress, stalled: progress.nonImproving >= 3 };
      const value = { ...evidence, view: { ...view, posts: options.gatePosts?.(request.key, evidence) ?? view.posts } };
      return { ok: true, key: request.key, agent: request.agent, runId: `native-${request.key}`,
        output: JSON.stringify(input.worker && !grouped ? commitStoredGate(
          Object.fromEntries(Object.entries(input).filter(([key]) => key !== "operation")), value) : value),
        results: [{ exitCode: 0 }] } as Result;
    }
    if (request.agent === "pitako.checkpoint-sealer") {
      const input = JSON.parse(request.task), intent = input.intent;
      let observed;
      if (!options.realCheckout) {
        observed = { v: 1, outcome: captures.has(intent.key) && input.kind ? "sealed" : "observed",
          kind: input.kind, candidate: copy(checkout),
          ...(captures.has(intent.key) && input.kind ? { checkpointRef: path.join(root, ".pi/subagents/checkpoints", intent.key, `${input.kind}.json`),
            digest: digest(intent.key), position: { loop: intent.loop, cursor: intent.cursor + (input.kind === "unit" ? 1 : 0), phase: intent.phase } } : {}) };
      } else {
        budget.counts.sealer++;
        // A private process preserves the sealer's cwd boundary without reloading Node's TS hook.
        const response = spawnSync(process.execPath, ["--eval", `
          import ${JSON.stringify(gitFakeBootstrap)};
          import { sealCheckpointRequest } from ${JSON.stringify(path.resolve("extensions/execute-checkpoint.ts"))};
          console.log(JSON.stringify(sealCheckpointRequest(JSON.parse(await Bun.stdin.text()))));
        `], { cwd: root, env: process.env, input: JSON.stringify(resolveSealerIntents(input)), encoding: "utf8" });
        if (response.status !== 0) throw new Error(response.stderr);
        observed = JSON.parse(response.stdout);
      }
      return { ok: true, key: request.key, agent: request.agent, runId: nativeRunId(request.key),
        asyncDir: `/native/async/${request.key}`, output: JSON.stringify(observed),
        externalAdapter: { outputArtifacts: { stdoutPath: `/native/async/${request.key}/stdout.log`, stderrPath: `/native/async/${request.key}/stderr.log` } },
        results: [{ exitCode: 0 }] } as Result;
    }
    if (request.agent === "pitako.execution-ledger") {
      const { invocation, ...append } = JSON.parse(request.task);
      return { ok: true, key: request.key, agent: request.agent, runId: `native-${request.key}`,
        asyncDir: `/native/async/${request.key}`, output: JSON.stringify((() => { const anchor = publish(append); return { ...anchor, ...(append.record.kind === "loop" ? { summaries: summaries(anchor) } : {}) }; })()),
        externalAdapter: { outputArtifacts: { stdoutPath: `/native/async/${request.key}/stdout.log`, stderrPath: `/native/async/${request.key}/stderr.log` } },
        results: [{ exitCode: 0 }] } as Result;
    }
    if (request.agent === "pitako.checkout-observer") {
      const raw = JSON.parse(request.task);
      const publication = raw.input ? resolveClosingPublication(root, raw) : raw;
      const { invocation, ...expected } = publication.expected;
      let observation = observationResponse ? observationResponse(request.key, { version: 1, ok: true, root, commonDir: metadata.commonDir, checkout: { ...checkout } }) : { version: 1, ok: true, root, commonDir: metadata.commonDir, checkout: { ...checkout } };
      const body = { ...publication.body.record.body, observation };
      let ledger;
      try {
        ledger = observation.ok ? publish({ expected, ...publication.body,
          record: { ...publication.body.record, body } }) : undefined;
      } catch (error) {
        observation = { version: 1, ok: false, reason: String(error), nextStep: "Human reconciliation required",
          ...(error instanceof StoreError && isContinuationBudgetCode(error.code) ? { code: error.code } : { error: "ledger-integrity" }) };
      }
      const store = ledger ? ledgerProjection(root, invocation, ledger,
        publication.body.record.body.kind === "final" ? body : undefined) : undefined;
      return { ok: true, key: request.key,
      agent: request.agent, runId: `native-${request.key}`, asyncDir: `/native/async/${request.key}`, artifactPaths: [],
      output: JSON.stringify({ ...observation, ...(ledger ? { ledger, summaries: summaries(ledger),
        store } : {}) }),
      externalAdapter: {
        adapter: { id: "external-cli", version: 1, executionMode: "one-shot-stdin" },
        capabilities: { stop: true, steer: false, resume: false, structuredOutput: false, toolEvents: false,
          supervisor: "unsupported", forkContext: false, extensionBindings: false },
        handoff: { mode: "fresh" }, supervisor: { mode: "unsupported", reason: "Fixed one-shot observer" },
        nonResumableReason: "Fixed one-shot observer", outputArtifacts: { stdoutPath: `/native/async/${request.key}/stdout.log`,
        stderrPath: `/native/async/${request.key}/stderr.log` } },
      results: [{ index: 0, agent: request.agent, task: request.task, exitCode: 0,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 } }] } satisfies WorkflowScriptChildResult;
    }
    if (/\.director(?:\.c[12]|\.d1)?$/.test(request.key)) value = plan(loop);
    else if (request.agent === "pitako.worker") value = worker(request);
    else if (request.key.includes(".recover")) {
      const original = [...native.values()].find(entry => entry.runId === nativeRunId(`invoke-human-1.l${loop}.director`))?.structuredOutput ?? null;
      value = { status: original ? "recovered" : "lost", reason: "Exact full original native value observed using retained refs", original,
        workerResult: null, originalAvailable: !!original, binding: original ? "identical" : "absent",
        comparison: original ? "equal-full-json" : "neither", provenance: [`/native/binding/invoke-human-1.l${loop}.director.json`] };
    } else if (/\.compliance(?:\.c[12])?$/.test(request.key)) value = { status: "fulfilled", reason: "Full source inventory matches current requirements and checks",
      requirements: Array.from({ length: 17 }, (_, index) => ({ id: `criterion-${index + 1}`, source: `spec:Acceptance criteria:${index + 1}`,
        reason: `Reachable requirement ${index + 1} implemented in actual source`, status: "fulfilled", evidence: ["src/entry.ts:1", "/native/work-result.json"], checks: ["/native/check.log"] })) };
    else if (request.key.endsWith(".demand-observation")) value = { memo: "Advisory only", evidenceLimits: ["Controlled summaries"], observations: [] };
    else if (reviewSlot(request.key)?.logicalKey.endsWith("director-prepare")) value = { status: "ready", reason: "Distinct whole-result risks", angles: [{ id: "angle1", focus: "Whole-result angle 1", skills: [] }] };
    else if (request.key.includes("independent-")) value = { status: "ready", reason: "Source checked", coverage: "Whole target", findings: options.findings ? [{ title: "Reachable issue", location: "src/a.ts:1", scenario: "Caller invokes path", evidence: "source protection missing", impact: "current scoped behavior lost", classification: "scoped-defect", requirement: "spec:criterion-1" }] : [] };
    else if (reviewSlot(request.key)?.logicalKey.endsWith("director-synthesis")) {
      const findings = JSON.parse(request.task.split("FINDINGS WITH SCRIPT-ASSIGNED IDS (index only; full arguments in independent originals):\n")[1]!.split("\nRead essential originals")[0]!);
      value = { status: "ready", reason: "Reasoned screening", memo: "Full-result review; include is not material by itself",
        dispositions: findings.map((entry: any) => ({ findingId: entry.id, decision: "include", reason: "Supported but bounded", classification: "scoped-defect", requirement: "spec:criterion-1" })),
        screening: { verdict: "clear", reason: "No material gaps in authorized scope", assessments: findings.map((entry: any) => ({ findingId: entry.id, requirement: "spec:criterion-1", consequence: "Non-material bounded issue", material: false, reason: "No mandatory guarantee blocked" })) } };
    } else throw Error(`Unexpected request ${request.key}`);
    return result(request, value);
  }
  const state = {
    get: async (key: string) => copy(storage.get(key)),
    set: async (key: string, value: unknown) => {
      if (failSave?.(value)) throw Error("Controlled essential persistence cut");
      const next = { ...Object.fromEntries(storage), [key]: value };
      const serialized = JSON.stringify(next, null, 2);
      const bytes = Buffer.byteLength(serialized);
      if (bytes > MISSION_STATE_MAX_BYTES) {
        throw Error(`Mission state exceeds the 256 KiB limit (${bytes} bytes; maximum ${MISSION_STATE_MAX_BYTES} bytes).`);
      }
      // Reuse the measured native JSON bytes for the isolated persisted value.
      storage.set(key, JSON.parse(serialized)[key]);
      const statePath = executionStatePath(config);
      mkdirSync(path.dirname(statePath), { recursive: true });
      writeFileSync(statePath, serialized);
      if (options.retainSnapshots !== false) snapshots.push(copy(value));
      saveObserver?.(value, bytes, serialized);
    },
  };
  const groupSteps = new Map<string, any>();
  const transports = new Map<string, { value: any; receipt: any }>();
  let committedAdmission: any;
  function transport(key: string, value: any, continuation?: any, requestDigest?: string) {
    value = receiptData(value);
    const prior = transports.get(key);
    if (prior) {
      if (canonicalDigest(value) !== canonicalDigest(prior.value))
        throw new Error("Changed grouped receipt on replay");
      return copy(prior.receipt);
    }
    const file = path.join(root, ".pi/subagents/execute", value.invocation, "loop-io/receipts", digest(key), "000000.json");
    const { store, scope } = executeStore(root, config.invocation);
    const operation = store.readRecords(scope).records
      .find((row: any) => row.opKey === `operation:${key}`);
    const marker = { seq: 0, key, result: value, resultDigest: canonicalDigest(value),
      ...(operation || requestDigest ? { requestDigest: operation?.requestDigest ?? requestDigest } : {}),
      ...(continuation ? { continuation } : {}) };
    const bytes = canonicalViewJSON(marker);
    mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, bytes);
    const projection = copy(value);
    for (const step of projection.steps) {
      if (step.operation === "drain" || ["baseline", "nextBaseline"].includes(step.operation))
        delete step.result.P;
      if (step.operation === "prepare" || step.operation === "apply" && projection.operation !== "selection") {
        delete step.result.acceptance;
        delete step.result.acceptanceHistory;
      }
      if (step.operation === "apply" && projection.operation !== "selection") delete step.result.view;
      if (step.operation === "apply" && (projection.operation !== "selection" || step.result.selected !== null))
        delete step.result.completedTasks;
    }
    const saved = commitExecute(root, config.invocation, `loop-io:loop-io/receipts/${digest(key)}/000000.json`,
      marker.requestDigest ?? canonicalDigest(value), "receipt", marker);
    const { identity, head, P } = saved;
    const receipt = { path: file, digest: digest(bytes), head, storeId: identity.storeId, P, projection };
    transports.set(key, { value: copy(value), receipt: copy(receipt) });
    return receipt;
  }
  let gateExecutions = 0;
  async function operation(request: Request, grouped = false) {
    calls.push(copy(request));
    const response = responder ? await responder(request, () => normal(request, grouped)) : normal(request, grouped);
    if (pitakoAgentFamily(request.agent) === "loop-io" && response.ok && !grouped && /\.acceptance(?:\.g[23])?\.gate(?:\.r\d+)?$/.test(request.key)) {
      const { operation, ...input } = JSON.parse(request.task);
      if (operation === "gate" && input.task?.id === "final-acceptance") {
        const receipt = JSON.parse(response.output!);
        response.output = JSON.stringify(receipt.finalGate ? receipt : commitFinalGate(input, receipt));
      }
    }
    if (request.agent === "pitako.request-observer" && response.ok) {
      const { epoch, storeId, expectedHead, ...input } = JSON.parse(request.task);
      const result = JSON.parse(response.output!);
      if (result.ok === true) response.output = JSON.stringify(commitRequestObservation(root, input, result));
    }
    if (response.runId) native.set(response.runId, copy(response)); native.set(request.key, copy(response));
    return response;
  }
  async function compound(request: Request): Promise<Result> {
    let input = JSON.parse(request.task);
    const selectionReplay = input.refs?.director ? input : null;
    const drainReplay = input.refs && input.operation === "drain" ? input : null;
    let key = request.key.replace(/\.r\d+$/, "");
    const steps: any[] = [];
    async function step(name: string, call: Request) {
      const id = `${key}.${name}`;
      let result = groupSteps.get(id);
      if (!result) {
        const cachedGate = pitakoAgentFamily(call.agent) === "loop-io" && JSON.parse(call.task).operation === "gate"
          ? native.get(call.key) : undefined;
        const response = cachedGate?.ok ? copy(cachedGate) : await operation(call, true);
        if (!response.ok || response.results?.[0]?.exitCode !== 0) throw response;
        result = JSON.parse(response.output!);
        if (name === "prepare" || name === "apply") {
          const current = readBacklog(root, "spec");
          commitExecute(root, config.invocation, `loop-io:loop-io/steps/${digest(id)}/000000.json`, canonicalDigest(JSON.parse(call.task)), "marker", {
            key: id, operation: name, result,
            context: { tasks: current.backlog?.tasks ?? [], digest: current.digest,
              current: name === "apply" ? result.selected : null },
          });
        }
        if (name === "gate") {
          const gateInput = JSON.parse(call.task);
          const { P, head, storeId, ...gateReceipt } = result;
          // A packed standalone response is just the wire. Reuse the full marker for a close.
          if (typeof gateReceipt.gates === "string") {
            const { store, scope } = executeStore(root, config.invocation);
            result = store.readRecords(scope, head).records.find((row: VerifiedStoreRecord) =>
              row.kind === "marker" && row.opKey === `worker-gate:${gateInput.key}`)!.body;
            result = executeField(result, "result");
          } else result = gateReceipt;
          commitExecute(root, config.invocation, `loop-io:loop-io/steps/${digest(id)}/000000.json`, canonicalDigest(gateInput), "marker", {
            key: id, operation: name, request: gateInput,
            result: { receipt: result, contextPeak: result.contextPeak ?? null }, workerOriginal: readWorkerOriginal(gateInput),
          });
        }
        groupSteps.set(id, result);
      }
      steps.push({ key: id, operation: name, result });
      return result;
    }
    const io = (key: string, input: any): Request => ({ ...request, key, task: JSON.stringify(input) });
    try {
      if (input.refs) {
        const { operation, ...stored } = input;
        input = { ...resolveStoredGroupedInput(operation, stored), operation };
        if (input.replay) {
          calls.push(copy(request));
          return { ...normalExternal(request), output: transportOutput(operation, input.replay) };
        }
        key = input.key;
      }
      if (input.recovery) {
        calls.push(copy(request));
        return { ...normalExternal(request), output: JSON.stringify(receiptTransport(recoverStoredWorker(input))) };
      }
      let admissionReference: { seq: number; digest: string } | undefined;
      if (input.admission) {
        const saved = admitExecuteRoot(root, config.invocation, input.admission);
        // These long drives exercise workflow replay, not SQLite's last-close
        // checkpoint. Keep the WAL open without sharing child transactions.
        // Paired two-file runs (worker-relaunch / demand-observation, seconds):
        // Base 1254af2: 1.96 / 1.65 with the reader, 2.80 / 2.48 without.
        // Repair-budget candidate: 2.17 / 1.88 with it, 3.16 / 2.48 without.
        // The reader removes 0.60–0.99 s per drive here, not all full-suite contention.
        if (options.keepWalOpen && !walReaders.has(root))
          walReaders.set(root, openSqliteSync(executeStore(root, config.invocation).store.file, { readOnly: true }));
        committedAdmission = saved.result;
        admissionReference = { seq: saved.head.seq, digest: saved.head.hash };
        input.admission = committedAdmission;
      }
      const operationSaved = ["advance", "selection", "close"].includes(input.operation) ? (() => {
        const { admission, ...data } = input;
        return commitExecute(root, config.invocation, `operation:${key}`, canonicalDigest(input), "operation",
          { operation: input.operation, request: data, ...(admissionReference ? { admission: admissionReference } : {}) });
      })() : undefined;
      if (input.operation === "drain") recordFinalDrainInput(input);
      const drained: any[] = [], results = new Map<string, any>();
      for (const intention of input.intentions) {
        const { expectedFrom, expectedDigestFrom, ...data } = intention.input;
        if (expectedFrom) { const anchor = results.get(expectedFrom); data.expected = { count: anchor.count, head: anchor.head }; }
        if (expectedDigestFrom) data.expectedDigest = results.get(expectedDigestFrom).digest;
        let value = groupSteps.get(intention.key);
        if (!value) {
          const call = intention.operation === "ledger"
            ? { ...request, key: intention.key, agent: "pitako.execution-ledger", task: JSON.stringify({ invocation: config.invocation, ...data }) }
            : io(intention.key, data);
          const response = await operation(call);
          if (!response.ok) throw response;
          value = JSON.parse(response.output!); groupSteps.set(intention.key, value);
          if (intention.operation === "apply") {
            const current = readBacklog(root, data.specId);
            commitExecute(root, config.invocation, `loop-io:loop-io/${key}.drain/steps/${digest(intention.key)}/000000.json`,
              canonicalDigest(intention), "marker", { key: intention.key, operation: "apply", result: value,
                resultDigest: canonicalDigest(value),
                context: { tasks: current.backlog?.tasks ?? [], digest: current.digest, current: value.selected } });
          }
        }
        results.set(intention.key, value);
        drained.push({ key: intention.key, operation: intention.operation, result: value });
      }
      const drain = transport(input.operation === "drain" ? key : `${key}.drain`,
        { invocation: input.invocation, steps: drained }, undefined, canonicalDigest(input.intentions));
      if (input.operation === "drain") {
        if (drainReplay) {
          const { operation, ...stored } = drainReplay;
          const replay = resolveStoredGroupedInput(operation, stored).replay;
          if (!replay || typeof replay !== "object" || Array.isArray(replay))
            throw new Error("Expected a committed drain replay.");
          return { ...normalExternal(request), output: JSON.stringify(receiptTransport({ ...replay })) };
        }
        return { ...normalExternal(request), output: JSON.stringify(drain) };
      }
      steps.push({ key: `${key}.drain`, operation: "drain", result: drain });
      if (input.operation === "advance") {
        await step("prepare", io(`${key}.prepare`, { operation: "prepare", ...input.prepare })).catch(error => {
          if (error.output && admissionReference && operationSaved) {
            const receipt = JSON.parse(error.output);
            if (receipt.viewOverflow) error.output = JSON.stringify({ ...receipt, overflowAdmission: {
              head: operationSaved.head, storeId: operationSaved.identity.storeId,
              associationDigest: canonicalDigest(input.admission.association), topicId: 1, key,
            } });
          }
          throw error;
        });
      }
      let selected: any;
      if (input.operation === "selection") {
        try {
          selected = await step("apply", io(input.apply.key, { operation: "apply", ...input.apply }));
        } catch (error) {
          const failed = error as Result;
          if (failed.output) {
            const rejection = JSON.parse(failed.output);
            const rejectedDrain = retainSelectionRejection(input, { ...rejection, message: rejection.reason });
            if (rejectedDrain) failed.output = JSON.stringify({ ...rejection, rejectedDrain });
            const replayed = selectionReplay && replaySelectionRejection(selectionReplay, input,
              { ...rejection, message: rejection.reason, rejectedDrain });
            if (replayed) return { ...normalExternal(request), output: JSON.stringify(receiptTransport(replayed)) };
          }
          throw error;
        }
      }
      let requests = await step("requests", { ...request, key: `${key}.requests`, agent: "pitako.request-observer",
        task: JSON.stringify({ invocation: input.invocation, cursor: 0 }) } as Request);
      async function baseline(name: string, intent: any, eligible: boolean, details: any = {}) {
        const cancelled = requests.requests.some((entry: any) => entry.taskId === intent.taskId);
        const overLimit = name === "nextBaseline" && intent.attempt > A_max;
        if (eligible && !cancelled && requests.next === null && !overLimit) {
          groupedBaselineBudget(input.operation, input, name, intent, details, steps);
          const value = await step(name, io(`${intent.key}.baseline`, { operation: "baseline", intent }));
          Object.assign(steps.at(-1).result, { captured: true, ...details });
          return value;
        }
        steps.push({ key: `${key}.${name}`, operation: name, result: { captured: false, ...details,
          ...(details.variant !== undefined ? { variant: null } : {}),
          reason: cancelled ? "cancelled" : eligible && overLimit ? "attempt-limit" : "not-eligible" } });
      }
      if (input.operation === "selection" && input.baseline) await baseline("baseline", input.baseline, selected.selected?.id === input.baseline.taskId);
      let contextPeak: any;
      if (input.operation === "close") {
        const gate = await step("gate", io(input.gate.key, { operation: "gate", ...input.gate }));
        contextPeak = gate.contextPeak ?? null;
        const kind = input.gate.workerStatus === "complete" && !gate.mutated &&
          gate.gates.length === input.gate.task.gates.length && input.gate.task.gates.every((command: any) =>
            gate.gates.some((result: any) => result.id === command.id && result.status === "pass")) ? "unit" : "pause";
        const sealed = await step("seal", { ...request, key: `${input.gate.checkpoint.key}.seal`,
          agent: "pitako.checkpoint-sealer",
          task: JSON.stringify(resolveSealerIntents({ ...input.seal[kind], kind })) } as Request);
        steps[steps.length - 2].result = { receipt: gate, contextPeak };
        steps.at(-1).result = { kind, workerStatus: input.gate.workerStatus, mutated: gate.mutated,
          after: gate.after, gate: { path: drain.path, digest: drain.digest }, receipt: sealed };
        commitExecute(root, config.invocation, `step:${key}.seal`, canonicalDigest(input.seal[kind]), "seal",
          { key: `${key}.seal`, result: steps.at(-1).result });
        steps.at(-1).key = `${key}.seal`;
        if (input.nextBaseline) {
          const earlier = requests;
          requests = await step("nextRequests", { ...request, key: `${key}.nextRequests`, agent: "pitako.request-observer",
            task: JSON.stringify({ invocation: input.invocation, cursor: 0 }) } as Request);
          if (requests.requests.length < earlier.requests.length ||
              canonicalDigest(requests.requests.slice(0, earlier.requests.length)) !== canonicalDigest(earlier.requests))
            throw new Error("loop-io request snapshot integrity conflict");
          const outcome = sealed.outcome;
          const variant = kind === "pause" && input.gate.workerStatus !== "blocked" &&
            !closeSuccessorRefusal(input.taskFrame, gate) && ["sealed", "observed"].includes(outcome) ? outcome : null;
          await baseline("nextBaseline", input.nextBaseline[variant ?? "sealed"], variant !== null, { variant, sealOutcome: outcome });
        }
      }
      const receipt = transport(key, {
        invocation: input.invocation, operation: input.operation, steps,
        ...(input.operation === "close" ? { contextPeak } : {}),
      }, input.operation === "close" ? closeContinuation(input, steps) : undefined);
      const { projection, ...reference } = receipt;
      return { ...normalExternal(request), output: transportOutput(input.operation, reference) };
    } catch (error) {
      const failed = error as Result;
      return { ...normalExternal(request), ok: false, ...(failed.stopped ? { stopped: true } : {}),
        ...(failed.error ? { error: failed.error } : {}), results: [{ exitCode: 1 }],
        output: failed.output ?? JSON.stringify({ error: "loop-io", reason: String(error),
          ...(error instanceof StoreError ? { code: error.code } : {}) }) } as Result;
    }
  }
  function normalExternal(request: Request): Result {
    return { ok: true, key: request.key, agent: request.agent, runId: `native-${request.key}`,
      asyncDir: `/native/async/${request.key}`,
      externalAdapter: { outputArtifacts: { stdoutPath: `/native/async/${request.key}/stdout.log`, stderrPath: `/native/async/${request.key}/stderr.log` } },
      results: [{ exitCode: 0 }] } as Result;
  }
  // Controlled admission boundary mirrors separate inert data and native digest;
  // the registered Node recovery cases independently exercise the real producer.
  function admissionSnapshot(key = "inspect-initial") {
    const saved = storage.get("pitako-execute");
    const cursor = saved?.invocation === config.invocation ? saved : undefined;
    const sealerHalt = cursor?.action?.kind === "launched" && cursor.action.role === "reviewer" &&
      /\.task-(reviewer|synthesis)$/.test(cursor.action.key) &&
      ["checkpoint-integrity", "native-barrier"].includes(cursor.halt?.stage);
    const gateHalt = cursor?.action?.kind === "pending" && cursor.action.op === "gate" &&
      /^(?:timeout|gate-renewal-(?:stop|interrupt|permission))$/.test(cursor.halt?.stage ?? "");
    const finalReviewTimeout = cursor?.action?.kind === "launched" && cursor.action.role === "reviewer" &&
      (cursor.action.key.includes(".review.") || executeAnalysisSlot(cursor.action.key)?.role === "compliance") &&
      cursor.halt?.stage === "timeout";
    const closingInterruption = cursor?.action?.kind === "launched" && cursor.action.role === "reviewer" &&
      ["review", "compliance"].includes(cursor.loop?.phase) && cursor.halt?.stage === "native-barrier";
    const retainedInspector = cursor?.action?.kind === "launched" && cursor.action.role === "execution-inspector" &&
      cursor.action.runId;
    const analysisValidationReplay = cursor?.action?.kind === "launched" && cursor.action.role === "reviewer" &&
      executeAnalysisSlot(cursor.action.key) && (!cursor.halt || cursor.halt.stage === "validation-exhausted") && !cursor.hostHalt;
    const workerReportReplay = cursor?.action?.kind === "launched" && cursor.action.role === "worker" &&
      !cursor.action.runId && !cursor.halt && !cursor.hostHalt;
    let timeoutProjection, selectionRecovery, retained, storeFailure, haltOriginal, initialAdvance;
    try {
      if (cursor) verifyRetainedDirectorRejections(root, cursor);
      if (cursor) verifyIntegratedReviewChain(root, cursor, config.missionPath);
      initialAdvance = cursor ? boundEpochAdvanceReplay(root, config, config.preliminary, cursor)
        : readInitialAdvanceReplay(root, config, config.preliminary);
      if (cursor?.action?.kind === "terminal" ||
          cursor?.action?.kind === "pending" && cursor.action.opKey.endsWith(".acceptance.gate") && !cursor.halt)
        readExecuteAdmission(root, cursor);
      timeoutProjection = cursor ? readExecuteTimeoutProjection(root, cursor) : undefined;
      selectionRecovery = cursor ? readExecuteSelectionReplay(root, cursor) : undefined;
      const synthesisHalt = cursor?.halt?.stage === "semantic-block" && cursor.action.key?.endsWith(".review.director-synthesis");
      retained = sealerHalt || gateHalt || finalReviewTimeout || retainedInspector || analysisValidationReplay || workerReportReplay || timeoutProjection || synthesisHalt ||
        cursor?.loop?.phase === "director" && cursor.action.kind === "launched" &&
          ["execution-director", "execution-inspector"].includes(cursor.action.role) ||
        cursor?.halt?.stage === "task-review-model" && cursor.action.runId ||
        closingInterruption || ["native-barrier", "native-permission"].includes(cursor?.halt?.stage) ||
        cursor?.action?.kind === "launched" && cursor.action.key.includes(".review.") ||
        cursor && earlyAnalysisReplayRole(cursor) === "review"
        ? boundRetainedAnalyses(root, metadata.commonDir, selected.source, selected.digest,
        config.preliminary.binding, { missionId: config.missionId, missionPath: config.missionPath,
          invocation: config.invocation, sourceRefs: [] }) : undefined;
      const gap = cursor && !retained?.reviewValidation && earlyAnalysisReplayGap(cursor, config.missionPath, config.missionId);
      if (gap) return { value: { version: 1, error: gap } };
      if (cursor) haltOriginal = retainedExecuteHalt(root, cursor);
    } catch (error) {
      if (!(error instanceof StoreError)) return { value: { version: 1, error: String((error as Error).message) } };
      storeFailure = { code: error.code, reason: error.message };
    }
    const base = { version: 1, binding: config.preliminary.binding, checkout: copy(checkout),
      ...(storeFailure ? { storeFailure } : {}), ...(haltOriginal ? { haltOriginal } : {}),
      ...(timeoutProjection ? { timeoutDigest: canonicalDigest(timeoutProjection) } : {}),
      ...(selectionRecovery ? { selectionRecovery } : {}),
      ...(initialAdvance ? { initialAdvance } : {}),
      ...(retained ? { retainedAnalyses: retained.originals, retainedReferences: retained.references,
        validationPublishers: retained.validationPublishers, reviewValidation: retained.reviewValidation, workerReport: retained.workerReport } : {}),
      ...(!storeFailure && !initialAdvance && !cursor ? { admission: { maxCycles: admittedLimit,
        reviewModels: reviewModels(root, path.join(root, "private-agent")),
        taskReviewer: DEFAULT_TASK_REVIEWER, taskSynthesis: DEFAULT_TASK_SYNTHESIS } } : {}) };
    const value = hostResponse ? hostResponse(key, base) : base;
    return { timeoutProjection, value: Array.isArray(value.retainedAnalyses)
      ? { ...value, recoveryDigest: value.retainedAnalyses === retained?.originals &&
        value.retainedReferences === retained?.references ? retained!.digest :
        digest(JSON.stringify([value.retainedAnalyses, value.retainedReferences])) } : value };
  }
  function workflowConfig(override: object) {
    let observed, timeoutProjection, baselineHistory, closingArchiveSource;
    try {
      const verifiedHostHalt = boundExecuteHostHalt(root, { ...config, amendments: [] });
      if (verifiedHostHalt) return { ...config, verifiedHostHalt, ...override };
      ({ value: observed, timeoutProjection } = admissionSnapshot());
      if (!observed.initialAdvance) {
        baselineHistory = boundExecuteBaselineHistory(root, config, storage.get("pitako-execute"));
        closingArchiveSource = boundClosingArchiveSource(root, config, storage.get("pitako-execute"));
      }
    }
    catch { return { ...config, ...override }; } // Actual failure still occurs at the host boundary.
    return { ...config, ...(baselineHistory ? { baselineHistory } : {}),
      ...(closingArchiveSource ? { closingArchiveSource } : {}),
      ...(observed.storeFailure ? { preliminaryStoreFailure: observed.storeFailure } : {}),
      ...(observed.initialAdvance && storage.get("pitako-execute")?.invocation === config.invocation
        ? { initialAdvance: observed.initialAdvance } : {}),
      ...(observed.recoveryDigest ? { recovery: {
      originals: observed.retainedAnalyses, digest: observed.recoveryDigest,
      references: observed.retainedReferences,
      validationPublishers: observed.validationPublishers,
      reviewValidation: observed.reviewValidation,
      workerReport: observed.workerReport,
    } } : {}), ...(observed.timeoutDigest ? { timeoutRecovery: {
      packet: timeoutProjection, digest: observed.timeoutDigest,
    } } : {}), ...override };
  }
  let workflowAttempt = 0;
  let parentWorkflowRunId: string;
  function startWorkflow() {
    workflowAttempt++;
    parentWorkflowRunId = nativeRunId(workflowAttempt === 1 ? "workflow" : `workflow-${workflowAttempt}`);
  }
  const runs = {
    all: async (requests: Request[]) => Promise.all(requests.map(async request => {
      launches.push(copy(request)); clock += 10;
      const validation = request.agent === "pitako.loop-verify-selection" ? JSON.parse(request.task).validation : undefined;
      if (validation?.review || validation?.worker) {
        const mission = JSON.parse(readFileSync(config.missionPath, "utf8"));
        mission.workflowChildren.push({key: request.key, agent: request.agent, workflowRunId: parentWorkflowRunId});
        writeFileSync(config.missionPath, JSON.stringify(mission));
      }
      const grouped = pitakoAgentFamily(request.agent) === "loop-io" && ["advance", "selection", "close", "drain"].includes(JSON.parse(request.task).operation);
      const run = () => {
        const prior = admittedCloses.get(request.key);
        if (prior && prior !== JSON.stringify(request)) throw new Error("Native close key/params mismatch");
        if (validation?.worker && validation.stage === "o1") {
          const response = spawnSync(process.execPath, ["--eval", `
            await import(${JSON.stringify(gitFakeBootstrap)});
            process.argv[1] = ${JSON.stringify(path.resolve("skills/execute/loop-io.mjs"))};
            await import(process.argv[1]);
          `], { cwd: root, env: process.env, input: request.task, encoding: "utf8" });
          if (response.status === null || !response.stdout) throw new Error(String(response.error ?? response.stderr));
          return { ...normalExternal(request), ok: response.status === 0, output: response.stdout, results: [{ exitCode: response.status }] };
        }
        return validation
            ? withExecuteStore(root, config.invocation, async () => {
              try {
                return { ...normalExternal(request), output: JSON.stringify(await runOperation("verifySelection", JSON.parse(request.task))) };
              } catch (error) {
                return { ...normalExternal(request), ok: false, results: [{ exitCode: 1 }],
                  output: JSON.stringify({ error: "loop-io", reason: (error as Error).message }) };
              }
            }, executeEpoch(config.invocation, request.key))
            : ["loop-io", "request-observer", "checkout-observer", "checkpoint-sealer"].includes(pitakoAgentFamily(request.agent) ?? "")
              ? withExecuteStore(root, config.invocation, () => grouped ? compound(request) : operation(request),
                executeEpoch(config.invocation, request.key)) : operation(request);
      };
      const response: Result = launchResponder ? await launchResponder(request, run) : await run();
      if (request.agent === "pitako.originals-verifier" && response.reused) return response;
      if (pitakoAgentFamily(request.agent) === "loop-io" && response.runId === `native-${request.key}`)
        response.runId = nativeRunId(request.key);
      if (grouped && JSON.parse(request.task).operation === "close" && response.ok)
        admittedCloses.set(request.key, JSON.stringify(request));
      if (!options.rawWorkerReceipts && request.agent === "pitako.worker" && response.structuredOutput?.status !== "complete" && response.structuredOutput &&
          response.structuredOutput.checkpointReceipt?.kind !== "pause")
        delete response.structuredOutput.checkpointReceipt;
      // Publish the final controlled response, including caller-supplied findings.
      for (const entry of response.results ?? []) for (const file of [entry.savedOutputPath, entry.structuredOutputPath])
        if (file?.startsWith(root + "/") && existsSync(file) && response.structuredOutput)
          writeFileSync(file, JSON.stringify(response.structuredOutput));
      const worker = request.agent === "pitako.worker" || request.resume && /\.t\d+\.a\d+(?:\.c1)?$/.test(request.key);
      if (worker &&
          response.ok && response.structuredOutput && response.runId === nativeRunId(request.key)) {
        const resumedBinding = request.resume ? { "pitako.checkpoint/1": {
          association: readExecuteIntentContext(root, storage.get("pitako-execute")).intent.association,
        } } : undefined;
        const published = childResponse(request.key, { ...request, agent: request.agent ?? "pitako.worker",
          ...(resumedBinding ? { extensionBindings: resumedBinding } : {}) },
          { root, workerRunId: response.runId, workflowRunId: parentWorkflowRunId }, undefined, 1, response.structuredOutput);
        if (response.key === request.key && published.results?.[0]?.savedOutputPath && response.results?.[0])
          response.results[0].savedOutputPath = published.results[0].savedOutputPath;
      }
      if (/\.task-(reviewer|synthesis)(?:\.c[12])?$/.test(request.key) && response.runId ||
          request.key.includes(".review.") && response.runId ||
          response.agent === "pitako.execution-director" && response.runId ||
          request.agent === "pitako.execution-inspector" && response.runId ||
          request.key.endsWith(".demand-observation") && response.runId ||
          /\.compliance(?:\.c[12])?$/.test(request.key) && response.runId ||
          request.agent === "pitako.checkpoint-sealer" && response.runId ||
          request.agent === "pitako.checkout-observer" && response.runId ||
          worker && response.runId &&
          (response.ok && response.structuredOutput || response.stopped ||
            response.key === request.key ||
            response.results?.some(result => result.timedOut) || response.terminalOutcome?.reason === "timeout" ||
            /^Blocked by pi-subagents permission rule:/.test(response.error ?? "")) ||
          pitakoAgentFamily(request.agent) === "loop-io" && response.runId) {
        const asyncDir = path.join(root, worker ? ".pi/native-originals" : ".pi/native-review", response.runId!);
        mkdirSync(asyncDir, { recursive: true });
        const file = response.results?.[0]?.savedOutputPath ?? response.results?.[0]?.structuredOutputPath;
        const workflowDir = path.join(path.dirname(asyncDir), parentWorkflowRunId);
        const producerAgent = request.agent ?? (worker ? "pitako.worker" : /\.director\.c[12]$/.test(request.key) ? response.agent :
          pitakoReviewerAgent(request.key) ?? (request.key.includes(".review.") ? "pitako.reviewer" : undefined));
        mkdirSync(workflowDir, { recursive: true });
        appendFileSync(path.join(workflowDir, "workflow-children.jsonl"),
          JSON.stringify({ type: "settle", key: request.key, fingerprint: canonicalDigest(request),
            result: pitakoAgentFamily(request.agent) === "loop-io" && /\.finishDrain(?:\.v\d+)?(?:\.r\d+)?$/.test(request.key) ? { ...response,
              results: response.results?.map((result: NonNullable<Result["results"]>[number]) =>
                ({ ...result, task: request.task })) } : response }) + "\n");
        if (!worker || !response.ok || !response.structuredOutput) {
          const checkoutStdout = request.agent === "pitako.checkout-observer" && typeof response.output === "string"
            ? path.join(asyncDir, "external-0.stdout.log") : undefined;
          if (checkoutStdout) writeFileSync(checkoutStdout, response.output!);
          writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({
            runId: response.runId, parentWorkflowRunId, cwd: root, workflowKey: request.key, state: response.state ?? "complete",
            timeoutMs: request.timeoutMs,
            steps: [{ agent: producerAgent, exitCode: response.results?.[0]?.exitCode ?? 0,
              structuredOutput: response.structuredOutput, ...(checkoutStdout ? {
                runner: { type: "external-cli" }, externalProcess: {
                  stdoutPath: checkoutStdout, exitCode: response.results?.[0]?.exitCode,
                  processSignal: response.results?.[0]?.processSignal,
                },
              } : {}) }],
          }));
          const mission = existsSync(config.missionPath) ? JSON.parse(readFileSync(config.missionPath, "utf8"))
            : { id: config.missionId, workflowChildren: [] };
          if (validation?.review || validation?.worker)
            mission.workflowChildren = mission.workflowChildren.filter((child: {key: string}) => child.key !== request.key);
          mission.workflowChildren.push({ key: request.key, runId: response.runId, agent: producerAgent,
            workflowRunId: parentWorkflowRunId, artifactPaths: [asyncDir, file].filter(Boolean) });
          writeFileSync(config.missionPath, JSON.stringify(mission));
        }
      }
      if (response.runId) native.set(response.runId, copy(response)); native.set(request.key, copy(response));
      return response;
    })),
    status: async (ref: string) => { statusCalls.push(ref); return status(ref); },
    host: async (key: string, params: any, command = key === "execute-settings" ? "SETTINGS" : key.startsWith("inspect-") ? "READ" : "CHUNK") => {
      hostCalls.push(key); expect(params).toEqual({ kind: "command", command, timeoutMs: 86400000 });
      let value: any;
      if (["inspect-initial", "inspect-initial.r1", "inspect-initial.r2"].includes(key)) value = admissionSnapshot(key).value;
      else if (key === "execute-settings") value = { maxCycles: admittedLimit,
        taskReviewer: DEFAULT_TASK_REVIEWER, taskSynthesis: DEFAULT_TASK_SYNTHESIS };
      else if (key.startsWith("inspect-")) value = transported ? { selected: { digest: selected.digest }, transport: transported.transport, checkout: copy(checkout) } : { ...metadata, checkout: copy(checkout) };
      else { const index = Number(key.slice(6)); value = transported ? transported.packets[index] : { digest: selected.digest, content: chunks[index] }; }
      const stdout = JSON.stringify(hostResponse && !["inspect-initial", "inspect-initial.r1", "inspect-initial.r2"].includes(key) ? hostResponse(key, value) : value);
      let outputPath = `/native/host/${key}.log`;
      if (value.checkpointObservation) {
        const runId = parentWorkflowRunId;
        const asyncDir = path.join(root, ".pi/native-review", runId);
        outputPath = path.join(root, ".pi/subagents/artifacts/outputs", runId, "host", `${key}.log`);
        mkdirSync(path.dirname(outputPath), { recursive: true });
        mkdirSync(asyncDir, { recursive: true });
        writeFileSync(outputPath, `${stdout}\n`);
        writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({ runId, cwd: root,
          workflowGraph: { runId, nodes: [{ kind: "host-step", id: key,
            hostStep: { verdict: "pass", reportPath: `${key}.log` } }] } }));
        const mission = existsSync(config.missionPath) ? JSON.parse(readFileSync(config.missionPath, "utf8"))
          : { id: config.missionId, workflowChildren: [] };
        mission.runs = [...mission.runs ?? [], { runId, mode: "workflow", asyncDir }];
        writeFileSync(config.missionPath, JSON.stringify(mission));
      }
      return { ok: true, stdout, outputPath };
    },
  };
  const track = <T>(promise: Promise<T>) => {
    settlements.push(promise.then(() => undefined, () => undefined)); return promise;
  };
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const controlledDate = { now: () => clock };
  function records() {
    const cursor = storage.get("pitako-execute");
    const { store, scope } = executeStore(root, config.invocation, false, cursor.epoch);
    const entries = store.readRecords(scope, cursor.head).records.filter((row: any) => row.kind === "ledger")
      .flatMap((row: any) => row.body.entries);
    return verifyLedger(root, config.invocation, {
      count: entries.length, head: entries.length ? digest(canonicalViewJSON(entries.at(-1))) : null,
    }, cursor.epoch);
  }
  const controllerStatus = async (ref: string): Promise<WorkflowScriptChildResult> =>
    ({ key: ref, output: "", artifactPaths: [], ...await runs.status(ref) } as WorkflowScriptChildResult);
  function executeWorkflow(script: string, hostCommands?: ReturnType<ReturnType<typeof executionResource>["resolve"]>["hostCommands"],
    run: typeof runWorkflowScript | typeof controlledWorkflow = runWorkflowScript): Promise<Outcome> {
    return track((async () => {
      startWorkflow();
      const runtime: Parameters<typeof runWorkflowScript>[0] = { script, state,
        admit: calls => admission?.(calls),
        launch: async (key, params) => ({ key, artifactPaths: [], ...(await runs.all([{ ...params, key } as Request]))[0] } as WorkflowScriptChildResult),
        status: controllerStatus,
        host: async (key, params) => ({ ...await runs.host(key, params, hostCommands?.find(command => command.key === key)?.command),
          key, kind: "command", state: "passed", exitCode: 0, stderr: "", durationMs: 0 }),
        onEmit: values => { emits.splice(0, emits.length, ...values); },
      };
      const observed = await run(runtime);
      return observed.value as Outcome;
    })());
  }
  const controllerScript = (override = {}, script = source) =>
    `const config = ${JSON.stringify(workflowConfig(override))};\n${script}`;
  return { root, processes: budget.processes, expectProcessBudget: (maximum: number) => expectProcessBudget(budget.processes(), maximum),
    observedCandidate, verifications, calls, launches, hostCalls, statusCalls, emits, storage, snapshots, native, plan, worker, result, state,
    gateExecutions: () => gateExecutions,
    setSaveObserver: (observer: typeof saveObserver) => { saveObserver = observer; },
    setInvocation: (invocation: string) => { config.invocation = invocation; },
    setLimit: (value: number) => { admittedLimit = value; },
    setAdmission: (value?: typeof admission) => { admission = value; },
    setRespond: (value?: typeof responder) => { responder = value; }, setStatus: (value: typeof status) => { status = value; },
    setTaskGatePass: (value: typeof taskGatePass) => { taskGatePass = value; },
    setLaunchRespond: (value?: typeof launchResponder) => { launchResponder = value; },
    setObservationResponse: (value?: typeof observationResponse) => { observationResponse = value; },
    setHostResponse: (value?: typeof hostResponse) => { hostResponse = value; }, setFailSave: (value?: typeof failSave) => { failSave = value; },
    changeCheckout: (version = 1) => {
      if (!options.realCheckout) throw new Error("changeCheckout requires realCheckout: true");
      writeFileSync(path.join(root, "candidate-drift"), String(version)); checkout = observedCandidate();
    }, advance: (ms: number) => { clock += ms; },
    records,
    admitted: () => {
      const cursor = storage.get("pitako-execute");
      const { store, scope } = executeStore(root, cursor.invocation, false, cursor.epoch);
      return store.readRecords(scope, cursor.head).records.find((row: any) => row.kind === "root-admission")!.body;
    },
    current: () => storage.get("pitako-execute"),
    history: () => records().filter((record: any) => record.kind === "loop").map((record: any) => ({
      ...record.body, outcome: summarizeLoops([record])[0]!.status,
    })),
    execute: (override = {}, script = source): Promise<Outcome> => {
      startWorkflow();
      return track(new AsyncFunction("config", "runs", "state", "emit", "Date", script)(workflowConfig(override), runs, state, (value: any) => emits.push(copy(value)), controlledDate));
    },
    executeNative: (override = {}, script = source): Promise<Outcome> =>
      executeWorkflow(controllerScript(override, script)),
    executeControlledReplay: (override = {}): Promise<Outcome> =>
      executeWorkflow(controllerScript(override), undefined, (runtime: Parameters<typeof runWorkflowScript>[0]) => controlledWorkflow({
        ...runtime,
        // Preserve the SDK's script-visible status failure, including on a key-only lookup.
        status: async (ref: string) => {
          const observed = await controllerStatus(ref);
          if (!observed.ok) throw new Error(`Status '${ref}' failed: ${observed.output}`);
          return observed;
        },
      })),
    executeRegistered: (transform?: (script: string) => string): Promise<Outcome> => {
      const { id, invocation, missionId, missionPath } = config;
      const { script, hostCommands } = executionResource().resolve({ id, root, invocation, missionId, missionPath });
      return executeWorkflow(transform ? transform(script) : script, hostCommands,
        options.controlledRegisteredWorkflow ? controlledWorkflow : runWorkflowScript);
    },
  };
}
export function gaps(result: Result) {
  const value = copy(result); value.structuredOutput.status = "gaps";
  value.structuredOutput.reason = "Concrete full-spec gap at src/missing.ts:1";
  value.structuredOutput.requirements[0].status = "gap"; return value;
}
export function closedInterruptedProducer(result: Result, cause: "stopped" | "permission" = "stopped"): Result {
  // Supported native SingleResult closure fields; not an invented stopped
  // terminalOutcome. The failure remains a failure and is never admitted as work.
  return { ...result, ok: false,
    ...(cause === "stopped" ? { stopped: true } : { error: "Blocked by pi-subagents permission rule: 'run' is denied." }),
    results: result.results?.map(item => ({ ...item, exitCode: cause === "stopped" ? -1 : 1,
      processSignal: cause === "stopped" ? "SIGTERM" : null })) };
}
export function cutAt(host: ControllerHost, predicate: (value: any) => boolean) {
  host.setFailSave(value => predicate(value) && !value.activePlan);
}
export function removeCache(host: ControllerHost) { const value = host.current(); value.activePlan = null; host.storage.set("invoke-human-1", value); }
export function expectImpediment(host: ControllerHost, output: Outcome, status: string, cause: string, persistence?: string) {
  expect(output).toMatchObject({ status, heading: `Execution ${status}`, loopsConsumed: 1 });
  const reports = host.emits.filter(item => item.type === "execution-loop");
  expect(reports.length).toBeGreaterThan(0);
  for (const report of reports) {
    expect(report).toEqual(output.loopReport);
    expect(report.status).toBe(status);
    expect(report.halt).not.toBeNull();
    expect(report.next).toBe(persistence === "Essential persistence failed"
      ? "restore essential persistence; resolve observed impediment before any continuation" : "resolve observed impediment");
    for (const reason of [report.reason, report.pending[0].reason, report.actionRequired, output.reason, output.actionRequired]) {
      expect(reason).toContain(cause);
      if (persistence) expect(reason).toContain(persistence);
      expect(reason).not.toContain("new invocation");
      expect(reason).not.toContain("authorized loops consumed");
    }
  }
}
