import path from "node:path";
import { canonicalDigest } from "./canonical.mjs";
import { StoreError } from "./pitako-store.ts";
import { A_max, CLOSING_COMPLIANCE_INVENTORY_MAX, CONTINUATION_BUDGET_CODE_PATTERN, CONTINUATION_BUDGET_PREFIX, DEMAND_OBSERVATION_MAX,
  EXECUTE_TRANSPORT_MAX, FOLDED_GATE_TAIL_MAX, SELECTED_TASK_MAX, SETTLEMENT_REMAINING_UNITS, TASK_REVIEW_PROJECTION_MAX,
  assertAttemptBudget, assertClosingComplianceBudget, assertDemandObservationBudget, assertTaskReviewProjectionBudget, continuationBudgetThrower,
  decodeExecuteColumn, finalAcceptanceSelectionBudgetScript, gateTaskProgressSource, isContinuationBudgetCode, progressHeaderBytes, progressSampleBytes,
  readPackedTaskProgress, taskProgressColumnMax, unpackSelectedTask } from "../skills/execute/budget.ts";

/** Native mission metadata and workflow state are separate files. */
export function executionStatePath(mission: { missionPath: string; missionId: string }): string {
  return path.join(path.dirname(mission.missionPath), mission.missionId, "state.json");
}

/**
 * The single retained execute/checkpoint contract version. The root workflow
 * receives it through resolved config; no older contract is migrated or replayed.
 */
export const EXECUTE_STATE_VERSION = 11;
export const EXECUTE_CONTINUATION_INCOMPATIBLE = "execute-continuation-incompatible";

// The sandbox embeds this factory, so it must not close over module bindings.
function continuationReader(ErrorType: typeof StoreError, version: number, code: typeof EXECUTE_CONTINUATION_INCOMPATIBLE) {
  return function readContinuation<T>(packet: T): T {
    if (packet === undefined || packet === null) return packet;
    if (typeof packet !== "object" || Array.isArray(packet) || !Object.hasOwn(packet, "version") ||
        (packet as { version?: unknown }).version !== version)
      throw new ErrorType(code,
        `${code}: Retained execute continuation has an incompatible packet version. No migration or replay is supported.`);
    return packet;
  };
}

export const readContinuation = continuationReader(StoreError, EXECUTE_STATE_VERSION, EXECUTE_CONTINUATION_INCOMPATIBLE);

// These bounded fields already travel in the admitted final-review seed.
export function closingArchiveFields(body: Record<string, unknown>) {
  const { acceptanceHistory, finalAttempt, cancelledScope } = body;
  return { acceptanceHistory, finalAttempt, ...(cancelledScope === undefined ? {} : { cancelledScope }) };
}

type ClosingArchiveRef = { seq: number; digest: string; contentDigest: string };
type ClosingArchiveSource = { ref: ClosingArchiveRef; fields: Record<string, unknown> };
function closingArchiveRestorer(digest: typeof canonicalDigest, ErrorType: typeof StoreError) {
  return function restoreClosingArchiveBody(packet: { body: Record<string, unknown>; source?: ClosingArchiveRef },
    head: { seq: number }, source?: ClosingArchiveSource) {
    const { body, source: ref } = packet;
    const validBody = body && typeof body === "object" && !Array.isArray(body);
    if (validBody && !Object.hasOwn(packet, "source") && Object.hasOwn(body, "finalAttempt") &&
        Object.hasOwn(body, "acceptanceHistory") &&
        (!source || digest(closingArchiveFields(body)) === source.ref.contentDigest)) return body;
    if (!validBody || !source || !ref || !Number.isSafeInteger(head?.seq) || ref.seq >= head.seq || ref.seq !== source.ref.seq ||
        ref.digest !== source.ref.digest || ref.contentDigest !== source.ref.contentDigest ||
        ["acceptanceHistory", "finalAttempt", "cancelledScope"].some(key => Object.hasOwn(body, key)) ||
        digest(source.fields) !== ref.contentDigest)
      throw new ErrorType("execute-continuation-integrity", "Missing or changed execute closing archive source.");
    return { ...body, ...JSON.parse(JSON.stringify(source.fields)) };
  };
}

export const restoreClosingArchiveBody = closingArchiveRestorer(canonicalDigest, StoreError);

