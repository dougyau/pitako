import "./loader.mjs";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { structuredPatch } from "diff";
import { admitExecuteRoot, appendLedger, baselineHistory, budgetProjection, closingAdvancePacket, closingFinishKey, compactBacklogStep,
  committedIntent, commitExecute, continuationIntents, executeEpoch, executeScope,
  executeProjection, executeStore, finalGateSelectionRow, finalGateSelectionResult, hasIntentReference, withExecuteStore, isLedgerIntegrityError, verifyExecuteStoreForWrite, ledgerPath,
  loopSummaries, resolveIntentSelection, resolveRequestSnapshot, resolveSealerIntents, resolveSlotIntents,
  resolveUnitIntents, summarizeLoops, taskReviewContextHistory, taskReviewRequestSnapshot, taskReviewWorkerHistory,
  readRequest, referenceClosePredecessor, sameOutputCopy, shareCheckpointAuthority, sharedCloseGate, proposedExecuteRow,
  projectionWithRow, storedGateEvidence, storedGateProjection, validateWorkerLaunch, verifyLedger } from "./ledger.mjs";
import { safePath } from "../../extensions/hash-ledger.mjs";
import { analysisOutputConflict, directorHasPublication, directorPlanViolations, directorRecoverySubject, directorSelectionKey,
  directorValidationPublisherAgent, directorValidationSuccess,
  directorStructuredOutputRejection,
  nativeReference, planConflictReason, settledBarrier, validationHalt,
  workerAttemptProducer, workerBindingIssue, workerReportViolations, workerResumeConflict } from "./halt-evidence.mjs";
import { correction } from "../correction.mjs";
import { closingCompliance } from "./closing.mjs";
import { canonicalDigest, canonicalJSON, sha256 } from "../../extensions/canonical.mjs";
import { accessReceiptKey, checkReceipt } from "../../extensions/access-receipts.mjs";
import { observeRequests, readRequestPage } from "./observe.mjs";
import { reviewAnalysisConforms, reviewSynthesisContract } from "../review/synthesis.mjs";
import { executeAnalysisSlot, pitakoAgentFamily, pitakoReviewerAgent, reviewSlot, reviewLaunchPrefix, reviewValidationPublisher } from "../agent-names.mjs";
const { BOARD_VIEW_AUTHORITY, viewBudget } = await import("../../extensions/board/store.ts");
const { PitakoStore, StoreError } = await import("../../extensions/pitako-store.ts");
const { admitTaskReviewProjection, carriedTaskReview, closeSuccessorRefusal, copyWorkerKnowledgePosts, EXECUTE_STATE_VERSION, readContinuation, summarizeRequestPage } =
  await import("../../extensions/execute-state.ts");
const { ADVANCE_DEMAND_REPLAY_RESERVE, ADVANCE_DRAIN_MAX, A_max, BOARD_PREVIEW_ITEMS_MAX, EXECUTE_PREVIEW_MAX, EXECUTE_PREVIEW_TARGET_EXTRA, EXECUTE_PREVIEW_TARGET_MIN,
  CLOSING_REVIEW_INVENTORY_MAX, EXECUTE_TRANSPORT_MAX, GROUPED_BOARD_VIEW_MAX, LOOP_SUMMARIES_BYTES_MAX, REQUEST_PAGE_MAX, REQUEST_PREVIEW_ITEMS_MAX, TASK_DELTA_PATHS_MAX, W_MAX,
  assertAttemptBudget, assertClosingComplianceBudget, assertContinuationFits, assertDemandObservationBudget, assertFinalAcceptanceBudget, assertFinalAcceptanceSelectionBudget, continuationBytes, gateTaskProgressSource, isContinuationBudgetCode,
  selectedTaskProjection, throwContinuationBudget, unpackSelectedTask } = await import("./budget.ts");
const { captureBaseline, checkpointTaskDelta, readCheckpointTaskBytes, sealCheckpointRequest, observeTaskReviewSeal } = await import("../../extensions/execute-checkpoint.ts");
const { checkoutEvidence } = await import("../../extensions/spec-plans.ts");
const { prepare, apply, planBacklogApply, cancelledScope, gate, taskGateWire, currentHumanPostIds, selectedBoardView, readBacklog, nextAcceptanceHistory, validateSelectionGateBudget, reviewOriginals, readReviewOriginal, readWorkerOriginal, admitWorkerOriginal, readNativeOriginal } = await import("./loop.ts");
const { boundRetainedAnalyses, integratedReviewEvidence, isEarlyReviewProducer, readNativeSettlement,
  workerFoldedResumeBinding, workerResumeFromBaseline } = await import("../../extensions/execute-retained.ts");
const { boundExecuteTimeoutProjection, verifyExecuteTimeoutProjection } = await import("../../extensions/execute-progress.ts");
function stepKey(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) || value.includes(".."))
    throw new Error("Invalid loop-io step key");
  return value;
}

function markerLocation(file) {
  const parts = file.split(`${path.sep}.pi${path.sep}subagents${path.sep}execute${path.sep}`);
  if (parts.length !== 2) throw new Error("Invalid loop-io marker location");
  const [invocation, ...relative] = parts[1].split(path.sep);
  return { root: parts[0], invocation, opKey: `loop-io:${relative.join("/")}` };
}

function stepMarkerPath(directory, key) {
  return path.join(directory, "steps", sha256(stepKey(key)), "000000.json");
}

function readMarker(file, writer = true) {
  const { root, invocation, opKey } = markerLocation(file);
  const { store, scope } = executeStore(root, invocation, writer);
  if (!writer && !existsSync(store.file)) return null;
  const row = store.readRecords(scope).records.find(row => row.opKey === opKey);
  if (!row) return null;
  const marker = row.body;
  if (marker.seq !== 0 || canonicalDigest(marker.result) !== marker.resultDigest)
    throw new Error("loop-io marker integrity mismatch");
  return marker;
}

function stagedReceipt(reference, rows) {
  const source = rows.find(row => row.opKey === markerLocation(reference.path).opKey)?.body;
  if (!source || sha256(canonicalJSON(source)) !== reference.digest)
    throw new StoreError("store-corrupt", "Missing or changed loop-io receipt in the commit prefix");
  return source.result;
}

/** Runtime projections travel on stdout, never inside persisted receipt results. */
export function receiptData(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const { P, ...data } = value;
  if (Array.isArray(data.steps))
    data.steps = data.steps.map(step => ({ ...step, result: receiptData(step.result) }));
  if (data.receipt) data.receipt = receiptData(data.receipt);
  return data;
}

function publishResult(directory, value, validate) {
  const result = receiptData(value.result);
  const marker = { seq: 0, ...value, result, resultDigest: canonicalDigest(result) };
  const file = path.join(directory, "000000.json");
  const { root, invocation, opKey } = markerLocation(file);
  const kind = directory.includes(`${path.sep}receipts${path.sep}`) ? "receipt" :
    value.operation === "seal" ? "seal" : "marker";
  const saved = commitExecute(root, invocation, opKey, value.requestDigest ?? canonicalDigest(value.result), kind, marker,
    validate ?? (kind === "receipt" ? (rows, P, identity) => {
      const row = rows.at(-1);
      const operation = result.operation ?? "drain";
      const reference = { path: file, digest: sha256(canonicalJSON(marker)),
        storeId: identity.storeId, head: { seq: row.seq, hash: row.digest }, P };
      const output = checkTransport(operation, () => receiptTransport(reference, true, ref => stagedReceipt(ref, rows), rows));
      const demandReserve = operation === "advance" ? advanceDemandReserve(P) : 0;
      if (demandReserve) assertContinuationFits(operation, output, demandReserve);
      if (operation === "drain") validateCancellationReplay(root, invocation, rows, P, identity);
    } : undefined));
  // Keep the logical marker address stable for already-bound replay inputs.
  return { path: file, digest: sha256(canonicalJSON(saved.result)), storeId: saved.identity.storeId, head: saved.head, P: saved.P };
}

function readReceipt(reference, writer = true) {
  const marker = readMarker(reference.path, writer);
  if (!marker) throw new Error("Missing loop-io receipt");
  if (sha256(canonicalJSON(marker)) !== reference.digest) throw new Error("loop-io receipt digest mismatch");
  return marker.result;
}

function committedCloseCapture(request, receipt, rows) {
  if (!request.nextBaseline || request.gate.checkpoint.attempt < A_max) return false;
  const key = `${request.key}.nextBaseline`;
  const step = name => receipt.body.result.steps.find(step => step.operation === name);
  const baseline = step("nextBaseline");
  const marker = rows.find(row => row.seq < receipt.seq && row.opKey ===
    `loop-io:loop-io/steps/${sha256(key)}/000000.json`);
  const packet = readContinuation(receipt.body.continuation);
  if (!baseline?.result?.captured && !marker?.body.result?.captured && !packet?.next) return false;

  // A pre-cap close may have committed its successor. Only the exact existing
  // step and intent can justify replaying capture:true.
  const saved = baseline?.result;
  const seal = step("seal")?.result;
  const page = step("nextRequests")?.result;
  const outcome = seal?.receipt?.outcome;
  const intent = request.nextBaseline[outcome];
  const row = rows[saved?.intent?.seq - 1];
  if (canonicalDigest(receipt.body.result) !== receipt.body.resultDigest ||
      seal?.kind !== "pause" || request.gate.workerStatus === "blocked" ||
      !["sealed", "observed"].includes(outcome) ||
      page?.next !== null || !Array.isArray(page.requests) || page.requests.some(entry => entry.taskId === intent?.taskId) ||
      intent?.attempt !== request.gate.checkpoint.attempt + 1 || intent.taskId !== request.gate.checkpoint.taskId ||
      baseline?.key !== key || saved?.captured !== true || saved.variant !== outcome || saved.sealOutcome !== outcome ||
      marker?.kind !== "marker" || marker.body.key !== key || marker.body.operation !== "nextBaseline" ||
      marker.requestDigest !== canonicalDigest({ intent, capture: true, reason: outcome,
        details: { variant: outcome, sealOutcome: outcome } }) || marker.body.requestDigest !== marker.requestDigest ||
      canonicalDigest(marker.body.request ?? null) !== marker.requestDigest ||
      marker.body.resultDigest !== canonicalDigest(saved) || canonicalDigest(marker.body.result ?? null) !== marker.body.resultDigest ||
      row?.kind !== "intent" || row.seq >= marker.seq || row.digest !== saved.intent.digest ||
      row.opKey !== `intent:${intent.key}` || row.requestDigest !== row.bodyDigest ||
      row.bodyDigest !== canonicalDigest({ ...intent, baseline: saved.candidate }) ||
      (request.continuation && (!packet?.next || canonicalDigest(packet.attempt ?? null) !== canonicalDigest(saved.intent))))
    throw new StoreError("execute-continuation-integrity", "Committed close next-baseline capture differs from its evidence.");
  return true;
}

function shareAdvanceCancelledScope(steps, replayedApply) {
  const prepared = steps.find(step => step.operation === "prepare")?.result;
  const applied = steps.find(step => step.operation === "drain")?.result.projection?.steps
    .find(step => step.operation === "apply")?.result;
  for (const result of [applied, replayedApply]) {
    if (!prepared || !Array.isArray(result?.cancelledScope)) continue;
    const shared = sameOutputCopy(result.cancelledScope,
      ["projection", "steps", "prepare", "result", "cancelledScope"], prepared.cancelledScope);
    if (result === replayedApply || continuationBytes(shared) < continuationBytes(result.cancelledScope))
      result.cancelledScope = shared;
  }
}

function shareSelectionTask(steps, P) {
  const applied = steps.find(step => step.operation === "apply")?.result;
  if (applied?.selected)
    applied.selected = sameOutputCopy(selectedTaskProjection(applied.selected), ["P", "prompt", "selectedTask"], P?.prompt.selectedTask);
}

function requestWindowObservation(page, taskId) {
  return { count: page.requests.length, next: page.next, taskId,
    requested: page.requests.some(request => request.taskId === taskId) };
}

// HUMAN #2391 (topic #197): the sandbox has no file API. Only validated,
// bounded admission projections cross stdout; complete evidence remains on disk.
export function receiptTransport(reference, outer = true, readProjection = readReceipt, stagedRows) {
  if (reference.replayOperation === "baseline")
    return copyWorkerKnowledgePosts({ ...reference, P: shareCheckpointAuthority(reference.P) }, sameOutputCopy);
  if (reference.replayedDrain || reference.unlaunchedDrain || reference.P?.prompt.closing) return reference;
  const projection = readProjection(reference);
  const compact = JSON.parse(JSON.stringify(projection));
  for (const step of compact.steps) {
    if (step.operation === "drain") step.result = receiptTransport(step.result, false, readProjection, stagedRows);
    else if (step.result?.path && step.result?.digest) delete step.result.P;
    compactBacklogStep(compact.operation, step.operation, step.result);
    if (step.operation === "gate") {
      const shared = outer && sharedCloseGate(reference.P, step.result.receipt);
      if (shared) {
        compact.view = step.result.receipt.view;
        step.result.receipt = shared;
        continue;
      }
      for (const gate of step.result.receipt.gates) gate.tail = "";
      // Transfer the fresh Board observation once, outside the retained gate.
      compact.view = step.result.receipt.view;
      const wire = taskGateWire(step.result.receipt);
      if (wire !== step.result.receipt) step.result.workerOriginal = step.result.receipt.workerOriginal;
      step.result.receipt = wire;
      // Final acceptance uses the standalone gate operation, not a task close.
      delete step.result.receipt.view;
    }
    if (compact.operation === "close" && step.operation === "requests" &&
        compact.steps.some(step => step.operation === "nextRequests")) {
      const { requests, ...page } = step.result;
      step.result = { ...page, count: requests.length };
    }
    if (step.operation === "seal" && step.result.receipt.restored) {
      const restored = step.result.receipt.restored;
      step.result.receipt.restored = Object.fromEntries(
        ["checkpointRef", "partialRef", "restoredRef", "digest", "position", "candidate", "confirmedPause", "confirmedUnit"]
          .filter(key => restored[key] !== undefined).map(key => [key, restored[key]]));
    }
  }
  const { P: projectionState, selectionCancellation, cancellationRequests, ...location } = reference;
  let P = projectionState;
  if (compact.operation === "advance" && P?.prompt.transition?.drained) {
    P = { ...P, prompt: { ...P.prompt, transition: { ...P.prompt.transition, drained: { ...P.prompt.transition.drained } } } };
  }
  if (compact.operation === "advance") shareAdvanceCancelledScope(compact.steps, P?.prompt.transition?.drained);
  if (outer && compact.operation === "selection") shareSelectionTask(compact.steps, P);
  // Replay the original wire window; the drain is bound to the pages it caused.
  if (cancellationRequests) compact.steps.find(step => step.operation === "requests").result = cancellationRequests;
  const output = copyWorkerKnowledgePosts({ ...location, ...(outer ? { P } : {}), projection: compact }, sameOutputCopy);
  if (selectionCancellation) {
    const scope = selectionCancellation.cancelledScope;
    const applied = compact.steps.find(step => step.operation === "apply").result;
    const shared = sameOutputCopy(scope, ["projection", "steps", "apply", "result", "cancelledScope"], applied.cancelledScope);
    output.selectionCancellation = { ...selectionCancellation,
      cancelledScope: continuationBytes(shared) < continuationBytes(scope) ? shared : scope };
  }
  if (output.P) output.P = shareCheckpointAuthority(output.P);
  const execution = output.P?.prompt.execution;
  const folded = readContinuation(execution?.foldedContinuation);
  const closePage = compact.operation === "close" ? compact.steps.find(step => step.operation === "nextRequests")?.result : undefined;
  // Authenticate the wire window separately: paging must not change the committed snapshot.
  const requestWindow = folded && closePage && folded.requests?.digest === canonicalDigest(closePage)
    ? sameOutputCopy(closePage, ["projection", "steps", "nextRequests", "result"], closePage) : null;
  if (folded && compact.operation === "close") {
    const seal = compact.steps.find(step => step.operation === "seal")?.result.receipt;
    const foldedContinuation = { ...folded, ...(requestWindow ? { requestWindow } : {}),
      seal: sameOutputCopy(folded.seal, ["projection", "steps", "seal", "result", "receipt"], seal) };
    output.P = { ...output.P, prompt: { ...output.P.prompt, execution: { ...execution, foldedContinuation } } };
  }
  const wireBytes = () => Buffer.byteLength(JSON.stringify(output));
  const pages = cancellationRequests ? [] : compact.steps.filter(step => ["requests", "nextRequests"].includes(step.operation) &&
    Array.isArray(step.result.requests)).map(step => step.result);
  const pageBytes = page => Buffer.byteLength(JSON.stringify(page));
  const oversizedPage = () => pages.find(page => pageBytes(page) > REQUEST_PAGE_MAX);
  if (pages.length && (oversizedPage() || wireBytes() > EXECUTE_TRANSPORT_MAX)) {
    let cursor;
    if (pages.some(page => page.next === null)) {
      const rows = stagedRows ?? (() => {
        const { root, invocation } = markerLocation(reference.path);
        const { store, scope } = executeStore(root, invocation);
        return store.readRecords(scope, reference.head).records;
      })();
      const input = P.control.operation?.input;
      cursor = rows.find(row => row.seq === input?.seq && row.digest === input.digest)
        ?.body.request?.requests?.cursor ?? 0;
    }
    const packet = readContinuation(output.P?.prompt.execution?.continuation);
    const legacyPage = Array.isArray(packet?.requests?.requests) &&
      pages.find(page => canonicalDigest(page) === canonicalDigest(packet.requests));
    if (legacyPage) {
      output.P = { ...output.P, prompt: { ...output.P.prompt, execution: {
        ...output.P.prompt.execution, continuation: { ...packet, requests: legacyPage },
      } } };
    }
    // Only the wire page shrinks. The immutable receipt and its replay identity
    // retain every request; the existing observer resumes at the first omitted one.
    while (true) {
      const page = oversizedPage() ?? (wireBytes() > EXECUTE_TRANSPORT_MAX
        ? pages.filter(page => page.requests.length > 1).sort((a, b) => pageBytes(b) - pageBytes(a))[0] : null);
      if (!page) break;
      if (page.requests.length <= 1)
        throwContinuationBudget(compact.operation, `Request page exceeds ${REQUEST_PAGE_MAX} UTF-8 bytes.`);
      if (P.prompt.selectedTask) page.observed ??= requestWindowObservation(page, P.prompt.selectedTask.id);
      page.requests.pop();
      page.next = page.next === null ? cursor + page.requests.length : page.next - 1;
    }
    if (requestWindow) requestWindow.digest = canonicalDigest(closePage);
  }
  if (wireBytes() > EXECUTE_TRANSPORT_MAX) throw new Error(`loop-io admission projection exceeds ${EXECUTE_TRANSPORT_MAX} bytes`);
  return output;
}

async function applyIntention(input) {
  const { store, scope } = executeStore(input.root, input.invocation);
  const { backlog, replay, ...receipt } = apply({ ...input, currentHumanIds: await currentHumanPostIds(input) },
    digest => store.verifyGateLogForWrite(digest, scope));
  return { ...receipt, acceptance: backlog.acceptance, acceptanceHistory: backlog.acceptanceHistory };
}

function checkAcceptanceReplacementBudget(input) {
  const acceptance = input.director?.acceptance ?? input.acceptance;
  if (Array.isArray(acceptance)) assertFinalAcceptanceBudget("backlog", acceptance);
}

function backlogApplyPreview(root, invocation, operation) {
  const backlogs = new Map(), applied = new Map();
  const current = specId => backlogs.get(specId) ?? readBacklog(root, specId);
  function planApply(request) {
    const { expectedDigestFrom, expectedFrom, ...apply } = request;
    const value = planBacklogApply({ ...apply, root, invocation,
      ...(expectedDigestFrom ? { expectedDigest: applied.get(expectedDigestFrom) } : {}) },
    current(apply.specId), operation);
    backlogs.set(apply.specId, value);
    applied.set(apply.key, value.digest);
    return value;
  }
  return { current, planApply, applied };
}

// A drain can append ledger rows before it reaches the cancellation apply.
function checkDrainCancelledScope(root, invocation, applies, operation = "advance") {
  const { current, planApply, applied } = backlogApplyPreview(root, invocation, operation);
  const planned = new Map();
  for (const { intention, marker } of applies)
    if (marker) applied.set(intention.key, marker.result.digest);
  for (const { intention, marker } of applies) {
    try {
      // Already published predecessors may have been superseded by a later apply.
      if (!marker || current(intention.input.specId).backlog?.lastApplied?.key === intention.key)
        planned.set(intention.key, planApply(intention.input));
    } catch (error) {
      if (isContinuationBudgetCode(error?.code)) throw error;
      return; // Ordinary apply errors still go through the ordered writer.
    }
  }
  return planned;
}

function loopReceiptReference(root, invocation, row) {
  return { path: path.join(ledgerPath(root, invocation), "loop-io", "receipts", sha256(row.body.key), "000000.json"),
    digest: sha256(canonicalJSON(row.body)) };
}

function cancellationReplaySource(row, records) {
  const operation = row?.body.operation, request = row?.body.request;
  const suffix = operation === "advance" && request.transition ? /\.nextAdvance$/ :
    operation === "selection" && request.baseline ? /\.selectionIO(?:\.d1|\.c2)?$/ : null;
  if (!suffix?.test(request.key)) return;
  const loopKey = request.key.replace(suffix, "");
  // A standalone drain does not publish an operation row. A new operation
  // ends this grouped receipt's request-observation window.
  const next = records.find(candidate => candidate.seq > row.seq && candidate.kind === "operation");
  const rows = next ? records.slice(0, next.seq - 1) : records;
  const receipt = rows.find(candidate => candidate.seq > row.seq && candidate.kind === "receipt" &&
    candidate.body.key === request.key);
  if (receipt) return { operation, request, receipt, loopKey, prefix: `${loopKey}.cancellationDrain`, rows };
}

function isCancellationDrain(source, key) {
  return source && typeof key === "string" && key.startsWith(source.prefix) && /^[1-9]\d*$/.test(key.slice(source.prefix.length));
}

function oversizedRequestPage(page) {
  return Array.isArray(page?.requests) && page.requests.length > 0 && continuationBytes(page) > REQUEST_PAGE_MAX;
}

function requestObservationRow(row) {
  return row?.kind === "observation" && row.body.operation === "requests";
}

function replaySplitRequestPage(observed, cursor, page, taskId) {
  if (!requestObservationRow(observed)) return;
  const next = Number(observed.opKey.match(/^requests:([1-9]\d*):[a-f0-9]{64}$/)?.[1]);
  const count = next - cursor;
  if (!Number.isSafeInteger(next) || !(count > 0)) return;
  if (count === page?.requests?.length && next === page.next) return page;
  if (!(count < page?.requests?.length)) return;
  return { ...page, requests: page.requests.slice(0, count), next,
    ...(taskId ? { observed: page.observed ?? requestWindowObservation(page, taskId) } : {}) };
}

function cancellationReplayBinding(root, invocation, source, storeId, end, { committedKey, pendingKey } = {}) {
  const { operation, request, receipt, rows } = source;
  if (canonicalDigest(receipt.body.result) !== receipt.body.resultDigest)
    throw new StoreError("store-corrupt", "Cancellation replay request receipt digest mismatch");
  const original = receipt.body.result.steps.find(step => step.operation === "requests").result;
  if (original?.version !== 1 || original.ok !== true || original.invocation !== invocation ||
      !Array.isArray(original.requests)) return;
  const start = request.requests?.cursor ?? 0;
  const number = (request.transition?.requestObservation ?? request.requestObservation ?? 0) + 1;
  const firstKey = `${source.prefix}${number}`;
  const prefix = rows.slice(0, receipt.seq);
  const followOn = rows.find(row => row.seq > receipt.seq && row.seq < end &&
    requestObservationRow(row) && /^requests:[1-9]\d*:/.test(row.opKey));

  // Pre-cap v11 could consume the entire committed page with no follow-on.
  // Replay a committed drain, but do not admit a new drain past today's cap.
  if ((committedKey === firstKey || pendingKey === firstKey) &&
      original.next === null && oversizedRequestPage(original) && !followOn) {
    if (committedKey === firstKey) return { key: firstKey, number, page: original };
    throwContinuationBudget(operation, "Pending cancellation depends on an oversized pre-cap request page.");
  }

  function bind(page, splitRows, afterReceipt = []) {
    const followOns = [];
    let drainNumber = number, observed = 0;
    for (let cursor = page.next; cursor !== null; drainNumber++) {
      // Unchanged observations can be deduplicated to a row before this receipt.
      const observation = splitRows ? splitRows.get(cursor) : rows.findLast(row => row.seq < end &&
        requestObservationRow(row) && row.opKey.startsWith(`requests:${cursor}:`));
      const next = observation?.body.result;
      const overlap = original.requests.slice(cursor - start, cursor - start + (next?.requests?.length ?? 0));
      if (!next || next.version !== 1 || next.ok !== true || next.invocation !== invocation ||
          !Array.isArray(next.requests) ||
          !(next.next === null ? cursor + next.requests.length >= start + original.requests.length :
            next.next === cursor + next.requests.length && next.next > cursor) ||
          canonicalDigest(next.requests.slice(0, overlap.length)) !== canonicalDigest(overlap) ||
          observation.requestDigest !== canonicalDigest(next) ||
          observation.opKey !== `requests:${cursor}:${observation.requestDigest}`) return;
      if (splitRows && observation.seq > receipt.seq && observation !== afterReceipt[observed++]) return;
      followOns.push(next);
      cursor = next.next;
    }
    if (observed !== afterReceipt.length) return;
    return { key: `${source.prefix}${drainNumber}`, number: drainNumber, page, followOns };
  }

  const targetKey = committedKey ?? pendingKey;
  if (operation === "selection" && targetKey && targetKey !== firstKey) {
    // Fresh rows must be consumed in order. Historical rows can fill gaps,
    // but only a chain reaching the retained drain can explain its split.
    const splitRows = new Map(), afterReceipt = [];
    for (const row of rows) {
      if (row.seq >= end) break;
      if (!requestObservationRow(row)) continue;
      const cursor = Number(row.opKey.match(/^requests:([1-9]\d*):[a-f0-9]{64}$/)?.[1]);
      if (!Number.isSafeInteger(cursor)) continue;
      splitRows.set(cursor, row);
      if (row.seq > receipt.seq) afterReceipt.push(row);
    }
    let replay;
    for (const observation of splitRows.values()) {
      const page = replaySplitRequestPage(observation, start, original, request.baseline.taskId);
      const binding = page && bind(page, splitRows, afterReceipt);
      if (binding?.key !== targetKey) continue;
      if (replay)
        throwContinuationBudget(operation, "Cannot bind the selection cancellation to a unique request split.");
      replay = binding;
    }
    return replay;
  }

  const reference = { ...loopReceiptReference(root, invocation, receipt), storeId,
    head: { seq: receipt.seq, hash: receipt.digest }, P: budgetProjection(operation, () => executeProjection(prefix)) };
  const wire = checkTransport(operation, () => receiptTransport(reference, true, ref => stagedReceipt(ref, prefix), prefix));
  return bind(wire.projection.steps.find(step => step.operation === "requests").result);
}

function advanceReplayProjection(P, transition, drained, drainedReference, number) {
  if (!transition) return P;
  return { ...P,
    ...(drained ? { control: { ...P.control, requestObservation: number } } : {}),
    prompt: { ...P.prompt, transition: { ...transition, drained, drainedReference } } };
}

function cancellationReplay(root, invocation, source, drain, binding, P, storeId) {
  const steps = drain.body.result.steps;
  const step = steps.find(step => step.operation === "apply");
  const error = source.operation === "advance" ? "Cancellation drain differs from its committed advance" :
    "Selection cancellation differs from its committed application.";
  if (binding?.key !== drain.body.key || !step || step.key !== `${source.loopKey}.cancel-${binding.number}`)
    throw new Error(error);
  const { digest, cancelledScope } = step.result;
  const receipt = loopReceiptReference(root, invocation, drain);
  const packet = { ...loopReceiptReference(root, invocation, source.receipt), storeId,
    head: { seq: drain.seq, hash: drain.digest }, P, cancellationRequests: binding.page };
  if (source.operation === "advance")
    packet.P = advanceReplayProjection(P, source.request.transition, { digest, cancelledScope }, receipt, binding.number);
  else {
    if (steps.length !== 1 || !cancelledScope?.some(task => task.id === source.request.baseline.taskId && !task.completed && task.cancel))
      throw new Error(error);
    packet.selectionCancellation = { number: binding.number, cancelledScope, backlogDigest: digest, receipt };
  }
  return packet;
}

function validateCancellationReplay(root, invocation, rows, P, identity) {
  const drained = rows.at(-1);
  const source = cancellationReplaySource(rows.findLast(row => row.kind === "operation"), rows);
  if (!isCancellationDrain(source, drained.body.key) || !drained.body.result.steps.some(step => step.operation === "apply")) return;
  const binding = cancellationReplayBinding(root, invocation, source, identity.storeId, drained.seq,
    { pendingKey: drained.body.key });
  const reference = cancellationReplay(root, invocation, source, drained, binding, P, identity.storeId);
  checkTransport(source.operation, () => receiptTransport(reference, true, ref => stagedReceipt(ref, rows), rows));
}

function checkCancellationReplay(root, invocation, prefix, source, key, steps, planned) {
  if (!source || !planned) return;
  const rows = [...prefix.records];
  const append = (opKey, kind, body) => rows.push(proposedExecuteRow(rows, opKey, kind, body));
  let count = rows.filter(row => row.kind === "ledger").reduce((sum, row) => sum + row.body.entries.length, 0);
  const results = [];
  for (const { intention, marker, markerPath, record } of steps) {
    const { operation, key } = intention;
    if (operation === "apply") {
      const { backlog, ...value } = planned.get(key) ?? {};
      const result = marker?.result ?? value;
      if (!marker) append(markerLocation(markerPath).opKey, "marker", { operation, result,
        context: { tasks: backlog.tasks, digest: result.digest, current: result.selected } });
      results.push({ operation, key, result });
    } else if (!marker) {
      // Normally nextAdvance has already drained the ledger; size any still-pending archive too.
      const ledgerKey = `ledger:${intention.input.expected?.count ?? count}`;
      if (!rows.some(row => row.opKey === ledgerKey)) {
        const hash = "0".repeat(64);
        const entries = count === 0 ? [{ kind: "spec", loop: 0, body: intention.input.spec, seq: count++, prev: null }] : [];
        entries.push({ ...record, seq: count++, prev: hash });
        append(ledgerKey, "ledger", { entries });
      }
      append(markerLocation(markerPath).opKey, "marker", { operation });
    }
  }
  append(`loop-io:loop-io/receipts/${sha256(key)}/000000.json`, "receipt", { key, result: { steps: results } });
  validateCancellationReplay(root, invocation, rows, budgetProjection(source.operation, () => executeProjection(rows)), prefix.identity);
}

