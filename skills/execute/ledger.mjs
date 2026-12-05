import "./loader.mjs";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { pathToFileURL } from "node:url";
import { canonicalDigest, canonicalJSON, sha256 as digest } from "../../extensions/canonical.mjs";
import { workerAttemptProducer } from "./halt-evidence.mjs";
const { PitakoStore, StoreError } = await import("../../extensions/pitako-store.ts");
const { baselineHistoryFacts, closingArchiveFields, copyPlanReferencePaths, copyWorkerKnowledge, copyWorkerKnowledgePosts, normalizedWorkerKnowledge, readContinuation, summarizeRequestPage, workerKnowledgeReference } =
  await import("../../extensions/execute-state.ts");
const { BOARD_PREVIEW_ITEMS_MAX, EXECUTE_PREVIEW_MAX, EXECUTE_PREVIEW_TARGET_EXTRA, EXECUTE_PREVIEW_TARGET_MIN, EXECUTE_TRANSPORT_MAX,
  FINAL_ACCEPTANCE_MAX, FOLDED_GATE_TAIL_MAX, LOOP_SUMMARIES_MAX, LOOP_SUMMARY_TEXT_MAX, REQUEST_PREVIEW_ITEMS_MAX,
  assertAttemptBudget, assertClosingComplianceBudget, assertContinuationFits, assertWorkerLaunchBudget, continuationBytes,
  isContinuationBudgetCode, selectedTaskProjection, sharedCloseReserve, successorCloseReserve, throwContinuationBudget } = await import("./budget.ts");

import { safePath, validateExpected, readRequest } from "../../extensions/hash-ledger.mjs";

export { canonicalJSON, readRequest };
const invocationStore = new AsyncLocalStorage();
export async function withExecuteStore(root, invocation, fn, epoch = invocationStore.getStore()?.epoch ?? 0, cursor) {
  const scope = executeScope(invocation, epoch ?? 0);
  if (epoch === null && (!Number.isSafeInteger(cursor?.expectedHead?.seq) ||
      cursor.expectedHead.seq < 1 || !isHash(cursor.expectedHead.hash)))
    throw new Error("Closing publication integrity: invalid input head");
  const existing = invocationStore.getStore();
  if (existing) {
    if (existing.root !== root || existing.invocation !== invocation || existing.epoch !== epoch)
      throw new Error("Execute store session identity mismatch.");
    return fn();
  }
  const store = new PitakoStore(root, executeProjection, cursor && { root, storeId: cursor.storeId });
  try {
    return await store.withSession(() => {
      // Check identity before the head: a replaced DB is not a damaged old epoch.
      if (epoch === null) {
        const prefix = scope.slice(0, -1);
        const { scope: bound } = verifyExecuteStoreForWrite(root, store, { scope, head: cursor.expectedHead,
          matchesScope: name => name.startsWith(prefix) && /^(0|[1-9]\d*)$/.test(name.slice(prefix.length)) });
        epoch = Number(bound.slice(prefix.length));
        executeScope(invocation, epoch);
      } else if (cursor) {
        verifyExecuteStoreForWrite(root, store, { scope, head: cursor.expectedHead });
      }
      return invocationStore.run({ root, invocation, epoch, store, ledgerDigests: new WeakMap() }, fn);
    });
  } catch (error) {
    if (error?.code === "store-replaced" && !error.recovery)
      error.recovery = verifyExecuteStoreForWrite(root);
    if (!error?.recovery && error?.code !== "ENOENT" && isLedgerIntegrityError(error))
      verifyExecuteStoreForWrite(root);
    throw error;
  }
}
const isHash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const keys = (value, names) => value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join(",") === names;

export function ledgerPath(root, invocation) {
  if (!path.isAbsolute(root) || typeof invocation !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(invocation) || invocation.includes(".."))
    throw new Error("Invalid ledger root or invocation.");
  return safePath(path.join(root, ".pi/subagents/execute", invocation));
}

export function executeScope(invocation, epoch = invocationStore.getStore()?.epoch ?? 0) {
  ledgerPath(process.cwd(), invocation);
  if (!Number.isSafeInteger(epoch) || epoch < 0) throw new Error("Invalid execute epoch.");
  return `exec:${invocation}.e${epoch}`;
}

/** Native child keys carry the epoch even when the operation has no store refs yet. */
export function executeEpoch(invocation, key) {
  ledgerPath(process.cwd(), invocation);
  const prefix = `invoke-${invocation}`;
  if (typeof key !== "string" || !key) throw new Error("Invalid execute child key.");
  if (!key.startsWith("invoke-")) return 0;
  if (!key.startsWith(prefix + "."))
    throw new Error("Execute child key differs from its invocation.");
  const suffix = key.slice(prefix.length);
  const match = /^\.e([1-9]\d*)\./.exec(suffix);
  if (suffix.startsWith(".e") && !match) throw new Error("Invalid execute epoch key.");
  const epoch = match ? Number(match[1]) : 0;
  executeScope(invocation, epoch);
  return epoch;
}

function ledgerRecords(rows) {
  return rows.filter(row => row.kind === "ledger").flatMap(row => row.body.entries);
}

function ledgerDigest(entry) {
  // Store entries are deeply frozen; reuse their canonical hash only within this invocation.
  const cache = invocationStore.getStore()?.ledgerDigests;
  if (!cache || !Object.isFrozen(entry)) return canonicalDigest(entry);
  if (!cache.has(entry)) cache.set(entry, canonicalDigest(entry));
  return cache.get(entry);
}

function projectionText(value, bytes = 128) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
  if (Buffer.byteLength(JSON.stringify(text)) <= bytes) return text;
  const suffix = " [truncated]";
  let end = Math.min(text.length, bytes);
  while (Buffer.byteLength(JSON.stringify(text.slice(0, end) + suffix)) > bytes) end--;
  return text.slice(0, end) + suffix;
}

// Values drive decisions; the verified reference supplies omitted originals.
function projectionPage(values, bytes, ref) {
  const items = [];
  for (const value of values) {
    if (Buffer.byteLength(JSON.stringify([...items, value])) > bytes) break;
    items.push(value);
  }
  return { items, total: values.length, omitted: values.length - items.length, ref };
}

function projectionRows(rows) {
  // Receipt addresses are derived from operation keys, not from their large bodies.
  const receipts = new Map(), markers = new Map();
  const operationName = row => {
    const key = row.opKey.slice("operation:".length);
    if (/\.a[1-9]\d*\.(close|baseline|gate)$/.test(key)) return key.split(".").at(-1);
    if (/\.selectionIO(?:\.d1|\.c2)?$/.test(key)) return "selection";
    if (/\.(?:advance|nextAdvance)(?:\.v[1-9]\d*)?$/.test(key)) return "advance";
    return row.body.operation;
  };
  const plan = rows.findLast(row => row.kind === "operation" && row.body.request.plan);
  const closed = rows.findLast(row => row.kind === "ledger" && row.body.entries.some(entry => entry.kind === "loop"));
  const baseline = rows.findLast(row => row.kind === "operation" && operationName(row) === "baseline");
  const intent = rows.findLast(row => row.kind === "intent");
  // Before the new intent commits, the full fold still exposes the prior selection.
  const selected = intent && plan && intent.seq > plan.seq;
  const latestOperation = rows.findLast(row => row.kind === "operation");
  const obsoleteClose = row => row.kind === "operation" &&
    /^operation:.*\.a[1-9]\d*\.close$/.test(row.opKey) && row.seq < (plan?.seq ?? 0) && row.seq < (closed?.seq ?? 0);
  for (const row of rows) {
    if (row.kind !== "operation") continue;
    const key = row.opKey.slice("operation:".length);
    const name = operationName(row);
    receipts.set(`loop-io:loop-io/receipts/${digest(key)}/000000.json`, name);
    if (!["advance", "selection", "close"].includes(name)) continue;
    receipts.set(`loop-io:loop-io/receipts/${digest(`${key}.drain`)}/000000.json`, "drain");
    const steps = name === "advance" ? ["drain", "requests", "prepare"] :
      name === "selection" ? ["drain", "requests", "apply", "baseline"] :
        ["drain", "requests", "nextRequests", "nextBaseline"];
    for (const step of steps)
      markers.set(`loop-io:loop-io/steps/${digest(`${key}.${step}`)}/000000.json`, step);
  }
  let close = false, selection = false, requests = false, context = false;
  return rows.toReversed().filter(row => {
    // These originals are resolved from sources, not folded into decision fields.
    if (row.kind === "review-originals" || row.kind === "admission" ||
        row.kind === "seal" && row.opKey.startsWith("seal:")) return false;
    // A later plan clears taskFrame.
    // Neither selection nor baseline continuation can be written by a close.
    if (obsoleteClose(row)) return false;
    if (selected && row.seq < plan.seq &&
        (row.kind === "intent" && row !== intent || row.kind === "task-review-recovery")) return false;
    if (row.kind === "operation") {
      const name = operationName(row);
      if (selected && ["selection", "baseline"].includes(name) && row.seq < plan.seq) return false;
      if (name === "baseline" && row.seq < (baseline?.seq ?? 0) && row.seq < (closed?.seq ?? 0))
        return false;
      if (["advance", "gate"].includes(name) && row.seq < latestOperation.seq) return false;
    }
    const step = row.kind === "marker" ? markers.get(row.opKey) : null;
    if (["drain", "baseline", "nextBaseline"].includes(step)) return false;
    if (step === "requests" || step === "nextRequests") {
      if (requests) return false;
      requests = true;
    }
    if (step === "prepare" || step === "apply") {
      if (context) return false;
      context = Boolean(row.body.context && (row.body.result?.view ?? row.body.result?.receipt?.view));
    }
    if (row.kind !== "receipt") return true;
    const operation = receipts.get(row.opKey);
    if (["advance", "drain", "gate", "baseline"].includes(operation)) return false;
    if (operation === "close") {
      if (close) return false;
      close = row.body.continuation != null;
    }
    if (operation === "selection") {
      if (selection) return false;
      selection = Boolean(row.body.result?.steps?.find(step => step.operation === "apply")?.result.path);
    }
    return true;
  }).toReversed();
}

/** The projection is calculated only from the verified prefix supplied by PitakoStore. */
export function executeProjection(rows) {
  return foldExecuteProjection(projectionRows(rows), rows);
}