// A standalone baseline already commits these exact bytes before the next
// worker. Keep that history out of subsequent gate and close projections.
export function baselineHistoryFacts(packet?: { results: unknown[]; intentions: unknown[]; taskState: unknown;
  view: unknown; taskFrame: unknown } | null) {
  if (!Array.isArray(packet?.results) || !Array.isArray(packet.intentions)) return undefined;
  const { results, intentions, taskState, view, taskFrame } = packet;
  return { results, intentions, taskState, view, taskFrame };
}

// A paused repair exhausts its slot; a stalled gate also ends continuation.
export function closeSuccessorRefusal(frame?: { reviewRepair?: { attempt?: number; exhausted?: boolean } },
  gate?: { stalled?: boolean }) {
  if (frame?.reviewRepair?.attempt || frame?.reviewRepair?.exhausted) return "review-repair-exhausted";
  return gate?.stalled ? "stalled" : null;
}

export function summarizeRequestPage(page: { requests: unknown[]; next: number | null }, cursor: number,
    digest: (value: unknown) => string) {
  return { count: page.requests.length, cursor, next: page.next, digest: digest(page) };
}

export function retainedText(value: unknown, { units, bytes }: { units?: number; bytes: number }) {
  let result = "", remaining = bytes;
  for (const point of typeof value === "string" ? value.replace(/[\ud800-\udfff]/gu, "\uFFFD") : "") {
    const size = encodeURIComponent(JSON.stringify(point)).replace(/%[0-9A-F]{2}|[^%]/g, "x").length - 2;
    if (size > remaining || units !== undefined && result.length + point.length > units) break;
    result += point; remaining -= size;
  }
  return result;
}

export const TASK_REVIEW_FINDINGS_MAX = 8;
type TaskReviewReference = { key: string; runId: string; path: string; digest: string };
type ReviewQuestion = "completeness" | "correctness" | "scope";
type ReviewFinding = { summary?: unknown; evidence?: unknown; introducedByDelta?: unknown; affectsTask?: unknown; predatesTask?: unknown };

export function carriedTaskReview(task: { remaining?: { length: number }; progress?: { last5?: unknown[]; nonImproving?: number } }) {
  return !!task.remaining?.length || (task.progress?.last5?.length ?? 0) > 0 ||
    (task.progress?.nonImproving ?? 0) > 0;
}

export function taskReviewProjection(original: unknown, reference: TaskReviewReference, carried: boolean) {
  const value = original as Partial<Record<ReviewQuestion, { score: number; verdict: unknown; findings: ReviewFinding[] }>>
    & { conflict?: unknown; remaining?: unknown; diagnosis?: unknown; revival?: unknown };
  const text = (item: unknown): item is string => typeof item === "string" && item.trim().length > 0;
  const questions = ["completeness", "correctness", "scope"] as const;
  const invalid = (message: string, rule: string, ...ids: string[]) =>
    Object.assign(new Error(message), { violations: [{ rule, ids: [reference.key, ...ids] }] });
  const scores: Partial<Record<ReviewQuestion, number>> = {}, blocking: string[] = [];
  let notes = false;
  for (const name of questions) {
    const answer = value?.[name];
    if (!answer || !Number.isInteger(answer.score) || answer.score < 0 || answer.score > 10 ||
        !text(answer.verdict) || !Array.isArray(answer.findings) || answer.findings.length > TASK_REVIEW_FINDINGS_MAX ||
        answer.score < 10 && !answer.findings.length)
      throw invalid("Invalid anchored task review answer.", "task-review-answer", name);
    scores[name] = answer.score;
    for (const [index, finding] of answer.findings.entries()) {
      if (!text(finding?.summary) || !text(finding?.evidence) ||
          typeof finding.introducedByDelta !== "boolean" || typeof finding.affectsTask !== "boolean")
        throw invalid("Invalid task review finding.", "task-review-finding", `${name}.findings.${index}`);
      if (finding.introducedByDelta || finding.affectsTask || carried && finding.predatesTask !== true)
        blocking.push(retainedText(finding.summary, { units: 256, bytes: 768 }));
      else notes = true;
    }
  }
  if (typeof value.conflict !== "boolean")
    throw invalid("Invalid task review conflict.", "task-review-conflict", "conflict");
  return { scores, admitted: Object.values(scores).every(score => score >= 9) && !blocking.length && !value.conflict,
    blocking, conflict: value.conflict, notes: notes ? reference : null,
    ...(Array.isArray(value.remaining) && value.remaining.every(text)
      ? { remaining: value.remaining.slice(0, 4).map(item => retainedText(item, { units: 256, bytes: 768 })) } : {}),
    ...(text(value.diagnosis) ? { diagnosis: retainedText(value.diagnosis, { units: 360, bytes: 1080 }) } : {}),
    ...(text(value.revival) ? { revival: retainedText(value.revival, { units: 360, bytes: 1080 }) } : {}) };
}