// Keys belong to intentions, not launches: a .rN retry must see the same markers.
// Keep ledger integrity evidence across the grouped transport.
function ledgerStep(run) {
  try { return run(); } catch (error) {
    if (isLedgerIntegrityError(error)) error.ledgerIntegrity = true;
    throw error;
  }
}
const finalDrainKey = /\.l(\d+)\.finishDrain(?:\.v[1-9]\d*)?$/;
function pauseDrain(request) {
  return request.finalDrain === undefined && request.intentions?.some(entry =>
    entry.operation === "ledger" && entry.input?.record?.kind === "unit" &&
    entry.input.record.body.result?.status === "blocked");
}
export function recordFinalDrainInput(input) {
  if (!finalDrainKey.test(input.key) || input.finalDrain !== true && !pauseDrain(input)) return;
  const { operation, ...request } = input;
  return commitExecute(input.root, input.invocation, `final-drain:${input.key}`, canonicalDigest(request),
    "marker", { key: input.key, request });
}
export function retainSelectionRejection(input, error) {
  const seed = input.rejectionArchive;
  if (!seed || !error.selectionRejected || error.message.startsWith("backlog-conflict:") ||
      !seed.previous && !error.replayRejected) return;
  const { root, invocation, key } = input;
  const { store, scope } = executeStore(root, invocation);
  const prefix = store.readRecords(scope);
  const selection = prefix.records.find(row => row.opKey === `operation:${key}`);
  const loop = input.apply.loop;
  if (selection?.kind !== "operation" || seed.record.loop !== loop ||
      seed.key.replace(/\.finishDrain(?:\.v[1-9]\d*)?$/, ".selectionIO") !== key.replace(/\.(?:d1|c2)$/, ""))
    throw new Error("Selection rejection archive integrity mismatch.");
  const record = { ...seed.record, body: { ...seed.record.body, plan: {
    ...seed.record.body.plan, stage: "rejected",
    rejection: { diagnostic: error.message, ref: seed.record.body.plan.ref,
      ...(seed.previous ? { previous: seed.previous } : {}) },
  } } };
  const intentions = input.intentions.slice();
  const previous = intentions.findLast(entry => entry.operation === "ledger");
  intentions.push({ key: seed.key.replace(/\.finishDrain(?:\.v\d+)?$/, ".gaps"), operation: "ledger",
    input: { record, ...(previous ? { expectedFrom: previous.key } : { expected: seed.expected }),
      ...(!previous && seed.spec ? { spec: seed.spec } : {}) } });
  const saved = recordFinalDrainInput({ root, invocation, key: seed.key, finalDrain: true, intentions,
    receipts: input.receipts, storeId: prefix.identity.storeId,
    expectedHead: { seq: selection.seq, hash: selection.digest } });
  return { key: seed.key, head: saved.head, storeId: saved.identity.storeId };
}
function nativeFinalDrain(admission, input) {
  const { digest, producer } = input.refs.drain ?? {};
  const association = admission?.association;
  if (!association || !producer || !/^[a-f0-9]{64}$/.test(digest) ||
      stepKey(producer.key).replace(/\.r\d+$/, "") !== input.key ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(producer.runId))
    throw new Error("Final drain lacks its exact native intention.");
  const mission = JSON.parse(readFileSync(safePath(association.missionPath), "utf8"));
  const children = mission.workflowChildren?.filter(child => child.key === producer.key && child.runId === producer.runId) ?? [];
  const child = children[0];
  const dirs = child?.artifactPaths?.filter(file => typeof file === "string" && path.isAbsolute(file) &&
    path.basename(file) === producer.runId) ?? [];
  if (mission.id !== association.missionId || children.length !== 1 || pitakoAgentFamily(child.agent) !== "loop-io" || dirs.length !== 1 ||
      !/^[0-9a-f-]{36}$/.test(child.workflowRunId))
    throw new Error("Final drain native producer identity mismatch.");
  const status = JSON.parse(readFileSync(safePath(path.join(dirs[0], "status.json")), "utf8"));
  if (status.runId !== producer.runId || status.workflowKey !== producer.key || status.cwd !== input.root ||
      status.parentWorkflowRunId !== child.workflowRunId || status.steps?.length !== 1 || status.steps[0].agent !== child.agent)
    throw new Error("Final drain native status identity mismatch.");
  const settled = readNativeSettlement(path.join(path.dirname(dirs[0]), child.workflowRunId, "workflow-children.jsonl"),
    producer.key, producer.runId, child.agent);
  const task = settled.results?.length === 1 && settled.results[0].task;
  const { operation, ...request } = JSON.parse(typeof task === "string" ? task : "null") ?? {};
  if (operation !== "drain" || canonicalDigest({ operation, ...request }) !== digest ||
      request.finalDrain !== true && !pauseDrain(request))
    throw new Error("Final drain native intention digest mismatch.");
  return request;
}

function committedSelectionReceipt(input, prefix, row, receipt) {
  if (row?.kind !== "operation" || row.body.operation !== "selection" || row.body.request.key !== input.key ||
      canonicalDigest({ operation: "selection", ...row.body.request }) !== row.requestDigest ||
      receipt?.kind !== "receipt" || receipt.body.key !== input.key ||
      receipt.body.requestDigest !== row.requestDigest || receipt.seq <= row.seq)
    throw new Error("Committed selection replay differs from its exact receipt.");
  return { replay: { path: path.join(ledgerPath(input.root, input.invocation), "loop-io", "receipts",
    sha256(input.key), "000000.json"), digest: sha256(canonicalJSON(receipt.body)),
    storeId: prefix.identity.storeId, head: prefix.head, P: prefix.P } };
}

export function replaySelectionRejection(input, request, error) {
  if (!input.refs?.director || !error.selectionRejected || error.rejectedDrain ||
      error.message.startsWith("backlog-conflict:")) return;
  return selectionRejectionReceipt(input, { reason: error.message, replayRejected: error.replayRejected === true, plan: request.plan,
    usage: request.usage, requestObservation: request.requestObservation,
    ...(request.recoveries ? { recoveries: request.recoveries } : {}),
    ...(request.rejectionArchive?.record.body.analysisCalls ? {
      analysisCalls: request.rejectionArchive.record.body.analysisCalls } : {}),
    ...(request.rejectionArchive?.previous ? { previous: request.rejectionArchive.previous } : {}) });
}

function selectionRejectionReceipt(input, selectionFailure, validationHead) {
  const { store, scope } = executeStore(input.root, input.invocation);
  let prefix = store.read(scope, validationHead ?? input.expectedHead);
  const anchor = input.refs.input;
  const advance = prefix.records[anchor.seq - 1];
  const advanceKey = advance?.body.request?.key;
  const receipt = prefix.records.find(row => row.kind === "receipt" && row.body.key === advanceKey);
  if (advance?.digest !== anchor.digest || advance.kind !== "operation" ||
      advance.body.operation !== "advance" || !receipt)
    throw new Error("Director selection integrity failure: rejection lacks its exact advance receipt.");
  if (receipt.seq !== prefix.head.seq)
    prefix = store.read(scope, { seq: receipt.seq, hash: receipt.digest });
  return { path: path.join(ledgerPath(input.root, input.invocation), "loop-io", "receipts",
    sha256(advanceKey), "000000.json"), digest: sha256(canonicalJSON(receipt.body)),
    storeId: prefix.identity.storeId, head: validationHead ?? prefix.head, P: prefix.P, selectionFailure };
}

function boundNativeProducer(association, fail) {
  const mission = JSON.parse(readFileSync(safePath(association.missionPath), "utf8"));
  if (mission.id !== association.missionId || !Array.isArray(mission.workflowChildren))
    throw fail("native mission identity mismatch");
  const native = (subject, agent, runId) => {
    const children = mission.workflowChildren.filter(child => child.key === subject && (!runId || child.runId === runId));
    const child = children[0];
    const dirs = child?.artifactPaths?.filter(file => typeof file === "string" && path.isAbsolute(file) &&
      path.basename(file) === child.runId) ?? [];
    if (children.length !== 1 || pitakoAgentFamily(child.agent) !== pitakoAgentFamily(agent) || dirs.length !== 1 ||
        !/^[0-9a-f-]{36}$/.test(child.workflowRunId))
      throw fail(`missing or ambiguous native producer ${subject}`);
    const status = JSON.parse(readFileSync(safePath(path.join(dirs[0], "status.json")), "utf8"));
    const journal = path.join(path.dirname(dirs[0]), child.workflowRunId, "workflow-children.jsonl");
    const result = readNativeSettlement(journal, subject, child.runId, child.agent);
    if (status.runId !== child.runId || status.cwd !== association.root || status.workflowKey !== subject ||
        status.parentWorkflowRunId !== child.workflowRunId || status.steps?.length !== 1 ||
        status.steps[0].agent !== child.agent || result.results?.length !== 1)
      throw fail(`native identity mismatch for ${subject}`);
    return { child, status, result, journal };
  };
  return { native, children: mission.workflowChildren };
}

function priorSelectionRejection(input, prefix, store, scope, base, records, { native, children }, fail) {
  const key = `${base}.selectionIO`;
  const row = records.find(record => record.opKey === `operation:${key}`);
  if (!row) {
    // A pure rejection has no selection row. Reconstruct the first proposal
    // from its exact native original and prove it really exceeded a cap.
    const corrected = children.some(child => child.key === `${base}.director.c1`);
    return directorOriginalRejection(input, prefix, store, scope, base,
      `${base}.director${corrected ? ".c1" : ""}`, { native, children }, fail, "selection");
  }
  const previous = row?.body.request;
  const failed = children.filter(child => [key, ...(previous?.plan?.ref.key === `${base}.director.c1` ? [`${key}.c1`] : [])]
    .includes(child.key?.replace(/\.r\d+$/, ""))).at(-1);
  if (row?.kind !== "operation" || row.body.operation !== "selection" || previous?.key !== key ||
      canonicalDigest({ operation: "selection", ...previous }) !== row.requestDigest || !failed)
    throw fail("prior selection rejection is unavailable");
  const { result } = native(failed.key, "pitako.loop-io", failed.runId);
  const wire = JSON.parse(result.output?.trim().split("\n").at(-1) ?? "null");
  const error = wire?.selectionFailure ?? (!result.ok && wire?.selectionRejected ? wire : null);
  if (!error || error.replayRejected || typeof error.reason !== "string" ||
      wire.selectionFailure && canonicalDigest(error.plan) !== canonicalDigest(previous.plan))
    throw fail("prior selection rejection differs");
  return { previous, rejectedRow: row, rejection: { diagnostic: error.reason.slice(0, 2000), rejectedRef: previous.plan.ref } };
}

function directorOriginalRejection(input, prefix, store, scope, base, directorKey, { native, children }, fail, mode) {
  const anchor = input.refs.input;
  const advance = prefix.records[anchor.seq - 1];
  const request = advance?.body.request;
  const loop = request?.prepare?.loop;
  const receipt = prefix.records.findLast(row => row.kind === "receipt" && row.body.key === request?.key);
  const prepared = receipt?.body.result.steps.find(step => step.operation === "prepare")?.result;
  if (advance?.digest !== anchor.digest || advance.kind !== "operation" || advance.body.operation !== "advance" || !prepared)
    throw fail("prior rejection lacks its exact advance");
  const source = native(directorKey, "pitako.execution-director");
  const director = { key: directorKey, runId: source.result.runId };
  const inspector = directorInspector(anchor, base, director, source, { native, children }, fail);
  return directorSelectionInput({ ...input, key: directorSelectionKey(directorKey), refs: {
    input: anchor, director, ...(inspector ? { inspector } : {}),
    loop, consumedLoops: loop, backlogDigest: prepared.digest,
    reviewerMs: prefix.P.prompt.admission?.timeouts?.values.reviewerMs,
  } }, prefix, store, scope, mode);
}

function directorInspector(anchor, base, director, source, { native, children }, fail) {
  const binding = canonicalDigest({ advance: anchor, director: {
    ...director, digest: canonicalDigest(selectionNativeRef(director.key, source.result)),
  } });
  let inspector;
  for (const child of children.filter(child => child.workflowRunId === source.child.workflowRunId &&
      child.key?.startsWith(`${base}.recover`) && /\.recover[1-9]\d*$/.test(child.key))) {
    const { result } = native(child.key, "pitako.execution-inspector", child.runId);
    const line = result.results[0].task?.split("\n").find(line => line.startsWith("Selection source (data): "));
    if (!line || canonicalDigest(JSON.parse(line.slice("Selection source (data): ".length))) !== binding) continue;
    if (inspector) throw fail("ambiguous prior rejection inspector");
    inspector = { key: child.key, runId: child.runId, digest: canonicalDigest(result.structuredOutput) };
  }
  return inspector;
}

const selectionNativeRef = (subject, result) => ({ key: subject, ...Object.fromEntries(
  ["agent", "runId", "asyncDir", "outputReference", "outputArtifactPath", "outputPathMapping", "artifactPaths", "externalAdapter"]
    .filter(field => result[field] !== undefined).map(field => [field, result[field]])),
  ...(result.results.some(entry => entry.structuredOutputPath || entry.savedOutputPath) ? {
    results: result.results.filter(entry => entry.structuredOutputPath || entry.savedOutputPath)
      .map(entry => Object.fromEntries(["structuredOutputPath", "savedOutputPath"]
        .filter(field => entry[field] !== undefined).map(field => [field, entry[field]]))),
  } : {}) });
const selectionNativeUsage = result => {
  const usage = result.results[0].usage, fields = ["input", "output", "cacheRead", "cacheWrite"];
  return { id: `${result.runId}:0`, tokens: usage && fields.every(field => Number.isFinite(usage[field]) && usage[field] >= 0)
    ? fields.reduce((total, field) => total + usage[field], 0) : null };
};
function retryDirectorContext(input, prefix, store, scope, request, receipt, cursorPrefix) {
  const director = input.refs.retryDirector;
  const association = prefix.P.prompt.admission?.association;
  const base = director?.key?.replace(/\.director\.(?:d1|c[12])$/, "");
  const correcting = director?.key?.endsWith(".c1");
  const humanRetry = director?.key?.endsWith(".c2");
  const fail = reason => new Error(`Director selection integrity failure: ${reason}.`);
  if (!association || !base || director.key !== `${base}.director.${humanRetry ? "c2" : correcting ? "c1" : "d1"}` ||
      base !== `${request.key.replace(/\.l\d+\.(?:advance|nextAdvance)$/, "")}.l${request.prepare.loop}` ||
      director.runId !== null && !/^[a-f0-9-]{36}$/.test(director.runId))
    throw fail("unbound retry director");
  const producers = boundNativeProducer(association, fail);
  let settled;
  if (director.runId === null) {
    if (producers.children.some(child => child.key === director.key))
      throw fail("retry director already has a native producer");
  } else {
    const { result, status } = producers.native(director.key, "pitako.execution-director", director.runId);
    if (status.state !== "complete" || !result.ok)
      throw fail("retry director is not the settled inspector source");
    settled = result;
  }
  // Recover from the exact rejected selection or director original, not tip P.
  const { records } = store.readRecords(scope);
  const first = { key: `${base}.director` };
  const corrected = correcting || producers.children.some(child => child.key === `${first.key}.c1`);
  const marker = corrected
    ? readDirectorRejection(cursorPrefix.records, input.refs.input, first, association, producers, true)
    : undefined;
  const directorCorrection = marker?.rejection;
  const retried = humanRetry && retryDirectorRejection(cursorPrefix.records, input.refs.input, first.key, association, producers);
  const { previous, rejection, validationRejection } = humanRetry
    ? directorOriginalRejection(input, cursorPrefix, store, scope, base, retried.rejection.rejectedRef.key, producers, fail, "validation")
    : correcting
    ? directorOriginalRejection(input, cursorPrefix, store, scope, base, `${base}.director`, producers, fail, "validation")
    : priorSelectionRejection(input, cursorPrefix, store, scope, base, records, producers, fail);
  if (!receipt || ![`${base}.director`, `${base}.director.c1`, ...(humanRetry ? [`${base}.director.d1`] : [])].includes(previous.plan.ref.key) ||
      previous.apply.loop !== request.prepare.loop ||
      canonicalDigest((correcting ? validationRejection : previous.plan.directorCorrection) ?? null) !== canonicalDigest(directorCorrection ?? null) ||
      previous.apply.expectedDigest !== receipt.body.result.steps.find(step => step.operation === "prepare")?.result.digest)
    throw fail("retry director lacks its exact advance");
  const demandSources = prefix.P.prompt.demand?.sources.find(item => item.loop === request.prepare.loop - 1)?.sources ?? [];
  const demandOriginals = demandSources.filter(source => source.kind === "review")
    .map(({ ref }) => ({ id: ref.key, ...ref }));
  let demandOriginalsVerified = false;
  const beforeCorrection = marker && cursorPrefix.head.seq === marker.row.seq
    ? cursorPrefix.records[marker.row.seq - 2] : cursorPrefix.records.at(-1);
  if (!humanRetry && (prefix.head.seq !== beforeCorrection?.seq || prefix.head.hash !== beforeCorrection.digest)) {
    // The saved cursor may be at the review-demand verification, not at the advance receipt.
    const row = beforeCorrection;
    if (!cursorPrefix.records.some(anchor => anchor.seq === prefix.head.seq && anchor.digest === prefix.head.hash) ||
        !row || row.seq <= prefix.head.seq || row.kind !== "review-originals" ||
        row.opKey !== `review-originals:${base}.demandOriginals` || !demandOriginals.length ||
        canonicalDigest(cursorPrefix.P.control.operation) !== canonicalDigest(prefix.P.control.operation) ||
        canonicalDigest(row.body.originals?.map(({ body, ...ref }) => ref) ?? null) !== canonicalDigest(demandOriginals))
      throw fail("retry director cursor is not at its advance or verified demand originals");
    demandOriginalsVerified = true;
  }
  const archive = previous.rejectionArchive?.record.body ?? previous.rejectedContext;
  let analysisCalls = archive?.analysisCalls;
  if (demandSources.length) {
    // The first director saw this observation before the rejection; it is newer than the advance's demand ring.
    const demand = [".g3", ".g2", ""].map(generation => `${base}${generation}.demand-observation`)
      .map(key => producers.children.find(child => child.key === key &&
        previous.usage.some(entry => entry.id === `${child.runId}:0`))).find(Boolean);
    if (!demand) throw fail("retry director lacks its demand observation");
    const { status } = producers.native(demand.key, "pitako.reviewer", demand.runId);
    const { settlement } = readNativeOriginal(input.root, { association },
      { key: demand.key, runId: demand.runId }, "pitako.reviewer", "settlement");
    const ref = selectionNativeRef(demand.key, settlement);
    if (analysisCalls && canonicalDigest(analysisCalls.find(call => call.key === demand.key)?.ref ?? null) !== canonicalDigest(ref))
      throw fail("retry director demand observation differs from its archive");
    analysisCalls ??= [{ key: demand.key, ref, stage: "receipt", timeoutMs: status.timeoutMs, barrier: null }];
  }
  return {
    ...(rejection ? { rejection } : {}),
    ...(directorCorrection ? { directorCorrection } : {}),
    ...(humanRetry ? { directorValidationRetry: retried.rejection } : {}),
    requestObservation: previous.requestObservation, recoveries: previous.recoveries ?? [],
    ...(demandOriginalsVerified ? { demandOriginalsVerified } : {}),
    usage: settled ? [...previous.usage, selectionNativeUsage(settled)] : previous.usage,
    ...(settled ? { plan: { ref: selectionNativeRef(director.key, settled), ok: true, status: "unavailable", barrier: null,
      reused: settled.reused === true, terminal: null, stage: "published",
      ...(directorCorrection ? { directorCorrection } : {}) } } : {}),
    ...(analysisCalls ? { analysisCalls } : {}),
    ...Object.fromEntries(["retired", "analysisGenerations"]
      .filter(field => archive?.[field] !== undefined).map(field => [field, archive[field]])),
  };
}