/** The same read-only gate replay is used by loop-io and timeout inspection. */
export function storedGateEvidence(records, request) {
  const gate = records.find(candidate => candidate.opKey === `worker-gate:${request.key}`);
  if (!gate || gate.kind !== "marker")
    throw new StoreError("store-corrupt", "Committed gate marker unavailable");
  const head = { seq: gate.seq, hash: gate.digest }, prefix = records.slice(0, gate.seq);
  const previousReceipt = prefix.findLast(candidate => candidate.kind === "receipt" &&
    ["selection", "close", "drain"].includes(candidate.body.result?.operation));
  const receiptReference = previousReceipt ? { path: path.join(ledgerPath(request.root, request.invocation), "loop-io", "receipts",
    digest(previousReceipt.body.key), "000000.json"), digest: digest(canonicalJSON(previousReceipt.body)) } : null;
  const predecessor = prefix.findLast(candidate => candidate.kind === "operation" &&
    (candidate.body.operation === "selection" ? candidate.body.request.baseline?.key === request.checkpoint.key :
      candidate.body.operation === "baseline" ? candidate.body.request.intent?.key === request.checkpoint.key :
      candidate.body.operation === "close" && Object.values(candidate.body.request.nextBaseline ?? {})
        .some(intent => intent.key === request.checkpoint.key)));
  const predecessorReceipt = prefix.find(candidate => candidate.kind === "receipt" &&
    candidate.body.key === predecessor?.body.request.key);
  const steps = predecessorReceipt?.body.result.steps;
  const view = predecessor?.body.operation === "baseline" ? readContinuation(predecessor.body.request.continuation)?.view :
    predecessor?.body.operation === "selection" ? steps?.find(step => step.operation === "apply")?.result.view :
      steps?.find(step => step.operation === "gate")?.result.receipt.view;
  if (!predecessor || canonicalDigest({ operation: predecessor.body.operation, ...predecessor.body.request }) !==
      predecessor.requestDigest || !Array.isArray(view?.posts))
    throw new StoreError("store-corrupt", "Committed gate lacks its worker launch view");
  return { ...gate.body.result, head,
    receiptReference, gateTask: request.task, boardPostIds: view.posts.map(post => post.id) };
}

export function storedGateProjection(store, scope, prefix, request) {
  const gate = storedGateEvidence(prefix.records, request);
  const saved = store.read(scope, gate.head);
  return { ...gate, P: saved.P, storeId: saved.identity.storeId };
}
/** Full-fold oracle: keep independent selection evidence without a second reducer. */
export function fullExecuteProjection(rows) {
  return foldExecuteProjection(rows, rows);
}

export function sameOutputCopy(source, same, target) {
  if (source === undefined || target === undefined) return source;
  const digest = canonicalDigest(source);
  return digest === canonicalDigest(target) ? { same, digest } : source;
}

export function compactBacklogStep(operation, name, result) {
  if (name === "prepare" || name === "apply" && operation !== "selection") {
    delete result.acceptance;
    delete result.acceptanceHistory;
  }
  if (name === "apply" && operation !== "selection") delete result.view;
  if (name === "apply" && (operation !== "selection" || result.selected !== null))
    delete result.completedTasks;
}

export function finalGateSelectionRow(rows, gateKey) {
  const key = gateKey.replace(/\.r\d+$/, "").replace(/\.acceptance\.g[23]\.gate$/, ".acceptance.gate");
  return rows.findLast(row => row.kind === "operation" && row.body.operation === "selection" &&
    row.body.request.apply?.key?.replace(/\.selection(?:\.d1|\.c2)?$/, ".acceptance.gate") === key);
}

export function finalGateSelectionResult(rows, row, before = Infinity) {
  const selection = row.body.request;
  const selected = rows.find(candidate => candidate.kind === "receipt" &&
    candidate.body.key === selection.key && candidate.seq > row.seq && candidate.seq < before);
  const applied = selected?.body.result?.steps.find(step => step.operation === "apply")?.result;
  if (!applied || applied.selected !== null || selection.baseline)
    throw new StoreError("store-corrupt", "Final acceptance gate/selection integrity mismatch");
  if (selected.body.requestDigest !== row.requestDigest)
    throw new Error("Committed selection replay differs from its exact receipt.");
  return { applied, selected, selection };
}

export function closeGateWithoutView(receipt, definitions) {
  const { view, gates, ...gate } = receipt;
  const capped = gates.map(entry => ({ ...entry, tail: entry.tail.slice(0, FOLDED_GATE_TAIL_MAX) }));
  const ids = capped.map(entry => entry.id);
  const gateIds = sameOutputCopy(ids, ["P", "prompt", "selectedTask", "gates", "ids"], definitions?.map(entry => entry.id));
  // The receipt and selected definitions have the same ordered IDs when all
  // gates ran. One authenticated list is cheaper than one pointer per result.
  const full = { ...gate, gates: capped };
  if (gateIds === ids) return full;
  const compact = { ...gate, gateIds, gates: capped.map(({ id, ...entry }) => entry) };
  return Buffer.byteLength(JSON.stringify(compact)) < Buffer.byteLength(JSON.stringify(full)) ? compact : full;
}

export function sharedCloseGate(P, receipt) {
  const folded = P?.prompt.execution?.foldedContinuation?.gate?.receipt;
  if (folded && receipt?.view) {
    const gate = closeGateWithoutView(receipt, P.prompt.selectedTask?.gates);
    const shared = sameOutputCopy(gate, ["P", "prompt", "execution", "foldedContinuation", "gate", "receipt"], folded);
    if (shared !== gate) return shared;
  }
}

export function resolveRequestSnapshot(summary, rows, invocation) {
  if (summary == null || Array.isArray(summary.requests)) return summary;
  const fail = () => { throw new StoreError("execute-continuation-integrity", "Committed request snapshot integrity mismatch"); };
  const { count, cursor, next, digest } = summary;
  if (!keys(summary, "count,cursor,digest,next") || !isHash(digest) ||
      !Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(cursor) || cursor < 0)
    fail();
  const limit = cursor + count;
  if (!Number.isSafeInteger(limit) || !(next === null || next === limit && next > cursor)) fail();
  const windows = [];
  for (const row of rows) {
    if (row.kind !== "observation" || row.body.operation !== "requests") continue;
    const { result: page, observation } = row.body;
    const address = observation
      ? /^requests:.+:(\d+)$/.exec(row.opKey)
      : /^requests:(\d+):[a-f0-9]{64}$/.exec(row.opKey);
    const start = Number(address?.[1]);
    if (!Number.isSafeInteger(start) || start < cursor || start > limit ||
        page?.version !== 1 || page.ok !== true || page.invocation !== invocation ||
        !Array.isArray(page.requests)) continue;
    const end = start + page.requests.length;
    if (!(page.next === null || page.next === end && end > start)) continue;
    windows.push({ row, page, observation, start, end });
  }
  const verify = ({ row, page, observation, start }) => {
    const pageDigest = canonicalDigest(page);
    if (observation
      ? row.opKey !== `requests:${observation.key}:${start}` ||
        row.requestDigest !== canonicalDigest({ invocation, cursor: start, observation }) ||
        !rows.some(source => source.kind === "operation" && source.seq < row.seq &&
          source.seq === observation.input?.seq && source.digest === observation.input.digest)
      : row.opKey !== `requests:${start}:${pageDigest}` || row.requestDigest !== pageDigest) fail();
  };
  const prefix = [];
  // TODO requests are append-only; overlapping committed windows carry the same records.
  // A grouped wire page can be shorter than its source, so use offsets, not page boundaries.
  for (const window of windows.sort((a, b) => a.start - b.start)) {
    const offset = window.start - cursor, end = window.end - cursor;
    if (offset > prefix.length) break;
    if (window.end === limit && window.page.next === next) {
      verify(window);
      const snapshot = { ...window.page, requests: prefix.slice(0, offset).concat(window.page.requests) };
      if (canonicalDigest(snapshot) === digest) return snapshot;
    }
    if (Math.min(count, end) > prefix.length) {
      verify(window);
      for (let i = prefix.length; i < Math.min(count, end); i++)
        prefix.push(window.page.requests[i - offset]);
    }
  }
  return fail();
}

export function taskReviewRequestSnapshot(rows, gate, invocation) {
  const windows = rows.filter(row => row.kind === "observation" && row.body.operation === "requests" &&
    row.body.observation?.input.seq === gate.seq && row.body.observation.input.digest === gate.digest);
  if (!windows.length) return { snapshot: null, cancellation: null, observation: null };
  const fail = () => { throw new StoreError("execute-continuation-integrity", "Task review request snapshot integrity mismatch"); };
  const source = rows.find(row => row.kind === "operation" && row.body.operation === "gate" &&
    row.seq === gate.seq && row.digest === gate.digest);
  const start = windows.findLastIndex(row => row.opKey === `requests:${row.body.observation.key}:0`);
  if (!source || start < 0) fail();
  const pages = windows.slice(start);
  const requests = [];
  let cursor = 0;
  for (const row of pages) {
    const { observation, result } = row.body;
    if (cursor === null || row.opKey !== `requests:${observation.key}:${cursor}` || !Array.isArray(result?.requests))
      fail();
    for (const request of result.requests) requests.push(request);
    cursor = result.next;
    if (!(cursor === null || cursor === requests.length && result.requests.length > 0)) fail();
  }
  const { observation, result } = pages.at(-1).body;
  const snapshot = summarizeRequestPage({ ...result, requests }, 0, canonicalDigest);
  const exact = resolveRequestSnapshot(snapshot, [source, ...pages], invocation);
  // Only the first request for the selected task can change the reducer.
  const cancellation = exact.requests.find(request => request.taskId === source.body.request.task.id) ?? null;
  return { snapshot, cancellation, observation };
}