function taskReviewAdmission(assertBudget: typeof assertTaskReviewProjectionBudget) {
  return function admitTaskReviewProjection(value: unknown, reference: TaskReviewReference, agent: string, carried: boolean) {
    const entry = { reference, agent, projection: taskReviewProjection(value, reference, carried) };
    const bytes = encodeURIComponent(JSON.stringify(entry)).replace(/%[0-9A-F]{2}|[^%]/g, "x").length;
    assertBudget(bytes);
    return entry;
  };
}
export const admitTaskReviewProjection = taskReviewAdmission(assertTaskReviewProjectionBudget);

export function normalizedWorkerKnowledge(knowledge?: { findings?: unknown; handoff?: unknown }) {
  const bounded = (content: unknown) => retainedText(content, { bytes: 2048 });
  return {
    findings: Array.isArray(knowledge?.findings) ? knowledge.findings
      .filter(value => typeof value === "string" && value.trim()).slice(0, 8).map(bounded) : [],
    handoff: bounded(knowledge?.handoff),
  };
}

export function workerKnowledgeReference(original: { key: string; runId: string; sha256: string },
    knowledge: ReturnType<typeof normalizedWorkerKnowledge>, digest: (value: unknown) => string) {
  return { original: { key: original.key, runId: original.runId, sha256: original.sha256 },
    digest: digest(knowledge), handoff: knowledge.handoff };
}

type ContinuationCopy = (source: unknown, path: (string | number)[], target: unknown) => unknown;

// Only earlier native path fields in this plan ref may serve as copy sources.
export function copyPlanReferencePaths(ref: Record<string, unknown> | undefined, copy: ContinuationCopy) {
  if (!ref) return ref;
  const paths: { path: (string | number)[]; value: string }[] = [];
  const remember = (value: unknown, ...path: (string | number)[]) => {
    if (typeof value === "string") paths.push({ path: ["planRef", ...path], value });
  };
  const visit = (source: unknown, ...field: (string | number)[]) => {
    const pointer = (source as { same?: unknown[] } | undefined)?.same;
    const target = paths.find(({ path, value }) => source === value ||
      Array.isArray(pointer) && pointer.length === path.length && path.every((part, i) => part === pointer[i]));
    const value = copy(source, target?.path ?? ["planRef", ...field], target?.value);
    remember(typeof value === "string" ? value : source, ...field);
    return value;
  };
  remember(ref.asyncDir, "asyncDir");
  remember(ref.outputArtifactPath, "outputArtifactPath");
  if (Array.isArray(ref.results)) ref.results.forEach((result, i) => {
    remember(result?.savedOutputPath, "results", i, "savedOutputPath");
    remember(result?.structuredOutputPath, "results", i, "structuredOutputPath");
  });
  const outputReference = visit(ref.outputReference, "outputReference");
  const mapping = ref.outputPathMapping as Record<string, unknown> | undefined;
  const requestedPath = visit(mapping?.requestedPath, "outputPathMapping", "requestedPath");
  const savedPath = visit(mapping?.savedPath, "outputPathMapping", "savedPath");
  const artifactPaths = Array.isArray(ref.artifactPaths)
    ? ref.artifactPaths.map((value, i) => visit(value, "artifactPaths", i)) : undefined;
  if (outputReference === ref.outputReference && requestedPath === mapping?.requestedPath &&
      savedPath === mapping?.savedPath && !artifactPaths?.some((value, i) => value !== (ref.artifactPaths as unknown[])[i]))
    return ref;
  return { ...ref, ...(outputReference !== undefined ? { outputReference } : {}),
    ...(mapping && (requestedPath !== mapping.requestedPath || savedPath !== mapping.savedPath)
      ? { outputPathMapping: { ...mapping, requestedPath, savedPath } } : {}),
    ...(artifactPaths ? { artifactPaths } : {}) };
}