function readDirectorEvidence({ director, anchor, inspector, association, base, loop, producers, fail, findInspector, predecessor, first }) {
  const { native } = producers;
  const directorRef = { key: director.key, runId: director.runId };
  const source = native(director.key, "pitako.execution-director", director.runId);
  const ref = selectionNativeRef, usageEntry = selectionNativeUsage;
  const plan = { ref: ref(director.key, source.result), ok: source.result.ok === true, status: "unavailable", barrier: null,
    reused: source.result.reused === true, terminal: null, stage: "published" };
  const { result, status } = source;
  const [step] = status.steps;
  if (directorStructuredOutputRejection(result, director.key, correction, predecessor, first)) {
    const conflict = planConflictReason(undefined, result, director.runId, () => false, director.key);
    if (conflict) throw fail(conflict);
    if (inspector || status.state !== "failed" || step.exitCode !== 1 || settledBarrier(status) ||
        !directorStructuredOutputRejection({ ...result, ...status, error: result.error, results: [{ ...result.results[0], ...step }] },
          director.key, correction, predecessor, first))
      throw fail(`structured-output status differs for ${director.key}`);
    return { plan, source, validationRejection: structuredOutputReceipt(directorRef, result.agent, result) };
  }
  function publishedOriginal(producer, key, who) {
    const entry = producer.result.results[0], file = entry.savedOutputPath;
    if (producer.status.state !== "complete" || producer.status.steps[0].exitCode !== 0 ||
        !producer.result.ok || entry.exitCode !== 0 || !path.isAbsolute(file ?? "") ||
        path.basename(file) !== `${key}.json` || !producer.child.artifactPaths.includes(file) ||
        [producer.result, entry, producer.status.steps[0]].some(item => item.stopped || item.interrupted ||
          item.detached || item.timedOut || item.outputSaveError || item.outputPartial || item.truncation))
      throw fail(`${who} lacks an exact successful original`);
    const nativeValue = producer.status.steps[0].structuredOutput;
    let value;
    try { value = JSON.parse(readFileSync(safePath(file), "utf8")); }
    catch (error) {
      // An inspector original can survive in either native location. The
      // settlement journal and admitted inspector digest still bind the value.
      if (who !== "inspector" || error.code !== "ENOENT" || nativeValue === undefined) throw error;
      value = nativeValue;
    }
    if ([producer.result.structuredOutput,
      ...(nativeValue !== undefined || who !== "inspector" ? [nativeValue] : []),
      ...(typeof producer.result.output === "string" && /^\s*\{/.test(producer.result.output)
        ? [JSON.parse(producer.result.output)] : [])].some(body => body === undefined || canonicalDigest(body) !== canonicalDigest(value)))
      throw fail(`${who} original digest mismatch`);
    return value;
  }
  let value, recovery, recoveryUsage;
  if (findInspector && !inspector && source.result.structuredOutput === undefined)
    inspector = directorInspector(anchor, base, directorRef, source, producers, fail);
  if (inspector) {
    if (!inspector.key?.startsWith(`${base}.recover`) || !/\.recover[1-9]\d*$/.test(inspector.key) ||
        !/^[0-9a-f-]{36}$/.test(inspector.runId ?? "") || !/^[a-f0-9]{64}$/.test(inspector.digest ?? ""))
      throw fail("unbound inspector");
    const producer = native(inspector.key, "pitako.execution-inspector", inspector.runId);
    const recovered = publishedOriginal(producer, inspector.key, "inspector");
    const line = producer.result.results[0].task?.split("\n").find(line => line.startsWith("Selection source (data): "));
    const binding = line && JSON.parse(line.slice("Selection source (data): ".length));
    if (producer.child.workflowRunId !== source.child.workflowRunId ||
        canonicalDigest(binding ?? null) !== canonicalDigest({
          advance: anchor, director: { ...directorRef, digest: canonicalDigest(plan.ref) },
        }) || canonicalDigest(recovered) !== inspector.digest)
      throw fail("inspector source binding or digest mismatch");
    if (recovered.status !== "recovered" || recovered.originalAvailable !== true ||
        recovered.binding === "changed" || recovered.comparison === "different-full-json" ||
        !Array.isArray(recovered.provenance) || !recovered.provenance.length ||
        !recovered.provenance.every(item => typeof item === "string" && item.trim()) ||
        typeof recovered.reason !== "string" || !recovered.reason.trim())
      throw fail("inspector lacks an authoritative recovered original");
    value = recovered.original;
    // Missing optional director bytes are why this route exists. Contradictory
    // bytes are not missing and cannot authorize the inspector's selection.
    const directorResult = source.result.results[0];
    const directorBodies = [source.result.structuredOutput, source.status.steps[0].structuredOutput];
    if (typeof source.result.output === "string" && /^\s*\{/.test(source.result.output))
      directorBodies.push(JSON.parse(source.result.output));
    if (directorResult.savedOutputPath && source.child.artifactPaths.includes(directorResult.savedOutputPath)) {
      try { directorBodies.push(JSON.parse(readFileSync(safePath(directorResult.savedOutputPath), "utf8"))); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    if (!value || directorBodies.some(body => body !== undefined && canonicalDigest(body) !== canonicalDigest(value)))
      throw fail("inspector original conflicts with the director");
    const recoveryRef = ref(inspector.key, producer.result);
    plan.recoverySource = { ref: recoveryRef, binding: recovered.binding, comparison: recovered.comparison };
    let reason = "", remaining = 1080;
    for (const point of recovered.reason.toWellFormed()) {
      const size = Buffer.byteLength(JSON.stringify(point)) - 2;
      if (size > remaining || reason.length + point.length > 360) break;
      reason += point; remaining -= size;
    }
    recovery = { subject: directorRecoverySubject(director.key), phase: "loop-plan",
      association: { ...association, loop }, source: plan.ref, ref: recoveryRef, stage: "observed",
      disposition: "recovered", ok: true, status: "recovered", barrier: null, reused: producer.result.reused === true,
      terminal: null, reason, provenance: recovered.provenance };
    recoveryUsage = usageEntry(producer.result);
  } else if (source.result.structuredOutput !== undefined || source.status.steps[0].structuredOutput !== undefined ||
      directorHasPublication(source.result) || directorHasPublication(source.status.steps[0]))
    value = publishedOriginal(source, director.key, "director");
  const conflict = planConflictReason(value, source.result, director.runId,
    (left, right) => right !== undefined && canonicalDigest(left) === canonicalDigest(right), director.key);
  if (conflict) throw fail(conflict);
  const violations = directorPlanViolations(value, director.key);
  const validationRejection = violations.length ? {
    violations, rejectedRef: { ...directorRef, agent: "pitako.execution-director",
      digest: canonicalDigest(value === undefined ? source.result : value) },
  } : undefined;
  if (validationRejection && (!directorValidationSuccess(source.result) ||
      source.status.state !== "complete" || source.status.steps[0].exitCode !== 0 ||
      !directorValidationSuccess({ ...source.result, results: [source.status.steps[0]] })))
    throw fail("director validation has no unimpeded terminal success");
  return { plan, value, recovery, recoveryUsage, validationRejection, source };
}

const directorRejectionKey = key => `director-rejection:${key}`;
const directorSelectionFailure = reason => new Error(`Director selection integrity failure: ${reason}.`);

const analysisRejectionKey = key => `analysis-rejection:${key}`;
const validationRetryKey = key => `validation-retry:${key}`;
const validationFailure = reason => new Error(`Execute validation integrity failure: ${reason}.`);
const sameValidation = (left, right) => canonicalDigest(left) === canonicalDigest(right);

function structuredOutputReceipt(ref, agent, result) {
  const error = result.results[0].error ?? result.error;
  let excerpt = "";
  for (const point of error.toWellFormed()) {
    if (Buffer.byteLength(excerpt + point) > 512) break;
    excerpt += point;
  }
  const receipt = { ...ref, agent, rule: "structured-output", excerpt, sha256: sha256(error) };
  return { rejectedRef: { ...ref, agent, digest: canonicalDigest(receipt) },
    violations: [{ rule: "structured-output", ids: [ref.key] }], receipt };
}

function readAnalysisRejection(association, producer, ref, task, resumeLineage) {
  const { result, status, child } = producer;
  const agent = pitakoReviewerAgent(ref.key);
  const step = status.steps[0];
  const lane = { key: ref.key, agent };
  if (child.agent !== agent || analysisOutputConflict(result, ref.key, agent, ref.runId) ||
      analysisOutputConflict({ ...result, results: [step] }, ref.key, agent, ref.runId))
    throw validationFailure(`wrong producer for ${ref.key}`);
  const normalized = correction.normalizeResumeLineage(result, resumeLineage);
  if (correction.isStructuredOutputRejection(normalized, lane)) {
    if (status.state !== "failed" || settledBarrier(status) || status.nativeBarrier || status.nativeFailure ||
        !correction.isStructuredOutputRejection({
          ...normalized, ...status, error: result.error, results: [{ ...result.results[0], ...step }],
        }, lane))
      throw validationFailure(`structured-output status differs for ${ref.key}`);
    return structuredOutputReceipt(ref, agent, result);
  }
  if (status.state !== "complete" || !directorValidationSuccess(result, agent) ||
      !directorValidationSuccess({ ...result, results: [step] }, agent))
    throw validationFailure(`unconfirmed or blocked settlement for ${ref.key}`);
  const original = readNativeOriginal(association.root, { association }, ref, "pitako.reviewer", "settlement");
  const { value } = original;
  const binding = typeof result.output === "string" && /^\s*\{/.test(result.output)
    ? JSON.parse(result.output) : value;
  if (!sameValidation(value, binding) || result.results[0].savedOutputPath !== original.reference.path)
    throw validationFailure(`changed or conflicting publication for ${ref.key}`);
  const reference = { ...ref, path: original.reference.path, digest: canonicalDigest(value) };
  try {
    if (task) admitTaskReviewProjection(value, reference, agent, carriedTaskReview(task));
    else closingCompliance(value, reference, agent, null);
  } catch (error) {
    if (!error.violations) throw error;
    return { rejectedRef: { ...reference, agent }, violations: error.violations };
  }
  return null;
}

function analysisValidationSource(prefix, row, slot) {
  const request = row?.body?.request;
  if (slot.role === "compliance") {
    const seed = prefix.records.findLast(record => record.kind === "review-originals" &&
      record.body.archiveSeed?.complianceKey === `${slot.base}.compliance` &&
      sameValidation(record.body.archiveSeed.input, { seq: row.seq, digest: row.digest }));
    if (!seed) throw validationFailure("compliance lacks its committed review archive seed");
    return;
  }
  const gate = request && prefix.records.find(record => record.opKey === `worker-gate:${request.key}`);
  const context = prefix.records.find(record => record.opKey === `task-review-context:${slot.base}`);
  if (row?.kind !== "operation" || row.body.operation !== "gate" || request.checkpoint?.key !== slot.base ||
      !gate || !context) throw validationFailure("task review lacks its committed gate and review context");
  const task = unpackSelectedTask(executeProjection(prefix.records.slice(0, gate.seq)).prompt.selectedTask);
  if (!task || task.id !== request.checkpoint.taskId) throw validationFailure("task review selection differs");
  return task;
}

// The native cursor pins this marker's head, not another copy of the rejected output.
function executeValidation(input) {
  const { root, invocation, storeId, expectedHead, validation } = input;
  const { anchor, ref, haltDigest, retry, next, digest } = validation;
  const { store, scope } = executeStore(root, invocation);
  const prefix = store.read(scope, expectedHead);
  const association = prefix.P.prompt.admission?.association;
  const row = prefix.records.find(record => record.seq === anchor?.seq && record.digest === anchor.digest);
  const slot = executeAnalysisSlot(ref?.key);
  const director = !slot && /^(.*\.l[1-9]\d*\.director)\.(?:c1|d1|c2)$/.exec(ref?.key);
  if (prefix.identity.storeId !== storeId || !association || !row ||
      (!next && !/^[a-f0-9-]{36}$/.test(ref?.runId)) || !slot && !director ||
      slot && !sameValidation(prefix.P.control.operation?.input ?? null, anchor))
    throw validationFailure("unbound validation source");
  const producers = boundNativeProducer(association, validationFailure);
  const tip = store.readRecords(scope);
  const commit = (opKey, body) => commitExecute(root, invocation, opKey, canonicalDigest(body), "marker", body, rows => {
    if (rows.at(-1).prev !== tip.head.hash) throw validationFailure("validation marker lost its observed head");
  }).head;
  let rejected, resumeLineage, head = prefix.head;
  if (slot) {
    const task = analysisValidationSource(prefix, row, slot);
    function evidence(ref, expectedDigest, lineage) {
      const producer = producers.native(ref.key, "pitako.reviewer", ref.runId);
      const rejected = readAnalysisRejection(association, producer, ref, task, lineage);
      if (expectedDigest && (!rejected || expectedDigest !== (rejected.receipt
        ? canonicalDigest(producer.result.results[0].error ?? producer.result.error) : rejected.rejectedRef.digest)))
        throw validationFailure(`rejection differs from the reported original for ${ref.key}`);
      return rejected;
    }
    function verifyMarker(key, records, lineage) {
      const marker = records.find(record => record.opKey === analysisRejectionKey(key));
      const original = marker?.body?.rejected?.rejectedRef;
      if (marker?.kind !== "marker" || original?.key !== key ||
          !sameValidation(marker.body, { input: anchor, rejected: evidence({ key, runId: original.runId }, undefined, lineage) }) ||
          marker.requestDigest !== canonicalDigest(marker.body))
        throw validationFailure(`missing or changed rejection for ${key}`);
      return marker;
    }
    const first = slot.correction && verifyMarker(slot.logicalKey, prefix.records);
    const lineage = first ? [first.body.rejected.rejectedRef.runId] : undefined;
    const second = slot.correction === 2 && verifyMarker(`${slot.logicalKey}.c1`, prefix.records, lineage);
    if (second) readValidationRetry(prefix.records, slot.logicalKey, anchor, second);
    resumeLineage = second ? [...lineage, second.body.rejected.rejectedRef.runId] : lineage;
    if (next) {
      if (!slot.correction || next !== ref.key || ref.runId !== null || haltDigest || retry ||
          producers.children.some(child => child.key === next))
        throw validationFailure("correction intent is not positively undispatched");
      return { ok: true, storeId, head, rejected: (second || first).body.rejected, resumeLineage };
    }
    rejected = evidence(ref, digest, resumeLineage);
    const existing = tip.records.find(record => record.opKey === analysisRejectionKey(ref.key));
    if (existing) {
      const checked = verifyMarker(ref.key, haltDigest ? prefix.records : tip.records, resumeLineage);
      if (!rejected || !sameValidation(checked.body.rejected, rejected))
        throw validationFailure("rejected original differs");
      if (checked.seq > prefix.head.seq) head = { seq: checked.seq, hash: checked.digest };
    } else if (rejected) {
      if (haltDigest || !sameValidation(tip.head, prefix.head)) throw validationFailure("rejection is not at the observed head");
      head = commit(analysisRejectionKey(ref.key), { input: anchor, rejected });
    }
  } else {
    rejected = readDirectorRejection(prefix.records, anchor, ref, association, producers, true).rejection;
  }
  if (haltDigest) {
    const halt = rejected && validationHalt(slot?.role ?? "Director",
      correction.renderViolations(rejected.violations), prefix.head, anchor, rejected.rejectedRef);
    if (!halt || canonicalDigest(halt) !== haltDigest || slot && !slot.correction ||
        !sameValidation(head, prefix.head))
      throw validationFailure("retained validation-exhausted halt differs");
    if (retry) {
      if (slot?.correction === 2 || ref.key.endsWith(".c2")) throw validationFailure("validation retry already consumed");
      const logicalKey = slot?.logicalKey ?? director[1];
      const opKey = validationRetryKey(logicalKey);
      const existing = tip.records.find(record => record.opKey === opKey);
      const body = { input: anchor, halt, successor: `${logicalKey}.c2` };
      if (existing) {
        if (existing.kind !== "marker" || existing.requestDigest !== canonicalDigest(body) ||
            !sameValidation(existing.body, body) || tip.head.seq !== existing.seq || existing.prev !== prefix.head.hash ||
            producers.children.some(child => child.key === body.successor))
          throw validationFailure("validation retry already consumed");
        head = { seq: existing.seq, hash: existing.digest };
      } else {
        if (!sameValidation(tip.head, prefix.head)) throw validationFailure("retry is not at the observed halt head");
        head = commit(opKey, body);
      }
    }
  }
  return { ok: true, storeId, head, rejected, ...(retry && resumeLineage ? { resumeLineage: [...resumeLineage, ref.runId] } : {}) };
}

function executeReviewValidation({root, invocation, key, storeId, expectedHead, validation}) {
  const {anchor, ref, digest, haltDigest} = validation;
  const {store, scope} = executeStore(root, invocation);
  const prefix = store.read(scope, expectedHead);
  const {association} = prefix.P.prompt.admission ?? {};
  const number = prefix.P.prompt.loopOpen?.number;
  const rootKey = `invoke-${invocation}${executeEpoch(invocation, key) ? `.e${executeEpoch(invocation, key)}` : ""}`;
  const base = `${rootKey}.l${number}`;
  const slot = reviewSlot(ref?.key);
  const generation = Number(ref?.key?.match(/\.g([23])\.review\./)?.[1] ?? 1);
  const reviewPrefix = reviewLaunchPrefix(rootKey, number, generation);
  const retry = haltDigest !== undefined;
  if (!association || prefix.identity.storeId !== storeId || !slot?.logicalKey.startsWith(reviewPrefix) ||
      !sameValidation(prefix.P.control.operation?.input, anchor) ||
      key !== reviewValidationPublisher(base, ref.key, retry))
    throw validationFailure("unbound review rejection");
  const history = integratedReviewEvidence(root, association, prefix.records, base, reviewPrefix, anchor);
  const existing = history.rejected.get(ref.key);
  const rejected = history.evidence(ref.key, ref.runId);
  const settled = rejected?.receipt && history.read(ref.key, ref.runId);
  if (!rejected || rejected.runId !== ref.runId ||
      (!retry && digest !== (settled ? canonicalDigest(settled.results[0].error ?? settled.error) : rejected.digest)))
    throw validationFailure(`rejection differs from the exact review original for ${ref.key}`);
  if (retry && (slot.correction !== 1 || !existing || history.retries.has(slot.logicalKey) ||
      canonicalDigest(validationHalt("Review", correction.renderViolations(rejected.violations), prefix.head, anchor, rejected)) !== haltDigest))
    throw validationFailure("review validation retry already consumed or does not name its halt");
  if (!retry && existing) throw validationFailure("review rejection already published");
  const publisher = {key, workflowRunId: history.publisher(key).workflowRunId};
  const halt = retry && validationHalt("Review", correction.renderViolations(rejected.violations), prefix.head, anchor, rejected);
  const body = retry ? {input: anchor, halt, successor: `${slot.logicalKey}.c2`, publisher} :
    {input: anchor, gate: history.gateHead, rejected, publisher};
  const saved = commitExecute(root, invocation,
    retry ? `review-validation-retry:${slot.logicalKey}` : `review-rejection:${ref.key}`,
    canonicalDigest(body), "marker", body, rows => {
      if (rows.at(-1).prev !== expectedHead.hash) throw validationFailure("review rejection lost its committed head");
    });
  return {ok: true, storeId, head: saved.head, rejected};
}

function commitWorkerResume({root, invocation, key, storeId, expectedHead, validation}) {
  const {workerResume, intent, resumeRunId} = validation;
  const {store, scope} = executeStore(root, invocation);
  const prefix = store.read(scope, expectedHead);
  const binding = workerFoldedResumeBinding(prefix.records, workerResume);
  const fail = reason => new StoreError("execute-continuation-integrity", `Worker resume integrity failure: ${reason}.`);
  if (!binding || key !== `${workerResume}.resumeIO` || prefix.identity.storeId !== storeId ||
      binding.resumeRunId !== resumeRunId || !sameValidation(binding.intent, intent) ||
      !sameValidation(binding.close, prefix.P.control.operation?.input) ||
      expectedHead.seq !== intent.seq || expectedHead.hash !== intent.digest)
    throw fail("unbound grouped launch");
  const tip = store.readRecords(scope);
  if (!tip.records.some(row => row.kind === "receipt" && row.seq > intent.seq &&
      row.body.continuation?.next === true && sameValidation(row.body.continuation.attempt, intent) &&
      sameValidation(row.body.continuation.input, binding.close)))
    throw fail("grouped baseline receipt unavailable");
  const saved = commitExecute(root, invocation, `worker-resume:${workerResume}`, canonicalDigest(binding), "marker", binding, rows => {
    if (rows.at(-1).prev !== tip.head.hash || tip.records.findLast(row => row.kind === "intent")?.digest !== intent.digest)
      throw fail("launch lost its observed head");
    const {children} = boundNativeProducer(prefix.P.prompt.admission.association, fail);
    if (children.some(child => child.key === workerResume))
      throw fail("worker already started");
  });
  return {ok: true, storeId, head: saved.head, binding: saved.result};
}

function executeWorkerValidation({root, invocation, key, storeId, expectedHead, validation}) {
  const {anchor, intent, ref, stage, correctionRunId, reportDigest, restoreSources, requireO1, statusRunId} = validation;
  const {store, scope} = executeStore(root, invocation);
  const prefix = store.read(scope, expectedHead);
  const tip = store.readRecords(scope);
  const fail = reason => new Error(`Worker correction integrity failure: ${reason}.`);
  const checkpoint = prefix.records[intent?.seq - 1];
  const position = checkpoint?.body;
  const association = prefix.P.prompt.admission?.association;
  const attemptKey = ref?.key;
  const base = `invoke-${invocation}${executeEpoch(invocation, key) ? `.e${executeEpoch(invocation, key)}` : ""}`;
  const childKey = `${attemptKey}.c1`;
  const publisherKey = name => `${attemptKey}.report-${name}`;
  const markerKey = name => `worker-correction:${attemptKey}${name === "intent" ? "" : `:${name}`}`;
  const stages = ["intent", "o1", "o2"];
  const same = isDeepStrictEqual;
  if (!association || prefix.identity.storeId !== storeId || ![...stages, "read"].includes(stage) ||
      checkpoint?.kind !== "intent" || checkpoint.digest !== intent?.digest ||
      checkpoint !== prefix.records.findLast(row => row.kind === "intent") ||
      !same(association, position.association) || !same(prefix.P.control.operation?.input, anchor) ||
      position.phase !== "implementation" || position.key !== attemptKey ||
      attemptKey !== `${base}.l${position.loop}.t${position.cursor + 1}.a${position.attempt}` ||
      key !== publisherKey(stage))
    throw fail("unbound worker or publisher");
  const producers = boundNativeProducer(association, fail);
  const saved = stages.map(name => tip.records.find(row => row.opKey === markerKey(name)));
  if (stage === "read") {
    for (const [index, name] of stages.entries())
      if (!saved[index] && producers.children.some(child => child.key === publisherKey(name)))
        throw new StoreError("execute-continuation-integrity", `Worker correction has an unconfirmed ${name} publisher without its committed witness.`);
  }
  const publisher = name => {
    const matches = producers.children.filter(child => child.key === publisherKey(name));
    if (matches.length !== 1 || matches[0].agent !== "pitako.loop-verify-selection" ||
        !/^[a-f0-9-]{36}$/.test(matches[0].workflowRunId ?? ""))
      throw fail(`missing or ambiguous ${name} publisher`);
    return {key: matches[0].key, workflowRunId: matches[0].workflowRunId};
  };
  const { result, status, child } = producers.native(attemptKey, "pitako.worker", ref.runId);
  const resume = workerResumeFromBaseline(prefix.records, attemptKey);
  const resumeConflict = workerResumeConflict(result, resume, same);
  if (resumeConflict) throw new StoreError("execute-continuation-integrity", resumeConflict);
  const violations = workerReportViolations(result, attemptKey, correction, same, ref.runId, resume);
  function matchesReportStatus(report, status) {
    const [step] = status.steps;
    return status.state === (report.ok ? "complete" : "failed") &&
      step.exitCode === report.results[0].exitCode && same(step.structuredOutput, report.structuredOutput) &&
      ![status, step].some(entry => settledBarrier(entry) || entry.timedOut ||
        entry.outputSaveError || entry.metadataSaveError);
  }
  if (!violations.length || !matchesReportStatus(result, status))
    throw fail("predecessor is not a correctable terminal report");
  const { savedOutputPath } = result.results[0];
  let original;
  if (savedOutputPath) {
    if (!path.isAbsolute(savedOutputPath) || path.basename(savedOutputPath) !== `${attemptKey}.json` ||
        !child.artifactPaths.includes(savedOutputPath))
      throw fail("predecessor original does not belong to the worker");
    const bytes = readFileSync(safePath(savedOutputPath));
    if (!same(JSON.parse(bytes.toString("utf8")), result.structuredOutput))
      throw fail("predecessor original conflicts with its settlement");
    original = {path: savedOutputPath, sha256: sha256(bytes)};
  } else if (directorHasPublication(result) || result.structuredOutput !== undefined &&
      result.structuredOutput !== null) throw fail("predecessor publication is unavailable");
  const rejected = violations[0].rule === "structured-output" ? {
    ...ref, agent: result.agent, rule: "structured-output",
    excerpt: Buffer.from(result.error).subarray(0, 509).toString("utf8"), sha256: sha256(result.error),
  } : {...ref, agent: result.agent, digest: canonicalDigest(result), ...(original ? {original} : {})};
  if (requireO1 && !saved[1]) throw fail("missing O1 before the correction dispatch intention");
  const prior = name => {
    const index = stages.indexOf(name);
    if (!index) return null;
    const row = saved[index - 1];
    if (!row) throw fail(`missing ${stages[index - 1]} observation`);
    return {seq: row.seq, digest: row.digest};
  };
  function witness(name) {
    const index = stages.indexOf(name), row = saved[index];
    if (!row) return;
    const {prev, publisher: bound, ...evidence} = row.body;
    if (row.kind !== "marker" || row.requestDigest !== canonicalDigest(row.body) ||
        !same(bound, publisher(name)) || !same(evidence, name === "intent"
          ? {anchor, intent, rejected, violations}
          : {predecessor: prior(name), candidate: evidence.candidate,
              ...(name === "o2" ? {correction: evidence.correction} : {})}) ||
        (index && row.seq <= saved[index - 1].seq) || row.prev !== prev ||
        (index && (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(evidence.candidate?.head ?? "") ||
          !/^[a-f0-9]{64}$/.test(evidence.candidate?.fingerprint ?? ""))))
      throw fail(`changed ${name} witness`);
    const {result: published, status: settlement} = producers.native(bound.key, "pitako.loop-verify-selection");
    const receipt = JSON.parse(published.output?.trim().split("\n").at(-1) ?? "null");
    if (!published.ok || settledBarrier(published) || settlement.state !== "complete" ||
        published.results[0].exitCode !== 0 || !same(receipt?.witness, row.body) ||
        receipt?.storeId !== storeId || !same(receipt?.head, {seq: row.seq, hash: row.digest}))
      throw fail(`missing exact terminal ${name} receipt`);
    return row;
  }
  for (const name of stages) witness(name);
  const successor = producers.children.filter(child => child.key === childKey);
  if (successor.length > 1 || successor.length && !saved[1])
    throw fail("correction lacks its exact O1 observation");
  function correctedReport(runId) {
    const {result: report, status: reportStatus} = producers.native(childKey, "pitako.worker", runId);
    const lineage = report.continuation?.runIds;
    if (!runId || runId === ref.runId || report.key !== childKey ||
        analysisOutputConflict(report, childKey, "pitako.worker", runId) ||
        !Array.isArray(lineage) || !same(lineage.slice(-2), [ref.runId, runId]) ||
        !matchesReportStatus(report, reportStatus) || settledBarrier(report) ||
        workerBindingIssue(report, same) === "conflict")
      throw fail("correction is not the exact settled successor");
    return report;
  }
  const correctedViolations = report => workerReportViolations(report, childKey, correction, same, report.runId, ref.runId);
  if (stage === "read") {
    if (statusRunId && successor[0]?.runId !== statusRunId)
      throw fail("correction status producer differs from the native settlement");
    const report = successor.length ? correctedReport(successor[0].runId) : null;
    if (saved[2] && (!report || !same(saved[2].body.correction,
      {key: childKey, runId: report.runId, digest: canonicalDigest(report)})))
      throw fail("O2 original differs from the successor");
    // Only the bounded decision and its native identity cross the sandbox on
    // re-entry; the full settlement remains pinned in the producer journal.
    const retained = report && Object.fromEntries([
      "key", "runId", "agent", "ok", "state", "structuredOutput", "error", "continuation", "outputReference",
    ].filter(field => report[field] !== undefined).map(field => [field, report[field]]));
    if (retained) {
      if (!correctedViolations(report).length && !directorValidationSuccess(report, "pitako.worker"))
        throw fail("corrected worker has a terminal barrier");
      retained.results = report.results.map(entry => Object.fromEntries([
        "key", "workflowKey", "runId", "agent", "exitCode", "structuredOutputFailed", "error", "savedOutputPath", "usage",
      ].filter(field => entry[field] !== undefined).map(field => [field, entry[field]])));
      if (Buffer.byteLength(JSON.stringify(retained)) > W_MAX)
        throwContinuationBudget("worker", "Worker correction decision exceeds the retained worker projection.");
    }
    return {violations, ref, stages: saved.map(row => row ? {head: {seq: row.seq, hash: row.digest}, witness: row.body} : null),
      report: retained, ...(report ? {reportDigest: canonicalDigest(report), retryViolations: correctedViolations(report)} : {})};
  }
  const previous = prior(stage);
  const existing = saved[stages.indexOf(stage)];
  let body;
  if (stage === "intent") body = {anchor, intent, rejected, violations, publisher: publisher("intent")};
  else {
    let candidate = existing?.body.candidate;
    if (!candidate) {
      if (stage === "o1") {
        const observed = sealCheckpointRequest(resolveSealerIntents({v: 1, kind: null, intent: position,
          ...(restoreSources ? {restoreSources} : {})}));
        if (observed.outcome !== "observed") throw fail(`checkpoint before correction is ${observed.outcome}`);
        candidate = observed.candidate;
      } else {
        const {head, fingerprint} = checkoutEvidence(root);
        candidate = {head, fingerprint};
      }
    }
    body = {predecessor: previous, publisher: publisher(stage), candidate};
    if (stage === "o2") {
      const report = correctedReport(correctionRunId);
      body.correction = {key: childKey, runId: correctionRunId, digest: canonicalDigest(report)};
      if (body.correction.digest !== reportDigest) throw fail("correction report differs from its native settlement");
    }
  }
  if (existing) {
    if (!same(existing.body, {...body, prev: existing.prev})) throw fail(`${stage} replay differs`);
    return {ok: true, storeId, head: {seq: existing.seq, hash: existing.digest}, witness: existing.body};
  }
  if (!same(tip.head, expectedHead) || previous && previous.seq > expectedHead.seq ||
      stage !== "o2" && producers.children.some(child => child.key === childKey))
    throw fail(`${stage} is not at the observed head`);
  body = {...body, prev: expectedHead.hash};
  const committed = commitExecute(root, invocation, markerKey(stage), canonicalDigest(body), "marker", body, rows => {
    if (rows.at(-1).prev !== expectedHead.hash) throw fail(`${stage} lost its observed head`);
  });
  return {ok: true, storeId, head: committed.head, witness: body};
}

function readValidationRetry(records, logicalKey, anchor, rejection) {
  const row = records.find(record => record.opKey === validationRetryKey(logicalKey));
  const { halt, successor } = row?.body ?? {};
  const rejected = rejection?.body?.rejected ?? rejection?.body?.rejection;
  const previous = row && records[row.seq - 2];
  if (row?.kind !== "marker" || row.requestDigest !== canonicalDigest(row.body) || !rejected ||
      successor !== `${logicalKey}.c2` || !sameValidation(row.body.input, anchor) ||
      !sameValidation(halt, validationHalt(executeAnalysisSlot(logicalKey)?.role ?? "Director",
        correction.renderViolations(rejected.violations), { seq: previous.seq, hash: previous.digest }, anchor, rejected.rejectedRef)))
    throw validationFailure(`missing or changed validation retry for ${logicalKey}`);
  return row;
}

function readDirectorRejection(records, anchor, director, association, producers, required) {
  const row = records.find(row => row.opKey === directorRejectionKey(director.key));
  const fail = directorSelectionFailure;
  if (!row) {
    if (required) throw fail(`missing director rejection marker for ${director.key}`);
    return;
  }
  const advance = records[anchor.seq - 1];
  const loop = advance?.body?.request?.prepare?.loop;
  const base = director.key.replace(/\.director(?:\.(?:c[12]|d1))?$/, "");
  const baseKey = advance?.body?.request?.key?.replace(/\.l\d+\.(?:advance|nextAdvance)(?:\.v[1-9]\d*)?$/, `.l${loop}`);
  if (advance?.digest !== anchor.digest || advance.kind !== "operation" || advance.body.operation !== "advance" ||
      base !== baseKey || !records.some(receipt => receipt.kind === "receipt" && receipt.seq > advance.seq &&
        receipt.seq < row.seq && receipt.body.key === advance.body.request.key) ||
      row.kind !== "marker" || canonicalDigest(row.body.advance ?? null) !== canonicalDigest(anchor) ||
      row.body.rejection?.rejectedRef?.key !== director.key ||
      director.runId && row.body.rejection.rejectedRef.runId !== director.runId ||
      row.requestDigest !== canonicalDigest(row.body))
    throw fail(`changed director rejection marker for ${director.key}`);
  const earlier = records.slice(0, row.seq - 1);
  const original = { key: `${base}.director` };
  const first = /\.c[12]$/.test(director.key)
    ? readDirectorRejection(earlier, anchor, original, association, producers, director.key.endsWith(".c1"))?.rejection.rejectedRef
    : undefined;
  const predecessor = director.key.endsWith(".c2")
    ? retryDirectorRejection(earlier, anchor, original.key, association, producers).rejection.rejectedRef : first;
  const evidence = readDirectorEvidence({ director: row.body.rejection.rejectedRef, anchor,
    association, base, loop, producers, fail, findInspector: true, predecessor, first });
  const { validationRejection } = evidence;
  if (!validationRejection || canonicalDigest(row.body) !== canonicalDigest({ advance: anchor, rejection: validationRejection }))
    throw fail(`director rejection marker differs from its exact native original for ${director.key}`);
  return { row, evidence, rejection: validationRejection };
}

function retryDirectorRejection(records, anchor, first, association, producers) {
  const retry = records.find(row => row.opKey === validationRetryKey(first));
  const ref = retry?.body?.halt?.ref;
  if (!ref || ![".c1", ".d1"].some(suffix => ref.key === first + suffix))
    throw directorSelectionFailure("missing director validation retry");
  const rejection = readDirectorRejection(records, anchor, ref, association, producers, true);
  return { ...rejection, retry: readValidationRetry(records, first, anchor, rejection.row) };
}

// The read-only host checks the marker before any replay child is launched.
export function verifyRetainedDirectorRejections(root, cursor) {
  if (cursor.loop?.phase !== "director" || cursor.hostHalt || cursor.action.kind !== "launched") return;
  const base = `invoke-${cursor.invocation}${cursor.epoch ? `.e${cursor.epoch}` : ""}.l${cursor.loop.number}`;
  const first = { key: `${base}.director` };
  const current = ref => ref.role === "execution-director" &&
    ["", ".c1", ".d1", ".c2"].some(suffix => ref.key === first.key + suffix);
  const director = current(cursor.action) ? cursor.action :
    cursor.action.role === "execution-inspector" ? cursor.inFlight.findLast(current) : undefined;
  if (!director) return;
  const exhausted = cursor.halt?.stage === "validation-exhausted";
  const fail = directorSelectionFailure;
  try {
    const scope = executeScope(cursor.invocation, cursor.epoch);
    const store = new PitakoStore(root, undefined, { root: cursor.root, storeId: cursor.storeId });
    const { records } = store.readRecords(scope, undefined, true);
    if (records[cursor.head.seq - 1]?.digest !== cursor.head.hash)
      throw new StoreError("cursor-ahead", "Director cursor head is absent from the store.");
    const prefix = records.slice(0, cursor.head.seq);
    const association = prefix.find(row => row.kind === "root-admission")?.body.association;
    if (!association || canonicalDigest(association) !== cursor.associationDigest)
      throw fail("director marker admission differs from its cursor");
    const producers = boundNativeProducer(association, fail);
    const verifyPublisher = (key, row, retry = false) => {
      const mismatch = () => fail(`missing or mismatched native ${retry ? "retry" : "validation"} publisher for ${key}`);
      let published = false;
      for (const child of producers.children) {
        const agent = typeof child.key === "string" && directorValidationPublisherAgent(child.key, key, retry);
        if (!agent) continue;
        if (child.agent !== agent || !/^[a-f0-9-]{36}$/.test(child.runId ?? "")) throw mismatch();
        const { result, status } = producers.native(child.key, agent, child.runId);
        const [step] = status.steps;
        if (status.state !== "complete" || step.exitCode !== 0 || result.ok !== true ||
            result.results[0].exitCode !== 0 ||
            [result, ...result.results, status, step].some(item => settledBarrier(item) || item.error || item.timedOut ||
              item.terminalOutcome || item.outputSaveError || item.metadataSaveError || item.outputPartial || item.truncation))
          continue;
        const receipt = JSON.parse(result.output?.trim().split("\n").at(-1) ?? "null");
        if (receipt?.error || !(retry ? receipt?.ok === true : receipt?.selectionFailure?.validationRejection)) continue;
        if (!row) throw fail(`missing director rejection marker for ${key}`);
        // Replaying an existing marker can report the same head without appending it.
        if (!retry && receipt.selectionFailure.validationPublished !== true) continue;
        if (receipt.storeId !== cursor.storeId || receipt.head?.seq !== row.seq || receipt.head.hash !== row.digest ||
            !retry && !sameValidation(receipt.selectionFailure.validationRejection, row.body.rejection))
          throw mismatch();
        published = true;
      }
      if (row && !published) throw mismatch();
    };
    if (director.key.endsWith(".c2")) {
      const { row, retry, rejection } = retryDirectorRejection(prefix, cursor.action.input, first.key, association, producers);
      verifyPublisher(rejection.rejectedRef.key, retry, true);
      verifyPublisher(rejection.rejectedRef.key, row);
    }
    if (director.key.endsWith(".c1") ||
        /\.(?:d1|c2)$/.test(director.key) && producers.children.some(child => child.key === `${first.key}.c1`)) {
      const { row } = readDirectorRejection(prefix, cursor.action.input, first, association, producers, true);
      verifyPublisher(first.key, row);
    }
    const own = readDirectorRejection(exhausted ? prefix : records, cursor.action.input, director, association, producers, exhausted);
    verifyPublisher(director.key, own?.row);
    if (exhausted && !director.key.endsWith(".c2") && records.some(row => row.opKey === validationRetryKey(first.key))) {
      const retry = readValidationRetry(records, first.key, cursor.action.input, own.row);
      verifyPublisher(director.key, retry, true);
    }
  } catch (error) {
    // A correction pinned by the cursor cannot cross into a replacement store epoch.
    if (error instanceof StoreError && !exhausted && director.key === first.key) throw error;
    if (error.message.startsWith("Director selection integrity failure:")) throw error;
    throw fail(`director rejection evidence unavailable: ${error.message}`);
  }
}

function directorSelectionInput(input, prefix, store, scope, requireRejection) {
  const { root, invocation, key, refs } = input;
  const { director, input: anchor, loop, consumedLoops, backlogDigest, inspector } = refs;
  const { validationOnly, validationDigest } = director ?? {};
  const { association, amendments } = prefix.P.prompt.admission ?? {};
  const advance = prefix.records.find(row => row.seq === anchor.seq && row.digest === anchor.digest);
  const base = key.replace(/\.selectionIO(?:\.d1|\.c2)?$/, "");
  const fail = directorSelectionFailure;
  if (!association || root !== association.root || invocation !== association.invocation ||
      !/^invoke-.+\.l\d+$/.test(base) || !base.endsWith(`.l${loop}`) ||
      !["", ".c1", ".d1", ".c2"].some(suffix => director?.key === `${base}.director${suffix}`) ||
      directorSelectionKey(director.key) !== key || !/^[a-f0-9-]{36}$/.test(director.runId) ||
      loop !== consumedLoops || consumedLoops > association.maxCycles ||
      advance?.body.operation !== "advance" || advance.kind !== "operation" ||
      advance.body.request.prepare.loop !== loop ||
      validationOnly !== undefined && validationOnly !== true ||
      validationDigest !== undefined && (!validationOnly || !/^[a-f0-9]{64}$/.test(validationDigest)))
    throw fail("unbound director or advance");
  const tip = store.readRecords(scope);
  const producers = boundNativeProducer(association, fail);
  const first = { key: `${base}.director` };
  const retried = director.key.endsWith(".c2")
    ? retryDirectorRejection(prefix.records, anchor, first.key, association, producers) : undefined;
  const corrected = director.key.endsWith(".c1") ||
    /\.(?:d1|c2)$/.test(director.key) && producers.children.some(child => child.key === `${first.key}.c1`);
  const directorCorrection = corrected
    ? readDirectorRejection(prefix.records, anchor, first, association, producers, true).rejection : undefined;
  const verifyingHalt = validationOnly && validationDigest === undefined;
  const own = readDirectorRejection(verifyingHalt ? prefix.records : tip.records, anchor, director, association, producers, verifyingHalt);
  const stored = tip.records.find(row => row.opKey === `operation:${key}` &&
    !(requireRejection === "validation" && row.body.request?.plan?.ref.key !== director.key));
  if (stored) {
    if (requireRejection || validationOnly || own) throw fail("prior rejection is not a local rejection");
    const request = stored.body.request;
    const ref = request?.plan?.ref;
    if (stored.kind !== "operation" || stored.body.operation !== "selection" ||
        stored.seq <= prefix.head.seq || ref?.key !== director.key || ref.runId !== director.runId ||
        stored.requestDigest !== canonicalDigest({ operation: "selection", ...request }) ||
        canonicalDigest(request.plan.directorCorrection ?? null) !== canonicalDigest(directorCorrection ?? null))
      throw fail("stored selection differs from its director");
    const receipt = tip.records.find(row => row.kind === "receipt" && row.body.key === key);
    // Committed replay needs no accepted native body, but still verifies the rejected predecessor.
    if (receipt && !inspector) return committedSelectionReceipt(input,
      store.read(scope, { seq: receipt.seq, hash: receipt.digest }), stored, receipt);
  }
  const { plan, value, recovery, recoveryUsage, validationRejection, source } = (!inspector && own?.evidence) ||
    readDirectorEvidence({ director, anchor, inspector, association, base, loop, producers, fail, findInspector: validationOnly,
      first: directorCorrection?.rejectedRef, predecessor: retried?.rejection.rejectedRef ??
        (director.key.endsWith(".c1") ? directorCorrection?.rejectedRef : undefined) });
  if (directorCorrection) plan.directorCorrection = directorCorrection;
  if (!validationRejection && (requireRejection === "validation" || validationOnly) ||
      validationRejection && requireRejection === "selection" ||
      own && canonicalDigest(own.rejection) !== canonicalDigest(validationRejection ?? null))
    throw fail("director rejection does not match validation evidence");
  if (validationDigest !== undefined && canonicalDigest({
    violations: validationRejection.violations,
    ...(validationRejection.receipt ? { receipt: validationRejection.receipt.sha256 } : {}),
    ...(value !== undefined ? { digest: validationRejection.rejectedRef.digest } : {}),
  }) !== validationDigest)
    throw fail("director validation differs from its reported original");
  if (stored) {
    const request = stored.body.request;
    if (canonicalDigest(request.apply.director) !== canonicalDigest(value) ||
        inspector && canonicalDigest(request.plan) !== canonicalDigest(plan))
      throw fail("stored selection differs from its director");
    const receipt = tip.records.find(row => row.kind === "receipt" && row.body.key === key);
    if (receipt) return committedSelectionReceipt(input,
      store.read(scope, { seq: receipt.seq, hash: receipt.digest }), stored, receipt);
    return request;
  }
  let localRejection;
  if (!validationRejection && Array.isArray(value.acceptance)) {
    try { assertFinalAcceptanceSelectionBudget(value.acceptance); } catch (error) {
      if (!error.selectionRejected) throw error;
      localRejection = error.message;
    }
  }
  if (requireRejection === "selection" && !localRejection) throw fail("prior selection rejection is unavailable");
  const earlier = prefix.records.findLast(row => row.kind === "receipt" && row.body.key === advance.body.request.key);
  const prepared = earlier?.body.result.steps.find(step => step.operation === "prepare")?.result;
  if (!prepared || prepared.digest !== backlogDigest ||
      !validationRejection && value.select !== null && !advance.body.request.candidate)
    throw fail("advance receipt does not bind the selected backlog");
  const { previous, rejection, rejectedRow } = retried
    ? directorOriginalRejection(input, prefix, store, scope, base, retried.rejection.rejectedRef.key, producers, fail, "validation")
    : key.endsWith(".d1")
    ? priorSelectionRejection(input, prefix, store, scope, base, tip.records, producers, fail)
    : directorCorrection
      ? directorOriginalRejection(input, prefix, store, scope, base, first.key, producers, fail, "validation") : {};
  const { native, children } = producers;
  const ref = selectionNativeRef, usageEntry = selectionNativeUsage;
  let { analysisCalls, retired, analysisGenerations } = previous?.rejectionArchive?.record.body ?? previous?.rejectedContext ?? {};
  let usage = previous?.usage ?? [];
  if (!previous) {
    const demandKey = [".g3", ".g2", ""].map(suffix => `${base}${suffix}.demand-observation`)
      .find(subject => children.some(child => child.key === subject));
    const demandRequired = advance.body.request.demand?.sources
      .some(entry => entry.loop === loop - 1 && entry.sources.length);
    if (!demandKey && demandRequired) throw fail("missing demand observation producer");
    if (demandKey) {
      const { result, status } = native(demandKey, "pitako.reviewer");
      if (!result.ok || status.state !== "complete" || status.steps[0].exitCode !== 0 ||
          result.results[0].exitCode !== 0)
        throw fail("demand observation did not settle successfully");
      analysisCalls = [{ key: demandKey, stage: "receipt", ref: ref(demandKey, result),
        timeoutMs: status.timeoutMs ?? refs.reviewerMs, barrier: null }];
      usage = [usageEntry(result)];
      const generation = Number(demandKey.match(/\.g([23])\.demand-observation$/)?.[1] ?? 1);
      if (generation > 1) {
        const retiredKey = `${base}${generation === 2 ? "" : ".g2"}.demand-observation`;
        const { result: prior } = native(retiredKey, "pitako.reviewer");
        if (!prior.results[0].timedOut && ![prior, ...prior.results].some(entry => entry.terminalOutcome?.reason === "timeout"))
          throw fail("previous demand observation did not time out");
        retired = [nativeReference(retiredKey, prior, true)];
        analysisGenerations = { "demand-observation": generation };
      }
    }
  }
  usage = [...usage, usageEntry(source.result), ...(recoveryUsage ? [recoveryUsage] : [])];
  const recoveries = [...(previous?.recoveries ?? []), ...(recovery ? [recovery] : [])];
  // Paginated request observations after advance use the same monotonic counter.
  const requestObservation = previous?.requestObservation ?? readFileSync(safePath(source.journal), "utf8")
    .split("\n").reduce((count, line) => {
      let entry;
      try { entry = JSON.parse(line); } catch { return count; }
      const match = typeof entry.key === "string" && /^(.+)\.requests-(\d+)(?:\.r\d+)?$/.exec(entry.key);
      return match && match[1].startsWith(base.slice(0, base.lastIndexOf(".l")) + ".l")
        ? Math.max(count, Number(match[2])) : count;
    }, prefix.P.control.requestObservation);
  const specId = advance.body.request.prepare.specId;
  const apply = { root, specId, expectedDigest: backlogDigest, key: key.replace(/\.selectionIO/, ".selection"), invocation, loop,
    authority: { specDigest: association.digest, amendmentDigests: (amendments ?? []).map(item => item.sha256) },
    director: value };
  if (localRejection || validationRejection) {
    const rejectedContext = {
      ...(analysisCalls ? { analysisCalls } : {}), ...(retired ? { retired } : {}),
      ...(analysisGenerations ? { analysisGenerations } : {}),
    };
    if (requireRejection) return {
      previous: { plan, usage, requestObservation, recoveries, apply, rejectedContext },
      ...(validationRejection ? { validationRejection } :
        { rejection: { diagnostic: localRejection.slice(0, 2000), rejectedRef: plan.ref } }),
    };
    let validationHead, validationPublished;
    if (validationRejection) {
      if (own) {
        validationHead = own.row.seq > prefix.head.seq ? { seq: own.row.seq, hash: own.row.digest } : prefix.head;
      } else {
        // A fresh .d1 may follow a recorded selection that failed before apply committed.
        const observed = tip.records.findLast(row => row.kind === "operation");
        const rejectedSelection = rejectedRow && observed === rejectedRow &&
          !tip.records.some(row => row.seq > rejectedRow.seq &&
            (row.opKey === `loop-io:loop-io/steps/${sha256(`${rejectedRow.body.request.key}.apply`)}/000000.json` ||
              row.kind === "receipt" && row.body.key === rejectedRow.body.request.key));
        if (canonicalDigest(tip.head) !== canonicalDigest(prefix.head) && !rejectedSelection ||
            retried?.retry.digest !== prefix.head.hash &&
            canonicalDigest(prefix.P.control.operation?.input ?? null) !== canonicalDigest(anchor))
          throw fail("unbound director rejection marker publication");
        const body = { advance: anchor, rejection: validationRejection };
        const committed = commitExecute(root, invocation, directorRejectionKey(director.key), canonicalDigest(body),
          "marker", body, rows => {
            if (rows.at(-1).prev !== tip.head.hash)
              throw fail("director rejection marker no longer follows its observed head");
          });
        validationHead = committed.head;
        validationPublished = committed.outcome === "appended";
      }
    }
    return { replay: selectionRejectionReceipt(input, {
      ...(validationRejection ? { validationRejection } : { reason: localRejection, replayRejected: false }),
      ...(validationPublished ? { validationPublished } : {}),
      local: true, plan, usage, requestObservation,
      ...(recoveries.length ? { recoveries } : {}), ...rejectedContext,
      ...(rejection ? { previous: rejection } : {}),
    }, validationHead) };
  }
  const lastConfirmed = prefix.P.control.lastConfirmed;
  const priorUnit = lastConfirmed?.kind === "unit" ? Object.fromEntries(
    ["taskId", "attempt", "resultRef", "checkpointRef", "digest"].map(field => [field, lastConfirmed[field]])) : null;
  const baseline = value.select === null ? null : {
    version: 2, association, key: `${base}.t1.a1`, baseline: advance.body.request.candidate,
    taskId: value.select, attempt: 1, loop, cursor: 0, phase: "implementation", planRef: plan.ref,
    progress: { consumedLoops, admitted: {}, previous: priorUnit },
  };
  let rejectionArchive;
  if (consumedLoops === association.maxCycles) {
    const { ledger: expected, finishDrain } = prefix.P.control;
    const generation = finishDrain?.key.startsWith(`${base}.finishDrain`) ? finishDrain.generation + 1 : 0;
    const body = { number: loop, cursor: 0, manifest: null, plan, attempt: null, results: [], recoveries, usage,
      ...(analysisCalls ? { analysisCalls } : {}),
      ...(retired ? { retired } : {}),
      ...(analysisGenerations ? { analysisGenerations } : {}),
      ...(prepared.cancelledScope?.length ? { cancelledScope: prepared.cancelledScope } : {}) };
    const spec = refs.spec;
    if (expected.count === 0 && (typeof spec !== "string" || sha256(spec) !== association.digest))
      throw fail("missing exact spec for rejection archive");
    rejectionArchive = { expected, record: { kind: "loop", loop, body },
      key: `${base}.finishDrain${generation ? `.v${generation}` : ""}`,
      ...(expected.count === 0 ? { spec: { content: spec, digest: association.digest } } : {}),
      ...(rejection ? { previous: rejection } : {}) };
  }
  return { root, invocation, key, plan, usage, ...(recoveries.length ? { recoveries } : {}),
    ...(rejectionArchive ? { rejectionArchive } : {}),
    apply, ...(baseline ? { baseline } : {}),
    requestObservation,
    receipts: [{ path: path.join(ledgerPath(root, invocation), "loop-io", "receipts",
      sha256(earlier.body.key), "000000.json"), digest: sha256(canonicalJSON(earlier.body)) }],
    requests: { cursor: 0 }, intentions: [] };
}
export async function drain(input, { afterEffect = () => {}, afterStep = () => {} } = {}) {
  if (input.refs) {
    const resolved = resolveStoredGroupedInput("drain", input);
    if (resolved.replay) return resolved.replay;
    await drain(resolved, { afterEffect, afterStep });
    return resolveStoredGroupedInput("drain", input).replay;
  }
  const { root, invocation, intentions, key } = input;
  if (root !== process.cwd()) throw new Error("loop-io root must be its actual cwd");
  for (const reference of input.receipts ?? []) readReceipt(reference, false);
  stepKey(key);
  const directory = path.join(ledgerPath(root, invocation), "loop-io");
  if (!Array.isArray(intentions)) throw new Error("Expected pending loop-io intentions");
  // Validate the decision projection before any backlog effect; the session reuses this fold.
  const { store, scope } = executeStore(root, invocation);
  const prefix = existsSync(store.file) ? store.read(scope) : null;
  const receiptKey = key.replace(/\.r\d+$/, "");
  const receiptDirectory = path.join(directory, "receipts", sha256(receiptKey));
  const previousReceipt = readMarker(path.join(receiptDirectory, "000000.json"), false);
  if (previousReceipt && (previousReceipt.key !== receiptKey || previousReceipt.requestDigest !== canonicalDigest(intentions)))
    throw new Error("loop-io drain replay differs");
  const seen = new Set();
  const resolved = new Map();
  let intentRows;
  const steps = intentions.map(intention => {
    stepKey(intention.key);
    if (seen.has(intention.key)) throw new Error("Duplicate loop-io intention key");
    seen.add(intention.key);
    const request = intention.input;
    if (!request || typeof request !== "object" || Array.isArray(request) ||
        request.root !== undefined && request.root !== root ||
        request.invocation !== undefined && request.invocation !== invocation ||
        !["ledger", "apply"].includes(intention.operation))
      throw new Error("Invalid loop-io intention");
    if (intention.operation === "apply" && (request.key !== intention.key ||
        !(request.settle || request.cancellations || request.recordGaps)))
      throw new Error("Drain apply requires an existing cancellation, settlement or gaps intention");
    const markerPath = path.join(directory, "steps", sha256(intention.key), "000000.json");
    const requestDigest = canonicalDigest(intention);
    const marker = readMarker(markerPath, false);
    if (marker && (marker.key !== intention.key || marker.requestDigest !== requestDigest))
      throw new Error("loop-io intention replay differs");
    if (marker) resolved.set(intention.key, marker.result);
    const record = hasIntentReference(request.record?.body?.frame)
      ? resolveUnitIntents(request.record, intentRows ??= store.readRecords(scope).records)
      : request.record;
    return { intention, record, markerPath, requestDigest, marker };
  });
  function requestFor(intention, record) {
    const { expectedFrom, expectedDigestFrom, ...request } = intention.input;
    if (record) request.record = record;
    if (expectedFrom) {
      const anchor = resolved.get(expectedFrom);
      if (!anchor) throw new Error("Missing preceding ledger intention");
      request.expected = { count: anchor.count, head: anchor.head };
    }
    if (expectedDigestFrom) {
      const applied = resolved.get(expectedDigestFrom);
      if (!applied) throw new Error("Missing preceding apply intention");
      request.expectedDigest = applied.digest;
    }
    return request;
  }

  // Verify anchored records even on a marker hit; never trust a cached publication alone.
  for (const { intention, record: archive, marker } of steps) {
    if (!marker || intention.operation !== "ledger") continue;
    const records = ledgerStep(() => verifyLedger(root, invocation, { count: marker.result.count, head: marker.result.head }));
    const input = requestFor(intention, archive), record = records.at(-1), requested = input.record;
    ledgerStep(() => verifyLedger(root, invocation, input.expected));
    if (marker.result.count !== Math.max(1, input.expected.count) + 1 ||
        input.spec && canonicalJSON(records[0].body) !== canonicalJSON(input.spec) ||
        canonicalJSON({ kind: record.kind, loop: record.loop, body: record.body }) !== canonicalJSON(requested) ||
        record.prev !== (input.expected.count === 0 ? sha256(canonicalJSON(records[0])) : input.expected.head))
      throw Object.assign(new Error("loop-io ledger marker differs"), { ledgerIntegrity: true });
  }
  const applies = steps.filter(step => step.intention.operation === "apply");
  const source = !previousReceipt && applies.length &&
    cancellationReplaySource(prefix?.records.findLast(row => row.kind === "operation"), prefix?.records);
  const linked = isCancellationDrain(source, receiptKey) ? source : null;
  const planned = checkDrainCancelledScope(root, invocation, applies, linked?.operation);
  checkCancellationReplay(root, invocation, prefix, linked, receiptKey, steps, planned);
  executeStore(root, invocation, true);
  recordFinalDrainInput(input);
  // A later apply may have published before its marker. Verify that same-key replay
  // rather than comparing the current backlog with an earlier, superseded apply.
  if (applies.some(step => step.marker)) {
    const latest = applies.at(-1), request = latest.intention.input;
    const current = readBacklog(root, request.specId);
    const applied = applies.findLast(step => step.intention.key === current.backlog?.lastApplied?.key);
    if (!applied || applies.indexOf(applied) < applies.findLastIndex(step => step.marker))
      throw new Error("backlog-conflict: completed drain apply changed");
    const value = await applyIntention({ ...requestFor(applied.intention), root, invocation });
    if (applied.marker && value.digest !== applied.marker.result.digest)
      throw new Error("backlog-conflict: drain marker content changed");
  }

  const results = [];
  for (const step of steps) {
    const { intention, record, markerPath, requestDigest } = step;
    let marker = step.marker;
    if (!marker) {
      const input = requestFor(intention, record), request = { ...input, root, invocation };
      const result = intention.operation === "ledger"
        ? ledgerStep(() => appendLedger(root, invocation, input))
        : await applyIntention(request);
      if (intention.operation === "ledger" && intention.input.record.kind === "loop")
        result.summaries = ledgerStep(() => loopSummaries(root, invocation, result));
      await afterEffect(intention.key);
      const context = intention.operation === "apply" ? taskContext(root, input.specId, result.selected) : null;
      publishResult(path.dirname(markerPath), { key: intention.key, operation: intention.operation, context,
        requestDigest, resultDigest: canonicalDigest(result), result });
      marker = readMarker(markerPath);
    }
    results.push({ key: intention.key, operation: intention.operation, result: marker.result });
    resolved.set(intention.key, marker.result);
    await afterStep(intention.key);
  }
  const result = { invocation, steps: results };
  return publishResult(receiptDirectory, {
    key: receiptKey, requestDigest: canonicalDigest(intentions), resultDigest: canonicalDigest(result), result,
  });
}

function taskContext(root, specId, selected) {
  const { backlog, digest } = readBacklog(root, specId);
  return { tasks: backlog?.tasks ?? [], digest, current: selected ?? null };
}

const slotDiffLegend = [
  "pitako-slot-diff v1",
  "a/ = slot baseline before attempt 1; b/ = current candidate.",
  "Index: status<TAB>section start line or -<TAB>pre mode -> post mode<TAB>pre sha256<TAB>post sha256<TAB>JSON path.",
  "Symlink and gitlink values are checkout digests. Non-rendered statuses declare unavailable content.",
  "Sections: ---/+++ paths, @@ logical-line ranges @@, then space/-/+ content; | continues the preceding logical line.",
  "\\ CRLF restores CR before LF; \\ No newline at end of file removes final LF. Chunks preserve bytes.",
  "Reading evidence only: this artifact cannot be applied with git apply.",
];

function slotDiffLine(line) {
  if (line === "\\ No newline at end of file") return [line];
  const prefix = line[0], crlf = line.endsWith("\r");
  const bytes = Buffer.from(line.slice(1, crlf ? -1 : undefined));
  const lines = [];
  let start = 0;
  do {
    let end = Math.min(start + 4096, bytes.length);
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    lines.push((start ? "|" : prefix) + bytes.subarray(start, end).toString("utf8"));
    start = end;
  } while (start < bytes.length);
  if (crlf) lines.push("\\ CRLF");
  return lines;
}

const slotDiffPath = (side, record, digest) => {
  if (digest === null) return "/dev/null";
  const name = `${side}/${record.path}`;
  return /[\s"\\\x00-\x1f\x7f]/u.test(name) ? JSON.stringify(name) : name;
};

/** Pure rendering keeps all content limits visible in the complete index. */
export function renderSlotDiff(records, current) {
  let sectionBytes = 0, omitted = 0;
  const entries = records.map(record => {
    let status = record.status, section = [], hunks = 0;
    if (["verified", "unchanged"].includes(status)) {
      const before = record.before, after = current.get(record.path);
      const binary = bytes => /[\x00-\x08\x0b\x0c\x0e-\x1f]|\r(?!\n)/.test(bytes.toString("latin1"));
      if (binary(before) || binary(after)) status = "binary";
      else {
        let oldText, newText;
        try {
          const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
          oldText = decoder.decode(before); newText = decoder.decode(after);
        } catch { status = "invalid-utf8"; }
        if (status !== "invalid-utf8") {
          const patch = structuredPatch("", "", oldText, newText, "", "", { context: 3, maxEditLength: 2000 });
          if (patch === undefined) status = "too-large";
          else if (status !== "unchanged") {
            section = [`--- ${slotDiffPath("a", record, record.pre)}`, `+++ ${slotDiffPath("b", record, record.post)}`];
            hunks = patch.hunks.length;
            for (const hunk of patch.hunks) {
              section.push(`@@ -${hunk.oldLines ? hunk.oldStart : hunk.oldStart - 1},${hunk.oldLines} +${hunk.newLines ? hunk.newStart : hunk.newStart - 1},${hunk.newLines} @@`);
              for (const line of hunk.lines) section.push(...slotDiffLine(line));
            }
            const size = Buffer.byteLength(section.join("\n") + "\n");
            if (sectionBytes + size > 512 * 1024) { status = "omitted-cap"; section = []; }
            else { status = "rendered"; sectionBytes += size; }
          }
        }
      }
    }
    if (canonicalJSON(record.pre) !== canonicalJSON(record.post) && (status !== "rendered" || !hunks)) omitted++;
    return { record, status, section };
  });
  let nextLine = slotDiffLegend.length + 2 + entries.length;
  const mode = value => value === null ? "-" : value.mode.toString(8).padStart(6, "0");
  const index = entries.map(({ record, status, section }) => {
    const start = section.length ? nextLine : "-";
    nextLine += section.length;
    return [status, start, `${mode(record.pre)} -> ${mode(record.post)}`,
      record.pre?.hash ?? "-", record.post?.hash ?? "-", JSON.stringify(record.path)].join("\t");
  });
  const lines = [...slotDiffLegend, `index ${entries.length}`, ...index, ...entries.flatMap(entry => entry.section)];
  return { bytes: Buffer.from(lines.join("\n") + "\n"), lines: lines.length, omitted };
}

export function taskDeltaIntents({ root, invocation, key, intents }, records) {
  if (Array.isArray(intents)) return intents;
  if (!intents?.through || typeof key !== "string")
    throw new StoreError("execute-continuation-integrity", "Missing task delta intent reference");
  const { store, scope } = executeStore(root, invocation, false, executeEpoch(invocation, key));
  const resolved = resolveSlotIntents(records ?? store.readRecords(scope, undefined, true).records, intents.through);
  if (resolved.at(-1).key !== key)
    throw new StoreError("execute-continuation-integrity", "Task delta intent reference differs from its attempt");
  return resolved;
}

function settledTaskDelta(intents) {
  try { return checkpointTaskDelta(intents); }
  catch (error) {
    // The sealer owns never-closed-effect recovery; do not review uncertain bytes.
    if (error.message === "Task delta requires settled checkpoint effects.") return null;
    throw error;
  }
}

function taskDeltaPathLists(delta) {
  return { touched: delta.touched, netChanged: delta.netChanged.slice(0, 200) };
}

function assertWorkerGateDeltaBudget(input, rows) {
  if (input.writerSettled !== true || rows.some(row => row.kind === "marker" && row.opKey === `worker-gate:${input.key}`)) return;
  const intent = rows.findLast(row => row.kind === "intent" && row.opKey === `intent:${input.checkpoint.key}`);
  if (intent?.bodyDigest !== canonicalDigest(input.checkpoint))
    throw new StoreError("execute-continuation-integrity", "Worker gate differs from its committed task delta intent");
  const delta = settledTaskDelta(resolveSlotIntents(rows, { seq: intent.seq, digest: intent.digest }));
  if (!delta) return; // Unsettled journals cannot produce a task review context.
  const bytes = continuationBytes(taskDeltaPathLists(delta));
  if (bytes > TASK_DELTA_PATHS_MAX)
    throwContinuationBudget("task-delta", `Task delta path lists use ${bytes} UTF-8 bytes; limit is ${TASK_DELTA_PATHS_MAX}.`);
}

function validateTaskDeltaIntents(root, invocation, intents) {
  if (root !== process.cwd() || !Array.isArray(intents) ||
      intents.some(intent => intent.association.root !== root || intent.association.invocation !== invocation))
    throw new Error("Task delta loop-io association mismatch");
}

export function taskDelta(input) {
  const { root, invocation } = input;
  const intents = taskDeltaIntents(input);
  validateTaskDeltaIntents(root, invocation, intents);
  const delta = settledTaskDelta(intents);
  if (!delta) return { unsettled: true };
  const { touched, netChanged } = taskDeltaPathLists(delta);
  const current = readCheckpointTaskBytes(root, delta.records);
  if (!touched.length) return { touched, netChanged, overflow: null, diff: null };
  const rendered = renderSlotDiff(delta.records, current);
  const overflow = delta.netChanged.slice(200);
  const body = { patch: rendered.bytes.toString("utf8"), overflow };
  const requestDigest = canonicalDigest(body);
  const scope = executeScope(invocation), patchDigest = sha256(rendered.bytes);
  const receipt = (seq, digest, storeId) => {
    const ref = { store: { storeId, scope, seq }, digest };
    return { touched, netChanged, overflow: overflow.length ? ref : null,
      diff: { ...ref, sha256: patchDigest, bytes: rendered.bytes.length, lines: rendered.lines, omitted: rendered.omitted } };
  };
  const saved = commitExecute(root, invocation, `task-delta:${requestDigest}`, requestDigest, "task-delta", body,
    input.requestObservation === undefined ? undefined : (rows, P, { storeId }) => {
      // Neither row changes P. Size the next context before publishing the diff evidence.
      const { seq, digest } = rows.at(-1);
      const key = intents.at(-1).key;
      const context = proposedExecuteRow(rows, `task-review-context:${key}`, "task-review-context",
        { key, delta: receipt(seq, digest, storeId), requestObservation: input.requestObservation });
      assertTaskReviewContextTransport(rows, context, P, storeId);
    });
  return receipt(saved.head.seq, saved.head.hash, saved.identity.storeId);
}

function gateWithReviewContext(receipt, context, P) {
  const { ref: deltaRef, context: { delta, requestObservation } } = taskReviewContextHistory(context);
  // Plain first-attempt recovery cannot carry off-wire history in the resolved script.
  const inline = P.prompt.execution?.checkpoint.attempt === 1;
  return { ...receipt, head: { seq: context.seq, hash: context.digest }, P,
    reviewContext: { deltaRef, requestObservation, ...(inline ? { delta } : {}) } };
}

function assertTaskReviewContextTransport(rows, context, P, storeId) {
  const { key, delta } = context.body;
  checkTransport("task-review-context", () => {
    transportOutput("taskDelta", { ...delta, head: { seq: context.seq, hash: context.digest }, P, storeId });
    for (const row of rows) {
      const request = row.kind === "operation" && row.body.operation === "gate" && row.body.request;
      if (request?.checkpoint?.key !== key ||
          !rows.some(marker => marker.seq < context.seq && marker.opKey === `worker-gate:${request.key}`))
        continue;
      const gate = storedGateEvidence(rows, request);
      transportOutput("gate", gateWithReviewContext({ ...gate, storeId }, context, P));
    }
  });
}

export function commitTaskReviewContext(input, delta) {
  if (!Number.isSafeInteger(input.requestObservation) || input.requestObservation < 0)
    throw new Error("Invalid task review request observation");
  if (!Array.isArray(input.intents)) {
    const { key, ...wire } = input;
    input = { ...wire, intents: taskDeltaIntents(input) };
  }
  const key = input.intents.at(-1).key;
  // Anchor pending observation keys and the review brief before either model launches.
  const saved = commitExecute(input.root, input.invocation, `task-review-context:${key}`,
    canonicalDigest(input), "task-review-context",
    { key, delta, requestObservation: input.requestObservation },
    (rows, P, { storeId }) => assertTaskReviewContextTransport(rows, rows.at(-1), P, storeId));
  return { ...delta, head: saved.head, P: saved.P, storeId: saved.identity.storeId };
}

function reviewedTaskDelta(input) {
  const { root, invocation, key, ...wire } = input;
  const attempt = key ?? input.intents?.at?.(-1)?.key;
  const { store, scope } = executeStore(root, invocation, false, executeEpoch(invocation, attempt));
  const { records } = store.readRecords(scope, undefined, true);
  const intents = taskDeltaIntents(input, records);
  validateTaskDeltaIntents(root, invocation, intents);
  const normalized = Array.isArray(input.intents) ? input : { root, invocation, ...wire, intents };
  // Reuse a committed context without reading mutable checkout bytes or publishing a new patch.
  const context = records.findLast(row => row.opKey === `task-review-context:${intents.at(-1)?.key}`);
  if (context) {
    if (context.kind !== "task-review-context" || context.requestDigest !== canonicalDigest(normalized))
      throw new StoreError("execute-continuation-integrity", "Task review delta replay differs from its committed request");
    const head = { seq: context.seq, hash: context.digest };
    const { P, identity } = store.read(scope, head);
    return { ...context.body.delta, head, P, storeId: identity.storeId };
  }
  const delta = taskDelta(normalized);
  return delta.unsettled ? delta : commitTaskReviewContext(normalized, delta);
}

export async function runOperation(operation, input, selectedView) {
  // withExecuteStore has already verified the cursor identity, fence and chain.
  if (operation === "verifySelection") return input.validation
    ? input.validation.workerResume ? commitWorkerResume(input) :
      input.validation.worker === true ? executeWorkerValidation(input) :
      input.validation.review === true ? executeReviewValidation(input) : executeValidation(input) : { ok: true };
  if (operation === "taskDelta" && input.requestObservation !== undefined) return reviewedTaskDelta(input);
  if (operation === "reviewOriginals" && input.refs) return publishFinalReview(input);
  if (operation === "verifyTimeout") {
    const { root, invocation, cursor, storeId, expectedHead, key, capture } = input;
    if (storeId !== cursor?.storeId || canonicalDigest(expectedHead) !== canonicalDigest(cursor.head) ||
        key !== `${cursor.action.key}.store-check`)
      throw new Error("Timeout verification request mismatch.");
    const { store, scope } = executeStore(root, invocation);
    const { association, admissionBinding } = verifyExecuteTimeoutProjection(root, cursor, store, scope);
    if (!capture) return { ok: true };
    return { ok: true,
      recovery: boundRetainedAnalyses(root, association.commonDir, association.source, association.digest, admissionBinding, association),
      timeoutRecovery: boundExecuteTimeoutProjection(root, association) };
  }
  const storedInput = ["gate", "baseline"].includes(operation) && input.refs;
  if (storedInput) input = resolveStoredGroupedInput(operation, input);
  if (input.replay) return input.replay;
  if (input.finalAcceptanceReplay) {
    const { request, envelope } = input.finalAcceptanceReplay;
    const receipt = await gate(request, { digest: canonicalDigest(request), producer: envelope.key });
    commitFinalGate(request, receipt, envelope.key);
    return resolveStoredGroupedInput("gate", envelope).replay;
  }
  if (operation === "baseline") recordBaselineInput(input);
  if (operation === "gate" && input.worker) {
    const original = admitWorkerOriginal(input);
    const { store, scope } = executeStore(input.root, input.invocation);
    // Validate the active continuation before running commands, even when
    // there is no dispatch baseline from which to compute a task delta.
    const rows = existsSync(store.file) ? store.read(scope).records : [];
    if (input.checkpoint.baseline) assertWorkerGateDeltaBudget(input, rows);
    const receipt = await gate(input, undefined, original);
    return commitStoredGate(input, receipt, original);
  }
  const operations = { prepare, apply, gate, reviewOriginals, baseline: captureBaseline, taskDelta };
  if (!Object.hasOwn(operations, operation)) throw new Error("Expected loop-io prepare, apply, gate, reviewOriginals, baseline, taskDelta or drain");
  if (operation === "apply") {
    readBacklog(input.root, input.specId);
    checkAcceptanceReplacementBudget(input);
    input.currentHumanIds = await currentHumanPostIds(input);
  }
  const finalGate = operation === "gate" && input.task.id === "final-acceptance";
  const value = finalGate ? await gate(input, { digest: canonicalDigest(input), producer: input.key }) :
    await operations[operation](input);
  if (operation === "reviewOriginals" && input.invocation !== undefined) {
    if (input.root !== process.cwd()) throw new Error("loop-io root must be its actual cwd");
    const originals = value.originals.map(original => ({
      ...original, body: readReviewOriginal(original),
    }));
    const saved = commitExecute(input.root, input.invocation, `review-originals:${stepKey(input.key)}`,
      canonicalDigest(input), "review-originals", { originals });
    Object.assign(value, { head: saved.head, P: saved.P, storeId: saved.identity.storeId });
  }
  if (operation === "baseline") {
    value.intent = committedIntent(input.intent, value.candidate);
    const { store, scope } = executeStore(input.intent.association.root, input.intent.association.invocation);
    const { head, P, identity } = store.read(scope, { seq: value.intent.seq, hash: value.intent.digest });
    Object.assign(value, { head, P, storeId: identity.storeId });
  }
  if (operation === "apply") {
    const prepared = await prepare({ root: input.root, specId: input.specId, previousConfirmedUnit: null,
      taskId: value.selected?.id, invocation: input.invocation, loop: input.loop, dbPath: input.dbPath }, selectedView);
    if (prepared.digest !== value.digest) throw new Error(`backlog-conflict: ${prepared.path}`);
    value.view = prepared.view;
  }
  if (operation === "prepare" || operation === "apply") {
    const canonicalView = canonicalJSON(value.view);
    value.viewDigest = sha256(canonicalView);
    value.viewBytes = Buffer.byteLength(canonicalView);
  }
  const { backlog, ...receipt } = value;
  if (backlog) {
    receipt.acceptance = backlog.acceptance;
    receipt.acceptanceHistory = backlog.acceptanceHistory;
  }
  return finalGate ? commitFinalGate(input, receipt) : receipt;
}

export function commitFinalGate(input, receipt, producer = input.key) {
  const key = input.key.replace(/\.r\d+$/, "");
  const execDigest = canonicalDigest(input.task.gates.map(({ id, command, cwd, timeoutMs }) => ({ id, command, cwd, timeoutMs })));
  const saved = commitExecute(input.root, input.invocation, `final-gate:${key}`, canonicalDigest(input), "final-gate",
    { producer, execDigest, receipt, receiptDigest: canonicalDigest(receipt) });
  const { store, scope } = executeStore(input.root, input.invocation);
  const { prev, requestDigest } = store.readRecords(scope, saved.head).records.at(-1);
  return { ...saved.result.receipt, receiptDigest: saved.result.receiptDigest,
    finalGate: { seq: saved.head.seq, digest: saved.head.hash, prev, requestDigest, producer, execDigest }, storeId: saved.identity.storeId };
}

function finalGateSelection(input, prefix, gateKey, before = Infinity) {
  const ref = input.refs.input;
  const row = prefix.records[ref.seq - 1];
  if (row?.digest !== ref.digest ||
      gateKey.replace(/\.acceptance\.g[23]\.gate$/, ".acceptance.gate") !==
        row.body.request?.apply.key.replace(/\.selection(?:\.d1|\.c2)?$/, ".acceptance.gate"))
    throw new StoreError("store-corrupt", "Final acceptance gate/selection integrity mismatch");
  const { applied, selected, selection } = finalGateSelectionResult(prefix.records, row, before);
  const { path, digest } = committedSelectionReceipt({ key: selection.key, root: input.root, invocation: input.invocation },
    prefix, row, selected).replay;
  const requests = selected.body.result.steps.find(step => step.operation === "requests")?.result;
  return { applied, selection: row.body.request, selectionInput: ref, selectionReference: { path, digest }, requests,
    selectionHead: { seq: selected.seq, hash: selected.digest } };
}

function finalGateSource(input, prefix, gateKey, gateRef = { seq: prefix.head.seq, digest: prefix.head.hash }) {
  const gate = prefix.records[gateRef.seq - 1];
  if (gate?.digest !== gateRef.digest || gate.kind !== "final-gate" ||
      gate.opKey !== `final-gate:${gateKey}` || !gate.body.receipt ||
      canonicalDigest(gate.body.receipt) !== gate.body.receiptDigest)
    throw new StoreError("store-corrupt", "Final acceptance gate record integrity mismatch");
  return { ...finalGateSelection(input, prefix, gateKey, gate.seq), receipt: gate.body.receipt };
}


function replayRenewedDemand(association, base, ref, generation, originals) {
  const fail = reason => new Error(`Renewed demand replay integrity failure: ${reason}.`);
  const { native, children } = boundNativeProducer(association, fail);
  const timedOut = (result, status) => !settledBarrier(result) && ["complete", "failed"].includes(status.state) &&
    [result, ...result.results].some(entry => entry.timedOut || entry.terminalOutcome?.reason === "timeout");
  const retiredKey = `${base}${generation === 2 ? "" : ".g2"}.demand-observation`;
  const { result: prior, status: priorStatus } = native(retiredKey, "pitako.reviewer");
  if (!timedOut(prior, priorStatus))
    throw fail("preceding demand observation did not time out");
  const renewal = { generation, retired: nativeReference(retiredKey, prior, true) };
  if (ref.runId === null && !children.some(child => child.key === ref.key))
    return { analyses: [], demandRenewal: renewal };
  const { result, status } = native(ref.key, "pitako.reviewer", ref.runId);
  if (!Number.isSafeInteger(status.timeoutMs) || status.timeoutMs <= priorStatus.timeoutMs ||
      status.timeoutMs < 1 || status.timeoutMs > 86400000)
    throw fail("native deadline unavailable");
  renewal.launchedMs = status.timeoutMs;
  if (timedOut(result, status)) {
    if (ref.digest !== null) throw fail("producer timed out instead of publishing its original");
    return { analyses: [], demandRenewal: { ...renewal, timeout: nativeReference(ref.key, result, true) } };
  }
  return { analyses: originals(), demandRenewal: renewal };
}

function replayAnalysisOriginals(input, saved, loop, role) {
  const refs = input.refs.analyses, association = saved.P.prompt.admission?.association;
  const epoch = executeEpoch(input.invocation, input.key);
  const rootKey = `invoke-${input.invocation}${epoch ? `.e${epoch}` : ""}`;
  const base = `${rootKey}.l${loop}`;
  const generation = Number(String(refs?.[0]?.key ?? "").match(role === "demand"
    ? /\.g([23])\.demand-observation$/ : /\.g([23])\.review\./)?.[1] ?? 1);
  const prefix = reviewLaunchPrefix(rootKey, loop, generation);
  const isKey = key => role === "demand" ? key === `${base}${generation === 1 ? "" : `.g${generation}`}.demand-observation` :
    isEarlyReviewProducer(key, prefix);
  if (!association || association.root !== input.root || !Array.isArray(refs) ||
      refs.length > (role === "demand" ? 1 : 5) || new Set(refs.map(ref => ref?.key)).size !== refs.length)
    throw new Error("Invalid early analysis replay references.");
  if (role === "demand") {
    for (const item of saved.P.prompt.demand?.sources ?? []) if (item.loop === loop - 1)
      for (const source of item.sources) if (source.kind === "review") readReviewOriginal(source.ref);
  }
  const mission = JSON.parse(readFileSync(safePath(association.missionPath), "utf8"));
  if (mission.id !== association.missionId || !Array.isArray(mission.workflowChildren))
    throw new Error("Early analysis replay mission identity mismatch.");
  const producers = mission.workflowChildren.filter(child =>
    typeof child.key === "string" && isKey(child.key) && pitakoAgentFamily(child.agent) === "reviewer");
  if (new Set(producers.map(item => item.key)).size !== producers.length ||
      producers.length > (role === "demand" ? 1 : 5) ||
      refs.some(ref => !ref || Object.keys(ref).sort().join(",") !== "digest,key,runId" ||
        !(generation > 1 && ref.runId === null && ref.digest === null &&
          (role === "review" ? ref.key === `${prefix}director-prepare` : isKey(ref.key) && !producers.length) ||
          producers.some(child => child.key === ref.key && (ref.runId === null || child.runId === ref.runId))) ||
        ref.digest !== null && !/^[a-f0-9]{64}$/.test(ref.digest)))
    throw new Error("Invalid early analysis original identity.");
  const originals = () => producers.map(({ key, runId }) => {
    const expected = refs.find(ref => ref.key === key);
    const { value, reference, settlement } = readNativeOriginal(input.root, { association },
      { key, runId }, "pitako.reviewer", "settlement");
    const digest = canonicalDigest(value);
    if (expected?.digest && expected.digest !== digest)
      throw new Error("Early analysis original digest changed.");
    if (role === "demand") assertDemandObservationBudget(continuationBytes(value));
    // The final review body is already available in the digest-bound admission
    // capture. Demand can replay after store recovery without that capture.
    const { output, task, structuredOutput, ...result } = settlement;
    const results = result.results.map(({ task, output, finalOutput, messages, structuredOutput, acceptance, ...entry }) => ({
      ...entry, ...(acceptance?.recovery ? { acceptance: { recovery: acceptance.recovery } } : {}),
    }));
    return { reference, digest, result: { ...result, results, ...(role === "demand" ? { structuredOutput: value } : {}) } };
  });
  return role === "demand" && generation > 1
    ? replayRenewedDemand(association, base, refs[0], generation, originals) : { analyses: originals() };
}

function replayRenewedReviewAccess(input, prefix, analyses) {
  const reviewPrefix = analyses.find(item => item.reference.key.endsWith(".director-prepare"))
    ?.reference.key.replace(/director-prepare$/, "");
  if (!reviewPrefix || !/\.g[23]\.review\.$/.test(reviewPrefix)) return;
  const { association } = prefix.P.prompt.admission;
  const base = `${reviewPrefix}verify-synthesis`;
  const fail = reason => new Error(`Renewed review verifier replay integrity failure: ${reason}`);
  const { children, native } = boundNativeProducer(association, fail);
  let verifier;
  for (let retry = 0; ; retry++) {
    const key = base + (retry ? `.store.r${retry}` : "");
    if (!children.some(child => child.key === key)) break;
    const { result, status } = native(key, "pitako.originals-verifier");
    if (!result.ok || settledBarrier(result) || status.state !== "complete" || status.steps[0].exitCode !== 0 ||
        [result, ...result.results].some(entry => entry.error || entry.timedOut || entry.terminalOutcome ||
          entry.exitCode !== undefined && entry.exitCode !== 0))
      throw fail("receipt differs from its verified originals");
    const output = JSON.parse(result.output ?? "null");
    const busy = output?.v === 1 && output.code === "store-busy" && Object.keys(output).length === 2;
    verifier = { ref: { key, runId: result.runId, agent: result.agent, ok: true, output: result.output }, output, busy };
    if (!busy) break;
    if ([result, ...result.results].some(entry => entry.truncation || entry.outputSaveError))
      throw fail("receipt differs from its verified originals");
  }
  if (!verifier || verifier.busy) return;
  const gate = `${reviewPrefix}synthesis`, namespace = `execute-${input.invocation}`;
  const access = checkReceipt({ missionPath: association.missionPath, namespace, gate }, input.root);
  const reports = analyses.filter(item => item.reference.key.startsWith(`${reviewPrefix}independent-`));
  if (access.status !== "verified" || access.receipt.store.storeId !== input.storeId ||
      canonicalDigest(verifier.output?.receipt ?? null) !== canonicalDigest({ store: access.receipt.store, digest: access.receipt.digest }) ||
      reports.length !== 4 || access.items.length !== reports.length ||
      access.items.some(({ id, path }) => !reports.some(item =>
        `${item.reference.key}.v1.a1` === id && item.reference.path === path)))
    throw fail("receipt differs from its verified originals");
  return verifier.ref;
}

function replayFinalGate(input, store, scope, anchor) {
  const fail = reason => new StoreError("store-corrupt", `Final acceptance gate replay integrity mismatch: ${reason}`);
  const tip = store.readRecords(scope), rows = tip.records;
  const opKey = input.key.replace(/\.r\d+$/, "");
  const loop = Number(opKey.match(/\.l([1-9]\d*)\.acceptance\.gate$/)?.[1]);
  const row = finalGateSelectionRow(rows, opKey);
  if (!row || !loop || canonicalDigest(anchor.head) !== canonicalDigest({ seq: input.refs.input.seq, hash: input.refs.input.digest }))
    throw fail("missing selection or invalid anchor");
  const selectionInput = { seq: row.seq, digest: row.digest };
  const source = { ...input, refs: { input: selectionInput } };
  const existing = rows.find(row => row.opKey === `final-gate:${opKey}`);
  if (!existing && input.refs.analyses) throw fail("early review lacks a committed gate");
  const { applied, selection, selectionHead, selectionReference, requests } = finalGateSelection(source, tip, opKey, existing?.seq);
  const { selected, digest, path: backlogPath, completedTasks, acceptance, acceptanceHistory, cancelledScope } = applied;
  const gates = acceptance.map(command => ({ ...command, timeoutMs: Math.max(command.timeoutMs ?? 1800000, input.refs.gateFloorMs) }));
  const exec = gates.map(({ id, command, cwd, timeoutMs }) => ({ id, command, cwd, timeoutMs }));
  let reuse;
  const reuseSource = existing?.body.receipt.reused ?? existing?.body.receipt.rerunOf;
  if (anchor.head.hash !== row.digest || input.refs.analyses && reuseSource) {
    const prior = anchor.head.hash !== row.digest ? anchor.records.at(-1) :
      rows.find(record => record.kind === "final-gate" && record.body.producer === reuseSource.gateKey);
    const { producer, execDigest, receipt, receiptDigest } = prior?.body ?? {};
    const previousLoop = Number(producer?.match(/\.l([1-9]\d*)\.acceptance(?:\.g[23])?\.gate(?:\.r\d+)?$/)?.[1]);
    if (prior?.kind !== "final-gate" || prior.seq >= row.seq || !(previousLoop < loop) ||
        `final-gate:${producer.replace(/\.r\d+$/, "")}` !== prior.opKey ||
        !receipt || canonicalDigest(receipt) !== receiptDigest ||
        execDigest !== canonicalDigest(exec) || receipt.mutated || receipt.reused)
      throw fail("invalid prior acceptance reuse binding");
    reuse = { loop: previousLoop, gateKey: producer, candidate: receipt.after, exec, results: receipt.gates };
  }
  const intervening = rows.slice(selectionHead.seq, existing ? existing.seq - 1 : rows.length);
  const committedReceipt = reference => {
    const { opKey } = markerLocation(reference.path);
    const marker = rows.find(row => row.seq <= selectionHead.seq && row.opKey === opKey)?.body;
    if (marker?.seq !== 0 || canonicalDigest(marker.result) !== marker.resultDigest ||
        sha256(canonicalJSON(marker)) !== reference.digest)
      throw fail("unbound selection transport receipt");
    return marker.result;
  };
  const firstCursor = selection.requests?.cursor;
  function replayRequest(firstPage) {
    let cursor = firstCursor, offset = 0, requestObservation = selection.requestObservation ?? 0;
    let page = firstPage;
    while (true) {
      if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(requestObservation) ||
          requestObservation < 0 || requestObservation >= Number.MAX_SAFE_INTEGER ||
          page?.version !== 1 || page.ok !== true || page.invocation !== input.invocation ||
          !Array.isArray(page.requests) || page.next !== null &&
          (!Number.isSafeInteger(page.next) || page.next <= cursor || page.next !== cursor + page.requests.length))
        return { error: "invalid request observation page" };
      requestObservation++;
      if (page.next === null) break;
      cursor = page.next;
      const matches = row => requestObservationRow(row) && row.opKey.startsWith(`requests:${cursor}:`);
      // Unchanged pages are deduplicated by the observer and can predate selection.
      const observed = matches(intervening[offset]) ? intervening[offset++] :
        rows.findLast(row => row.seq <= selectionHead.seq && matches(row));
      page = observed?.body.result;
      if (!page || observed.requestDigest !== canonicalDigest(page) ||
          observed.opKey !== `requests:${cursor}:${observed.requestDigest}`)
        return { error: "unbound request observation page", missingFirstObservation: !observed && cursor === firstPage.next };
      if (cursor === firstPage.next && firstPage.requests.length < requests.requests.length) {
        // The observer may see new requests, but it must start with the omitted suffix.
        const omitted = requests.requests.slice(firstPage.requests.length);
        if (!Array.isArray(page.requests) ||
            canonicalDigest(page.requests.slice(0, omitted.length)) !== canonicalDigest(omitted))
          return { error: "changed request observation page" };
      }
    }
    const request = { root: input.root, specId: selection.apply.specId, invocation: input.invocation,
      loop, attempt: 1, key: opKey, task: { id: "final-acceptance", gates, metric: null, progress: { nonImproving: 0, last5: [] } },
      workerStatus: "complete", writerSettled: true, requestObservation,
      ...(reuse ? { reuse } : {}) };
    return { request, requestDigest: canonicalDigest(request), offset };
  }
  const diagnostic = intervening.at(-1);
  const committedDigest = existing?.requestDigest ??
    (diagnostic?.kind === "gate" ? diagnostic.body.finalRequest?.digest : undefined);
  const explainsReplay = candidate => (!committedDigest || candidate.requestDigest === committedDigest) &&
    candidate.offset === intervening.length - (diagnostic?.kind === "gate" ? 1 : 0);
  committedReceipt(selectionReference);
  let replay;
  // Pre-cap v11 selections could send the full page instead of the current capped window.
  const oversized = oversizedRequestPage(requests);
  if (committedDigest && oversized) {
    const unsplit = replayRequest(requests);
    if (explainsReplay(unsplit)) replay = unsplit;
  }
  function replaySplit(observed) {
    const page = replaySplitRequestPage(observed, firstCursor, requests);
    if (!page) return;
    const candidate = replayRequest(page);
    if (explainsReplay(candidate)) return candidate;
  }
  // The old whole-wire limit could cut at any prefix. Recover its cursor
  // from the committed observer, not by rendering the selection with today's cap.
  replay ??= replaySplit(intervening[0]);
  if (!replay && (committedDigest || requestObservationRow(intervening[0]))) {
    for (let i = selectionHead.seq - 1; !replay && i >= 0; i--) replay = replaySplit(rows[i]);
  }
  // Otherwise reproduce the current wire page, which can be shorter than the stored page.
  replay ??= replayRequest(requests?.requests?.length ? receiptTransport({ ...selectionReference, head: selectionHead,
    storeId: tip.identity.storeId, P: store.read(scope, selectionHead).P }, true, committedReceipt).projection.steps
    .find(step => step.operation === "requests")?.result : requests);
  // Before the gate commits, a missing first split observation is consistent
  // with the authenticated legacy page only if it explains the entire chain.
  if (!committedDigest && oversized && replay.missingFirstObservation) {
    const unsplit = replayRequest(requests);
    if (unsplit.offset === intervening.length) replay = unsplit;
  }
  if (replay.error) throw fail(replay.error);
  const { request, requestDigest, offset } = replay;
  const { requestObservation } = request;
  const saved = intervening[offset];
  if (saved) {
    const diagnosticKey = `gate:${opKey}`;
    const { receiptDigest, ...body } = saved.body;
    if (offset !== intervening.length - 1 || saved.kind !== "gate" ||
        saved.opKey.replace(/\.r[1-9]\d*$/, "") !== diagnosticKey ||
        body.finalRequest?.digest !== requestDigest ||
        typeof body.finalRequest.producer !== "string" ||
        body.finalRequest.producer.replace(/\.r[123]$/, "") !== opKey || !body.wireReceipt)
      throw fail("unbound diagnostic receipt");
    if (!body.identity || canonicalDigest(body) !== receiptDigest || canonicalDigest(body.identity) !== saved.requestDigest ||
        existing && (existing.body.producer !== body.finalRequest.producer ||
          existing.body.receiptDigest !== canonicalDigest(body.wireReceipt)))
      throw fail("invalid diagnostic digest");
    if (Buffer.byteLength(JSON.stringify(body.wireReceipt)) > viewBudget(0))
      throw Object.assign(new Error("Gate receipt exceeds 8 KiB"), { viewOverflow: true });
    if (!existing) {
      commitFinalGate(request, body.wireReceipt, body.finalRequest.producer);
      return replayFinalGate(input, store, scope, anchor);
    }
  }
  if (!existing) return { finalAcceptanceReplay: { request, envelope: input } };
  const prefix = store.read(scope, { seq: existing.seq, hash: existing.digest });
  const { receipt } = finalGateSource(source, prefix, opKey);
  const { producer, receiptDigest, execDigest } = existing.body;
  if (typeof producer !== "string" || producer.replace(/\.r[123]$/, "") !== opKey ||
      requestDigest !== existing.requestDigest || execDigest !== canonicalDigest(exec))
    throw fail("committed gate request differs");
  const predecessor = { seq: existing.seq - 1, hash: existing.prev };
  const analyses = input.refs.analyses && replayAnalysisOriginals(input, prefix, loop, "review").analyses;
  const reviewAccess = analyses && replayRenewedReviewAccess(input, prefix, analyses);
  return { replay: { head: prefix.head, P: prefix.P, storeId: prefix.identity.storeId,
    finalGate: { seq: existing.seq, digest: existing.digest, prev: existing.prev, requestDigest: existing.requestDigest, producer, execDigest },
    predecessor, selectionHead, selectionInput, receipt, receiptDigest, requestObservation,
    selection: { selected, digest, path: backlogPath, completedTasks, acceptance, acceptanceHistory, cancelledScope },
    selectionReference, ...(analyses ? { analyses } : {}), ...(reviewAccess ? { reviewAccess } : {}) } };
}

// A replay status observation is a verification precondition, not part of the durable request.
export function publishFinalReview({ observedSynthesisAgent, ...input }, observe = checkoutEvidence) {
  const fail = reason => new Error(`Final review publication integrity failure: ${reason}`);
  const { root, invocation, key, storeId, scope, expectedHead, refs } = input;
  const base = key.replace(/\.reviewOriginals$/, "");
  const loop = Number(base.match(/\.l([1-9]\d*)$/)?.[1]);
  const epoch = executeEpoch(invocation, key);
  const { store, scope: ownedScope } = executeStore(root, invocation, false, epoch);
  if (scope !== ownedScope || base !== `invoke-${invocation}${epoch ? `.e${epoch}` : ""}.l${loop}` ||
      key !== `${base}.reviewOriginals` || !Array.isArray(refs?.originals) || refs.originals.length !== 6 ||
      new Set(refs.originals.map(ref => ref.key)).size !== 6)
    throw fail("unbound request");
  const tip = store.readRecords(scope);
  if (tip.identity.storeId !== storeId) throw fail("store identity changed");
  if (expectedHead?.seq !== refs.input?.seq || expectedHead?.hash !== refs.input?.digest)
    throw fail("selection head differs");
  const requestDigest = canonicalDigest(input);
  const opKey = `review-originals:${key}`;
  const prior = tip.records.find(row => row.opKey === opKey);
  if (prior && (prior.kind !== "review-originals" || prior.requestDigest !== requestDigest))
    throw fail("committed request differs");
  const gate = tip.records.findLast(row => row.kind === "final-gate" &&
    ["", ".g2", ".g3"].some(generation => row.opKey === `final-gate:${base}.acceptance${generation}.gate`) &&
    (!prior || row.seq < prior.seq));
  if (!gate) throw fail("invalid acceptance head");
  const prefix = store.read(scope, { seq: gate.seq, hash: gate.digest });
  const gateRef = { seq: gate.seq, digest: gate.digest };
  const gateKey = gate.opKey.slice("final-gate:".length);
  const { applied, receipt, selectionReference } = finalGateSource(input, prefix, gateKey, gateRef);
  const actual = observe(root);
  const { head, fingerprint } = receipt.after;
  if (receipt.mutated) throw fail("mutated final acceptance");
  const admission = prefix.P.prompt.admission;
  const execution = prefix.P.prompt.execution;
  const startedAt = prefix.P.prompt.loopOpen?.startedAt;
  if (!admission || !execution?.plan?.ref || prefix.P.prompt.loopOpen?.number !== loop || startedAt === undefined)
    throw fail("missing selection context");
  const { association } = admission;
  const { native } = boundNativeProducer(association, fail);
  const originals = [], references = [], calls = [], reviewUsage = [], digests = {};
  const synthesisRef = refs.originals.at(-1);
  const reviewPrefix = reviewSlot(synthesisRef.key)?.logicalKey.replace(/director-synthesis$/, "");
  if (!reviewPrefix) throw fail("unbound synthesis key");
  const generation = Number(reviewPrefix.match(/\.g([23])\.review\.$/)?.[1] ?? 1);
  const reviewRecords = prior ? tip.records.slice(0, prior.seq - 1) : tip.records;
  const history = integratedReviewEvidence(root, association, reviewRecords, base, reviewPrefix, refs.input);
  const prefixes = [reviewPrefix];
  for (let earlier = 1; earlier < generation; earlier++) {
    const retired = reviewLaunchPrefix(base.slice(0, -`.l${loop}`.length), loop, earlier);
    if (reviewRecords.some(row => row.opKey.startsWith(`review-rejection:${retired}`))) {
      integratedReviewEvidence(root, association, reviewRecords, base, retired, refs.input);
      prefixes.push(retired);
    }
  }
  if (reviewRecords.slice(gate.seq).some(row => !prefixes.some(prefix =>
    row.opKey.startsWith(`review-rejection:${prefix}`) || row.opKey.startsWith(`review-validation-retry:${prefix}`))) ||
    refs.originals.some(ref => history.rejected.has(ref.key)))
    throw fail("unbound review head or rejected predecessor");
  const namespace = `execute-${invocation}`;
  for (const ref of refs.originals) {
    if (!ref.key.startsWith(reviewPrefix) || !ref.runId) throw fail("unbound reviewer");
    const { result, status } = native(ref.key, "pitako.reviewer", ref.runId);
    if (ref === synthesisRef && observedSynthesisAgent !== undefined && result.agent !== observedSynthesisAgent)
      throw new Error("Final review replay producer integrity mismatch.");
    const original = readNativeOriginal(root, { association }, ref, "pitako.reviewer", false);
    const digest = canonicalDigest(original.value);
    if (!result.ok || result.terminalOutcome || result.results[0].exitCode !== 0 ||
        status.state !== "complete" || original.value.status !== "ready" ||
        result.results[0].savedOutputPath !== original.reference.path ||
        canonicalDigest(result.structuredOutput) !== digest || (ref.digest && ref.digest !== digest))
      throw fail(`native original mismatch for ${ref.key}`);
    const { key, runId, path, sha256 } = original.reference;
    digests[key] = digest;
    originals.push({ id: `${key}.v1.a1`, key, runId, path, sha256, body: original.value });
    // The returned publication reference and the verified saved file are
    // distinct native witnesses. Do not substitute one for the other.
    const fields = (source, names) => Object.fromEntries(names.filter(name => source[name] !== undefined)
      .map(name => [name, source[name]]));
    const reference = { key, runId, agent: result.agent,
      ...fields(result, ["model", "outputReference", "metadataSaveError"]),
      results: [{ savedOutputPath: path,
        ...fields(result.results[0], ["outputReference", "structuredOutputPath", "metadataSaveError"]) }] };
    references.push({ ...reference, barrier: null, reused: result.reused === true });
    calls.push({ key, stage: "receipt", ref: { key, runId }, timeoutMs: status.timeoutMs ?? refs.reviewerMs, barrier: null });
    const usage = result.results[0].usage;
    const usageFields = ["input", "output", "cacheRead", "cacheWrite"];
    reviewUsage.push({ id: `${runId}:0`, tokens: usage && usageFields.every(field =>
      Number.isFinite(usage[field]) && usage[field] >= 0) ? usageFields.reduce((sum, field) => sum + usage[field], 0) : null });
  }
  const [prepare, ...reports] = originals;
  const synthesis = reports.pop();
  const risk = prepare.body.angles?.[0]?.id;
  const screening = synthesis.body.screening;
  const childPrefix = base.slice(0, -`.l${loop}`.length);
  const expectedPrefix = reviewLaunchPrefix(childPrefix, loop, generation);
  if (reviewPrefix !== expectedPrefix ||
      reviewSlot(prepare.key)?.logicalKey !== `${reviewPrefix}director-prepare` ||
      reviewSlot(synthesis.key)?.logicalKey !== `${reviewPrefix}director-synthesis` ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]{0,28}$/.test(risk ?? "") || risk === "evidence-contract" ||
      !["clear", "material-gaps"].includes(screening?.verdict) ||
      ["evidence-contract", risk].flatMap(angle => ["r1", "r2"].map(slot => `${reviewPrefix}independent-${angle}-${slot}`))
        .some((key, index) => reviewSlot(reports[index].key)?.logicalKey !== key))
    throw fail("invalid completed review");
  const findingIds = reports.flatMap(report => report.body.findings.map((_, index) =>
    `${reviewSlot(report.key).logicalKey.slice(`${reviewPrefix}independent-`.length)}-${index + 1}`));
  const { schema, validate } = reviewSynthesisContract("execute");
  if (!reviewAnalysisConforms(synthesis.body, schema)) throw fail("invalid synthesis shape");
  try { validate(synthesis.body, findingIds); } catch (error) { throw fail(error.message); }
  const accessGate = `${reviewPrefix}synthesis`;
  const accessRequest = { missionPath: association.missionPath, namespace, gate: accessGate };
  let access = checkReceipt(accessRequest, root);
  if (access.status === "missing") {
    // This gate must already have published its receipt; confirm the missing
    // key even if the entire access scope is empty. The writer owns quarantine.
    const writer = new PitakoStore(root, undefined, { root: store.root, storeId });
    verifyExecuteStoreForWrite(root, writer, { scope, head: prefix.head, requiredRecord: {
      scope: `access:${namespace}`, opKey: accessReceiptKey(association.missionPath, accessGate),
    } });
    access = checkReceipt(accessRequest, root);
    if (access.status === "missing")
      throw new StoreError("store-busy", "Review access receipt changed during the writer recheck.");
  }
  if (access.code === "store-corrupt" || access.code === "missing-record") {
    const item = access.items?.find(item => item.code === access.code);
    // Reconfirm under the writer lock, fenced to this cursor's store and scope.
    const writer = new PitakoStore(root, undefined, { root: store.root, storeId });
    if (item) writer.verifyRecordForWrite(item.store, item.expectedDigest.toLowerCase(), scope);
    else verifyExecuteStoreForWrite(root, writer, { scope, head: prefix.head });
    throw new StoreError(access.code, "Review access receipt store is unavailable.");
  } else if (access.code) {
    throw new StoreError(access.code, "Review access receipt store is unavailable.");
  }
  if (access.status !== "verified" || access.items.length !== reports.length ||
      reports.some((report, index) => access.items[index].id !== report.id ||
        access.items[index].path !== report.path))
    throw fail("review access receipt differs from its originals");
  const compact = originals.map(({ body, ...ref }) => ref);
  const candidate = { head, fingerprint };
  const expected = prefix.P.control.ledger;
  let reason = "";
  for (const point of screening.reason.toWellFormed()) {
    const next = reason + point;
    if (next.length > 360 || Buffer.byteLength(JSON.stringify(next)) > 1082) break;
    reason = next;
  }
  // Canonical on both paths: the root consumes the committed seed, never a
  // separate root-built body whose field ordering or observations can drift.
  const archiveSeed = {
    input: refs.input, expected, digests,
    complianceKey: `${base}.compliance`, complianceTimeoutMs: refs.reviewerMs,
    ...(expected.count === 0 ? { spec: { path: association.source, sha256: association.digest } } : {}),
    body: { number: loop, cursor: 0, manifest: [], plan: {
      ...execution.plan, stage: "admitted", association: { ...association, loop },
    }, attempt: null, results: [], kind: "final", startedAt,
    acceptance: applied.acceptance, acceptanceHistory: applied.acceptanceHistory,
    finalAttempt: { key: `${base}.acceptance`, number: 1, gate: {
      key: gateKey, stage: "receipt", receipt, record: gateRef,
    } },
    recoveries: execution.recoveries ?? [], analysisCalls: calls,
    review: { status: "completed", phase: "synthesis", verdict: screening.verdict,
      reason,
      unresolved: screening.assessments.filter(item => item.material), nativeFailure: null, references },
    integratedReview: { version: 3, namespace: reviewPrefix, query: JSON.stringify(candidate), revision: 1,
      decision: { reference: { stateKey: base.slice(0, -`.l${loop}`.length), loop } },
      models: Object.fromEntries(["r1", "r2", "synthesis"].map(slot => [slot, admission.models[slot]])), phase: "synthesis",
      receipts: [{ gate: accessGate, digest: access.receipt.digest, accessible: true }], originals: compact },
    candidate, usage: [...execution.usage, ...reviewUsage],
    ...(generation > 1 ? { analysisGenerations: { "final-review": generation } } : {}),
    ...(applied.cancelledScope?.length ? { cancelledScope: applied.cancelledScope } : {}) },
  };
  const reviewAnchor = prior ? {seq: prior.seq - 1, hash: prior.prev} : tip.head;
  const response = (saved, seed) => ({ head: saved.head, storeId, selectionReference,
    ...(reviewAnchor.hash === gate.digest ? {} : {reviewAnchor}),
    checkout: { head: actual.head, fingerprint: actual.fingerprint },
    P: { ...saved.P, prompt: { ...saved.P.prompt, closingSeed: seed } } });
  if (prior) {
    if (canonicalDigest(prior.body.archiveSeed) !== canonicalDigest(archiveSeed))
      throw fail("committed archive differs from its sources");
    return response(store.read(scope, { seq: prior.seq, hash: prior.digest }), prior.body.archiveSeed);
  }
  const inventoryBytes = continuationBytes(archiveSeed.body.review.unresolved);
  if (inventoryBytes > CLOSING_REVIEW_INVENTORY_MAX)
    throwContinuationBudget("advance", `Closing review inventory uses ${inventoryBytes} UTF-8 bytes; limit is ${CLOSING_REVIEW_INVENTORY_MAX}.`);
  if (Buffer.byteLength(JSON.stringify(response(prefix, archiveSeed))) > EXECUTE_TRANSPORT_MAX)
    throw fail(`archive projection exceeds ${EXECUTE_TRANSPORT_MAX} bytes`);
  const saved = commitExecute(root, invocation, opKey, requestDigest, "review-originals", { archiveSeed, originals });
  return response(saved, saved.result.archiveSeed);
}

export function recordBaselineInput(input) {
  const continuation = readContinuation(input.continuation);
  if (continuation == null) return;
  const { root, invocation } = input.intent.association;
  if (hasIntentReference(continuation.taskFrame) || continuation.requests) {
    const { store, scope } = executeStore(root, invocation);
    const { records } = store.readRecords(scope);
    const key = `operation:${input.intent.key}.baseline`;
    const prior = records.find(row => row.opKey === key);
    const sources = prior ? records.slice(0, prior.seq - 1) : records;
    continuationIntents(continuation, sources, input.intent);
    resolveRequestSnapshot(continuation.requests, sources, invocation);
  }
  const request = { ...input, root, invocation, key: `${input.intent.key}.baseline` };
  commitExecute(root, invocation, `operation:${request.key}`, canonicalDigest({ operation: "baseline", ...request }),
    "operation", { operation: "baseline", request });
}

export function commitStoredGate(input, receipt, original = admitWorkerOriginal(input)) {
  const { root, invocation, key } = input;
  const requestDigest = canonicalDigest({ operation: "gate", ...input });
  commitExecute(root, invocation, `operation:${key}`, requestDigest, "operation",
    { operation: "gate", request: input });
  const saved = commitExecute(root, invocation, `worker-gate:${key}`, requestDigest, "marker",
    { result: receipt, workerOriginal: original }, (rows, P, identity) => {
      const wire = { ...storedGateEvidence(rows, input), P, storeId: identity.storeId };
      checkTransport("gate", () => transportOutput("gate", wire));
    });
  return { ...receipt, head: saved.head, P: saved.P, storeId: saved.identity.storeId };
}

// Evidence selection only; the workflow independently validates and admits the seal.
export function closeSealKind(workerStatus, definitions, receipt) {
  return workerStatus === "complete" && !receipt.mutated &&
    receipt.gates.length === definitions.length &&
    definitions.every(command => receipt.gates.some(result => result.id === command.id && result.status === "pass"))
    ? "unit" : "pause";
}

export function resolveStoredGroupedInput(operation, input) {
  if (input.refs !== undefined) {
    const allowed = ["root", "invocation", "key", "storeId", "scope", "expectedHead", "refs"];
    if (Object.keys(input).some(key => !allowed.includes(key)) ||
        !input.refs || !["input", "closing,input", "history,input,reviewRecovery", "history,input,rejected,reviewRecovery", "committed,input", "committed,gateFloorMs,input", "input,intent,worker",
          ...(operation === "close" ? ["correctionRun,gateFloorMs,input,intent,request,worker",
            "gateFloorMs,input,intent,readWorkerReport,request,worker"] : []),
          ...(operation === "advance" ? ["analyses,input", "cancellationDrain,input", "input,retryDirector"] : []),
          ...(operation === "gate" ? ["analyses,committed,gateFloorMs,input", "gateFloorMs,history,input,intent,request,worker",
            "committed,gateFloorMs,history,input,intent,request,worker",
            "gateFloorMs,history,input,intent,request,timeoutOriginal,worker"] : []),
          ...(operation === "drain" ? ["drain,input", "drain,input,unlaunched"] : []),
          ...(operation === "selection" ? ["input,uncertainWorker", "input,uncertainWorker,worker", "cancellationDrain,committed,input", "backlogDigest,consumedLoops,director,input,loop,reviewerMs",
            "backlogDigest,consumedLoops,director,input,loop,reviewerMs,spec",
            "backlogDigest,consumedLoops,director,input,inspector,loop,reviewerMs",
            "backlogDigest,consumedLoops,director,input,inspector,loop,reviewerMs,spec"] : []),
          "gateFloorMs,input,intent,request,worker", "gateFloorMs,input,intent,request,timeoutOriginal,worker",
          "committed,gateFloorMs,input,intent,request,worker"]
          .includes(Object.keys(input.refs).sort().join(",")) ||
        Object.keys(input.refs).length > 3 && !["close", "gate", "selection"].includes(operation) ||
        !input.expectedHead || !input.refs.input ||
        Object.keys(input.refs.input).sort().join(",") !== "digest,seq")
      throw new Error("Invalid loop-io stored operation request");
    const { store, scope } = executeStore(input.root, input.invocation);
    if (input.scope !== scope) throw new Error("loop-io stored operation scope mismatch");
    const cursorPrefix = store.read(scope, input.expectedHead);
    let prefix = cursorPrefix;
    if (prefix.identity.storeId !== input.storeId) throw new Error("loop-io stored operation store mismatch");
    const ref = input.refs.input;
    let row = prefix.records.find(row => row.seq === ref.seq && row.digest === ref.digest);
    function pinnedBaseline(attemptKey, allowUnpinnedGrouped = false) {
      const history = baselineHistory(cursorPrefix.records.find(candidate =>
        candidate.opKey === `operation:${attemptKey}.baseline`));
      if (allowUnpinnedGrouped && !history && !Object.hasOwn(input.refs, "history")) return;
      if (!Object.hasOwn(input.refs, "history") ||
          canonicalDigest(input.refs.history) !== canonicalDigest(history?.ref ?? null))
        throw new StoreError("execute-continuation-integrity", "Missing or changed execute baseline history.");
      return history;
    }
    function committedRestoration(source, worker) {
      const nextKey = source.key.replace(/\.a\d+$/, `.a${source.attempt + 1}`);
      if (nextKey === source.key) return;
      const records = store.readRecords(scope).records;
      const operation = records.find(candidate => candidate.seq > row.seq && candidate.opKey === `operation:${nextKey}.baseline`);
      if (!operation) return;
      const intent = records.find(candidate => candidate.seq > operation.seq &&
        candidate.kind === "intent" && candidate.body.key === nextKey);
      if (!intent) return;
      const request = operation.body.request;
      const continuation = readContinuation(request?.continuation);
      const restore = continuation?.attempt?.restore;
      if (!restore) return;
      if (operation.kind !== "operation" || operation.body.operation !== "baseline" ||
          request.root !== input.root || request.invocation !== input.invocation ||
          request.key !== `${nextKey}.baseline` ||
          canonicalDigest({ operation: "baseline", ...request }) !== operation.requestDigest ||
          canonicalDigest({ ...request.intent, baseline: intent.body.baseline }) !== canonicalDigest(intent.body) ||
          intent.body.taskId !== source.taskId || intent.body.loop !== source.loop ||
          intent.body.cursor !== source.cursor || intent.body.attempt !== source.attempt + 1 ||
          canonicalDigest(intent.body.association) !== canonicalDigest(source.association) ||
          restore.producer?.key !== source.key || (restore.producer.runId ?? null) !== (worker.runId ?? null) ||
          canonicalDigest(continuationIntents(continuation, records.slice(0, operation.seq - 1), intent.body)?.[source.key]) !== canonicalDigest(source))
        throw new Error("Committed restoration baseline differs from its source attempt.");
      const saved = store.read(scope, { seq: intent.seq, hash: intent.digest });
      return { replay: { candidate: intent.body.baseline, intent: { seq: intent.seq, digest: intent.digest },
        head: saved.head, P: saved.P, storeId: saved.identity.storeId, replayOperation: "baseline" } };
    }
    if (operation === "gate" && input.refs.committed === true &&
        /\.acceptance\.gate(?:\.r[123])?$/.test(input.key) &&
        Number.isSafeInteger(input.refs.gateFloorMs) && input.refs.gateFloorMs >= 0)
      return replayFinalGate(input, store, scope, prefix);
    if (input.refs.analyses && operation !== "advance")
      throw new Error("Early analysis replay requires the committed final gate or advance.");
    if (operation === "selection" && input.refs.director) {
      try { return directorSelectionInput(input, prefix, store, scope); }
      catch (error) {
        if (error instanceof StoreError || error.message.startsWith("Director selection integrity failure:")) throw error;
        throw new Error(`Director selection integrity failure: ${error.code === "ENOENT" ? "native original missing" : error.message}.`);
      }
    }
    if (operation === "selection" && input.refs.committed === true) {
      if (input.refs.cancellationDrain && [".d1", ".c2"].some(suffix => row?.body?.request?.key === input.key + suffix))
        input = { ...input, key: row.body.request.key };
      const selection = prefix.records.find(candidate => candidate.kind === "receipt" && candidate.body.key === input.key);
      const base = committedSelectionReceipt(input, prefix, row, selection);
      if (!row.body.request.baseline) return base;
      const pending = input.refs.cancellationDrain;
      const records = pending ? store.readRecords(scope).records : prefix.records;
      const source = cancellationReplaySource(row, records);
      if (pending !== undefined && !isCancellationDrain(source, pending)) throw new Error("Invalid selection cancellation reference.");
      const drain = source?.rows.findLast(candidate => candidate.seq > selection.seq &&
        candidate.kind === "receipt" && isCancellationDrain(source, candidate.body.key) && (!pending || candidate.body.key === pending));
      const binding = source && (pending !== undefined || drain)
        ? cancellationReplayBinding(input.root, input.invocation, source, prefix.identity.storeId,
          drain?.seq ?? Infinity, { committedKey: drain?.body.key, pendingKey: pending }) : null;
      if (pending !== undefined && pending !== binding?.key)
        throw new Error("Invalid selection cancellation reference.");
      if (!drain) {
        if (binding?.followOns?.length) {
          // Recover the reducer's exact snapshot without dispatching the observers again.
          const { number, page, followOns } = binding;
          const requests = [page, ...followOns].flatMap(window => window.requests);
          const cancellation = requests.find(request => request.taskId === row.body.request.baseline.taskId);
          if (!cancellation) throw new Error("Invalid selection cancellation reference.");
          base.replay.pendingSelectionCancellation = { number, cancellation,
            snapshot: summarizeRequestPage({ ...followOns.at(-1), requests }, 0, canonicalDigest) };
        }
        return base;
      }
      const saved = store.read(scope, { seq: drain.seq, hash: drain.digest });
      return { replay: cancellationReplay(input.root, input.invocation, source, drain, binding, saved.P, saved.identity.storeId) };
    }
    if (operation === "selection" && input.refs.uncertainWorker) {
      // A manifest is a reason not to redispatch, not a certificate of
      // settlement or restore authority. The worker validates it before effects.
      const ref = input.refs.uncertainWorker;
      if (Object.keys(ref).sort().join(",") !== "digest,seq")
        throw new Error("Invalid uncertain worker intent reference.");
      const intent = prefix.records.find(candidate => candidate.kind === "intent" &&
        candidate.seq === ref.seq && candidate.digest === ref.digest)?.body;
      const baseline = row?.body.request?.baseline;
      if (!intent || canonicalDigest({ ...baseline, baseline: intent.baseline }) !== canonicalDigest(intent))
        throw new Error("Uncertain worker replay differs from its committed selection intent.");
      const restoration = committedRestoration(intent, input.refs.worker ?? {});
      if (restoration) return restoration;
      const key = row.body.request.key;
      const receipt = prefix.records.find(candidate => candidate.kind === "receipt" && candidate.body.key === key);
      const result = committedSelectionReceipt({ ...input, key }, prefix, row, receipt);
      const file = path.join(input.root, ".pi/subagents/checkpoints", intent.key, "manifest.json");
      let checkpointCaptured = false;
      try {
        if (!lstatSync(safePath(file)).isFile()) throw new Error("Invalid retained worker checkpoint manifest.");
        checkpointCaptured = true;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      return { replay: { ...result.replay, checkpointCaptured } };
    }
    if (operation === "drain") {
      const key = stepKey(input.key);
      const recorded = row?.kind === "marker" && row.opKey === `final-drain:${key}`;
      if ((!recorded && row?.kind !== "operation") || !finalDrainKey.test(key) || !key.startsWith(`invoke-${input.invocation}.`))
        throw new Error("Final drain replay input mismatch");
      const tip = store.read(scope);
      const admission = prefix.records.find(row => row.kind === "root-admission")?.body;
      if (!admission) throw new Error("Final drain lacks its root admission.");
      const receipt = tip.records.find(candidate => candidate.seq > row.seq &&
        candidate.kind === "receipt" && candidate.body.key === key);
      const drain = recorded ? row : tip.records.find(candidate => candidate.seq > row.seq &&
        candidate.opKey === `final-drain:${key}`);
      if (!drain && !receipt && input.refs.unlaunched === true && row.body.operation === "advance" &&
          input.refs.drain?.producer === null && /^[a-f0-9]{64}$/.test(input.refs.drain.digest)) {
        const { children } = boundNativeProducer(admission.association, reason => new Error(`Final drain: ${reason}.`));
        if (!children.some(child => child.key?.replace(/\.r\d+$/, "") === key))
          return { replay: { unlaunchedDrain: key } };
      }
      const request = drain?.body.request ?? nativeFinalDrain(admission, input);
      if (!request || request.finalDrain !== true && !pauseDrain(request) || request.key !== key ||
          request.root !== input.root || request.invocation !== input.invocation ||
          request.storeId !== input.storeId ||
          !tip.records.some(candidate => candidate.seq === request.expectedHead?.seq &&
            candidate.digest === request.expectedHead.hash && (recorded || candidate.seq >= row.seq) &&
            (drain ? candidate.seq < drain.seq : candidate.seq <= input.expectedHead.seq)) ||
          drain && canonicalDigest(request) !== drain.requestDigest ||
          input.refs.drain && canonicalDigest({ operation, ...request }) !== input.refs.drain.digest)
        throw new Error("Final drain lacks its exact stored intention.");
      const loop = Number(key.match(finalDrainKey)?.[1]);
      const pause = pauseDrain(request);
      if (pause && (row?.kind !== "operation" || row.body.operation !== "close" ||
          canonicalDigest({ operation: "close", ...row.body.request }) !== row.requestDigest ||
          row.body.request.gate.loop !== loop || row.body.request.gate.workerStatus !== "blocked" ||
          !prefix.records.some(candidate => candidate.kind === "receipt" && candidate.seq > row.seq &&
            candidate.body.key === row.body.request.key && candidate.body.requestDigest === row.requestDigest) ||
          !request.intentions.some(entry => entry.operation === "ledger" && entry.input.record.kind === "unit" &&
            entry.input.record.body.result?.status === "blocked" && entry.input.record.loop === loop &&
            entry.input.record.body.attempt === row.body.request.gate.attempt &&
            entry.input.record.body.taskId === row.body.request.gate.task.id)))
        throw new Error("Pause drain differs from its committed close.");
      if (pause) readContinuation(row.body.request.continuation);
      // The drain writer records the recovered intention after preflighting its applies.
      if (!receipt) return request;
      if (!drain) throw new Error("Final drain receipt has no intention marker.");
      if (receipt.body.requestDigest !== canonicalDigest(request.intentions))
        throw new Error("Final drain receipt differs from its stored intention.");
      if (pause) {
        prefix = store.read(scope, { seq: receipt.seq, hash: receipt.digest });
        return committedReplay(row);
      }
      const archivesLoop = request.intentions.some(entry =>
        entry.operation === "ledger" && entry.input.record.kind === "loop" && entry.input.record.loop === loop);
      const archived = tip.records.findLast(candidate => candidate.kind === "ledger" &&
        candidate.seq < receipt.seq && (archivesLoop ? candidate.seq > drain.seq : candidate.seq < drain.seq) &&
        candidate.body.entries.some(entry => entry.kind === "loop" && entry.loop === loop));
      if (!archived)
        throw new Error("Final drain has no committed loop receipt.");
      const entry = archived.body.entries.find(entry => entry.kind === "loop" && entry.loop === loop);
      const head = { seq: receipt.seq, hash: receipt.digest }, saved = store.read(scope, head);
      const summaries = summarizeLoops(saved.records.filter(row => row.kind === "ledger").flatMap(row => row.body.entries));
      return { replay: { replayedDrain: { key, loop, outcome: summaries.at(-1)?.status,
        summaries,
        work: (entry.body.results ?? []).slice(-8).map(({ taskId, attempt, status }) => ({ taskId, attempt, status })),
        backlogDigest: receipt.body.result.steps.findLast(step => step.operation === "apply")?.result.digest,
        associationDigest: canonicalDigest(admission.association),
        admissionBinding: admission.admissionBinding },
      head, storeId: saved.identity.storeId } };
    }
    if (input.refs.closing) {
      const closing = input.refs.closing;
      const tip = store.readRecords(scope);
      const published = tip.records.find(candidate => candidate.kind === "ledger" &&
        candidate.body.entries.some(entry => entry.kind === "loop" && entry.loop === closing.loop));
      const body = published?.body.entries.find(entry => entry.kind === "loop" && entry.loop === closing.loop)?.body;
      const original = body?.compliance?.original;
      const synthesis = !body?.compliance && body?.review?.verdict === "material-gaps" &&
        reviewSlot(closing.key)?.logicalKey.endsWith(".director-synthesis") &&
        body.review.references.some(ref => ref.key === closing.key && ref.runId === closing.runId);
      if (operation !== "advance" || !row || !body?.observation || body.kind !== "final" ||
          body.number !== closing.loop || (synthesis
            ? !body.integratedReview?.originals.some(ref => ref.key === closing.key && ref.runId === closing.runId)
            : original?.key !== closing.key || original.runId !== closing.runId ||
              body.compliance.ref.key !== closing.key || body.compliance.ref.runId !== closing.runId))
        throw new StoreError("store-corrupt", "Closing publication integrity mismatch");
      try {
        const admission = tip.records.find(candidate => candidate.kind === "root-admission")?.body;
        if (!admission) throw new Error("missing admission");
        // Synthesis is already bound to its exact key, run, path and bytes by the review archive seed.
        if (!synthesis) {
          const verified = readNativeOriginal(input.root, { association: admission.association }, original, "pitako.reviewer");
          if (verified.agent !== body.compliance.ref.agent ||
              verified.reference.path !== original.path || canonicalDigest(verified.value) !== original.digest)
            throw new Error("compliance producer/path/digest mismatch");
        }
        for (const review of body.integratedReview?.originals ?? []) {
          const retained = tip.records.some(candidate => candidate.kind === "review-originals" &&
            (!synthesis || canonicalDigest(candidate.body.archiveSeed?.input ?? null) === canonicalDigest(input.refs.input)) &&
            candidate.body.originals.some(original => original.key === review.key &&
              original.runId === review.runId && original.path === review.path && original.sha256 === review.sha256));
          if (!retained) throw new Error(`review producer/path/digest mismatch: ${review.key}`);
          readReviewOriginal(review);
        }
      } catch (error) {
        throw new StoreError("store-corrupt", `Closing original integrity mismatch: ${error.message}`);
      }
      // Closing has no remaining effects; finish's empty drain is the normal final commit.
      const finishKey = closingFinishKey(input.invocation, closing.loop,
        synthesis ? undefined : closing.key, executeEpoch(input.invocation, input.key));
      const result = { invocation: input.invocation, steps: [] };
      let replay;
      const finished = publishResult(path.join(ledgerPath(input.root, input.invocation), "loop-io", "receipts",
        sha256(finishKey)), { key: finishKey, requestDigest: canonicalDigest([]),
        resultDigest: canonicalDigest(result), result }, (rows, P, identity) => {
        // Only a new finish receipt must satisfy the current inventory cap.
        if (body.compliance) assertClosingComplianceBudget(body.compliance);
        replay = closingAdvancePacket(rows, P, identity, body);
        transportOutput("advance", replay);
      });
      if (replay) return { replay };
      const saved = store.read(scope, finished.head);
      return { replay: closingAdvancePacket(saved.records, saved.P, saved.identity, body) };
    }
    if (input.refs.reviewRecovery) {
      const request = row?.body.request;
      const reviews = input.refs.reviewRecovery;
      const rejected = input.refs.rejected;
      const rejectedSlot = executeAnalysisSlot(rejected);
      const activeRole = reviews.length === 0 ? "task-reviewer" : "task-synthesis";
      if (operation !== "gate" || row?.kind !== "operation" || row.body.operation !== "gate" ||
          request.root !== input.root || request.invocation !== input.invocation ||
          canonicalDigest({ operation: "gate", ...request }) !== row.requestDigest ||
          !Array.isArray(reviews) || reviews.length > 2 ||
          input.key !== (rejected ? `${rejected}.review-recovery` :
            reviews.length ? `${reviews.at(-1).key}.review-recovery` : `${request.checkpoint.key}.review-context-recovery`) ||
          rejected !== undefined && (rejectedSlot?.base !== request.checkpoint.key || !rejectedSlot.correction ||
            reviews.length > 1 || rejectedSlot.role !== activeRole) ||
          reviews.some((review, index) => {
            const slot = executeAnalysisSlot(review.key);
            return Object.keys(review).sort().join(",") !== "key,runId" || slot?.base !== request.checkpoint.key ||
              slot.role !== (index ? "task-synthesis" : "task-reviewer");
          }))
        throw new StoreError("store-corrupt", "Task review recovery input integrity mismatch");
      const validation = { root: input.root, invocation: input.invocation, storeId: input.storeId,
        expectedHead: input.expectedHead };
      if (rejected) executeValidation({ ...validation,
        validation: { anchor: ref, ref: { key: rejected, runId: null }, next: rejected } });
      const gate = prefix.records.find(candidate => candidate.opKey === `worker-gate:${request.key}`) ??
        prefix.records.findLast(candidate => candidate.kind === "marker" &&
          candidate.body.operation === "gate" && candidate.body.request?.key === request.key);
      // Recovery emits the gate-time fold, not the later review cursor's projection.
      const gateProjection = gate && executeProjection(prefix.records.slice(0, gate.seq));
      const gateExecution = gateProjection?.prompt.execution;
      const folded = gateExecution?.foldedContinuation;
      const history = pinnedBaseline(gateExecution?.checkpoint?.key === request.checkpoint.key && folded?.history
        ? folded.attempt.key : request.checkpoint.key);
      const original = readWorkerOriginal(request);
      if (!gate || canonicalDigest(gate.body.workerOriginal) !== canonicalDigest(original))
        throw new StoreError("store-corrupt", "Task review recovery gate/worker integrity mismatch");
      const originals = reviews.map(review => {
        if (executeAnalysisSlot(review.key).correction && executeValidation({ ...validation,
          validation: { anchor: ref, ref: review } }).rejected)
          throw validationFailure(`rejected review cannot be admitted: ${review.key}`);
        const original = readNativeOriginal(input.root, request.checkpoint, review, "pitako.reviewer");
        return { reference: { ...review, path: original.reference.path, digest: canonicalDigest(original.value) },
          agent: original.agent, body: original.value };
      });
      const execution = prefix.P.prompt.execution;
      const continuation = [readContinuation(execution?.continuation), readContinuation(execution?.foldedContinuation)]
        .find(packet => packet?.attempt.key === request.checkpoint.key);
      const frame = history?.key === request.checkpoint.key ? history.facts.taskFrame : continuation?.taskFrame;
      const sourceKeys = continuation?.attempt.restore?.sourceKeys;
      const restoreSources = sourceKeys && (hasIntentReference(frame)
        ? resolveIntentSelection(prefix.records, { ...frame.intents, keys: sourceKeys }, request.checkpoint)
        : sourceKeys.map(key => {
          const source = prefix.records.findLast(row => row.kind === "intent" && row.body.key === key);
          if (!source) throw new StoreError("store-corrupt", "Task review recovery restoration source is absent");
          return source.body;
        }));
      const seal = originals.length === 2 ? observeTaskReviewSeal(request.checkpoint, true, restoreSources) : null;
      const records = store.readRecords(scope).records;
      const advance = records.find(candidate => candidate.kind === "operation" &&
        candidate.seq > row.seq && candidate.body.operation === "advance" &&
        candidate.body.request.key === request.checkpoint.key.replace(/\.t[1-9]\d*\.a[1-9]\d*$/, ".nextAdvance"));
      if (advance) {
        const receipt = records.find(candidate => candidate.kind === "receipt" &&
          candidate.body.key === advance.body.request.key);
        const unit = advance.body.request.intentions?.find(entry => entry.operation === "ledger" &&
          entry.input.record.kind === "unit" &&
          workerAttemptProducer(entry.input.record.body.checkpoint?.resultRef)?.key === request.checkpoint.key)?.input.record.body;
        const admission = advance.body.admission && records.find(candidate =>
          candidate.seq === advance.body.admission.seq && candidate.digest === advance.body.admission.digest &&
          candidate.kind === "root-admission")?.body;
        if (!receipt || receipt.body.requestDigest !== advance.requestDigest ||
            canonicalDigest({ operation: "advance", ...advance.body.request,
              ...(admission ? { admission } : {}) }) !== advance.requestDigest ||
            advance.body.request.transition?.taskId !== request.checkpoint.taskId ||
            canonicalDigest(unit?.result.ref ?? null) !== canonicalDigest({
              key: original.reference.key, runId: original.reference.runId,
              path: original.reference.path, digest: original.reference.sha256,
              ...(original.reference.lineage ? {lineage: original.reference.lineage} : {}),
            }) ||
            originals.some(({ reference }) => !Object.values(unit?.result.taskReview ?? {}).some(review =>
              review.key === reference.key && review.runId === reference.runId &&
              review.path === reference.path && review.digest === reference.digest)) ||
            seal && (unit.checkpoint.digest !== seal.digest || unit.checkpoint.checkpointRef !== seal.checkpointRef))
          throw new StoreError("store-corrupt", "Task review committed advance integrity mismatch");
        const head = { seq: receipt.seq, hash: receipt.digest }, saved = store.read(scope, head);
        return { replay: { committedAdvance: receiptTransport({
          path: path.join(ledgerPath(input.root, input.invocation), "loop-io", "receipts",
            sha256(advance.body.request.key), "000000.json"),
          digest: sha256(canonicalJSON(receipt.body)), head, P: saved.P,
          storeId: saved.identity.storeId,
        }) } };
      }
      const contextRow = prefix.records.findLast(candidate => candidate.kind === "task-review-context" &&
        candidate.body.key === request.checkpoint.key);
      const { ref: deltaRef, context } = taskReviewContextHistory(contextRow);
      const previousReceipt = prefix.records.findLast(candidate => candidate.kind === "receipt" &&
        ["selection", "close", "drain"].includes(candidate.body.result?.operation));
      const receiptReference = readContinuation(execution?.continuation)?.receiptReference ??
        (previousReceipt ? { path: path.join(ledgerPath(input.root, input.invocation), "loop-io", "receipts",
          sha256(previousReceipt.body.key), "000000.json"), digest: sha256(canonicalJSON(previousReceipt.body)) } : null);
      const recoveryKey = `task-review-recovery:${input.key}`;
      const prior = records.find(candidate => candidate.opKey === recoveryKey);
      const originalRefs = entries => entries.map(({ reference, agent }) => ({ reference, agent }));
      if (prior && canonicalDigest(originalRefs(prior.body.originals)) !== canonicalDigest(originalRefs(originals)))
        throw new StoreError("store-corrupt", "Task review recovery original reference integrity mismatch");
      const { snapshot, cancellation, observation } = taskReviewRequestSnapshot(
        prior ? records.slice(0, prior.seq - 1) : records, ref, input.invocation);
      if (prior && Object.hasOwn(prior.body, "cancellation") &&
          canonicalDigest({ snapshot, cancellation, observation }) !==
            canonicalDigest({ snapshot: prior.body.requests, cancellation: prior.body.cancellation, observation: prior.body.observation }))
        throw new StoreError("execute-continuation-integrity", "Task review recovery request reference integrity mismatch");
      let recoveryOriginals = prior?.body.originals;
      if (!recoveryOriginals) {
        // A later cancellation or settlement apply clears the selected task.
        const selected = originals.length && unpackSelectedTask(gateProjection.prompt.selectedTask);
        if (originals.length && selected?.id !== request.checkpoint.taskId)
          throw new StoreError("execute-continuation-integrity", "Task review recovery lacks its gate-time selected task.");
        const carried = selected ? carriedTaskReview(selected) : false;
        recoveryOriginals = originals.map(({ body, reference, agent }) => admitTaskReviewProjection(body, reference, agent, carried));
      }
      const workerValueRef = taskReviewWorkerHistory(ref, prefix.records).ref;
      const gateReceipt = gate.body.result.receipt ?? gate.body.result;
      const saved = commitExecute(input.root, input.invocation, recoveryKey,
        canonicalDigest({ gate: ref, reviews, ...(rejected ? { rejected } : {}) }), "task-review-recovery",
        { gate: ref, originals: recoveryOriginals, seal, workerValueRef,
          baseline: records.find(candidate => candidate.kind === "intent" && candidate.seq > gate.seq &&
            candidate.body.key === request.checkpoint.key.replace(/\.a\d+$/, `.a${request.checkpoint.attempt + 1}`))
            ?.seq ?? null,
          drains: records.filter(candidate => candidate.kind === "receipt" && candidate.seq > gate.seq &&
            new RegExp(`^${request.checkpoint.key.split(".t")[0].replaceAll(".", "\\.")}\\.cancellationDrain\\d+$`).test(candidate.body.key))
            .map(candidate => candidate.seq),
          // Once both reviews settle, no prompt reads the delta again.
          ...(recoveryOriginals.length < 2 ? { deltaRef } : { delta: null }), requestObservation: context.requestObservation,
          requests: snapshot, cancellation, observation, receiptReference },
        (rows, P, identity) => checkTransport("task-review-recovery", () => transportOutput("gate",
          { ...gateReceipt, head: { seq: rows.at(-1).seq, hash: rows.at(-1).digest }, P, storeId: identity.storeId })));
      return { replay: { ...gateReceipt, head: saved.head, P: saved.P, storeId: saved.identity.storeId } };
    }
    function committedReplay(source) {
      if (operation !== "drain" && input.refs.committed !== true)
        throw new StoreError("store-corrupt", "Invalid committed close replay");
      const gate = source.body.request.gate;
      // A folded successor can launch from this receipt without entering the
      // grouped close again. Recheck the corrected producer before adopting it.
      if (gate?.worker?.lineage) readWorkerOriginal(gate);
      const before = store.read(scope);
      const receipt = before.records.find(candidate => candidate.kind === "receipt" && candidate.body.key === source.body.request.key);
      if (!receipt || receipt.body.requestDigest !== source.requestDigest)
        throw new StoreError("store-corrupt", "Missing committed close receipt");
      committedCloseCapture(source.body.request, receipt, before.records);
      const head = { seq: receipt.seq, hash: receipt.digest }, saved = store.read(scope, head);
      return { replay: { path: path.join(ledgerPath(input.root, input.invocation), "loop-io", "receipts",
        sha256(source.body.request.key), "000000.json"), digest: sha256(canonicalJSON(receipt.body)),
        storeId: saved.identity.storeId, head: operation === "drain" ? prefix.head : head,
        P: operation === "drain" ? prefix.P : saved.P } };
    }
    if (Object.keys(input.refs).join(",") === "input,intent,worker") {
      const intent = prefix.records.find(candidate => candidate.kind === "intent" &&
        candidate.seq === input.refs.intent?.seq && candidate.digest === input.refs.intent.digest);
      const request = row?.body.request;
      const checkpoint = intent?.body;
      const predecessorOperation = row?.body.operation;
      if (!request || row.kind !== "operation" || operation !== "close" ||
          !["close", "baseline"].includes(predecessorOperation) ||
          request.root !== input.root || request.invocation !== input.invocation ||
          canonicalDigest({ operation: predecessorOperation, ...request }) !== row.requestDigest ||
          checkpoint?.key !== input.refs.worker?.key ||
          (predecessorOperation === "baseline" ? request.intent?.key !== checkpoint.key :
            !Object.values(request.nextBaseline ?? {}).some(value => value.key === checkpoint.key)))
        throw new StoreError("store-corrupt", "Pending close predecessor integrity mismatch");
      const recoveredWorker = admitWorkerOriginal({ root: input.root, checkpoint, worker: input.refs.worker });
      if (predecessorOperation === "baseline") return { replay: { candidate: checkpoint.baseline,
        intent: input.refs.intent, head: prefix.head, P: prefix.P, storeId: prefix.identity.storeId,
        replayOperation: "baseline", recoveredWorker } };
      const receipt = prefix.records.find(candidate => candidate.kind === "receipt" &&
        candidate.body.key === request.key);
      if (!receipt) throw new StoreError("store-corrupt", "Missing pending close predecessor receipt");
      const head = { seq: receipt.seq, hash: receipt.digest };
      const saved = store.read(scope, head);
      return { replay: { path: path.join(ledgerPath(input.root, input.invocation), "loop-io", "receipts",
        sha256(request.key), "000000.json"), digest: sha256(canonicalJSON(receipt.body)),
        storeId: saved.identity.storeId, head, P: referenceClosePredecessor(saved.P, checkpoint.key), recoveredWorker } };
    }
    if (operation === "close" && input.refs.worker && row?.kind === "operation" &&
        ["selection", "close", "baseline", "gate"].includes(row.body.operation)) {
      const committed = store.readRecords(scope).records.find(candidate => candidate.kind === "operation" &&
        candidate.body.operation === "close" && candidate.body.request.key === input.key);
      if (committed) {
        const request = committed.body.request;
        const intent = prefix.records.find(candidate => candidate.seq === input.refs.intent?.seq &&
          candidate.digest === input.refs.intent.digest && candidate.kind === "intent");
        const admission = prefix.records.find(candidate => candidate.kind === "root-admission")?.body;
        const association = request.gate.checkpoint.association;
        if (!intent || !sameValidation(workerAttemptRef(request.gate.worker), input.refs.worker) ||
            request.root !== input.root || request.invocation !== input.invocation || !admission ||
            canonicalDigest(input.refs.request) !== canonicalDigest({
              associationDigest: canonicalDigest(association), admissionBinding: admission.admissionBinding,
              missionId: association.missionId, missionPath: association.missionPath,
              sourceRefs: association.sourceRefs ?? [], amendments: admission.amendments, specId: request.gate.specId,
            }) ||
            canonicalDigest(request.gate.checkpoint) !== canonicalDigest(intent.body) ||
            canonicalDigest({ operation, ...request }) !== committed.requestDigest)
          throw new Error("loop-io committed close replay integrity mismatch");
        readContinuation(request.continuation);
        return input.refs.committed ? committedReplay(committed) : request;
      }
      if (input.refs.committed) throw new StoreError("store-corrupt", "Missing committed close input");
    }
    if (operation === "close" && row?.kind === "operation") {
      const source = row.body.operation === "close" && row.body.request.key === input.key ? row
        : input.refs.committed && row.body.operation === "gate" &&
          row.body.request.checkpoint?.key + ".close" === input.key
          ? store.readRecords(scope).records.find(candidate => candidate.seq > row.seq &&
            candidate.kind === "operation" && candidate.body.operation === "close" &&
            candidate.body.request.key === input.key) : null;
      if (source && (source.body.request.root !== input.root || source.body.request.invocation !== input.invocation ||
          canonicalDigest({ operation, ...source.body.request }) !== source.requestDigest))
        throw new Error("loop-io stored close digest mismatch");
      if (source) {
        readContinuation(source.body.request.continuation);
        return input.refs.committed ? committedReplay(source) : source.body.request;
      }
    }
    if (input.refs.committed && operation === "close")
      throw new StoreError("store-corrupt", "Missing committed close input");
    const replayGate = (snapshot, request, withReviewContext = false) => {
      const gate = snapshot.records.find(candidate => candidate.opKey === `worker-gate:${request.key}`);
      const original = readWorkerOriginal(request);
      if (!gate || gate.kind !== "marker" ||
          gate.requestDigest !== canonicalDigest({ operation: "gate", ...request }) ||
          canonicalDigest(gate.body.workerOriginal) !== canonicalDigest(original))
        throw new StoreError("store-corrupt", "Committed gate original integrity mismatch");
      const context = withReviewContext && snapshot.records.find(candidate => candidate.seq > gate.seq &&
        candidate.kind === "task-review-context" && candidate.body.key === request.checkpoint.key);
      const receipt = storedGateProjection(store, scope, snapshot, request);
      return { replay: context
        ? gateWithReviewContext(receipt, context, store.read(scope, { seq: context.seq, hash: context.digest }).P)
        : receipt };
    };
    if (["close", "gate"].includes(operation) && input.refs.worker) {
      const { intent: intentRef, worker, gateFloorMs, request } = input.refs;
      const intentRow = prefix.records.find(row => row.seq === intentRef?.seq && row.digest === intentRef.digest);
      const checkpoint = intentRow?.kind === "intent" ? intentRow.body : null;
      const selected = unpackSelectedTask(prefix.P.prompt.selectedTask);
      const selectionRow = prefix.records.findLast(candidate => candidate.seq <= intentRow?.seq &&
        candidate.kind === "operation" && candidate.body.operation === "selection" &&
        candidate.body.request.baseline?.taskId === checkpoint?.taskId &&
        candidate.body.request.baseline?.loop === checkpoint?.loop);
      const selection = selectionRow?.body.request;
      const admission = prefix.records.find(row => row.kind === "root-admission")?.body;
      const recovery = operation === "close" && [`${worker.key}.recover`, `${worker.key}.report-recover`].includes(input.key);
      const requireO1 = input.key === `${worker.key}.report-recover`;
      const gate = operation === "gate";
      const timeout = input.refs.timeoutOriginal;
      let gateKey = `${worker.key}.gate`;
      if (timeout) {
        if (!gate || Object.keys(timeout).sort().join(",") !== "digest,key,path,runId" ||
            !/^[a-f0-9]{64}$/.test(timeout.digest))
          throw new StoreError("store-corrupt", "Invalid gate timeout original reference");
        let original;
        try {
          const { native } = boundNativeProducer(admission.association, message => new Error(message));
          const { result, journal } = native(timeout.key, "pitako.loop-io", timeout.runId);
          if (journal !== timeout.path) throw new Error("Native settlement path mismatch.");
          original = result;
        }
        catch (error) { throw new StoreError("store-corrupt", `Gate timeout original unavailable: ${error.message}`); }
        const generation = Number(timeout.key.match(/\.g([23])\.gate(?:\.r\d+)?$/)?.[1] ?? 1);
        const originalKey = `${worker.key}${generation > 1 ? `.g${generation}` : ""}.gate`;
        if (canonicalDigest(original) !== timeout.digest ||
            ![originalKey, `${originalKey}.r1`, `${originalKey}.r2`].includes(timeout.key) ||
            generation >= 3 || original.key !== timeout.key || original.runId !== timeout.runId ||
            ![original, ...(original.results ?? [])].some(entry =>
              entry.timedOut === true || entry.terminalOutcome?.reason === "timeout"))
          throw new StoreError("store-corrupt", "Gate timeout original integrity mismatch");
        gateKey = `${worker.key}.g${generation + 1}.gate`;
      }
      const precedingIntent = prefix.records.findLast(candidate => candidate.kind === "intent");
      const predecessor = row?.kind === "operation" && row.body.request;
      if (Object.keys(intentRef ?? {}).sort().join(",") !== "digest,seq" ||
          Object.keys(worker).sort().join(",") !== "key,runId" ||
          Object.keys(request ?? {}).sort().join(",") !== "admissionBinding,amendments,associationDigest,missionId,missionPath,sourceRefs,specId" ||
          !admission || canonicalDigest(admission.association) !== request.associationDigest ||
          admission.admissionBinding !== request.admissionBinding ||
          admission.association.missionId !== request.missionId || admission.association.missionPath !== request.missionPath ||
          canonicalDigest(admission.association.sourceRefs ?? []) !== canonicalDigest(request.sourceRefs) ||
          canonicalDigest(admission.amendments) !== canonicalDigest(request.amendments) ||
          canonicalDigest(checkpoint?.association) !== request.associationDigest ||
          !selection?.baseline || selection.root !== input.root || selection.invocation !== input.invocation ||
          selection.apply.specId !== request.specId ||
          canonicalDigest({ operation: "selection", ...selection }) !== selectionRow.requestDigest ||
          (recovery || gate ? precedingIntent?.digest !== intentRow.digest ||
            !predecessor || predecessor.root !== input.root || predecessor.invocation !== input.invocation ||
            !["selection", "close", "baseline", ...(gate && input.refs.timeoutOriginal ? ["gate"] : [])].includes(row.body.operation) ||
            canonicalDigest({ operation: row.body.operation, ...predecessor }) !== row.requestDigest ||
            (row.body.operation === "selection" ? predecessor.baseline?.key !== checkpoint.key :
              row.body.operation === "baseline" ? predecessor.intent?.key !== checkpoint.key :
                row.body.operation === "gate" ? canonicalDigest(predecessor.checkpoint) !== canonicalDigest(checkpoint) ||
                  !sameValidation(workerAttemptRef(predecessor.worker), worker) :
                !Object.values(predecessor.nextBaseline ?? {}).some(intent => intent.key === checkpoint.key))
            : row?.digest !== selectionRow.digest ||
              selection.baseline.key !== checkpoint?.key || checkpoint.attempt !== 1) ||
          checkpoint.taskId !== selected?.id || checkpoint.key !== worker.key ||
          typeof worker.runId !== "string" || !worker.runId ||
          !(gate ? input.key === gateKey : recovery || input.key === `${worker.key}.close`) ||
          !Number.isSafeInteger(gateFloorMs) || gateFloorMs < 0 || gateFloorMs > 86400000)
        throw new Error("loop-io worker close lacks its committed selection and intent");
      if (gate && (checkpoint.attempt === 1 || Object.hasOwn(input.refs, "history")))
        pinnedBaseline(row.body.operation === "close" ? predecessor.gate.checkpoint.key : checkpoint.key,
          checkpoint.attempt === 1);
      if (recovery) {
        const restoration = committedRestoration(checkpoint, worker);
        if (restoration) return restoration;
        const reportSource = requireO1 || input.refs.readWorkerReport === true
          ? {reportSource: {anchor: input.refs.input, intent: intentRef,
            head: input.expectedHead, storeId: input.storeId, requireO1, statusRunId: input.refs.correctionRun}}
          : {};
        if (row.body.operation === "baseline") {
          const continuation = readContinuation(predecessor.continuation);
          if (continuation?.attempt.key !== checkpoint.key || !continuation.view || !continuation.requests)
            throw new Error("loop-io baseline recovery lacks its task continuation");
          const requests = resolveRequestSnapshot(continuation.requests, prefix.records.slice(0, row.seq - 1), input.invocation);
          return { root: input.root, invocation: input.invocation, key: input.key,
            recovery: { checkpoint, worker, predecessor: { steps: [
              { operation: "apply", result: { view: continuation.view } },
              { operation: "requests", result: requests },
            ] }, ...reportSource } };
        }
        const predecessorReceipt = prefix.records.find(candidate => candidate.kind === "receipt" &&
          candidate.body.key === predecessor.key);
        if (!predecessorReceipt) throw new Error("loop-io worker recovery lacks its predecessor receipt");
        return { root: input.root, invocation: input.invocation, key: input.key,
          recovery: { checkpoint, worker, predecessor: predecessorReceipt.body.result, ...reportSource } };
      }
      const { value, usage, reference } = readWorkerOriginal({ root: input.root, worker, checkpoint });
      const consumingWorker = reference.lineage ? { ...worker, key: reference.key, runId: reference.runId,
        lineage: reference.lineage } : worker;
      if (operation === "gate") {
        if (input.key !== gateKey || value.status !== "complete")
          throw new Error("loop-io worker gate requires a completed attempt");
        if (input.refs.committed) {
          const snapshot = store.read(scope);
          const committed = snapshot.records.find(candidate => candidate.seq > row.seq &&
            candidate.kind === "operation" && candidate.body.operation === "gate" &&
            candidate.body.request.key === gateKey);
          const request = committed?.body.request;
          if (!request || canonicalDigest(request.checkpoint) !== canonicalDigest(checkpoint) ||
              canonicalDigest(request.worker) !== canonicalDigest(consumingWorker) ||
              canonicalDigest({ operation: "gate", ...request }) !== committed.requestDigest)
            throw new Error("Committed gate input integrity mismatch");
          return replayGate(snapshot, request, true);
        }
        const progress = readContinuation(prefix.P.prompt.execution?.continuation)?.metricSeries ??
          prefix.records.findLast(candidate => candidate.body.operation === "gate" &&
            candidate.body.request?.task.id === selected.id &&
            candidate.body.request.checkpoint?.loop === checkpoint.loop &&
            candidate.body.result?.receipt)?.body.result.receipt.progress ??
          selected.progress ?? { nonImproving: 0, last5: [] };
        return { root: input.root, specId: selection.apply.specId, invocation: input.invocation,
          loop: checkpoint.loop, attempt: checkpoint.attempt, key: input.key,
          requestObservation: prefix.P.control.requestObservation ?? 0,
          task: { id: selected.id,
            gates: selected.gates.map(gate => ({ ...gate, timeoutMs: Math.max(gate.timeoutMs ?? 1800000, gateFloorMs) })),
            metric: selected.metric ?? null, progress },
          workerStatus: value.status, writerSettled: true, checkpoint, worker: consumingWorker };
      }
      const receiptRow = prefix.records.find(row => row.kind === "receipt" && row.body.key === selection.key);
      if (!receiptRow) throw new Error("loop-io worker close lacks its selection receipt");
      if (!["blocked", "continue"].includes(value.status))
        throw new Error("loop-io worker close requires an incomplete first attempt");
      const selectionPath = path.join(ledgerPath(input.root, input.invocation), "loop-io", "receipts",
        sha256(selection.key), "000000.json");
      const next = { ...checkpoint, key: checkpoint.key.replace(/\.a1$/, ".a2"), attempt: 2,
        progress: { ...checkpoint.progress, admitted: { ...checkpoint.progress.admitted,
          [selected.id]: [...new Set([...(checkpoint.progress.admitted[selected.id] ?? []), "continue"])] } } };
      const sealed = { ...next, progress: { ...next.progress, previous: null } };
      const seal = { v: 1, intent: checkpoint };
      return { root: input.root, invocation: input.invocation, key: input.key,
        requestObservation: prefix.P.control.requestObservation ?? 0,
        receipts: [{ path: selectionPath, digest: sha256(canonicalJSON(receiptRow.body)) }],
        requests: { cursor: 0 }, intentions: [],
        taskFrame: { taskId: selected.id, identities: [], evidence: [], operations: [], restorationKeys: [] },
        gate: { root: input.root, specId: selection.apply.specId, invocation: input.invocation,
          loop: checkpoint.loop, attempt: 1, key: `${worker.key}.gate`,
          task: { id: selected.id,
            gates: selected.gates.map(gate => ({ ...gate, timeoutMs: Math.max(gate.timeoutMs ?? 1800000, gateFloorMs) })),
            metric: selected.metric ?? null, progress: selected.progress ?? { nonImproving: 0, last5: [] } },
          workerStatus: value.status, writerSettled: true, checkpoint, worker: consumingWorker },
        seal: { unit: seal, pause: seal }, nextBaseline: { sealed, observed: next },
        continuation: { version: EXECUTE_STATE_VERSION, attempt: { taskId: checkpoint.taskId, index: checkpoint.cursor, number: 1,
          key: checkpoint.key, checkpoint, intent: intentRef,
          baseline: checkpoint.baseline, launch: worker, bindingKey: worker.key,
          boardPostIds: receiptRow.body.result.steps.find(step => step.operation === "apply").result.view.posts.map(post => post.id) },
          taskState: { admitted: checkpoint.progress.admitted[selected.id] ?? [], completed: null, last: null },
          taskFrame: { taskId: selected.id, identities: [], evidence: [], operations: [], restorationKeys: [] },
          results: [], recoveries: [],
          usage: [...(selection.usage ?? []), { id: `${reference.runId}:0`,
            tokens: usage && ["input", "output", "cacheRead", "cacheWrite"].every(field =>
              Number.isFinite(usage[field]) && usage[field] >= 0)
              ? ["input", "output", "cacheRead", "cacheWrite"].reduce((total, field) => total + usage[field], 0) : null }],
          metricSeries: selected.progress ?? { nonImproving: 0, last5: [] },
          lastConfirmed: prefix.P.control.lastConfirmed ?? null } };
    }
    // A lost advance-head save leaves the preceding close ref in the cursor.
    // Resolve only the exact committed successor key, never a projection at the tip.
    if (operation === "advance" && row?.kind === "operation" && row.body.operation === "close" &&
        row.body.request.root === input.root && row.body.request.invocation === input.invocation) {
      const predecessor = /^(.*\.l([1-9]\d*))\.t[1-9]\d*\.a[1-9]\d*\.close$/.exec(row.body.request.key);
      if (!predecessor || input.key !== `${predecessor[1]}.nextAdvance`)
        throw new Error("loop-io stored transition predecessor mismatch");
      const committed = store.read(scope);
      const successor = committed.records.find(candidate => candidate.seq > input.expectedHead.seq &&
        candidate.kind === "operation" && candidate.opKey === `operation:${input.key}`);
      if (successor?.body.operation !== "advance" ||
          successor.body.request.prepare?.loop !== Number(predecessor[2]) + 1)
        throw new Error("loop-io stored transition has no committed advance");
      row = successor;
      prefix = committed;
    }
    // A launched cursor keeps the input reference, not a second operation key.
    if (row?.kind !== "operation" || row.body.operation !== operation ||
        row.body.request.root !== input.root || row.body.request.invocation !== input.invocation ||
        (input.key !== undefined && row.body.request.key !== stepKey(input.key).replace(/\.r\d+$/, "")))
      throw new Error("loop-io stored operation input integrity mismatch");
    const request = { ...row.body.request };
    if (row.body.admission) {
      const ref = row.body.admission;
      const admission = prefix.records.find(row => row.seq === ref.seq && row.digest === ref.digest);
      if (admission?.kind !== "root-admission") throw new Error("loop-io stored admission mismatch");
      request.admission = admission.body;
    }
    if (canonicalDigest({ operation, ...request }) !== row.requestDigest)
      throw new Error("loop-io stored operation digest mismatch");
    if (operation === "baseline") {
      readContinuation(request.continuation);
      const intent = prefix.records.findLast(candidate => candidate.kind === "intent" &&
        candidate.body.key === request.intent.key);
      if (!intent || canonicalDigest(intent.body) !==
          canonicalDigest({ ...request.intent, baseline: intent.body.baseline }))
        throw new StoreError("store-corrupt", "Committed baseline intent integrity mismatch");
      return { replay: { candidate: intent.body.baseline,
        intent: { seq: intent.seq, digest: intent.digest }, head: prefix.head,
        P: prefix.P, storeId: prefix.identity.storeId, replayOperation: "baseline" } };
    }
    if (operation === "gate") {
      return input.refs.committed ? replayGate(store.read(scope), request, true) : replayGate(prefix, request);
    }
    if (operation === "advance" && (request.transition || /\.g[23]\.demand-observation$/.test(input.refs.analyses?.[0]?.key))) {
      const committed = store.read(scope);
      const receipt = committed.records.find(candidate => candidate.kind === "receipt" &&
        candidate.body.key === request.key);
      const pending = input.refs.cancellationDrain;
      const source = cancellationReplaySource(row, committed.records);
      const drained = source?.rows.find(candidate => candidate.seq > receipt.seq &&
        candidate.kind === "receipt" && isCancellationDrain(source, candidate.body.key) && (!pending || candidate.body.key === pending) &&
        candidate.body.result.steps.some(step => step.operation === "apply"));
      const binding = source && (pending !== undefined || drained)
        ? cancellationReplayBinding(input.root, input.invocation, source, committed.identity.storeId,
          drained?.seq ?? Infinity, { committedKey: drained?.body.key, pendingKey: pending })
        : null;
      if (pending !== undefined && pending !== binding?.key)
        throw new Error("Cancellation drain differs from its committed advance");
      if (receipt) {
        const head = { seq: (drained ?? receipt).seq, hash: (drained ?? receipt).digest };
        const saved = store.read(scope, head);
        const retryDirector = input.refs.retryDirector &&
          retryDirectorContext(input, saved, store, scope, request, receipt, cursorPrefix);
        const demand = input.refs.analyses && replayAnalysisOriginals(input, saved, request.prepare.loop, "demand");
        const renewal = demand?.demandRenewal;
        if (renewal && (cursorPrefix.head.seq < head.seq ||
            canonicalDigest(cursorPrefix.P.control.operation) !== canonicalDigest(saved.P.control.operation)))
          throw new Error("Renewed demand replay differs from its committed advance.");
        const P = retryDirector || renewal ? cursorPrefix.P : saved.P;
        return { replay: {
          ...demand,
          ...(retryDirector ? { retryDirector } : {}),
          ...(drained ? cancellationReplay(input.root, input.invocation, source, drained, binding, P, saved.identity.storeId) : {
            ...loopReceiptReference(input.root, input.invocation, receipt),
            head: retryDirector || renewal ? cursorPrefix.head : head, storeId: saved.identity.storeId,
            P: advanceReplayProjection(P, request.transition, null, null),
          }),
        } };
      }
    }
    if (input.refs.analyses) throw new Error("Early analysis lacks its committed advance.");
    if (input.refs.retryDirector) {
      const receipt = prefix.records.find(row => row.kind === "receipt" && row.body.key === request.key);
      if (!receipt) throw new Error("Director selection integrity failure: retry director lacks its exact advance.");
      const saved = store.read(scope, { seq: receipt.seq, hash: receipt.digest });
      const retryDirector = retryDirectorContext(input, saved, store, scope, request, receipt, cursorPrefix);
      return { replay: {
        path: path.join(ledgerPath(input.root, input.invocation), "loop-io", "receipts", sha256(request.key), "000000.json"),
        digest: sha256(canonicalJSON(receipt.body)), head: cursorPrefix.head, storeId: cursorPrefix.identity.storeId, P: cursorPrefix.P,
        retryDirector,
      } };
    }
    input = request;
  }
  return input;
}

function workerAttemptRef(ref) {
  const {key, runId} = workerAttemptProducer(ref);
  return {key, runId};
}

// HUMAN #3209: recover the terminal native original, without running gates or seals.
export function recoverStoredWorker(input) {
  const { root, invocation, key, recovery } = input;
  const { reportSource, ...legacy } = recovery;
  const requestDigest = canonicalDigest({ ...input, recovery: legacy });
  const { store, scope } = executeStore(root, invocation);
  const {records} = store.readRecords(scope);
  const committed = records.find(row => row.opKey === `worker-original:${key}`);
  if (committed && committed.requestDigest !== requestDigest)
    throw new Error("loop-io worker recovery replay differs");
  // A lost cursor save must replay the committed original, not depend on native
  // artifacts still being available after the recovery read settled.
  let original = committed?.body.workerOriginal, reportRecovery;
  if (!original) {
    const arm = records.find(row => row.opKey === `worker-correction:${recovery.worker.key}`);
    let failure;
    if (!arm && !reportSource?.requireO1) {
      try { original = admitWorkerOriginal({root, ...recovery}, records); }
      catch (error) {
        if (error.code === "execute-continuation-integrity") throw error;
        failure = error;
      }
    }
    if (!original) {
      if (!reportSource) throw failure ?? new Error("Worker correction replay lacks its head-bound intent.");
      try {
        reportRecovery = executeWorkerValidation({
          root, invocation, key: `${recovery.worker.key}.report-read`, storeId: reportSource.storeId,
          expectedHead: reportSource.head, validation: {stage: "read", anchor: reportSource.anchor,
            intent: reportSource.intent, ref: recovery.worker, requireO1: reportSource.requireO1,
            statusRunId: reportSource.statusRunId},
        });
      } catch (error) {
        if (error.code === "execute-continuation-integrity" || arm ||
            records.some(row => row.opKey.startsWith(`worker-correction:${recovery.worker.key}:`))) throw error;
        throw failure ?? error;
      }
    }
  }
  if (original) commitExecute(root, invocation, `worker-original:${key}`, requestDigest, "marker",
    { result: {}, workerOriginal: original, workerCheckpoint: recovery.checkpoint });
  const predecessor = recovery.predecessor;
  const view = predecessor.steps.find(step => step.operation === "gate")?.result.receipt.view ??
    predecessor.steps.find(step => step.operation === "apply")?.result.view;
  const requests = predecessor.steps.find(step => step.operation === "nextRequests")?.result ??
    predecessor.steps.find(step => step.operation === "requests")?.result;
  if (!view || !requests) throw new Error("Worker recovery lacks its committed predecessor receipt");
  const result = { invocation, operation: "close", view,
    steps: [{ key: `${key}.nextRequests`, operation: "nextRequests", result: requests }] };
  const directory = path.join(ledgerPath(root, invocation), "loop-io", "receipts", sha256(key));
  const reference = publishResult(directory,
    { key, requestDigest, resultDigest: canonicalDigest(result), result },
    reportRecovery ? (rows, P, {storeId}) => {
      const row = rows.at(-1);
      const wire = {path: path.join(directory, "000000.json"),
        digest: canonicalDigest(row.body), storeId, head: {seq: row.seq, hash: row.digest}, P, reportRecovery};
      assertContinuationFits("worker", receiptTransport(wire, true, ref => stagedReceipt(ref, rows), rows));
    } : undefined);
  if (!reportRecovery) return reference;
  // The receipt owns the task/request projection; observations keep their own heads.
  const tip = store.readRecords(scope);
  const replay = {...reference, head: tip.head, reportRecovery};
  assertContinuationFits("worker", receiptTransport(replay));
  return replay;
}

// The receipt COMMIT owns the continuation; evidence stays in already committed rows.
export function closeContinuation(input, steps, stagedRows) {
  const continuation = readContinuation(input.continuation);
  const baseline = steps.find(step => step.operation === "nextBaseline")?.result;
  if (continuation == null) return null;
  const rows = stagedRows ?? (() => {
    const { store, scope } = executeStore(input.root, input.invocation);
    return store.readRecords(scope).records;
  })();
  const operation = rows.find(row => row.kind === "operation" && row.body.request.key === input.key);
  const reference = name => {
    const step = steps.find(step => step.operation === name);
    const row = rows.find(row => row.body.key === step?.key && row.kind !== "receipt");
    if (!row) throw new StoreError("store-corrupt", `Missing close continuation ${name}`);
    return { seq: row.seq, digest: row.digest };
  };
  if (!operation) throw new StoreError("store-corrupt", "Missing close continuation input");
  const intent = baseline?.captured ? baseline.intent : continuation.attempt.intent;
  if (!intent) throw new StoreError("store-corrupt", "Missing close continuation intent");
  const ledgerRefs = (input.intentions ?? []).filter(intention =>
    intention.operation === "ledger" && intention.input.record.kind === "unit").map(intention => {
    const { body } = resolveUnitIntents(intention.input.record, rows.slice(0, operation.seq - 1));
    const row = rows.find(row => row.kind === "ledger" && row.body.entries.some(entry =>
      entry.kind === "unit" && canonicalDigest(entry.body) === canonicalDigest(body)));
    if (!row) throw new StoreError("store-corrupt", "Missing close continuation ledger admission");
    return { seq: row.seq, digest: row.digest };
  });
  return { version: EXECUTE_STATE_VERSION, attempt: intent, next: baseline?.captured === true,
    input: { seq: operation.seq, digest: operation.digest },
    gate: reference("gate"), seal: reference("seal"), ledgerRefs };
}

export function groupedBaselineBudget(operation, input, name, intent, details, steps, stagedRows) {
  const rows = stagedRows ?? (() => {
    const { store, scope } = executeStore(input.root, input.invocation);
    const { records } = store.readRecords(scope);
    // An exact existing intent was already admitted; the eventual receipt is
    // still subject to its own append-time check.
    if (records.some(row => row.opKey === `intent:${intent.key}`)) return null;
    return [...records, proposedExecuteRow(records, `intent:${intent.key}`, "intent", intent)];
  })();
  if (!rows) return;
  assertAttemptBudget(intent.attempt);
  const row = rows.at(-1);
  const key = input.key;
  const result = { invocation: input.invocation, operation, steps: [...steps, {
    key: `${key}.${name}`, operation: name,
    result: { captured: true, candidate: intent.baseline, intent: { seq: row.seq, digest: row.digest }, ...details },
  }] };
  const gate = operation === "close" ? steps.find(step => step.operation === "gate").result : undefined;
  if (gate) result.contextPeak = gate.contextPeak;
  const continuation = operation === "close" ? closeContinuation(input, result.steps, rows) : undefined;
  const view = gate ? gate.receipt.view :
    steps.find(step => step.operation === "apply")?.result.view;
  let launch;
  try {
    launch = projectionWithRow(rows, `loop-io:loop-io/receipts/${sha256(key)}/000000.json`, "receipt",
      { key, result, continuation }, 2);
    validateWorkerLaunch(intent, launch, view);
  } catch (error) {
    if (operation === "selection" && error.code === "execute-continuation-budget:baseline")
      throwContinuationBudget(operation, `The selected worker launch does not fit: ${error.message}`);
    throw error;
  }
  if (gate) {
    // The pending-close cut carries this predecessor's actual steps, not the
    // successor gate's envelope. Size the same compact wire before capture.
    const digest = "0".repeat(64);
    const replay = { path: path.join(ledgerPath(input.root, input.invocation), "loop-io", "receipts", sha256(key), "000000.json"),
      digest, storeId: "0".repeat(36), head: { seq: row.seq + 2, hash: digest },
      P: referenceClosePredecessor(launch, intent.key) };
    const transport = ref => ref === replay ? result : stagedReceipt(ref, rows);
    checkTransport("baseline", () => assertContinuationFits("baseline",
      receiptTransport(replay, true, transport, rows), W_MAX + Buffer.byteLength(',"recoveredWorker":')));
  }
}

function groupedPreviewLimit({ preview, prompt }) {
  // Bound the receipt preview independently of the staged view and requests.
  // Allow either the soft target or the fixed fields plus both page budgets.
  const max = Number.MAX_SAFE_INTEGER;
  const page = value => ({ ...value, total: max, omitted: max, items: [], ref: { ...value.ref, seq: max } });
  const empty = { ...preview,
    view: { ...page(preview.view), topicId: max },
    pendingDemand: { ...preview.pendingDemand, requests: { ...page(preview.pendingDemand.requests), next: max } } };
  const softLimit = Math.max(EXECUTE_PREVIEW_TARGET_MIN - continuationBytes(prompt), EXECUTE_PREVIEW_TARGET_EXTRA);
  const pageLimit = continuationBytes(empty) + BOARD_PREVIEW_ITEMS_MAX + REQUEST_PREVIEW_ITEMS_MAX - 4;
  return Math.min(EXECUTE_PREVIEW_MAX, Math.max(softLimit, pageLimit));
}

// Selection/advance can enlarge both the wire payload and the fold after their
// operation row. Size the prospective backlog and ledger before either writes.
function advanceDemandReserve(P) {
  // Demand reads the preceding loop's sources and can replay its body inline.
  return P.prompt.demand?.sources?.some(item => item.loop + 1 === P.control.operation?.loop && item.sources.length)
    ? ADVANCE_DEMAND_REPLAY_RESERVE : 0;
}

async function checkGroupedBudget(operation, input, key, directory, selectionRequest) {
  const { root, invocation } = input;
  const { store, scope } = executeStore(root, invocation);
  const rows = existsSync(store.file) ? [...store.readRecords(scope).records] : [];
  const resumed = rows.some(row => row.opKey === `operation:${key}`);
  const intent = selectionRequest ? input.baseline : undefined;
  if (resumed && (!intent || rows.some(row => row.opKey === `intent:${intent.key}`) ||
      readMarker(stepMarkerPath(directory, `${key}.baseline`), false))) return;
  const hash = "0".repeat(64);
  const stage = (opKey, kind, body) => {
    if (resumed && rows.some(row => row.opKey === opKey)) return;
    const row = rows.length ? proposedExecuteRow(rows, opKey, kind, body) : { scope, seq: 1, digest: hash, opKey, kind, body };
    rows.push(row);
  };
  const markerFor = key => readMarker(stepMarkerPath(directory, key), false);
  const stageMarker = (key, operation, fields = {}) =>
    stage(`loop-io:loop-io/steps/${sha256(key)}/000000.json`, "marker", { key, operation, ...fields });
  const stageReceipt = (key, result) =>
    stage(`loop-io:loop-io/receipts/${sha256(key)}/000000.json`, "receipt", { key, result });
  const project = () => budgetProjection(operation, () => executeProjection(rows));
  const boundedPreview = (P, limit = EXECUTE_PREVIEW_MAX) => ({ ...P, preview: "x".repeat(limit - 2) });
  if (!rows.length) stage("admission", "admission", { invocation });
  const existingAdmission = rows.find(row => row.opKey === "root-admission");
  if (input.admission && !existingAdmission) stage("root-admission", "root-admission", input.admission);
  const { admission, ...request } = input;
  stage(`operation:${key}`, "operation", { operation, request: { ...request, key } });
  if (!resumed) assertContinuationFits(operation, project());

  let ledger = rows.filter(row => row.kind === "ledger").flatMap(row => row.body.entries);
  const { current, planApply, applied } = backlogApplyPreview(root, invocation, operation);
  const drainSteps = [];
  for (const intention of input.intentions) {
    const { key, operation: name, input: request } = intention;
    const marker = markerFor(key);
    let result;
    if (marker) {
      result = { ...marker.result };
      if (name === "apply") applied.set(key, result.digest);
    } else if (name === "ledger") {
      const record = request.record;
      const start = request.expected?.count ?? ledger.length;
      if (start === ledger.length) {
        const entries = start === 0 ? [{ kind: "spec", loop: 0, body: request.spec, seq: 0, prev: null }] : [];
        entries.push({ ...record, seq: start + entries.length, prev: hash });
        ledger = [...ledger, ...entries];
        stage(`ledger:${start}`, "ledger", { entries });
        project();
      }
      result = { count: Number.MAX_SAFE_INTEGER, head: hash,
        ...(record.kind === "loop" ? { summaries: null } : {}) };
      stageMarker(key, name, { result });
    } else {
      const { backlog, replay, ...planned } = planApply(request);
      result = planned;
      stageMarker(key, name, {
        result, context: { tasks: backlog.tasks, digest: result.digest, current: null },
      });
      project();
    }
    compactBacklogStep(undefined, name, result);
    drainSteps.push({ key, operation: name, result });
  }

  const locator = key => ({
    path: path.join(directory, "receipts", sha256(key), "000000.json"), digest: hash, storeId: "0".repeat(36),
    head: { seq: Number.MAX_SAFE_INTEGER, hash },
  });
  const drain = { ...locator(`${key}.drain`), projection: { invocation, steps: drainSteps } };
  const archiveBytes = drainSteps.filter(step => step.result.summaries === null).length * LOOP_SUMMARIES_BYTES_MAX;
  if (!resumed) assertContinuationFits(operation, { ...drain, P: boundedPreview(project()) }, archiveBytes);
  stageReceipt(`${key}.drain`, drain.projection);
  stageMarker(`${key}.drain`, "drain");

  const name = selectionRequest ? "apply" : "prepare";
  const backlogStep = `${key}.${name}`;
  const backlogRequest = selectionRequest ?? input.prepare;
  const state = current(backlogRequest.specId);
  const appliedSelection = resumed ? markerFor(backlogStep) : null;
  let selectionApplied = !!appliedSelection;
  let result, tasks, view;
  if (selectionRequest) {
    if (appliedSelection) {
      result = { ...appliedSelection.result };
      view = result.view;
    } else {
      const { backlog, ...planned } = planApply(selectionRequest);
      selectionApplied = resumed && planned.replay;
      result = { ...planned, acceptance: backlog.acceptance, acceptanceHistory: backlog.acceptanceHistory };
      tasks = backlog.tasks;
      // The same task-filtered view is published by apply; a Board writer
      // cannot grow this launch between preflight and publication.
      if (intent && result.selected?.id === intent.taskId)
        view = await selectedBoardView(selectionRequest, result.selected.id);
    }
  } else {
    const { backlog, path, digest } = state;
    tasks = backlog?.tasks ?? [];
    result = { path, digest: digest ?? null,
      cancelledScope: backlog ? cancelledScope(backlog, operation) : [],
      lastConfirmedUnit: tasks.find(task => task.status === "done" && task.id === backlogRequest.previousConfirmedUnit)?.id ?? null };
  }
  stageMarker(backlogStep, name, {
    result: { ...result, view: view ?? { posts: [], topicId: 1, authority: BOARD_VIEW_AUTHORITY } },
    context: { tasks, digest: result.digest, current: result.selected ?? null },
  });
  compactBacklogStep(operation, name, result);
  const cursor = input.requests?.cursor;
  const observed = resumed ? markerFor(`${key}.requests`) : null;
  const page = observed?.result ?? readRequestPage({ invocation, cursor });
  const observation = `requests:${cursor}:${canonicalDigest(page)}`;
  if (!intent) stage("budget-request-observation", "observation", { operation: "requests", result: page });
  else if (!observed && !rows.some(row => row.opKey === observation))
    stage(observation, "observation", { operation: "requests", result: page });
  stageMarker(`${key}.requests`, "requests", { result: intent ? page : { ...page, requests: [], next: 0 } });
  const steps = [
    { key: `${key}.drain`, operation: "drain", result: drain },
    { key: backlogStep, operation: name, result: { ...result, view: null, viewBytes: GROUPED_BOARD_VIEW_MAX, viewDigest: hash } },
    { key: `${key}.requests`, operation: "requests", result: null },
  ];
  if (operation === "advance") shareAdvanceCancelledScope(steps);
  const fit = P => {
    const projectedSteps = structuredClone(steps);
    if (operation === "selection") shareSelectionTask(projectedSteps, P);
    assertContinuationFits(operation, {
      ...locator(key), P: boundedPreview(P, groupedPreviewLimit(P)),
      projection: { invocation, operation, steps: projectedSteps },
    }, GROUPED_BOARD_VIEW_MAX + REQUEST_PAGE_MAX + archiveBytes + (operation === "advance" ? advanceDemandReserve(P) : 0));
  };
  if (!resumed) fit(project());
  if (intent) {
    const candidate = intent.baseline;
    const captured = selectionCanCapture(intent, result, page);
    const baseline = { captured, candidate, intent: { seq: Number.MAX_SAFE_INTEGER, digest: hash }, reason: "requests-pending" };
    if (captured) {
      stage(`intent:${intent.key}`, "intent", intent);
      try {
        groupedBaselineBudget(operation, { ...input, key }, "baseline", intent, {}, [
          steps[0], { ...steps[1], result: { ...result, view } }, { ...steps[2], result: page },
        ], rows);
      } catch (error) {
        // Replay can see newer requests, or a newer view if the backlog
        // was written but the apply marker was not committed.
        if (!selectionApplied || error.code !== "execute-continuation-budget:selection") throw error;
        return { view, page, deferCapture: true };
      }
      stageMarker(`${key}.baseline`, "baseline");
    }
    steps.push({ key: `${key}.baseline`, operation: "baseline", result: baseline });
  }
  if (!resumed) {
    stageReceipt(key, { operation, steps });
    fit(project());
  }
  if (operation === "advance") return { preparedDigest: state.digest };
  return { view, page };
}

function selectionCanCapture(intent, applied, page) {
  return applied.selected?.id === intent.taskId && page.next === null &&
    !page.requests.some(request => request.taskId === intent.taskId);
}

export async function grouped(operation, input, hooks = {}) {
  if (!["advance", "selection", "close"].includes(operation)) throw new Error("Expected advance, selection or close");
  if (input.root !== process.cwd()) throw new Error("loop-io root must be its actual cwd");
  const replayRequest = input.refs?.director ? input : null;
  input = resolveStoredGroupedInput(operation, input);
  if (input.replay) return input.replay;
  if (input.recovery) return recoverStoredWorker(input);
  const { root, invocation } = input;
  let seals = input.seal;
  if (operation === "close") {
    const continuation = readContinuation(input.continuation);
    const { store, scope } = executeStore(root, invocation);
    if (hasIntentReference(continuation?.taskFrame))
      continuationIntents(continuation, store.readRecords(scope).records, input.gate.checkpoint);
    seals = Object.fromEntries(Object.entries(seals ?? {}).map(([kind, seal]) => [kind, resolveSealerIntents(seal)]));
  }
  for (const reference of input.receipts ?? []) readReceipt(reference);
  const key = stepKey(input.key).replace(/\.r\d+$/, "");
  if (operation === "close" && input.gate?.writerSettled !== true)
    throw new Error("Close requires a settled worker and no active writer");
  const bound = request => {
    if (!request || request.root !== undefined && request.root !== root ||
        request.invocation !== undefined && request.invocation !== invocation)
      throw new Error("loop-io grouped request identity mismatch");
    return { ...request, root, invocation };
  };
  const selectionRequest = operation === "selection" ? bound(input.apply) : null;
  const directory = path.join(ledgerPath(root, invocation), "loop-io");
  const receiptDirectory = path.join(directory, "receipts", sha256(key));
  const prior = readMarker(path.join(receiptDirectory, "000000.json"), false);
  const exactReplay = prior?.key === key && prior.requestDigest === canonicalDigest({ operation, ...input, key });
  if (operation === "advance") {
    const request = bound(input.prepare);
    const { backlog } = readBacklog(root, request.specId);
    if (!exactReplay) {
      nextAcceptanceHistory(backlog, { invocation, loop: request.loop });
      if (!Array.isArray(input.intentions)) throw new Error("Expected pending loop-io intentions");
      const slots = input.intentions.map(entry => entry?.operation === "apply" ? "apply" : entry?.input?.record?.kind);
      if (slots.length > ADVANCE_DRAIN_MAX || new Set(slots).size < slots.length)
        throwContinuationBudget("advance", `Advance drain permits at most ${ADVANCE_DRAIN_MAX} steps: one unit, one apply and one loop archive.`);
    }
  }
  if (selectionRequest) {
    // Reject oversized replacements before recording the exact director request.
    // Persisted acceptance can be repaired by a replacement before selectTask runs.
    const { backlog } = readBacklog(root, selectionRequest.specId);
    validateSelectionGateBudget(selectionRequest.director);
    if (!exactReplay) {
      checkAcceptanceReplacementBudget(selectionRequest);
      nextAcceptanceHistory(backlog, selectionRequest);
    }
  }
  let budget;
  if (!exactReplay && operation === "close" && Array.isArray(input.intentions)) {
    const applies = input.intentions.filter(intention => intention.operation === "apply").map(intention => ({
      intention, marker: readMarker(path.join(directory, "steps", sha256(stepKey(intention.key)), "000000.json"), false),
    }));
    checkDrainCancelledScope(root, invocation, applies);
  }
  if (!exactReplay && operation !== "close") {
    try { budget = await checkGroupedBudget(operation, input, key, directory, selectionRequest); }
    catch (error) {
      // Ordinary director rejection still goes through the recorded apply.
      // A budget rejection, in contrast, may not publish even the operation.
      if (isContinuationBudgetCode(error.code) ||
          !error.selectionRejected && !error.replayRejected && !error.message.startsWith("backlog-conflict:")) throw error;
    }
  }
  const gateRequest = operation === "close" ? bound(input.gate) : null;
  // No operation row, drain or gate command before the original and delta fit.
  // A corrected producer also revalidates its observation chain before replay effects.
  const original = gateRequest?.worker && (gateRequest.worker.lineage ||
    !readMarker(path.join(directory, "steps", sha256(stepKey(`${key}.gate`)), "000000.json"), false))
    ? admitWorkerOriginal(gateRequest) : undefined;
  // Legacy close requests without a dispatch baseline cannot produce a delta.
  if (original && gateRequest.checkpoint.baseline) {
    const { store, scope } = executeStore(root, invocation);
    assertWorkerGateDeltaBudget(gateRequest, store.readRecords(scope).records);
  }
  let admissionReference;
  if (input.admission) {
    const saved = admitExecuteRoot(root, invocation, input.admission);
    input = { ...input, admission: saved.result };
    admissionReference = { seq: saved.head.seq, digest: saved.head.hash };
  }
  const requestDigest = canonicalDigest({ operation, ...input, key });
  if (prior && (prior.key !== key || prior.requestDigest !== requestDigest))
    throw new Error("loop-io grouped replay differs");
  // Keep the exact request before effects; a cursor's input ref must not depend on
  // a native stdout preview or an in-memory copy of the invocation.
  const { admission, ...request } = input;
  const operationSaved = commitExecute(root, invocation, `operation:${key}`, requestDigest, "operation",
    { operation, request: { ...request, key }, ...(admissionReference ? { admission: admissionReference } : {}) });
  const steps = [];
  async function step(name, request, execute, verify = () => {}, validateIntent, observedMarker) {
    const subkey = stepKey(`${key}.${name}`);
    const markerPath = stepMarkerPath(directory, subkey);
    const digest = canonicalDigest(request);
    let marker = observedMarker === undefined ? readMarker(markerPath) : observedMarker;
    if (marker && (marker.key !== subkey || marker.requestDigest !== digest))
      throw new Error("loop-io grouped step replay differs");
    if (marker) await verify(marker.result);
    else {
      const result = await execute();
      await hooks.afterEffect?.(subkey);
      if (result.captured && request.intent) result.intent = committedIntent(request.intent, result.candidate, validateIntent);
      const context = ["prepare", "apply"].includes(name) ? taskContext(root, request.specId, result.selected) : null;
      const workerOriginal = name === "gate" ? original : undefined;
      const attempt = workerOriginal ? { taskId: request.task.id, number: request.attempt,
        checkpoint: { key: request.checkpoint.key, loop: request.checkpoint.loop, baseline: request.checkpoint.baseline ?? null },
        launch: request.worker, result: { status: request.workerStatus, revival: { opinion: workerOriginal.value.continuation?.mode ?? "fresh" } },
        revival: request.revival ? { decision: request.revival.decision } : null,
        gate: { receipt: { after: result.receipt.after, progress: { nonImproving: result.receipt.progress?.nonImproving },
          stalled: result.receipt.stalled, contextPeak: result.contextPeak } },
        halt: null, restore: null } : null;
      publishResult(path.dirname(markerPath), { key: subkey, operation: name, request, context, attempt,
        ...(workerOriginal ? { workerOriginal } : {}),
        requestDigest: digest, resultDigest: canonicalDigest(result), result });
      marker = readMarker(markerPath);
    }
    steps.push({ key: subkey, operation: name, result: marker.result });
    await hooks.afterStep?.(subkey);
    return marker.result;
  }
  const drainInput = { root, invocation, key: `${key}.drain`, intentions: input.intentions };
  const drainReference = async hooks => {
    const { P, ...reference } = await drain(drainInput, hooks);
    return reference;
  };
  // drain verifies its anchored publications on every replay, including a marker hit.
  await step("drain", drainInput, () => drainReference(hooks), async reference => {
    if (canonicalDigest(await drainReference()) !== canonicalDigest(reference))
      throw new Error("loop-io drain reference changed");
  });
  if (operation === "advance") {
    const request = bound(input.prepare);
    await step("prepare", request, () => runOperation("prepare",
      budget ? { ...request, expectedDigest: budget.preparedDigest } : request), receipt => {
      if (readBacklog(root, request.specId).digest !== receipt.digest)
        throw new Error("backlog-conflict: completed prepare changed");
    }).catch(error => {
      if (admissionReference && error.viewOverflow === true)
        error.overflowAdmission = { head: operationSaved.head, storeId: operationSaved.identity.storeId,
          associationDigest: canonicalDigest(admission.association), topicId: error.topicId, key };
      throw error;
    });
  }
  let selected;
  if (selectionRequest) {
    const request = selectionRequest;
    try {
      selected = await step("apply", request, () => runOperation("apply", request, budget?.view),
        receipt => {
          if (readBacklog(root, request.specId).digest !== receipt.digest)
            throw new Error("backlog-conflict: completed selection changed");
        });
    } catch (error) {
      error.rejectedDrain = retainSelectionRejection(input, error);
      const rejected = replayRequest && replaySelectionRejection(replayRequest, input, error);
      if (rejected) return rejected;
      throw error;
    }
  }
  const requests = { invocation, cursor: input.requests?.cursor };
  let page = await step("requests", requests, () => observeRequests(requests));
  async function baseline(name, intent, eligible, reason, details = {}, observedMarker) {
    const cancelled = page.requests.some(request => request.taskId === intent?.taskId);
    // Close offers a speculative successor; only the root decides whether to launch it.
    const overLimit = name === "nextBaseline" && intent.attempt > A_max;
    let replayedCapture = false;
    if (overLimit && exactReplay) {
      const { store, scope } = executeStore(root, invocation);
      const { records } = store.readRecords(scope);
      const opKey = markerLocation(path.join(receiptDirectory, "000000.json")).opKey;
      const receipt = records.find(row => row.opKey === opKey);
      replayedCapture = committedCloseCapture({ ...input, key }, receipt, records);
    }
    const capture = eligible && !cancelled && page.next === null && (!overLimit || replayedCapture);
    const check = rows => groupedBaselineBudget(operation, { ...input, key }, name, intent, details, steps, rows);
    await step(name, { intent, capture, reason, details }, () => {
      if (capture) {
        if (overLimit)
          throw new StoreError("execute-continuation-integrity", "Missing committed close next-baseline capture.");
        check();
        return { captured: true, ...captureBaseline({ intent }), ...details };
      }
      return { captured: false, ...details, ...(details.variant !== undefined ? { variant: null } : {}),
        reason: cancelled ? "cancelled" : page.next !== null ? "requests-pending" :
          eligible && overLimit ? "attempt-limit" : reason };
    }, saved => {
      if (saved.captured && !replayedCapture &&
          canonicalDigest(captureBaseline({ intent })) !== canonicalDigest({ candidate: saved.candidate }))
        throw new Error("loop-io completed baseline changed");
    }, check, observedMarker);
  }
  if (operation === "selection" && input.baseline) {
    const intent = input.baseline;
    // Reuse this verified marker for the step's replay check below.
    const saved = readMarker(stepMarkerPath(directory, `${key}.baseline`));
    let deferCapture = budget?.deferCapture || saved?.request.reason === "requests-changed";
    // Keep the late request observation. A racing todo append can increase
    // the launch charge; an unadmitted snapshot may refuse grouped capture,
    // but must not turn the already applied selection into a budget rejection.
    if (budget && !deferCapture && selectionCanCapture(intent, selected, page) &&
        canonicalDigest(page) !== canonicalDigest(budget.page)) {
      try { groupedBaselineBudget(operation, { ...input, key }, "baseline", intent, {}, steps); }
      catch (error) {
        if (error.code !== "execute-continuation-budget:selection") throw error;
        deferCapture = true;
      }
    }
    await baseline("baseline", intent, !deferCapture && selected.selected?.id === intent.taskId,
      deferCapture ? "requests-changed" : "not-selected", {}, saved);
  }
  let contextPeak;
  if (operation === "close") {
    const request = gateRequest;
    const gateReceipt = await step("gate", request, async () => {
      const { contextPeak, ...receipt } = await gate(request, undefined, original);
      return { receipt, contextPeak: contextPeak ?? null };
    }, saved => {
      if (canonicalDigest(readWorkerOriginal(request, false).reference) !== canonicalDigest(saved.receipt.workerOriginal))
        throw new Error("loop-io completed worker original changed");
      const current = checkoutEvidence(root);
      if (current.head !== saved.receipt.after.head || current.fingerprint !== saved.receipt.after.fingerprint)
        throw new Error("loop-io completed gate candidate changed");
    });
    contextPeak = gateReceipt.contextPeak;
    const gateStep = steps.at(-1);
    const kind = closeSealKind(request.workerStatus, request.task.gates, gateReceipt.receipt);
    const seal = seals[kind];
    if (!seal || seal.intent?.association?.root !== root || seal.intent.association.invocation !== invocation ||
        canonicalDigest(seal.intent) !== canonicalDigest(request.checkpoint))
      throw new Error("loop-io seal attempt mismatch");
    const sealRequest = { ...seal, kind };
    const gatePath = path.join(directory, "steps", sha256(gateStep.key), "000000.json");
    // Bind the seal to the committed gate marker, not a second published copy.
    const selection = { kind, workerStatus: request.workerStatus, mutated: gateReceipt.receipt.mutated,
      after: gateReceipt.receipt.after, gate: { path: gatePath, digest: sha256(canonicalJSON(readMarker(gatePath))) } };
    const sealed = await step("seal", { sealRequest, selection }, () => ({ ...selection, receipt: sealCheckpointRequest(sealRequest) }),
      saved => {
        if (canonicalDigest(sealCheckpointRequest(sealRequest)) !== canonicalDigest(saved.receipt))
          throw new Error("loop-io completed seal changed");
      });
    if (input.nextBaseline) {
      // Re-observe after long gates, at the old pre-continuation cancellation point.
      const earlier = page;
      page = await step("nextRequests", requests, () => observeRequests(requests));
      if (page.requests.length < earlier.requests.length ||
          canonicalDigest(page.requests.slice(0, earlier.requests.length)) !== canonicalDigest(earlier.requests))
        throw new Error(`loop-io request snapshot integrity conflict: earlier count ${earlier.requests.length}, later count ${page.requests.length}`);
      for (const intent of [input.nextBaseline.sealed, input.nextBaseline.observed]) {
        if (!intent || intent.taskId !== request.checkpoint.taskId || intent.attempt !== request.checkpoint.attempt + 1)
          throw new Error("loop-io next baseline attempt mismatch");
      }
      const outcome = sealed.receipt.outcome;
      const refusal = closeSuccessorRefusal(input.taskFrame, gateReceipt.receipt);
      const variant = kind === "pause" && request.workerStatus !== "blocked" &&
        (!refusal || request.checkpoint.attempt >= A_max) && ["sealed", "observed"].includes(outcome) ? outcome : null;
      await baseline("nextBaseline", input.nextBaseline[variant ?? "sealed"], variant !== null,
        request.workerStatus === "blocked" ? "blocked" : kind === "unit" ? "unit" :
          request.checkpoint.attempt >= A_max ? outcome : refusal ?? outcome,
        { variant, sealOutcome: outcome });
    }
  }
  const result = { invocation, operation, steps, ...(operation === "close" ? { contextPeak } : {}) };
  return publishResult(receiptDirectory, { key, requestDigest, resultDigest: canonicalDigest(result), result,
    ...(operation === "close" ? { continuation: closeContinuation({ ...input, key }, steps) } : {}) });
}

function shareReplayGateTask(receipt) {
  if (receipt.P) receipt = { ...receipt, P: shareCheckpointAuthority(receipt.P) };
  const task = receipt.gateTask;
  const selected = receipt.P?.prompt.selectedTask;
  if (!task || task.id !== selected?.id) return receipt;
  const definitions = selected.gates;
  const source = gateTaskProgressSource(receipt.P);
  const progress = sameOutputCopy(task.progress, source.path, source.value);
  const metric = task.metric == null ? task.metric :
    sameOutputCopy(task.metric, ["P", "prompt", "selectedTask", "metric"], selected.metric);
  const shared = { ...task, progress, metric };
  if (!Array.isArray(task.gates) || !Array.isArray(definitions) || definitions.length !== task.gates.length)
    return { ...receipt, gateTask: shared };
  const timeouts = task.gates.map(gate => gate.timeoutMs);
  const gates = sameOutputCopy(task.gates, ["P", "prompt", "selectedTask", "gates", "withTimeouts"],
    definitions.map((gate, i) => ({ ...gate, timeoutMs: timeouts[i] })));
  return { ...receipt, gateTask: gates === task.gates ? shared : { ...shared, gates, timeouts } };
}

export function transportOutput(operation, receipt) {
  const render = () => {
    const output = JSON.stringify(["drain", "advance", "selection", "close"].includes(operation) ? receiptTransport(receipt) :
      operation === "gate" && !receipt.finalGate
        ? shareReplayGateTask(Array.isArray(receipt.gates) ? copyWorkerKnowledgePosts(taskGateWire(receipt), sameOutputCopy) : receipt) :
          operation === "taskDelta" && receipt.P
            ? shareReplayGateTask(copyWorkerKnowledgePosts(receipt, sameOutputCopy))
            : operation === "baseline"
              ? copyWorkerKnowledgePosts({ ...receipt, P: shareCheckpointAuthority(receipt.P) }, sameOutputCopy) : receipt);
    if (Buffer.byteLength(output) > EXECUTE_TRANSPORT_MAX) throw new Error(`loop-io admission projection exceeds ${EXECUTE_TRANSPORT_MAX} bytes`);
    return output;
  };
  return receipt.analyses || receipt.P?.prompt.closing || receipt.P?.prompt.transition?.drained ||
    receipt.selectionCancellation || receipt.pendingSelectionCancellation
    ? checkTransport(operation, render) : render();
}

function checkTransport(operation, produce) {
  try { return produce(); }
  catch (error) {
    if (error.message === `loop-io admission projection exceeds ${EXECUTE_TRANSPORT_MAX} bytes`)
      throwContinuationBudget(operation, error.message);
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const { operation, ...input } = readRequest(readFileSync(0, "utf8"));
    if (input.root !== undefined && input.root !== process.cwd())
      throw new StoreError("wrong-cwd", "Execute cursor belongs to the wrong cwd.");
    input.root = process.cwd();
    // A repair attempt's baseline request names its invocation only through the checkpoint intent.
    const invocation = input.invocation ?? input.intent?.association?.invocation;
    const epoch = executeEpoch(invocation, input.key ?? input.intent?.key ?? input.intents?.at(-1)?.key);
    if (input.scope !== undefined && input.scope !== executeScope(invocation, epoch))
      throw new Error("loop-io stored operation scope mismatch");
    const receipt = await withExecuteStore(input.root, invocation, () => operation === "drain" ? drain(input) :
      ["advance", "selection", "close"].includes(operation) ? grouped(operation, input) : runOperation(operation, input), epoch,
      input.storeId ? { storeId: input.storeId, expectedHead: input.expectedHead } : undefined);
    process.stdout.write(transportOutput(operation, receipt) + "\n");
  } catch (error) {
    const ledgerIntegrity = error?.ledgerIntegrity === true || isLedgerIntegrityError(error);
    // Read-side preflights never quarantine. This deterministic writer owns recovery
    // after its operation-local connection has settled.
    if (!error?.recovery && error?.code !== "ENOENT" && ledgerIntegrity) {
      try {
        verifyExecuteStoreForWrite(process.cwd());
      } catch (recovered) { error = recovered; }
    }
    process.stdout.write(JSON.stringify({ error: "loop-io", reason: error instanceof Error ? error.message : String(error),
      ...(error instanceof StoreError ? { code: error.code, ...(error.recovery ? { recovery: error.recovery } : {}) } : {}),
      selectionRejected: error?.selectionRejected === true, replayRejected: error?.replayRejected === true,
      ...(error?.rejectedDrain ? { rejectedDrain: error.rejectedDrain } : {}),
      viewOverflow: error?.viewOverflow === true,
      ...(error?.overflowAdmission ? { overflowAdmission: error.overflowAdmission } : {}), ledgerIntegrity }) + "\n");
    process.exitCode = 1;
  }
}