export function taskReviewWorkerHistory(input, records) {
  const operation = records.find(row => row.seq === input.seq && row.digest === input.digest);
  const request = operation?.body.request;
  const gate = records.find(row => row.opKey === `worker-gate:${request?.key}`) ??
    records.findLast(row => row.kind === "marker" && row.body.operation === "gate" &&
      row.body.request?.key === request?.key);
  const original = gate?.body.workerOriginal;
  const producer = workerAttemptProducer(original?.reference);
  const requested = workerAttemptProducer(request?.worker);
  if (operation?.kind !== "operation" || operation.body.operation !== "gate" || gate?.kind !== "marker" ||
      gate.seq <= operation.seq || !original?.value || !requested || producer?.key !== requested.key ||
      producer.runId !== requested.runId ||
      canonicalDigest({ operation: "gate", ...request }) !== operation.requestDigest)
    throw new StoreError("execute-continuation-integrity", "Task review recovery lacks its committed gate worker original.");
  return { ref: { seq: gate.seq, digest: gate.digest, contentDigest: canonicalDigest(original.value) },
    reference: original.reference, value: original.value };
}

export function taskReviewContextHistory(row) {
  if (row?.kind !== "task-review-context" || row.opKey !== `task-review-context:${row.body.key}`)
    throw new StoreError("execute-continuation-integrity", "Missing or changed task review context row.");
  return { ref: { seq: row.seq, digest: row.digest, contentDigest: canonicalDigest(row.body) }, context: row.body };
}