// Keep unequal normalized fields inline, without repeating equal facts from W.
export function copyWorkerKnowledge(source: unknown, original: unknown, copy: ContinuationCopy): unknown {
  // This reference resolves against a committed original, not the wire worker.
  if (source && typeof source === "object" && Object.hasOwn(source, "original")) return source;
  const path = ["worker", "value", "knowledge"];
  const whole = copy(source, path, original);
  if (whole !== source || !source || typeof source !== "object" || Array.isArray(source)) return whole;
  const knowledge = source as { findings?: unknown; handoff?: unknown };
  const raw = original as typeof knowledge | undefined;
  const projected = { ...knowledge };
  if (Object.hasOwn(knowledge, "handoff"))
    projected.handoff = copy(knowledge.handoff, [...path, "handoff"], raw?.handoff);
  if (Object.hasOwn(knowledge, "findings")) {
    const findingsPath = [...path, "findings"];
    const findings = copy(knowledge.findings, findingsPath, raw?.findings);
    const rawFindings: unknown[] = Array.isArray(raw?.findings) ? raw.findings : [];
    // Normalization drops blank and non-string findings, preserving the remaining order.
    const indices = rawFindings.flatMap((value, index) => typeof value === "string" && value.trim() ? [index] : []);
    projected.findings = findings === knowledge.findings && Array.isArray(findings)
      ? findings.map((finding, index) => {
        const rawIndex = indices[index];
        return copy(finding, [...findingsPath, rawIndex ?? index], rawIndex === undefined ? undefined : rawFindings[rawIndex]);
      }) : findings;
  }
  return projected;
}

type KnowledgePost = { id: number; type: string; content: unknown; metadata?: { idempotencyKey?: string; taskId?: string } };
type KnowledgeView = { posts?: KnowledgePost[] };
type WorkerKnowledge = { findings?: unknown; handoff?: unknown };
type KnowledgeSource = { reference?: { key: string; lineage?: { key: string } }; value?: { knowledge?: WorkerKnowledge }; knowledgeRef?: WorkerKnowledge };
type KnowledgePosition = { key?: string; loop?: number; attempt?: number; taskId?: string; association?: { invocation?: string } };
type KnowledgeFrame = { taskId?: string; intents?: Record<string, KnowledgePosition> | { through: { seq: number; digest: string } };
  workerKnowledge?: Record<string, WorkerKnowledge> };
type KnowledgeUnit = { taskId?: string; frame?: KnowledgeFrame };
type KnowledgePacket = { view?: KnowledgeView; attempt?: { checkpoint?: KnowledgePosition; taskId?: string; key?: string };
  taskFrame?: KnowledgeFrame; drained?: KnowledgeUnit[];
  intentions?: { operation?: string; input?: { record?: { kind?: string; body?: KnowledgeUnit } } }[] };
type KnowledgeOutput = { view?: KnowledgeView; projection?: { view?: KnowledgeView }; P?: {
  prompt?: { execution?: { worker?: KnowledgeSource; checkpoint?: KnowledgePosition;
    continuation?: KnowledgePacket; foldedContinuation?: KnowledgePacket & { worker?: KnowledgeSource } } };
  preview?: { view?: { items?: KnowledgePost[] } };
} };