function foldExecuteProjection(rows, sources) {
  const recovery = sources.findLast(row => row.kind === "task-review-recovery");
  const operation = sources.findLast(row => row.kind === "operation");
  if (recovery && recovery.seq > (operation?.seq ?? 0)) {
    const request = sources.find(source => source.seq === recovery.body.gate.seq &&
      source.digest === recovery.body.gate.digest)?.body.request;
    const gate = sources.find(row => row.opKey === `worker-gate:${request?.key}`) ??
      sources.findLast(row => row.kind === "marker" &&
        row.body.operation === "gate" && row.body.request?.key === request?.key);
    if (!gate) throw new StoreError("store-corrupt", "Missing task review recovery gate");
    const prefix = sources.filter(row => row.seq <= gate.seq);
    const P = foldExecuteProjection(rows === sources ? prefix : projectionRows(prefix), prefix);
    const baseline = sources.find(row => row.seq === recovery.body.baseline);
    const { workerValueRef, ...body } = recovery.body;
    if (workerValueRef) {
      const { ref, reference } = taskReviewWorkerHistory(body.gate, prefix);
      const { value, ...worker } = P.prompt.execution.worker;
      if (canonicalDigest(ref) !== canonicalDigest(workerValueRef) ||
          canonicalDigest(worker.reference) !== canonicalDigest(reference) || canonicalDigest(value) !== ref.contentDigest)
        throw new StoreError("execute-continuation-integrity", "Task review recovery worker reference differs from its gate.");
      P.prompt.execution.worker = { ...worker, valueRef: ref };
    }
    P.prompt.execution.taskReviewRecovery = { ...body,
      baseline: baseline ? { checkpoint: baseline.body, intent: { seq: baseline.seq, digest: baseline.digest } } : null,
      drains: (recovery.body.drains ?? []).map(seq => {
        const row = sources.find(row => row.seq === seq && row.kind === "receipt");
        if (!row) throw new StoreError("store-corrupt", "Missing recovered cancellation receipt");
        const { result } = row.body;
        const steps = result.steps.map(step => {
          const value = { ...step.result };
          compactBacklogStep(result.operation, step.operation, value);
          return { ...step, result: value };
        });
        return { key: row.body.key,
          path: path.join(ledgerPath(request.checkpoint.association.root, request.checkpoint.association.invocation),
          "loop-io", "receipts", digest(row.body.key), "000000.json"),
          digest: digest(canonicalJSON(row.body)), projection: { ...result, steps } };
      }) };
    return P;
  }
  const ledger = ledgerRecords(rows);
  const control = { lastAttempt: null, selectedTask: null, intent: null,
    admission: null, operation: null, plan: null, taskFrame: null, finishDrain: null };
  const prompt = { selectedTask: null, admission: null };
  // Earlier advances are omitted from `rows` once a selection commits, but
  // the loop-open clock is still authoritatively bound to the verified prefix.
  const opensLoop = row => row.kind === "operation" &&
    ["advance", "selection"].includes(row.body.operation);
  const latest = sources.findLast(opensLoop);
  if (latest) {
    const loopNumber = row => row.body.request.prepare?.loop ?? row.body.request.apply?.loop;
    const number = loopNumber(latest);
    const advance = sources.find(row => opensLoop(row) &&
      row.body.operation === "advance" && loopNumber(row) === number);
    const startedAt = (advance ?? latest).body.request.loopStartedAt;
    const differs = sources.some(row => opensLoop(row) && loopNumber(row) === number &&
      row.body.request.loopStartedAt !== undefined && row.body.request.loopStartedAt !== startedAt);
    if (differs || startedAt !== undefined && (!Number.isSafeInteger(startedAt) || startedAt < 0))
      throw new StoreError("store-corrupt", "Conflicting committed loop-open time");
    if (startedAt !== undefined) prompt.loopOpen = { number, startedAt };
  }
  let admission = null, selection = null, selectionIntent = null, workerOriginal = null, workerCheckpoint = null;
  let baselineRow = null, closeReceipt = null, backlogPath = null, taskReviewRecovery = null;
  let demand = null;
  let tasks = [];
  function selectTask(id, reference) {
    const selected = tasks.find(task => task.id === id) ?? null;
    prompt.selectedTask = selected ? selectedTaskProjection(selected) : null;
    control.selectedTask = selected ? {
      id: selected.id, status: selected.status, ref: reference,
    } : null;
  }
  const summaries = summarizeLoops(ledger);
  const P = { lastAttempt: null, loopSummaries: summaries.map(summary => ({
    ...summary, gaps: projectionText(summary.gaps), review: projectionText(summary.review),
    compliance: projectionText(summary.compliance), rejection: projectionText(summary.rejection),
  })), closeReferences: [], planRejections: [], admittedTasks: projectionPage([], 768, null),
    manifest: { digest: null, length: 0, current: null },
    view: null, criterionStatuses: projectionPage([], 768, null), usage: { tokens: 0, known: 0, unknown: 0 },
    pendingDemand: { requests: projectionPage([], 768, null), sources: [] } };
  const criterionStatuses = [];
  let criterionRef = null;
  for (const row of rows) {
    const reference = { scope: row.scope, seq: row.seq, digest: row.digest };
    const inputReference = { seq: row.seq, digest: row.digest };
    if (row.kind === "root-admission") {
      control.admission = inputReference;
      admission = row.body;
    }
    if (row.kind === "operation") {
      control.operation = { operation: row.body.operation, key: row.body.request.key, input: inputReference };
      const observation = row.body.request.requestObservation;
      if (observation !== undefined) {
        if (!Number.isSafeInteger(observation) || observation < 0 ||
            observation >= Number.MAX_SAFE_INTEGER)
          throw new StoreError("store-corrupt", "Invalid stored request observation counter");
        control.requestObservation = observation +
          (["advance", "selection", "close"].includes(row.body.operation) ? 1 : 0);
      }
      if (row.body.operation === "selection") {
        selection = row.body.request;
        selectionIntent = workerOriginal = workerCheckpoint = null;
      }
      if (row.body.operation === "baseline") baselineRow = row;
      if (row.body.operation === "advance")
        control.operation.loop = row.body.request.prepare.loop;
      demand = row.body.request.demand ?? null;
      if (row.body.request.plan) {
        control.plan = inputReference;
        control.taskFrame = null;
      }
      if (Object.hasOwn(row.body.request, "taskFrame"))
        control.taskFrame = row.body.request.taskFrame ? inputReference : null;
    }
    if (row.kind === "task-review-recovery") taskReviewRecovery = row.body;
    if (row.kind === "intent") {
      control.intent = { ...reference };
      workerCheckpoint = null;
      if (row.body.taskId === selection?.baseline?.taskId &&
          row.body.loop === selection.baseline.loop) {
        selectionIntent = row.body;
        workerOriginal = null;
      }
    }
    if (row.kind === "ledger") {
      for (const entry of row.body.entries) {
        const body = entry.body;
        if (entry.kind === "unit" && !P.lastAttempt)
          // Revival needs the decision fields, not a second copy of report prose.
          P.lastAttempt = { taskId: body.taskId, number: body.attempt,
            result: body.result ? Object.fromEntries(["status", "revival"]
              .filter(field => Object.hasOwn(body.result, field)).map(field => [field, body.result[field]])) : null };
        if (entry.kind !== "loop") continue;
        const reference = { loop: entry.loop, scope: row.scope, seq: row.seq, digest: row.digest };
        P.closeReferences = [...P.closeReferences, reference].slice(-3);
        const summary = summarizeLoops([entry])[0];
        P.planRejections = [...P.planRejections,
          { loop: entry.loop, diagnostic: projectionText(summary.rejection) }].slice(-3);
        P.pendingDemand.sources = summary.status === "complete" ? [] :
          [{ ...reference, gaps: projectionText(summary.gaps), review: projectionText(summary.review),
            compliance: projectionText(summary.compliance) }];
        for (const value of body.usage ?? []) {
          if (value.tokens === null) P.usage.unknown++;
          else { P.usage.known++; P.usage.tokens += value.tokens; }
        }
      }
    }
    const result = row.body.result;
    // Direct drains use the slot key; grouped closing recovery adds ".drain".
    if (row.kind === "receipt" && /\.finishDrain(?:\.v[1-9]\d*)?(?:\.drain)?$/.test(row.body.key ?? "")) {
      const key = row.body.key.replace(/\.drain$/, "");
      control.finishDrain = { key, generation: Number(key.match(/\.v(\d+)$/)?.[1] ?? 0) };
    }
    if (row.kind === "receipt" && row.body.continuation != null) closeReceipt = row;
    if (row.kind === "receipt" && result?.operation === "selection")
      backlogPath = result.steps.find(step => step.operation === "apply")?.result.path ?? backlogPath;
    if (!result || row.kind === "receipt") continue;
    if (row.body.context) {
      const { digest, current } = row.body.context;
      tasks = row.body.context.tasks;
      selectTask(current?.id, reference);
      P.admittedTasks = projectionPage(tasks.map(task => ({
        id: task.id, status: task.status, title: projectionText(task.title),
        goal: projectionText(task.goal), remaining: projectionText(task.remaining),
        dependsOn: task.dependsOn.slice(0, 2),
        dependenciesOmitted: Math.max(0, task.dependsOn.length - 2),
      })), 768, reference);
      P.manifest = { digest, length: tasks.length, current: current?.id ?? null };
    }
    const view = result.view ?? result.receipt?.view;
    if (view) {
      const posts = projectionPage(view.posts.map(post => ({
        id: post.id, type: post.type, content: projectionText(post.content, 256),
      })), BOARD_PREVIEW_ITEMS_MAX, reference);
      P.view = { topicId: view.topicId, authority: view.authority, ...posts,
        omitted: (view.omitted ?? 0) + posts.omitted };
    }
    if (row.body.attempt) P.lastAttempt = row.body.attempt;
    if (row.body.workerOriginal) workerOriginal = row.body.workerOriginal;
    if (row.body.workerCheckpoint) workerCheckpoint = row.body.workerCheckpoint;
    if (row.body.operation === "gate") selectTask(row.body.request.task.id, reference);
    // Request identities are replay keys, not truncatable text previews.
    if (row.body.operation === "requests" || row.body.operation === "nextRequests")
      P.pendingDemand.requests = { ...projectionPage(result.requests.map(request => ({
        ...request,
        at: typeof request.at === "string" ? projectionText(request.at, 64) : request.at,
      })), REQUEST_PREVIEW_ITEMS_MAX, reference), next: result.next };
    if (row.body.operation === "seal" && result.receipt?.restored && P.lastAttempt)
      P.lastAttempt = { ...P.lastAttempt, restore: reference };
    if (row.body.operation === "gate" && !result.receipt.mutated) {
      for (const definition of row.body.request.task.gates) {
        const gate = result.receipt.gates.find(value => value.id === definition.id);
        for (const criterion of definition.verifies ?? []) {
          const prior = criterionStatuses.findIndex(value => value.criterion === criterion);
          if (prior !== -1) criterionStatuses.splice(prior, 1);
          // The preview needs statuses; full gate evidence retains candidate identities.
          criterionStatuses.push({ criterion, status: !gate ? "not-run" : gate.status === "pass" ? "passed" : "failed",
            loop: row.body.request.loop });
          criterionRef = reference;
        }
      }
    }
  }
  control.lastAttempt = P.lastAttempt;
  if (["advance", "selection"].includes(control.operation?.operation) ||
      ["selection", "close", "gate", "baseline"].includes(control.operation?.operation) && selection?.plan && selectionIntent) {
    prompt.admission = admission;
    if (control.operation.operation === "advance") {
      prompt.demand = demand;
      prompt.loopSummaries = summaries;
      prompt.transition = rows.findLast(row => row.kind === "operation" &&
        row.body.operation === "advance")?.body.request.transition ?? null;
    }
    if (control.operation.operation === "selection") prompt.loopSummaries = summaries;
    control.ledger = { count: ledger.length, head: ledger.length ? ledgerDigest(ledger.at(-1)) : null };
    control.lastConfirmed = ledger.findLast(entry => entry.kind === "unit")?.body.checkpoint ?? null;
    if (["selection", "close", "gate", "baseline"].includes(control.operation.operation) && selection?.plan && selectionIntent) {
      const checkpoint = workerCheckpoint ?? selectionIntent;
      const baselineRequest = baselineRow?.body.request;
      const continuation = [checkpoint.key, selectionIntent.key].includes(baselineRequest?.intent?.key)
        ? readContinuation(baselineRequest.continuation) : null;
      if (continuation?.requests)
        resolveRequestSnapshot(continuation.requests, sources.slice(0, baselineRow.seq - 1), baselineRequest.invocation);
      if (hasIntentReference(continuation?.taskFrame))
        continuationIntents(continuation, sources.slice(0, baselineRow.seq - 1), baselineRequest.intent);
      if (continuation) verifyContinuationKnowledge(continuation, sources.slice(0, baselineRow.seq - 1));
      const history = continuation && baselineHistory(baselineRow);
      let baseline = continuation;
      if (history) {
        const { results, intentions, taskState, view, taskFrame, ...current } = continuation;
        baseline = { ...current, history: history.ref };
      }
      // A close can supply the just-closed attempt or the baseline it captured.
      // Use the surrounding receipt to select it before interpreting its packet.
      const next = closeReceipt?.body.result.steps.find(step => step.operation === "nextBaseline")?.result;
      const priorKey = checkpoint.key.replace(/\.a([2-9]|[1-9]\d+)$/, (_, attempt) => `.a${Number(attempt) - 1}`);
      const foldedContinuation = closeReceipt && (closeReceipt.body.key === `${checkpoint.key}.close` ||
        !continuation && next?.captured && priorKey !== checkpoint.key && closeReceipt.body.key === `${priorKey}.close`)
        ? foldCloseContinuation(closeReceipt, sources, prompt.selectedTask?.gates, workerAttemptProducer(workerOriginal?.reference)?.key) : null;
      prompt.execution = { plan: selection.plan, backlogPath, checkpoint: workerCheckpoint ?? selectionIntent, worker: workerOriginal,
        ...(control.operation.operation === "selection" && selection.recoveries ? { recoveries: selection.recoveries } : {}),
        ...(taskReviewRecovery?.gate.seq === control.operation.input.seq ? { taskReviewRecovery } : {}),
        ...(control.operation.operation === "close" &&
            foldedContinuation?.attempt.key === (workerCheckpoint ?? selectionIntent).key
          ? { continuationRef: foldedContinuation.ref, foldedContinuation }
          : continuation?.attempt.key === selectionIntent.key ? { continuation: baseline } :
            foldedContinuation?.checkpoint.key === (workerCheckpoint ?? selectionIntent).key
              ? { continuationRef: foldedContinuation.ref, foldedContinuation } : {}) };
      const execution = prompt.execution;
      const prior = continuation?.attempt.key === checkpoint.key ? continuation :
        foldedContinuation?.checkpoint.key === checkpoint.key ? foldedContinuation : null;
      const usage = [...(prior?.usage ?? selection.usage ?? [])];
      if (workerOriginal) {
        const id = `${workerOriginal.reference.runId}:0`, reported = workerOriginal.usage;
        if (!usage.some(value => value.id === id)) usage.push({ id,
          tokens: reported && ["input", "output", "cacheRead", "cacheWrite"].every(field =>
            Number.isFinite(reported[field]) && reported[field] >= 0)
            ? ["input", "output", "cacheRead", "cacheWrite"].reduce((total, field) => total + reported[field], 0) : null });
      }
      execution.usage = usage;
      if (execution.continuation)
        execution.continuation = { ...execution.continuation,
          usage: sameOutputCopy(execution.continuation.usage, ["execution", "usage"], usage),
          lastConfirmed: execution.continuation.lastConfirmed == null ? execution.continuation.lastConfirmed :
            sameOutputCopy(execution.continuation.lastConfirmed, ["control", "lastConfirmed"], control.lastConfirmed) };
      if (execution.foldedContinuation) {
        // A captured next baseline changes the active checkpoint and clears its
        // worker. Keep a closed original inline when the active copy differs.
        execution.foldedContinuation = { ...foldedContinuation,
          usage: sameOutputCopy(foldedContinuation.usage, ["execution", "usage"], usage),
          worker: sameOutputCopy(foldedContinuation.worker, ["execution", "worker"], execution.worker),
          checkpoint: sameOutputCopy(foldedContinuation.checkpoint, ["execution", "checkpoint"], checkpoint),
          lastConfirmed: sameOutputCopy(foldedContinuation.lastConfirmed, ["control", "lastConfirmed"], control.lastConfirmed),
          attempt: { ...foldedContinuation.attempt,
            checkpoint: sameOutputCopy(foldedContinuation.attempt.checkpoint, ["execution", "checkpoint"], checkpoint) },
        };
      }
    }
    if (control.operation.operation === "selection" && !prompt.execution && selection?.plan)
      prompt.execution = { plan: selection.plan, backlogPath, usage: selection.usage ?? [],
        ...(selection.recoveries ? { recoveries: selection.recoveries } : {}) };
  }
  delete P.lastAttempt;
  // Don't charge a second copy of remaining when the exact task is present.
  const selectedPreview = P.admittedTasks.items.find(task => task.id === prompt.selectedTask?.id);
  if (selectedPreview) delete selectedPreview.remaining;
  P.criterionStatuses = projectionPage(criterionStatuses, 768, criterionRef);
  // Only previews may shrink; exact decision and prompt fields share the transport budget.
  const exactBytes = Buffer.byteLength(JSON.stringify({ control, prompt }));
  const pageBudget = Math.max(EXECUTE_PREVIEW_TARGET_MIN, exactBytes + EXECUTE_PREVIEW_TARGET_EXTRA);
  const size = () => exactBytes + Buffer.byteLength(',"preview":') + Buffer.byteLength(JSON.stringify(P));
  const pages = [P.pendingDemand.requests, P.admittedTasks, P.criterionStatuses, P.view].filter(Boolean);
  while (size() > pageBudget) {
    const page = pages.filter(page => page.items.length > (page === P.admittedTasks ? 2 : 1))
      .sort((a, b) => Buffer.byteLength(JSON.stringify(b.items)) - Buffer.byteLength(JSON.stringify(a.items)))[0];
    if (!page) break;
    page.items.pop();
    page.omitted++;
  }
  // Keep usable page values (up to two admitted tasks) and exact replay identities;
  // shorten only previews when needed. Refs retain the originals.
  for (const bytes of [96, 64, 32]) {
    if (size() <= pageBudget) break;
    for (const summary of [...P.loopSummaries, ...P.pendingDemand.sources])
      for (const key of ["gaps", "review", "compliance", "rejection"])
        if (typeof summary[key] === "string") summary[key] = projectionText(summary[key], bytes);
    for (const rejection of P.planRejections) rejection.diagnostic = projectionText(rejection.diagnostic, bytes);
    for (const task of P.admittedTasks.items)
      for (const key of ["title", "goal", "remaining"])
        if (key in task) task[key] = projectionText(task[key], bytes);
    for (const post of P.view?.items ?? []) post.content = projectionText(post.content, bytes);
  }
  if (Buffer.byteLength(JSON.stringify(P)) > EXECUTE_PREVIEW_MAX) throw new Error(`Execute preview exceeds ${EXECUTE_PREVIEW_MAX} bytes`);
  if (Buffer.byteLength(JSON.stringify(control)) > 8192)
    throw new Error("Execute control projection exceeds 8192 bytes");
  const projection = { control, preview: P, prompt };
  if (Buffer.byteLength(JSON.stringify(projection)) > EXECUTE_TRANSPORT_MAX)
    throw new Error("Execute decision projection exceeds its transport budget");
  return projection;
}

function closeSource(row, sources, ref, kind) {
  const source = sources.find(source => source.seq < row.seq && source.seq === ref?.seq &&
    source.digest === ref.digest && source.kind === kind);
  if (!source) throw new StoreError("store-corrupt", "Close continuation reference integrity mismatch");
  return source.body;
}

function closedWorkerDecision(original) {
  const { knowledge, ...value } = original.value;
  return value;
}

function closedWorkerDecisionRef(ref, value) {
  return { ...ref, contentDigest: canonicalDigest(value) };
}

function referenceClosedWorkerDecision(worker, ref) {
  const { value, ...rest } = worker;
  return { ...rest, valueRef: closedWorkerDecisionRef(ref, value) };
}

export function referenceClosePredecessor(P, successorKey) {
  const { execution } = P.prompt;
  const folded = execution?.foldedContinuation;
  if (!folded?.worker?.value || execution.checkpoint?.key !== successorKey ||
      folded.attempt.number + 1 !== execution.checkpoint.attempt) return P;
  // The successor already has its own W. The host binds the predecessor's
  // exact decision from this committed close, as on standalone gate replay.
  return { ...P, prompt: { ...P.prompt, execution: { ...execution, foldedContinuation: {
    ...folded, worker: referenceClosedWorkerDecision(folded.worker, folded.ref),
  } } } };
}

// Keep committed checkpoint bodies intact; share exact authority on the wire.
export function shareCheckpointAuthority(P) {
  const execution = P?.prompt?.execution;
  if (!execution?.checkpoint) return P;
  const folded = execution?.foldedContinuation;
  const captured = folded && folded.attempt.key !== execution.checkpoint.key;
  if (!captured && P.control?.operation?.operation !== "baseline") return P;
  const share = checkpoint => checkpoint?.association ? { ...checkpoint,
    association: sameOutputCopy(checkpoint.association, ["admission", "association"], P.prompt.admission?.association),
    planRef: sameOutputCopy(checkpoint.planRef, ["execution", "plan", "ref"], execution.plan?.ref),
  } : checkpoint;
  const checkpoint = share(execution.checkpoint);
  const predecessor = captured ? share(folded.attempt.checkpoint) : undefined;
  const ref = execution.plan?.ref;
  const shared = [checkpoint, predecessor].some(source => source?.planRef?.same);
  const compact = shared ? copyPlanReferencePaths(ref, (source, path, target) => {
    if (typeof source !== "string" || source !== target) return source;
    const pointer = sameOutputCopy(source, path, target);
    return continuationBytes(pointer) < continuationBytes(source) ? pointer : source;
  }) : ref;
  return { ...P, prompt: { ...P.prompt, execution: { ...execution, checkpoint,
    ...(compact !== ref ? { plan: { ...execution.plan, ref: compact } } : {}),
    ...(captured ? { foldedContinuation: { ...folded, attempt: { ...folded.attempt, checkpoint: predecessor } } } : {}),
  } } };
}

// Host replay supplies the decision from the same committed marker as the fold.
export function closedWorkerHistory(row, sources) {
  const packet = readContinuation(row.body.continuation);
  if (!packet?.next) return undefined;
  const original = closeSource(row, sources, packet.gate, "marker").workerOriginal;
  if (!original?.value || `${workerAttemptProducer(original.reference)?.key}.close` !== row.body.key)
    throw new StoreError("store-corrupt", "Close continuation worker source integrity mismatch");
  const value = closedWorkerDecision(original);
  return { ref: closedWorkerDecisionRef({ seq: row.seq, digest: row.digest }, value), reference: original.reference, value };
}

export function closeInputHistory(row, sources) {
  const packet = readContinuation(row.body.continuation);
  if (!packet) return undefined;
  const continuation = readContinuation(closeSource(row, sources, packet.input, "operation").request.continuation);
  if (!continuation?.taskState?.last) return undefined;
  return { key: continuation.attempt.key, ref: packet.input,
    facts: { taskState: continuation.taskState, results: continuation.results } };
}

function foldCloseContinuation(row, sources, definitions, activeWorkerKey) {
  const packet = readContinuation(row.body.continuation);
  if (!Array.isArray(packet.ledgerRefs))
    throw new StoreError("store-corrupt", "Missing close continuation ledger references");
  const resolve = (ref, kind) => closeSource(row, sources, ref, kind);
  const request = resolve(packet.input, "operation").request;
  const continuation = readContinuation(request.continuation);
  const gate = resolve(packet.gate, "marker");
  const seal = resolve(packet.seal, "seal");
  const intent = resolve(packet.attempt, "intent");
  const original = gate.workerOriginal;
  const producer = workerAttemptProducer(original?.reference);
  if (!continuation || request.gate.checkpoint.key !== continuation.attempt.key ||
      intent.key !== (packet.next ? request.nextBaseline[seal.result.receipt.outcome]?.key :
        request.gate.checkpoint.key) || producer?.key !== continuation.attempt.key ||
      !producer.runId || producer.runId !== continuation.attempt.launch?.runId)
    throw new StoreError("store-corrupt", "Close continuation source integrity mismatch");
  const { key: workerKey, taskId } = continuation.attempt;
  const prior = sources.slice(0, packet.input.seq - 1);
  const baseline = prior.findLast(source => source.opKey === `operation:${workerKey}.baseline`);
  const history = baselineHistory(baseline);
  if (history && history.key !== workerKey)
    throw new StoreError("execute-continuation-integrity", "Close continuation baseline identity mismatch");
  const captured = !baseline;
  verifyContinuationKnowledge(continuation, prior);
  const ref = { seq: row.seq, digest: row.digest };
  // Keep the closed decision through its own close replay. Once the captured
  // successor has a W, replay resolves the predecessor via its committed close.
  const worker = packet.next ? (() => {
    const normalized = normalizedWorkerKnowledge(original.value.knowledge);
    const decision = { ...original, value: closedWorkerDecision(original),
      knowledgeRef: workerKnowledgeReference(original.reference, normalized, canonicalDigest) };
    return activeWorkerKey === intent.key ? referenceClosedWorkerDecision(decision, ref) : decision;
  })() : original;
  continuationIntents(continuation, prior, request.gate.checkpoint);
  const frame = source => {
    const knowledge = source?.workerKnowledge;
    return knowledge && Object.hasOwn(knowledge, workerKey)
      ? { ...source, workerKnowledge: { ...knowledge,
        [workerKey]: copyWorkerKnowledge(knowledge[workerKey], worker.value?.knowledge, sameOutputCopy) } }
      : source;
  };
  // A gate receipt may have been carried by a prior standalone admission.
  // Fold its evidence, never the prior admission envelope and its projection.
  const { P: priorProjection, head: priorHead, storeId: priorStore, ...receipt } = gate.result.receipt;
  const resultReference = result => {
    if (!result) throw new StoreError("store-corrupt", "Missing close continuation ledger result");
    return Object.fromEntries(["taskId", "attempt", "sealed", "checkpoint", "ref"]
      .filter(key => result[key] !== undefined).map(key => [key, result[key]]));
  };
  // The close receipt references every drained unit. Other tasks' knowledge stays
  // in those verified rows; only live results need a drain projection.
  const liveTasks = new Set([taskId, ...continuation.results.map(result => result.taskId)]);
  const drained = packet.ledgerRefs.flatMap(ref => resolve(ref, "ledger").entries)
    .filter(entry => entry.kind === "unit" && entry.loop === request.gate.checkpoint.loop &&
      liveTasks.has(entry.body.taskId)).map(({ loop, body }) => {
      const intentions = history?.facts.intentions ?? [];
      const index = intentions.findIndex(intention => {
        const record = intention.input?.record;
        return intention.operation === "ledger" && record?.kind === "unit" && record.loop === loop &&
          record.body.taskId === body.taskId && record.body.attempt === body.attempt;
      });
      const pending = intentions[index]?.input.record.body.frame;
      const projected = Object.fromEntries(["reviewProjections", ...(body.taskId === taskId ? ["workerKnowledge"] : [])]
        .filter(key => body.frame?.[key]).map(key => {
          if (key === "workerKnowledge" && (packet.next || captured)) {
            const last = continuation.taskState.last;
            return [key, Object.fromEntries(Object.entries(body.frame[key]).map(([worker, knowledge]) => {
              // Compaction needs every drained key, but only the live entry's value.
              if (worker !== last?.knowledge?.key) return [worker, null];
              const original = { key: last.ref.key, runId: last.ref.runId, sha256: last.ref.digest };
              const reference = workerKnowledgeReference(original, knowledge, canonicalDigest);
              resolveKnowledge(worker, reference, prior);
              // The pending unit already commits this handoff in baseline history.
              const handoff = sameOutputCopy(reference.handoff,
                ["baselineHistory", index, "workerKnowledge", worker, "handoff"], pending?.workerKnowledge?.[worker]?.handoff);
              return [worker, continuationBytes(handoff) < continuationBytes(reference.handoff) ? { ...reference, handoff } : reference];
            }))];
          }
          const original = pending?.[key];
          const resolved = key === "workerKnowledge" && original ? Object.fromEntries(Object.entries(original)
            .map(([worker, value]) => [worker, resolveKnowledge(worker, value, prior)])) : original;
          return [key, original !== undefined && canonicalDigest(resolved) === canonicalDigest(body.frame[key])
            ? sameOutputCopy(original, ["baselineHistory", index, key], original) : body.frame[key]];
        }));
      return { frame: frame(projected), result: resultReference(body.result), results: body.results.map(resultReference) };
    });
  const requests = row.body.result.steps.find(step => step.operation === "nextRequests")?.result;
  if (!Array.isArray(requests?.requests))
    throw new StoreError("execute-continuation-integrity", "Missing committed close request page");
  // A grouped baseline has no standalone history. Its close input already
  // owns the exact prior task state and non-sealed results used by replay.
  const taskFrame = frame(continuation.taskFrame);
  return { ref, intent: packet.attempt, checkpoint: intent,
    ...continuation, taskFrame,
    ...(history ? { history: history.ref, results: sameOutputCopy(continuation.results, ["baselineHistory", "results"], history.facts.results),
      taskState: sameOutputCopy(continuation.taskState, ["baselineHistory", "taskState"], history.facts.taskState),
      taskFrame: sameOutputCopy(taskFrame, ["baselineHistory", "taskFrame"], history.facts.taskFrame) } :
      captured && continuation.taskState?.last ? { taskState: sameOutputCopy(continuation.taskState, ["closeInput", "taskState"], continuation.taskState),
        results: sameOutputCopy(continuation.results, ["closeInput", "results"], continuation.results),
        closeInput: packet.input } : {}),
    requests: summarizeRequestPage(requests, request.requests?.cursor ?? 0, canonicalDigest),
    // Repair diagnosis reads only these prefixes; the marker retains the original tails.
    gate: { receipt: closeGateWithoutView(receipt, definitions),
      contextPeak: gate.result.contextPeak }, seal: seal.result.receipt,
    worker, drained };
}