// Board posts retain their identities; only matching content published under
// the same attempt's idempotency key is a copy of worker knowledge.
export function copyWorkerKnowledgePosts<T>(output: T, copy: ContinuationCopy): T {
  const receipt = output as KnowledgeOutput;
  const execution = receipt.P?.prompt?.execution;
  const folded = execution?.foldedContinuation;
  const baseline = execution?.continuation;
  const facts = new Map<string, { taskId: string | undefined; type: string; path: (string | number)[]; value: unknown }>();
  const register = (knowledge: WorkerKnowledge | undefined, position: KnowledgePosition | undefined, path: (string | number)[]) => {
    if (!knowledge || !position?.taskId) return;
    const prefix = `execute:${position.association?.invocation}:l${position.loop}:a${position.attempt}`;
    const taskId = position.taskId;
    if (typeof knowledge.handoff === "string")
      facts.set(`${prefix}:HANDOFF`, { taskId, type: "HANDOFF", path: [...path, "handoff"], value: knowledge.handoff });
    let ordinal = 0;
    if (Array.isArray(knowledge.findings)) knowledge.findings.forEach((value, index) => {
      if (ordinal < 8 && typeof value === "string" && value.trim() && !value.includes("\0"))
        facts.set(`${prefix}:FINDING:${ordinal++}`, { taskId, type: "FINDING", path: [...path, "findings", index], value });
    });
  };
  const registerPacket = (packet: KnowledgePacket, owner: string[]) => {
    // On a repair baseline the previous attempt's knowledge may still belong to a pending unit.
    const intents = packet.taskFrame?.intents ?? {};
    const taskId = packet.attempt?.taskId;
    const checkpoint = execution?.checkpoint;
    const position = (key: string) => {
      if (!Object.hasOwn(intents, "through"))
        return Object.hasOwn(intents, key) ? (intents as Record<string, KnowledgePosition>)[key] : undefined;
      // Fold verifies the exact slot prefix; derive only the Board routing
      // identity here, including when an earlier owner's checkpoint is off-wire.
      const suffix = /\.a([1-9]\d*)$/.exec(key);
      const attempt = Number(suffix?.[1]);
      if (suffix && taskId === packet.taskFrame?.taskId && checkpoint?.taskId === taskId &&
          Number.isSafeInteger(attempt) && attempt <= (checkpoint?.attempt ?? 0) &&
          key.slice(0, suffix.index) === packet.attempt?.key?.replace(/\.a[1-9]\d*$/, "") &&
          key.slice(0, suffix.index) === checkpoint?.key?.replace(/\.a[1-9]\d*$/, ""))
        return { ...checkpoint, key, attempt };
    };
    const frame = (source: KnowledgeFrame | undefined, path: (string | number)[]) => {
      for (const [key, knowledge] of Object.entries(source?.workerKnowledge ?? {})) {
        const intent = position(key);
        if (intent?.key === key && intent.taskId === taskId)
          register(knowledge, intent, [...owner, ...path, "workerKnowledge", key]);
      }
    };
    packet.drained?.forEach((unit, index) => frame(unit.frame, ["drained", index, "frame"]));
    packet.intentions?.forEach((intention, index) => {
      const record = intention.input?.record;
      if (intention.operation === "ledger" && record?.kind === "unit" && record.body?.taskId === taskId)
        frame(record.body?.frame, ["intentions", index, "input", "record", "body", "frame"]);
    });
    frame(packet.taskFrame, ["taskFrame"]);
  };
  if (baseline) registerPacket(baseline, ["execution", "continuation"]);
  if (folded) registerPacket(folded, ["execution", "foldedContinuation"]);
  const original = (worker: KnowledgeSource | undefined, position: KnowledgePosition | undefined, owner: string[]) => {
    if (!position || !worker || (worker.reference?.lineage?.key ?? worker.reference?.key) !== position.key) return;
    if (worker.knowledgeRef) register(worker.knowledgeRef, position, [...owner, "worker", "knowledgeRef"]);
    else register(worker.value?.knowledge, position, [...owner, "worker", "value", "knowledge"]);
  };
  original(folded?.worker, folded?.attempt?.checkpoint, ["execution", "foldedContinuation"]);
  original(execution?.worker, execution?.checkpoint, ["execution"]);
  const byId = new Map<number, ReturnType<typeof facts.get>>();
  const previousPosts = baseline?.view?.posts;
  const previous = new Map(Array.isArray(previousPosts) ? previousPosts.map((post, index) => [post.id, { post, index }]) : []);
  const project = (post: KnowledgePost, owner: (string | number)[], preview = false) => {
    const prior = previous.get(post.id);
    const samePost = owner[0] !== "execution" && prior && typeof prior.post.content === "string" &&
      prior.post.metadata?.idempotencyKey && prior.post.metadata.idempotencyKey === post.metadata?.idempotencyKey &&
      prior.post.metadata.taskId === post.metadata?.taskId && prior.post.type === post.type;
    const fact = preview ? byId.get(post.id) : facts.get(post.metadata?.idempotencyKey ?? "") ??
      (samePost ? { taskId: prior.post.metadata?.taskId, type: post.type, value: prior.post.content,
        path: ["execution", "continuation", "view", "posts", prior.index, "content"] } : undefined);
    const bound = fact?.type === post.type && (preview || post.metadata?.taskId === fact.taskId) ? fact : undefined;
    const content = copy(post.content, bound?.path ?? [], bound?.value);
    if (!preview) byId.set(post.id, bound ??
      ((baseline || folded) && post.metadata?.idempotencyKey && typeof post.content === "string" ? {
        taskId: post.metadata.taskId, type: post.type,
        value: post.content, path: owner } : undefined));
    return content === post.content ? post : { ...post, content };
  };
  const view = (value: KnowledgeView | undefined, owner: string[]) => value?.posts && Array.isArray(value.posts)
    ? { ...value, posts: value.posts.map((post, index) => project(post, [...owner, "posts", index, "content"])) } : value;
  const projected = { ...receipt };
  if (baseline?.view) projected.P = { ...receipt.P, prompt: { ...receipt.P?.prompt, execution: { ...execution,
    continuation: { ...baseline, view: view(baseline.view, ["execution", "continuation", "view"]) } } } };
  if (receipt.view) projected.view = view(receipt.view, ["view"]);
  if (receipt.projection?.view)
    projected.projection = { ...receipt.projection, view: view(receipt.projection.view, ["projection", "view"]) };
  const preview = receipt.P?.preview;
  if (Array.isArray(preview?.view?.items)) projected.P = { ...projected.P, preview: { ...preview,
    view: { ...preview.view, items: preview.view.items.map(post => project(post, [], true)) } } };
  return projected as T;
}