export function executeStore(root, invocation, writer = false, epoch = invocationStore.getStore()?.epoch ?? 0) {
  ledgerPath(root, invocation);
  const context = invocationStore.getStore();
  if (context && (context.root !== root || context.invocation !== invocation || context.epoch !== epoch))
    throw new Error("Execute store session identity mismatch.");
  const store = context?.store ?? new PitakoStore(root, executeProjection), scope = executeScope(invocation, epoch);
  let head;
  if (writer) {
    head = null;
    if (existsSync(store.file)) {
      try { head = store.readRecords(scope).head; }
      catch (error) {
        if (!(error instanceof StoreError && error.code === "store-unavailable")) throw error;
      }
    }
    // v9 has no explicit admission call. Its first deterministic writer admits the scope.
    if (head === null) {
      store.activate(scope);
      const admitted = store.commit(scope, null, "admission", canonicalDigest({ invocation }),
        () => ({ kind: "admission", body: { invocation } }));
      if (!["appended", "replay"].includes(admitted.outcome)) throw new Error(`Execute store ${admitted.outcome}`);
      head = admitted.head;
    }
  }
  return { store, scope, ...(writer ? { head } : {}) };
}

// Proposed rows used for sizing never leave this process. Reserve a full hash
// and enough sequence digits for the grouped step marker before the receipt.
export function proposedExecuteRow(rows, opKey, kind, body, offset = 1) {
  const tip = rows.at(-1);
  return {
    scope: tip.scope, seq: tip.seq + offset, digest: "0".repeat(64), opKey, kind, body,
  };
}

export function projectionWithRow(rows, opKey, kind, body, offset) {
  return budgetProjection("baseline", () => executeProjection([...rows, proposedExecuteRow(rows, opKey, kind, body, offset)]));
}

export function validateWorkerLaunch(intent, P, view) {
  const projection = shareCheckpointAuthority(copyWorkerKnowledgePosts({ P }, sameOutputCopy).P);
  if (P.control.operation?.operation === "selection") {
    // The gate/close fold drops selection's planning context; the compact
    // preview summaries still count toward the follow-on receipt.
    const { loopSummaries, ...prompt } = projection.prompt;
    return assertWorkerLaunchBudget(intent.attempt, { ...projection, prompt }, view);
  } else {
    const gateWorkerCredit = continuationBytes(projection) - continuationBytes(referenceClosePredecessor(projection, intent.key));
    return assertWorkerLaunchBudget(intent.attempt, projection, view, gateWorkerCredit);
  }
}

export function budgetProjection(op, project) {
  try { return project(); }
  catch (error) {
    if (["Execute decision projection exceeds its transport budget", `Execute preview exceeds ${EXECUTE_PREVIEW_MAX} bytes`,
      "Execute control projection exceeds 8192 bytes"].includes(error.message))
      throwContinuationBudget(op, error.message);
    throw error;
  }
}

function validateExecuteAppend(rows, project, identity, validate) {
  const row = rows.at(-1);
  const { body, kind, opKey } = row;
  const op = kind === "task-review-recovery" ? kind : kind === "intent" ? "baseline" :
    kind === "operation" ? body.operation : kind === "receipt" ? body.result.operation ?? "drain" :
      opKey.startsWith("worker-gate:") ? "gate" : kind;
  if (kind === "intent" || op === "baseline" && kind === "operation")
    assertAttemptBudget((kind === "intent" ? body : body.request.intent).attempt);
  const P = budgetProjection(op, project);
  // The grouped publisher checks the actual transport with staged rows; applying
  // its operation-row reserve again would charge producer maxima on top of that.
  if (kind === "receipt" && validate && ["selection", "advance"].includes(op)) {
    validate(rows, P, identity);
    return;
  }
  const closeGate = op === "close" && kind === "receipt"
    ? body.result.steps.find(step => step.operation === "gate")?.result.receipt : undefined;
  const shared = sharedCloseGate(P, closeGate);
  let reserve = shared ? sharedCloseReserve(closeGate.view, shared) : undefined;
  let projection = op === "gate" ? copyWorkerKnowledgePosts({ P, view: body.result?.view }, sameOutputCopy).P : P;
  if (["baseline", "gate", "close"].includes(op)) projection = shareCheckpointAuthority(projection);
  const execution = projection.prompt.execution;
  const folded = execution?.foldedContinuation;
  if (op === "close" && kind === "operation" && folded &&
      execution.worker?.reference?.key === body.request.gate.checkpoint.key &&
      folded.attempt.number + 1 === body.request.gate.checkpoint.attempt) {
    // This row still carries the predecessor fold. The close receipt replaces
    // it, so use the same replacement accounting as at the intent.
    reserve = Math.max(0, successorCloseReserve(folded));
  }
  assertContinuationFits(op, projection, reserve);
  if (op === "baseline" && kind === "operation") {
    const intent = body.request.intent;
    const launch = projectionWithRow(rows, `intent:${intent.key}`, "intent", intent);
    validateWorkerLaunch(intent, launch, body.request.continuation?.view);
  }
  validate?.(rows, P, identity);
}

export function baselineHistory(row) {
  if (row?.kind !== "operation" || row.body.operation !== "baseline") return undefined;
  const request = row.body.request;
  const packet = readContinuation(request.continuation);
  const facts = baselineHistoryFacts(packet);
  if (!facts) return undefined;
  if (request.key !== `${packet.attempt.key}.baseline` || request.intent?.key !== packet.attempt.key ||
      row.opKey !== `operation:${request.key}` || canonicalDigest({ operation: "baseline", ...request }) !== row.requestDigest)
    throw new StoreError("execute-continuation-integrity", "Baseline history differs from its verified operation.");
  return { key: packet.attempt.key, ref: { seq: row.seq, digest: row.digest, contentDigest: canonicalDigest(facts) }, facts };
}

export function commitExecute(root, invocation, opKey, requestDigest, kind, body, validate) {
  const { store, scope, head } = executeStore(root, invocation, true);
  const saved = store.commit(scope, head, opKey, requestDigest, () => ({ kind, body }),
    { validateAppend: (rows, project, identity) => validateExecuteAppend(rows, project, identity, validate) });
  if (saved.outcome === "superseded") throw new StoreError("superseded", "Execute scope was superseded.");
  if (!["appended", "replay"].includes(saved.outcome)) throw new Error(`Execute store ${saved.outcome}: ${opKey}`);
  return saved;
}

/** A cursor lost after COMMIT must not renew settings on the next initial advance. */
export function admitExecuteRoot(root, invocation, admission) {
  if (admission?.association?.root !== root || admission.association.invocation !== invocation)
    throw new Error("loop-io admission identity mismatch");
  const { store, scope } = executeStore(root, invocation, true);
  const prior = store.readRecords(scope).records.find(row => row.opKey === "root-admission");
  if (prior) {
    const identity = value => {
      const { maxCycles, ...association } = value.association;
      return { association, admissionBinding: value.admissionBinding, amendments: value.amendments };
    };
    if (prior.kind !== "root-admission" ||
        canonicalDigest(identity(prior.body)) !== canonicalDigest(identity(admission)))
      throw new Error("loop-io admission identity mismatch");
    admission = prior.body;
  }
  return commitExecute(root, invocation, "root-admission", canonicalDigest(admission),
    "root-admission", admission);
}

export function committedIntent(intent, candidate, validate) {
  const bound = { ...intent, baseline: candidate };
  const saved = commitExecute(intent.association.root, intent.association.invocation, `intent:${intent.key}`,
    canonicalDigest(bound), "intent", bound, validate ?? ((rows, launch) => validateWorkerLaunch(intent, launch)));
  return { seq: saved.head.seq, digest: saved.head.hash };
}

// A slot's attempted intents form a contiguous prefix. The endpoint binds
// the entire verified store prefix, not a lookup at the current tip.
export function resolveSlotIntents(rows, through) {
  const fail = () => { throw new StoreError("execute-continuation-integrity", "Committed slot intent reference integrity mismatch"); };
  const endpoint = rows[through?.seq - 1];
  if (!keys(through, "digest,seq") || !Number.isSafeInteger(through.seq) || through.seq < 1 ||
      endpoint?.seq !== through.seq || endpoint.digest !== through.digest || endpoint.kind !== "intent")
    fail();
  const last = endpoint.body;
  if (last?.version !== 2 || !last.association || !Object.hasOwn(last, "planRef")) fail();
  const intents = [];
  for (const row of rows.slice(0, through.seq)) {
    if (row.kind !== "intent") continue;
    const body = row.body;
    if (body?.loop !== last.loop || body.cursor !== last.cursor) continue;
    if (body.version !== 2 || body.taskId !== last.taskId || body.attempt !== intents.length + 1 ||
        row.opKey !== `intent:${body.key}` || row.bodyDigest !== row.requestDigest ||
        canonicalDigest(body.association ?? null) !== canonicalDigest(last.association) ||
        !Object.hasOwn(body, "planRef") || canonicalDigest(body.planRef) !== canonicalDigest(last.planRef))
      fail();
    intents.push(body);
  }
  if (!intents.length || intents.length !== last.attempt) fail();
  return intents;
}

export function resolveIntentSelection(rows, selection, position) {
  const intents = resolveSlotIntents(rows, selection?.through);
  const last = intents.at(-1);
  if (position && (last.taskId !== position.taskId ||
      last.loop !== position.loop || last.cursor !== position.cursor || last.attempt > position.attempt ||
      canonicalDigest(last.association) !== canonicalDigest(position.association ?? null) ||
      !Object.hasOwn(position, "planRef") || canonicalDigest(last.planRef) !== canonicalDigest(position.planRef)))
    throw new StoreError("execute-continuation-integrity", "Committed intent belongs to a different slot");
  if (!Object.hasOwn(selection, "keys")) return intents;
  const byKey = new Map(intents.map(intent => [intent.key, intent]));
  if (!Array.isArray(selection.keys) || !selection.keys.length ||
      selection.keys.some((key, index) => !byKey.has(key) ||
        index > 0 && byKey.get(key).attempt >= byKey.get(selection.keys[index - 1])?.attempt))
    throw new StoreError("execute-continuation-integrity", "Committed intent selection integrity mismatch");
  return selection.keys.map(key => byKey.get(key));
}

export function resolveSealerIntents(request) {
  if (request.restoreSources === undefined || Array.isArray(request.restoreSources)) return request;
  if (!keys(request.restoreSources, "keys,through"))
    throw new StoreError("execute-continuation-integrity", "Invalid seal restoration intent reference");
  const { intent } = request, { root, invocation } = intent.association;
  const { store, scope } = executeStore(root, invocation, false, executeEpoch(invocation, intent.key));
  const { records } = store.readRecords(scope, undefined, true);
  return { ...request, restoreSources: resolveIntentSelection(records, request.restoreSources, intent) };
}

export function resolveRestoreIntents(source) {
  if (!Object.hasOwn(source ?? {}, "through")) return source;
  const { root, invocation, keys: sourceKeys } = source;
  if (!keys(source, "invocation,keys,root,through") || root !== process.cwd() ||
      typeof invocation !== "string" || !Array.isArray(sourceKeys) || typeof sourceKeys[0] !== "string")
    throw new StoreError("execute-continuation-integrity", "Invalid restore intent reference");
  const { store, scope } = executeStore(root, invocation, false, executeEpoch(invocation, sourceKeys[0]));
  const { records } = store.readRecords(scope, undefined, true);
  const intents = resolveIntentSelection(records, source);
  if (intents[0].association.root !== root || intents[0].association.invocation !== invocation)
    throw new StoreError("execute-continuation-integrity", "Restore intent reference identity mismatch");
  return intents;
}

export function hasIntentReference(frame) {
  return Object.hasOwn(frame?.intents ?? {}, "through");
}

function resolveFrameIntents(frame, rows, position) {
  if (!keys(frame.intents, "through"))
    throw new StoreError("execute-continuation-integrity", "Invalid committed frame intent reference");
  const intents = resolveIntentSelection(rows, frame.intents, position);
  const byKey = Object.fromEntries(intents.map(intent => [intent.key, intent]));
  if (intents.at(-1).taskId !== frame.taskId || frame.sources?.some(key => !Object.hasOwn(byKey, key)))
    throw new StoreError("execute-continuation-integrity", "Committed frame intent reference integrity mismatch");
  return byKey;
}

export function continuationIntents(packet, rows, position) {
  const frame = packet?.taskFrame;
  if (!hasIntentReference(frame)) return frame?.intents;
  const intents = resolveFrameIntents(frame, rows, position);
  const { pauseSource, restore } = packet.attempt;
  const ordered = Object.keys(intents);
  const restoreKeys = restore && ordered.toReversed().filter(key => frame.sources?.includes(key));
  if (ordered.length !== position.attempt - 1 ||
      pauseSource && (!Object.hasOwn(intents, pauseSource.key) ||
        path.join(position.association.root, ".pi/subagents/checkpoints", pauseSource.key, "pause.json") !==
          pauseSource.confirmation?.checkpointRef) ||
      restore && (!restoreKeys.length || canonicalDigest(restore.sourceKeys ?? null) !== canonicalDigest(restoreKeys)))
    throw new StoreError("execute-continuation-integrity", "Committed continuation source intent integrity mismatch");
  return intents;
}

const isKnowledgeReference = value => Object.hasOwn(value ?? {}, "original");
function resolveKnowledge(key, value, rows) {
  if (!isKnowledgeReference(value)) return value;
  const { original, digest, handoff } = value;
  const source = rows.findLast(row => row.kind === "marker" &&
    workerAttemptProducer(row.body.workerOriginal?.reference)?.key === key &&
    row.body.workerOriginal.reference.key === original?.key &&
    row.body.workerOriginal.reference.runId === original?.runId &&
    row.body.workerOriginal.reference.sha256 === original.sha256)?.body.workerOriginal;
  const normalized = normalizedWorkerKnowledge(source?.value.knowledge);
  if (!source || canonicalDigest(normalized) !== digest || normalized.handoff !== handoff)
    throw new StoreError("execute-continuation-integrity", "Committed worker knowledge reference integrity mismatch");
  return normalized;
}

function verifyContinuationKnowledge(packet, rows) {
  const frames = [packet.taskFrame, ...(packet.intentions ?? []).flatMap(intention =>
    intention.operation === "ledger" && intention.input.record.kind === "unit" ? [intention.input.record.body.frame] : [])];
  for (const frame of frames)
    for (const [key, value] of Object.entries(frame?.workerKnowledge ?? {})) resolveKnowledge(key, value, rows);
}

// Unit rows keep the historical full frame, knowledge and review-intent identities.
export function resolveUnitIntents(record, rows) {
  let frame = record?.kind === "unit" && record.body?.frame;
  const knowledge = Object.entries(frame?.workerKnowledge ?? {});
  if (knowledge.some(([, value]) => isKnowledgeReference(value))) {
    frame = { ...frame, workerKnowledge: Object.fromEntries(knowledge.map(([key, value]) =>
      [key, resolveKnowledge(key, value, rows)])) };
    record = { ...record, body: { ...record.body, frame } };
  }
  if (!hasIntentReference(frame)) return record;
  const intents = resolveFrameIntents(frame, rows);
  const last = Object.values(intents).at(-1);
  if (last.loop !== record.loop || last.attempt !== record.body.attempt ||
      last.taskId !== record.body.taskId || last.key !== workerAttemptProducer(record.body.result.ref).key)
    throw new StoreError("execute-continuation-integrity", "Unit intent reference integrity mismatch");
  // Source-only interrupted attempts never had an admitted worker result.
  const reviewed = new Set([last.attempt, ...record.body.results.map(result => result.attempt)]);
  const reviewIntents = Object.values(intents).filter(intent => reviewed.has(intent.attempt)).map(intent => intent.key);
  return { ...record, body: { ...record.body, frame: { ...frame, intents, reviewIntents } } };
}

export function committedSeal(request, receipt) {
  return commitExecute(request.intent.association.root, request.intent.association.invocation,
    `seal:${request.intent.key}:${request.kind}:${canonicalDigest(receipt)}`,
    canonicalDigest(request), "seal", { request, result: receipt });
}
function validateRecord(record, seq, prev) {
  if (!keys(record, "body,kind,loop,prev,seq") || record.seq !== seq || record.prev !== prev ||
      !Number.isSafeInteger(record.loop) || (seq === 0 ? record.loop !== 0 || record.kind !== "spec" : record.loop < 1 || !["unit", "loop"].includes(record.kind)))
    throw new Error("Invalid ledger record or chain link.");
  if (seq === 0 && (!keys(record.body, "content,digest") || typeof record.body.content !== "string" ||
      !isHash(record.body.digest) || digest(record.body.content) !== record.body.digest)) throw new Error("Ledger spec digest mismatch.");
}

/** Read-only verification against the native state's anchor; suffixes may be unpublished-to-state retries. */
export function verifyLedger(root, invocation, expected, epoch = invocationStore.getStore()?.epoch ?? 0) {
  validateExpected(expected);
  if (expected.count === 0) return [];
  const { store, scope } = executeStore(root, invocation, false, epoch);
  return verifyLedgerRecords(ledgerRecords(store.readRecords(scope).records).slice(0, expected.count), expected);
}

function verifyLedgerRecords(records, expected) {
  for (let seq = 0; seq < records.length; seq++)
    validateRecord(records[seq], seq, seq === 0 ? null : ledgerDigest(records[seq - 1]));
  if (records.length !== expected.count || ledgerDigest(records.at(-1)) !== expected.head)
    throw new Error("Ledger head mismatch.");
  return records;
}

/** Verified, bounded planning context; never a replacement for exact task originals. */
export function loopSummaries(root, invocation, expected) {
  return summarizeLoops(verifyLedger(root, invocation, expected));
}

export function closingFinishKey(invocation, loop, complianceKey, epoch = invocationStore.getStore()?.epoch ?? 0) {
  const base = complianceKey?.replace(/\.compliance(?:\.c[12])?$/, "") ??
    `invoke-${invocation}${epoch ? `.e${epoch}` : ""}.l${loop}`;
  return `${base}.finishDrain.drain`;
}

export function closingArchiveSource(rows, number) {
  const row = rows.findLast(row => row.kind === "review-originals" && row.body.archiveSeed?.body?.number === number);
  if (!row) return;
  const { input, body } = row.body.archiveSeed;
  const fields = closingArchiveFields(body);
  return { input, fields, ref: { seq: row.seq, digest: row.digest, contentDigest: canonicalDigest(fields) } };
}

export function closingAdvancePacket(rows, P, identity, body) {
  const entries = ledgerRecords(rows);
  const ledger = { count: entries.length, head: ledgerDigest(entries.at(-1)) };
  const tip = rows.at(-1);
  const source = closingArchiveSource(rows, body.number);
  let archive = { body };
  if (source) {
    if (canonicalDigest(closingArchiveFields(body)) !== source.ref.contentDigest)
      throw new StoreError("execute-continuation-integrity", "Closing archive differs from its committed review seed.");
    const { acceptanceHistory, finalAttempt, cancelledScope, ...inline } = body;
    archive = { body: inline, source: source.ref };
  }
  return { head: { seq: tip.seq, hash: tip.digest }, storeId: identity.storeId,
    P: { ...P, control: { ...P.control, ledger },
      prompt: { ...P.prompt, admission: rows.find(row => row.kind === "root-admission")?.body,
        closing: { ...archive, summaries: summarizeLoops(verifyLedgerRecords(entries, ledger)) } } } };
}