export function executeContinuationScript(): string {
  return `const EXECUTE_STATE_VERSION = ${EXECUTE_STATE_VERSION};
const EXECUTE_CONTINUATION_INCOMPATIBLE = ${JSON.stringify(EXECUTE_CONTINUATION_INCOMPATIBLE)};
const EXECUTE_TRANSPORT_MAX = ${EXECUTE_TRANSPORT_MAX};
const CLOSING_COMPLIANCE_INVENTORY_MAX = ${CLOSING_COMPLIANCE_INVENTORY_MAX};
const DEMAND_OBSERVATION_MAX = ${DEMAND_OBSERVATION_MAX};
const FOLDED_GATE_TAIL_MAX = ${FOLDED_GATE_TAIL_MAX};
const SETTLEMENT_REMAINING_UNITS = ${SETTLEMENT_REMAINING_UNITS};
const SELECTED_TASK_MAX = ${SELECTED_TASK_MAX};
const progressHeaderBytes = ${progressHeaderBytes}, progressSampleBytes = ${progressSampleBytes}, taskProgressColumnMax = ${taskProgressColumnMax};
const TASK_REVIEW_PROJECTION_MAX = ${TASK_REVIEW_PROJECTION_MAX};
const TASK_REVIEW_FINDINGS_MAX = ${TASK_REVIEW_FINDINGS_MAX};
const A_max = ${A_max};
const CONTINUATION_BUDGET_PREFIX = ${JSON.stringify(CONTINUATION_BUDGET_PREFIX)};
const CONTINUATION_BUDGET_CODE_PATTERN = ${JSON.stringify(CONTINUATION_BUDGET_CODE_PATTERN)};
${isContinuationBudgetCode.toString()}
${StoreError.toString()}
const throwContinuationBudget = (${continuationBudgetThrower.toString()})(StoreError);
${assertAttemptBudget.toString()}
${assertClosingComplianceBudget.toString()}
${finalAcceptanceSelectionBudgetScript()}
${assertDemandObservationBudget.toString()}
${assertTaskReviewProjectionBudget.toString()}
${decodeExecuteColumn.toString()}
${readPackedTaskProgress.toString()}
${unpackSelectedTask.toString()}
${gateTaskProgressSource.toString()}
${closingArchiveFields.toString()}
const restoreClosingArchiveBody = (${closingArchiveRestorer})(canonicalDigest, StoreError);
${baselineHistoryFacts.toString()}
${closeSuccessorRefusal.toString()}
${summarizeRequestPage.toString()}
${retainedText.toString()}
${carriedTaskReview.toString()}
${taskReviewProjection.toString()}
const admitTaskReviewProjection = (${taskReviewAdmission.toString()})(assertTaskReviewProjectionBudget);
${normalizedWorkerKnowledge.toString()}
${workerKnowledgeReference.toString()}
${copyWorkerKnowledge.toString()}
${copyPlanReferencePaths.toString()}
${copyWorkerKnowledgePosts.toString()}
const readContinuation = (${continuationReader.toString()})(StoreError, EXECUTE_STATE_VERSION, EXECUTE_CONTINUATION_INCOMPATIBLE);`;
}