export function checkoutObservationEnvelope(observation, ledger, summaries, store) {
  return { ...observation, ledger, summaries, store };
}

function validateCheckoutPublication(rows, project, identity, invocation) {
  const { body: closing, loop } = rows.at(-1).body.entries.at(-1);
  if (!closing?.observation) return;
  if (closing.kind !== "final") {
    const tip = rows.at(-1);
    const P = budgetProjection("advance", project);
    const entries = ledgerRecords(rows);
    const ledger = { count: entries.length, head: ledgerDigest(entries.at(-1)) };
    const summaries = summarizeLoops(verifyLedgerRecords(entries, ledger));
    const store = { storeId: identity.storeId, head: { seq: tip.seq, hash: tip.digest }, P };
    // The observer reads this same prefix by ledger anchor after the append.
    assertContinuationFits("advance", checkoutObservationEnvelope(closing.observation, ledger, summaries, store), 1);
    return;
  }
  if (closing.compliance?.original?.key) assertClosingComplianceBudget(closing.compliance);
  const P = budgetProjection("advance", project);
  const store = closingAdvancePacket(rows, P, identity, closing);
  // Both closing outputs already include the array. Reserve the remaining room
  // up to its cap without discounting actual bytes in a retained definition.
  const acceptanceReserve = closing.acceptance === undefined ? 0 :
    Math.max(0, FINAL_ACCEPTANCE_MAX - continuationBytes(closing.acceptance));
  // Size the post-drain fold, not just the archive row's projection. The
  // replay adds finishDrain, the whole archive, and the bounded summaries.
  const finishKey = closingFinishKey(invocation, loop, closing.compliance?.original?.key);
  const finish = proposedExecuteRow(rows, `loop-io:loop-io/receipts/${digest(finishKey)}/000000.json`,
    "receipt", { key: finishKey, result: { invocation, steps: [] } });
  const prefix = [...rows, finish];
  const replay = budgetProjection("advance", () => executeProjection(prefix));
  assertContinuationFits("advance", closingAdvancePacket(prefix, replay, identity, closing), acceptanceReserve);
  // The live observer also emits the observation, summaries and a newline.
  assertContinuationFits("advance", checkoutObservationEnvelope(closing.observation, store.P.control.ledger,
    store.P.prompt.closing.summaries, store), acceptanceReserve + 1);
}

/** Resolve the store prefix containing this exact published ledger anchor, not the tip. */
export function ledgerProjection(root, invocation, expected, closing) {
  validateExpected(expected);
  const { store, scope } = executeStore(root, invocation);
  const row = store.readRecords(scope).records.find(row => row.kind === "ledger" &&
    row.body.entries.some(entry => entry.seq + 1 === expected.count &&
      ledgerDigest(entry) === expected.head));
  if (!row) throw new Error("Ledger head mismatch.");
  const { identity, head, P, records } = store.read(scope, { seq: row.seq, hash: row.digest });
  if (closing) return closingAdvancePacket(records, P, identity, closing);
  return { storeId: identity.storeId, head, P };
}

/** Publisher projection shared with controlled external-boundary fixtures. */
export function summarizeLoops(records) {
  const bounded = value => {
    const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
    // Bound encoded bytes too: escaped controls and multibyte text must fit stdout.
    if (Buffer.byteLength(JSON.stringify(text)) <= LOOP_SUMMARY_TEXT_MAX) return text;
    const marker = " [truncated; see verified ledger]";
    let limit = Math.min(text.length, LOOP_SUMMARY_TEXT_MAX);
    while (Buffer.byteLength(JSON.stringify(text.slice(0, limit) + marker)) > LOOP_SUMMARY_TEXT_MAX) limit--;
    return text.slice(0, limit) + marker;
  };
  return records.filter(record => record.kind === "loop").slice(-LOOP_SUMMARIES_MAX).map(record => {
    const body = record.body;
    const gate = body.finalAttempt?.gate;
    const receipt = gate?.receipt;
    const currentChecks = body.kind === "final" && gate?.record
      ? gate.stage === "receipt" && receipt && !receipt.mutated &&
        receipt.after.head === body.candidate?.head && receipt.after.fingerprint === body.candidate?.fingerprint &&
        body.acceptance.length === receipt.gates.length && body.acceptance.every(command => {
          const result = receipt.gates.find(result => result.id === command.id);
          return result && (result.status === "pass" && result.exit === 0 ||
            command.exception && receipt.view.posts.some(post =>
              post.type === "HUMAN" && post.id === command.exception.humanRef));
        })
      : body.results?.at(-1)?.checks?.current;
    const fulfilled = body.observation && body.review?.verdict === "clear" && body.compliance?.status === "fulfilled" &&
      body.candidate?.head === body.observation.checkout?.head && body.candidate?.fingerprint === body.observation.checkout?.fingerprint &&
      body.compliance.candidate?.head === body.candidate?.head && body.compliance.candidate?.fingerprint === body.candidate?.fingerprint &&
      currentChecks;
    return { loop: record.loop, status: fulfilled ? "complete" : "gaps",
      gaps: bounded({ work: (body.results ?? []).map(result => ({ taskId: result.taskId,
        remaining: result.remaining, diagnosis: result.diagnosis })), obligations: body.compliance?.unresolved }),
      review: bounded({ verdict: body.review?.verdict, reason: body.review?.reason, unresolved: body.review?.unresolved }),
      compliance: bounded({ status: body.compliance?.status, reason: body.compliance?.reason }),
      rejection: bounded(body.plan?.rejection?.diagnostic ?? "") };
  });
}

/** Deterministic writers recheck semantic ledger integrity before quarantine. */
export function verifyExecuteStoreForWrite(root, store = new PitakoStore(root), cursor) {
  return store.verifyForWrite((scope, rows) => {
    if (!scope.startsWith("exec:")) return;
    try {
      const entries = ledgerRecords(rows);
      for (let seq = 0; seq < entries.length; seq++)
        validateRecord(entries[seq], seq, seq === 0 ? null : canonicalDigest(entries[seq - 1]));
    } catch (error) {
      throw new StoreError("store-corrupt", error.message);
    }
  }, cursor);
}

/** Readers report ledger failures; only deterministic writers may quarantine. */
export function isLedgerIntegrityError(error) {
  return !isContinuationBudgetCode(error?.code) && (error?.code === "ENOENT" || error?.code === "store-corrupt" ||
    /Ledger (?:publication conflict|head mismatch|spec (?:digest|origin) mismatch|has a gap|path traverses)|Invalid ledger record or chain link|Noncanonical ledger record/.test(error?.message ?? ""));
}

/** Bodies are explicit persisted projections owned by the workflow, never live runtime objects. */
export function appendLedger(root, invocation, request) {
  if (!(keys(request, "expected,record,spec") || keys(request, "expected,record")) || !keys(request.record, "body,kind,loop") ||
      !["unit", "loop"].includes(request.record.kind) || !Number.isSafeInteger(request.record.loop) || request.record.loop < 1)
    throw new Error("Invalid ledger append request.");
  if (request.record.kind === "unit" && (hasIntentReference(request.record.body?.frame) ||
      Object.values(request.record.body?.frame?.workerKnowledge ?? {}).some(isKnowledgeReference))) {
    const { store, scope } = executeStore(root, invocation);
    request = { ...request, record: resolveUnitIntents(request.record, store.readRecords(scope).records) };
  }
  const { expected, record } = request;
  validateExpected(expected);
  const records = verifyLedger(root, invocation, expected);
  const spec = request.spec ?? records[0]?.body;
  if (!keys(spec, "content,digest") || typeof spec.content !== "string" || !isHash(spec.digest) || digest(spec.content) !== spec.digest)
    throw new Error("Ledger spec digest mismatch.");
  canonicalJSON(record.body);
  if (records.length && canonicalJSON(records[0].body) !== canonicalJSON(spec)) throw new Error("Ledger spec origin mismatch.");
  let anchor = expected;
  const entries = [];
  if (expected.count === 0) {
    const first = { prev: null, seq: 0, kind: "spec", loop: 0, body: spec };
    entries.push(first);
    anchor = { count: 1, head: digest(canonicalJSON(first)) };
  }
  const entry = { prev: anchor.head, seq: anchor.count, kind: record.kind, loop: record.loop, body: record.body };
  validateRecord(entry, anchor.count, anchor.head);
  entries.push(entry);
  const { store, scope, head } = executeStore(root, invocation, true);
  const requestDigest = canonicalDigest(request);
  const saved = store.commit(scope, head, `ledger:${expected.count}`, requestDigest, rows => {
    const current = ledgerRecords(rows);
    if (current.length !== expected.count) throw new Error("Ledger publication conflict.");
    return { kind: "ledger", body: { entries } };
  }, { validateAppend: (rows, project, identity) => {
    if (record.kind === "loop") validateCheckoutPublication(rows, project, identity, invocation);
    validateExecuteAppend(rows, project, identity);
  } });
  if (saved.outcome === "superseded") throw new StoreError("superseded", "Execute scope was superseded.");
  if (!["appended", "replay"].includes(saved.outcome)) throw new Error(`Ledger publication conflict: ${saved.outcome}`);
  return { count: entry.seq + 1, head: digest(canonicalJSON(entry)) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const request = readRequest(readFileSync(0, "utf8"));
    if (!(keys(request, "expected,invocation,record,spec") || keys(request, "expected,invocation,record"))) throw new Error("Invalid ledger CLI request.");
    const { invocation, ...append } = request;
    const anchor = appendLedger(process.cwd(), invocation, append);
    process.stdout.write(JSON.stringify({ ...anchor, ...(append.record.kind === "loop"
      ? { summaries: loopSummaries(process.cwd(), invocation, anchor) } : {}) }) + "\n");
  } catch (error) {
    if (isLedgerIntegrityError(error))
      process.stdout.write(JSON.stringify({ error: "ledger-integrity", reason: error.message }) + "\n");
    process.stderr.write("Execution ledger publication failed; inspect the retained request and ledger before retrying.\n");
    process.exitCode = 1;
  }
}
