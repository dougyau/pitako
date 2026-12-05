import "../execute/loader.mjs";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { safePath, readRequest, validateExpected, validateMissionPath } from "../../extensions/hash-ledger.mjs";
import { canonicalDigest, canonicalJSON, sha256 } from "../../extensions/canonical.mjs";
import { correction } from "../correction.mjs";
import { architectureNative } from "./native.mjs";

const { PitakoStore, StoreError } = await import("../../extensions/pitako-store.ts");
const { architectureOutputSchema, confirmNativeOriginal, observeSlotRefs, projectNativeOriginal,
  correctionKey, predecessorKey, nativeLineageDigest } = architectureNative(canonicalDigest, correction, sha256);

const hash = value => /^[a-f0-9]{64}$/.test(value ?? "");
const keys = (value, names) => value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join(",") === names;
const scopeFor = consultation => {
  if (typeof consultation !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(consultation))
    throw new Error("Invalid architecture consultation ID.");
  return `arch:${consultation}`;
};
const storeHead = expected => expected.count ? { seq: expected.count, hash: expected.head } : null;
const anchor = head => ({ count: head?.seq ?? 0, head: head?.hash ?? null });
const lostStore = error => ["store-replaced", "store-corrupt", "cursor-ahead"].includes(error.code);
const contextFields = ["humanAnswers", "callerEvidence", "factualRetry", "validationRetry"];
const nativeVeto = value => value.error || value.stopped || value.interrupted || value.detached || value.timedOut ||
  value.exitCode !== undefined && value.exitCode !== 0 || value.processSignal || value.recovery || value.timeoutRecovery ||
  value.outputPartial || value.structuredOutputFailed || value.terminalOutcome || value.outputSaveError ||
  value.turnBudgetExceeded || value.toolBudgetBlocked ||
  value.state !== undefined && !["complete", "completed"].includes(value.state);

function activeContext(records, identity) {
  const context = {};
  for (const row of records) {
    if (row.kind !== "context") continue;
    const ref = { store: { storeId: identity.storeId, scope: row.scope, seq: row.seq }, digest: row.digest };
    for (const key of contextFields)
      if (Object.hasOwn(row.body.body, key)) context[key] = ref;
  }
  return context;
}

function decisionAt(records, digest) {
  const record = records.findLast(row => row.kind === "admission" || row.kind === "decision");
  const decision = record?.body.body.currentDecision;
  if (!decision || canonicalDigest(decision) !== digest)
    throw new Error("Architecture ledger integrity failure: retained decision digest mismatch.");
  return decision;
}

// The same pinned round record supplies the previous roster, previous-round
// originals and next director packet. Never use the tip for a cursor read.
function closedRoundProjection(records, identity) {
  const row = records.findLast(row => row.kind === "round" && row.body.body?.comparison !== "failed");
  const body = row?.body.body;
  if (!body?.cursor?.control?.next) return;
  const dispatch = body.cursor.dispatches.find(item => item.originalId === body.cursor.control.next);
  if (!dispatch) return;
  if (!body.originals.some(item => item.id === dispatch.originalId))
    throw new StoreError("store-corrupt", "Closed architecture round has no next packet original.");
  const retired = new Set((body.cursor.retries ?? []).flatMap(retry => retry.originalIds));
  const isPrepare = item => (predecessorKey(item.key) ?? item.key) === "director-prepare";
  const lastPrepare = body.originals.findLast(item => isPrepare(item) && item.status !== "rejected");
  const originals = body.originals.filter(item => item.round === body.rounds &&
    item.status !== "rejected" &&
    (item.delivery !== "not-delivered" || !retired.has(item.id)) &&
    (!isPrepare(item) || item === lastPrepare)).map(item => {
      // Closed siblings are verifiable references, not live native controls.
      const { id, relativePath, artifactRoot, digest } = item;
      const reference = id === dispatch.originalId ? item : { id, relativePath, artifactRoot, digest };
      return Object.hasOwn(row.body.originals ?? {}, id)
        ? {...reference, store: {storeId: identity.storeId, scope: row.scope, seq: row.seq}, storeDigest: row.digest}
        : reference;
    });
  return { dispatch, members: body.members, originals, steering: body.cursor.control.resultSteering ?? [] };
}

function validRecord(kind, round, seq) {
  return Number.isSafeInteger(round) && (seq === 1 ? kind === "admission" && round === 0 :
    ["decision", "round", "context"].includes(kind) && round >= 0);
}

function validateRecords(scope, records) {
  if (!scope.startsWith("arch:")) return;
  for (const row of records)
    if (!(keys(row.body, "body,missionPath,round") || row.kind === "round" && keys(row.body, "body,missionPath,originals,round")) ||
        !validRecord(row.kind, row.body.round, row.seq) ||
        row.opKey !== `${row.kind}:${row.seq}` ||
        canonicalDigest({ missionPath: row.body.missionPath, kind: row.kind, round: row.body.round, body: row.body.body }) !== row.requestDigest ||
        row.body.missionPath !== records[0]?.body.missionPath)
      throw new StoreError("store-corrupt", "Invalid architecture ledger record or association.");
}

function boundMission(records, missionPath) {
  if (records.length && records[0].body.missionPath !== missionPath)
    throw new Error("Architecture consultation belongs to another native mission.");
}

function humanAdoption(records, from, expectedAnswer, identity, consultation, missionPath, steering, oldHead) {
  const row = records.at(-1);
  const input = row?.kind === "context" && row.seq > from ? row.body.body : undefined;
  if (!input?.humanAnswers || !input.basis ||
      expectedAnswer !== true && canonicalDigest(input.humanAnswers) !== expectedAnswer) return;
  const {basis, basisDigest, humanAnswers} = input;
  const fail = () => new Error("Architecture ledger integrity failure: committed answers have an invalid cursor basis.");
  if (!keys(basis, "phase,slots,stage") || canonicalDigest(basis) !== basisDigest || basis.stage !== "awaiting-human" ||
      !["architecture-doubts", "architecture-factual"].includes(basis.phase) || !Array.isArray(basis.slots) ||
      basis.slots.length > 16 || basis.slots.some(slot => !keys(slot, slot.validationLimits === undefined
        ? "attempt,digest,key,runId,terminal" : "attempt,digest,key,runId,terminal,validationLimits") ||
        !validValidationLimits(slot.validationLimits) || !slot.runId || !hash(slot.digest)))
    throw fail();
  const round = row.body.round;
  const decisionRow = records.findLast(item => ["admission", "decision"].includes(item.kind));
  const decision = decisionRow?.body.body.currentDecision;
  if (!decision || humanAnswers.consultation !== consultation || humanAnswers.round !== round ||
      humanAnswers.revision !== decision.revision) throw fail();
  const closedRound = closedRoundProjection(records, identity);
  const lastRound = records.findLast(item => item.kind === "round");
  const slots = observeSlotRefs({consultation, currentDecision: decision, rounds: round,
    cursor: {dispatches: basis.slots, control: {round, stage: basis.stage}}});
  const retryPredecessors = architectureRetryPredecessors(records);
  const {context, correctionPredecessors, retry} = pinnedArchitectureContext(records, identity, undefined, slots, retryPredecessors);
  // A prior round's authorization remains in context but cannot restrict this evaluation.
  const retrySeq = context.factualRetry?.store.seq;
  const activeRetry = retrySeq !== undefined && retrySeq > Math.max(decisionRow.seq, lastRound?.seq ?? 0);
  if (activeRetry && (!retry || records[retrySeq - 1].body.round !== round)) throw fail();
  const {native, pinnedDirectorLineage} = observeSlots(missionPath, identity.root, slots, retryPredecessors, pinnedDirectorRunId(records));
  if (native.length !== basis.slots.length || native.some(item => item.barrier || !["confirmed", "rejected"].includes(item.dispatch.boundary)))
    throw fail();
  const doubts = native.findLast(item => item.dispatch.phase === "architecture-doubts" &&
    item.dispatch.round === round && item.dispatch.boundary === "confirmed");
  const frontier = doubts?.dispatch.controlOutput?.doubts.filter(item => ["human", "experiment"].includes(item.kind)).map(item => item.id).sort();
  if (!frontier?.length || canonicalJSON(frontier) !== canonicalJSON(humanAnswers.answers.map(item => item.id).sort()))
    throw fail();
  const next = native.findLast(({dispatch}) => dispatch.phase === "architecture-prepare" &&
    dispatch.boundary === "confirmed")?.dispatch ?? closedRound?.dispatch;
  if (next?.controlOutput?.action !== "discuss") throw fail();
  let observedSteering;
  if (round >= 2) {
    const reports = native.filter(({entry}) => entry.phase === "architecture-perspective" && entry.round === round && !predecessorKey(entry.key));
    const refs = reports.filter(({entry}) => entry.relativePath && entry.digest).map(({entry}) => ({key: entry.key, runId: entry.runId,
      path: `${entry.artifactRoot}/${entry.relativePath}`, digest: entry.digest}));
    const saved = steering?.round === round ? steering.saved : [];
    const intentions = saved.map(({key, originalId}) => {
      const original = refs.find(ref => reports.some(({entry}) => entry.id === originalId && entry.key === ref.key));
      if (!original) throw fail();
      return {key, original: original.key, digest: canonicalDigest({head: oldHead, round, key, original})};
    });
    if (refs.length) observedSteering = observeSteering(missionPath, identity.root, oldHead,
      {round, keys: reports.map(({entry}) => entry.key), refs, intentions});
    if (observedSteering?.some(item => item.state && !saved.some(intent => intent.key === item.key && intent.state !== "intended")))
      throw new Error("Architecture ledger integrity failure: committed answers have a native steering outcome without a saved sending stage.");
  }
  return {count: row.seq, head: row.digest, decision, closedRound, native, context,
    ...(pinnedDirectorLineage ? {pinnedDirectorLineage} : {}),
    ...(correctionPredecessors === undefined ? {} : {correctionPredecessors}),
    ...(activeRetry ? {retry} : {}),
    steering: observedSteering,
    adoption: {basis, round, validRounds: (lastRound?.body.body.validRounds ?? 0) + 1, next: next.originalId, directorRunId: doubts.entry.runId}};
}

function nativeJSON(file) {
  return JSON.parse(readFileSync(safePath(file), "utf8"));
}
function validValidationLimits(value) {
  return value === undefined || Number.isInteger(value) && value >= 0 && value <= 3;
}

function archiveOriginals(body, prefix = []) {
  const originals = {};
  for (const item of body.originals ?? []) {
    if (!item.artifactRoot || !item.relativePath || !hash(item.digest) ||
        item.publication !== undefined && item.publication !== "published") continue;
    const archived = prefix.findLast(row => row.kind === "round" && Object.hasOwn(row.body.originals ?? {}, item.id));
    if (archived && canonicalDigest(archived.body.originals[item.id]) === item.digest) {
      originals[item.id] = archived.body.originals[item.id];
      continue;
    }
    const exactPath = `${item.artifactRoot}/${item.relativePath}`;
    let value;
    try {
      if (!path.isAbsolute(exactPath) || path.normalize(exactPath) !== exactPath)
        throw new Error("Invalid native publication path.");
      value = nativeJSON(exactPath);
    } catch (error) {
      throw new Error(`Architecture ledger integrity failure: cannot archive original ${item.id}.`, {cause: error});
    }
    if (canonicalDigest(value) !== item.digest)
      throw new Error(`Architecture ledger integrity failure: cannot archive original ${item.id}; digest differs.`);
    originals[item.id] = value;
  }
  return Object.keys(originals).length ? originals : undefined;
}

function pinnedDirectorRunId(records) {
  const row = records.findLast(({kind}) => ["admission", "decision", "round"].includes(kind));
  const body = row?.body.body;
  return (row?.kind === "decision" ? body.prior : body)?.directorRunId;
}

function observeSlots(missionPath, root, slots, retryPredecessors, directorRunId) {
  const failure = key => new Error(`Architecture ledger integrity failure: native original does not prove slot ${key}.`);
  const read = (file, parse = nativeJSON) => {
    try { return parse(file); } catch (error) { if (error.code !== "ENOENT") throw failure("journal"); }
  };
  const native = [];
  if (!slots.length && !directorRunId) return {native};
  const mission = read(missionPath);
  if (mission?.id !== path.basename(missionPath, ".json") || mission.cwd !== root ||
      !Array.isArray(mission.runs) || !Array.isArray(mission.workflowChildren)) {
    if (slots.every(slot => slot.runId === null)) return {native};
    throw failure("mission");
  }
  const journals = new Map();
  const journalFor = runId => {
    if (!journals.has(runId)) {
      const run = mission.runs.find(item => item.runId === runId);
      if (run?.mode !== "workflow" || !path.isAbsolute(run.asyncDir ?? "") || path.basename(run.asyncDir) !== runId)
        return [];
      const status = read(path.join(run.asyncDir, "status.json"));
      if (status?.runId !== runId || status.cwd !== root || status.mode !== "workflow" ||
          status.workflow?.resource?.name !== "pitako.architecture" || status.workflow.resource.invocation !== "named")
        return [];
      journals.set(runId, read(path.join(run.asyncDir, "workflow-children.jsonl"), file =>
        readFileSync(safePath(file), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line))) ?? []);
    }
    return journals.get(runId);
  };
  function settlementFor(children, diagnosticKey, accept) {
    const matches = [];
    for (const {key, runId, workflowRunId, agent} of children) {
      const entries = journalFor(workflowRunId);
      const starts = entries.filter(item => item.type === "start" && item.key === key && item.runId === runId && hash(item.fingerprint));
      for (const start of starts) for (const {result} of entries.filter(item => item.type === "settle" &&
        item.key === key && item.fingerprint === start.fingerprint && item.result?.runId === runId)) {
        if (accept && !accept(result)) continue;
        const {reused, ...settlement} = result;
        matches.push({key, result: settlement, agent});
      }
    }
    if (matches.some(other => canonicalDigest(other) !== canonicalDigest(matches[0]))) throw failure(diagnosticKey);
    return matches[0];
  }
  // Closed or inherited director slots need not be in the open cursor. Use
  // only the terminal native settlement of the run ID pinned by the ledger.
  const pinned = directorRunId && settlementFor(mission.workflowChildren.filter(item => item.runId === directorRunId &&
    item.status === "completed" && item.agent === "pitako.architect" && item.key?.startsWith("director-")), "director predecessor");
  const lineageDigest = pinned?.result.ok === true &&
    [pinned.result, ...(pinned.result.results ?? [])].every(result => !nativeVeto(result) &&
      (result.key === undefined || result.key === pinned.key) &&
      (result.workflowKey === undefined || result.workflowKey === pinned.key) &&
      (result.agent === undefined || result.agent === pinned.agent) &&
      (result.runId === undefined || result.runId === directorRunId))
    ? nativeLineageDigest(pinned.result) : undefined;
  const pinnedDirectorLineage = lineageDigest ? {runId: directorRunId, lineageDigest} : undefined;
  let directorResume = pinnedDirectorLineage ?? (directorRunId ? {runId: directorRunId} : undefined);
  // Match the launch order: only a verified, usable director result advances
  // the resume target. A rejection's lineage cannot supply its own predecessor.
  for (const slot of slots) {
    const observed = observeSlot(slot);
    native.push(...observed);
    const [reply] = observed;
    if (reply?.dispatch.boundary === "confirmed" && reply.entry.sufficient && slot.association.key.startsWith("director-"))
      directorResume = {runId: reply.entry.runId, lineageDigest: reply.lineageDigest};
  }
  return {native, ...(pinnedDirectorLineage ? {pinnedDirectorLineage} : {})};

  function observeSlot({association, runId, terminal, digest, validationLimits}) {
    const { consultation, revision, key, attempt, phase, producer, round } = association;
    const agents = phase === "architecture-factual"
      ? ["pitako.scout", "pitako.researcher", "pitako.evidence-auditor"] : ["pitako.architect"];
    const id = `${consultation}.v${revision}.${key}.a${attempt}`;
    const relative = `architecture/${consultation}/v${revision}/${key}-a${attempt}.json`;
    // A saved intention without a runId is ambiguous unless the native output
    // claim identifies the exact attempted publication, not just its reused key.
    const settlement = settlementFor(mission.workflowChildren.filter(item => item.key === key && agents.includes(item.agent) &&
        (!runId || item.runId === runId) && ["completed", "failed", "stopped"].includes(item.status)), key, result => {
      if (runId) return true;
      const file = result.results?.find(row => row.savedOutputPath)?.savedOutputPath;
      const mapping = result.outputPathMapping;
      return typeof file === "string" && (file.endsWith(`/${relative}`) ||
        mapping?.savedPath === file && mapping.requestedPath === relative) &&
        !["running", "queued", "pending", "starting"].includes(result.state);
    });
    if (!settlement && !runId) return [];
    if (!settlement) throw failure(key);
    const {result, agent} = settlement;
    const admitted = producer === null ? {...association, producer: agent.slice("pitako.".length)} : association;
    let resumeFrom;
    const baseKey = predecessorKey(key);
    if (baseKey) {
      const prior = attempt > 1 && retryPredecessors.get(`${consultation}.v${revision}.${key}.a${attempt - 1}`);
      let source;
      if (prior?.kind === "validationRetry") {
        const original = prior.original;
        if (original.attempt !== attempt - 1 || original.producer !== admitted.producer ||
            original.status !== "rejected" || !original.runId || !hash(original.digest)) throw failure(key);
        source = observeSlot({association: {...admitted, attempt: original.attempt},
          runId: original.runId, terminal: original.terminal, digest: original.digest, validationLimits})[0];
        if (source?.dispatch.boundary !== "rejected" || source.barrier) throw failure(key);
      } else if (attempt === 1 || prior?.kind === "factualRetry") {
        source = native.findLast(({entry, dispatch}) => entry.key === baseKey && entry.revision === revision &&
          entry.round === round && correctionKey(baseKey, entry.attempt) === key && dispatch.boundary === "rejected");
      } else throw failure(key);
      if (source?.dispatch.boundary === "rejected") resumeFrom = {runId: source.entry.runId, lineageDigest: source.lineageDigest};
    } else if (key.startsWith("director-")) {
      resumeFrom = directorResume;
    }
    const {entry, barrier} = projectNativeOriginal({id, association: admitted, agent, access: true, validationLimits,
      schema: architectureOutputSchema(phase), resumeFrom}, result);
    const dispatch = {...admitted, originalId: id, boundary: "intended",
      ...(validationLimits === undefined ? {} : {validationLimits})};
    confirmNativeOriginal(entry, dispatch, result);
    if (runId && digest === null && entry.digest)
      throw new Error(`Architecture ledger integrity failure: slot ${key} has a missing-digest witness.`);
    if (runId && (terminal !== entry.terminal || digest !== (entry.digest ?? null))) throw failure(key);
    if (entry.publication === "published" && entry.digest) {
      const file = `${entry.artifactRoot}/${entry.relativePath}`;
      const original = read(file);
      if (original === undefined || canonicalDigest(original) !== entry.digest) throw failure(key);
    }
    const lineageDigest = dispatch.boundary === "rejected" ||
      dispatch.boundary === "confirmed" && entry.sufficient && key.startsWith("director-") ? nativeLineageDigest(result) : undefined;
    return [{entry, dispatch, ...(barrier ? {barrier} : {}), ...(lineageDigest ? {lineageDigest} : {})}];
  }
}

function observeSteering(missionPath, root, head, {round, keys: peers, refs, intentions}) {
  const fail = () => new Error("Architecture ledger integrity failure: invalid or contradictory native steering evidence.");
  const read = (file, parse = nativeJSON) => {
    try { return parse(file); }
    catch (error) { if (error.code !== "ENOENT") throw fail(); }
  };
  if (!Number.isInteger(round) || round < 2 || round > 10 || !Array.isArray(peers) ||
      peers.length < 1 || peers.length > 4 || new Set(peers).size !== peers.length ||
      peers.some(key => !new RegExp(`^r${round}-[A-Za-z0-9_-]{1,32}$`).test(key)) ||
      !Array.isArray(refs) || refs.length > peers.length || new Set(refs.map(ref => ref.key)).size !== refs.length ||
      refs.some(ref => !keys(ref, "digest,key,path,runId") || !peers.includes(ref.key) || !hash(ref.digest) ||
        typeof ref.runId !== "string" || !path.isAbsolute(ref.path ?? "")) ||
      !Array.isArray(intentions) || intentions.length > 3 || new Set(intentions.map(intent => intent.key)).size !== intentions.length)
    throw fail();
  for (const intent of intentions) {
    const original = refs.find(ref => ref.key === intent.original);
    if (!keys(intent, "digest,key,original") || !original || intent.key === intent.original || !peers.includes(intent.key) ||
        intent.digest !== canonicalDigest({ head, round, key: intent.key, original })) throw fail();
  }
  if (!refs.length) return [];
  const mission = read(missionPath);
  if (mission?.id !== path.basename(missionPath, ".json") || mission.cwd !== root ||
      !Array.isArray(mission.runs) || !Array.isArray(mission.workflowChildren))
    return [];
  const evidence = new Map();
  for (const run of mission.runs) {
    const children = mission.workflowChildren.filter(child => child.workflowRunId === run.runId &&
      child.agent === "pitako.architect" && peers.includes(child.key));
    const sources = refs.filter(ref => children.some(child => child.key === ref.key && child.runId === ref.runId && child.status === "completed"));
    if (!sources.length || run.mode !== "workflow" || !path.isAbsolute(run.asyncDir ?? "") || path.basename(run.asyncDir) !== run.runId)
      continue;
    const status = read(path.join(run.asyncDir, "status.json"));
    if (status?.runId !== run.runId || status.cwd !== root || status.mode !== "workflow" ||
        status.workflow?.resource?.name !== "pitako.architecture" || status.workflow.resource.invocation !== "named")
      continue;
    const journal = read(path.join(run.asyncDir, "workflow-children.jsonl"), file =>
      readFileSync(safePath(file), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line))) ?? [];
    const unique = entries => {
      if (entries.length > 1) throw fail();
      return entries[0];
    };
    const startFor = (key, runId) => unique(journal.filter(entry => entry.type === "start" && entry.key === key &&
      entry.runId === runId && hash(entry.fingerprint)));
    const settled = (key, runId) => {
      const start = startFor(key, runId);
      return start && unique(journal.filter(entry => entry.type === "settle" && entry.key === key &&
        entry.fingerprint === start.fingerprint && entry.result?.runId === runId))?.result;
    };
    const witnessed = sources.filter(ref => settled(ref.key, ref.runId)?.results?.some(row => row.savedOutputPath === ref.path));
    if (!witnessed.length) continue;
    for (const key of peers) {
      const target = children.find(child => child.key === key);
      const intent = intentions.find(item => item.key === key);
      const original = witnessed.find(ref => ref.key === intent?.original);
      if (intent && !original) continue;
      const trace = (status.workflow.trace ?? []).filter(entry => entry.operation === "steer" && entry.key === key);
      const outcomes = trace.filter(entry => ["queued", "delivered", "missed", "failed"].includes(entry.state));
      if (trace.filter(entry => entry.state === "started").length > 1 || outcomes.length > 1 ||
          trace.some(entry => entry.state !== "started" && !outcomes.includes(entry))) throw fail();
      const outcome = outcomes[0], state = outcome?.state;
      if (!intent && state === undefined) continue;
      const pin = refs.find(ref => ref.key === key);
      const runId = target?.runId ?? status.steps?.find(step => step.workflowKey === key)?.runId;
      if (pin && pin.runId !== runId || outcome &&
          (trace[0].state !== "started" || !startFor(key, runId) || state === "failed" && outcome.error))
        throw fail();
      const ref = original ?? witnessed.find(ref => ref.key !== key);
      const value = ref && read(ref.path);
      if (value === undefined || canonicalDigest(value) !== ref.digest || evidence.has(key)) throw fail();
      let settlement;
      if (intent && !pin && target?.status === "completed") {
        const result = settled(key, runId), rows = result?.results;
        if (result?.ok && result.key === key && result.agent === "pitako.architect" && rows?.length === 1 &&
            rows[0].agent === result.agent && (rows[0].workflowKey === undefined || rows[0].workflowKey === key) &&
            (rows[0].key === undefined || rows[0].key === key) &&
            (rows[0].runId === undefined || rows[0].runId === runId) && ![result, ...rows].some(nativeVeto)) {
          const file = rows[0].savedOutputPath, published = typeof file === "string" && read(file);
          if (!keys(published, "report,status") || published.status !== "ready" ||
              typeof published.report !== "string" || !published.report.trim() ||
              !keys(result.structuredOutput, "report,status") ||
              canonicalDigest(result.structuredOutput) !== canonicalDigest(published)) throw fail();
          settlement = { runId, agent: result.agent, ...(result.state ? {state: result.state} : {}),
            path: file, digest: canonicalDigest(published) };
        }
      }
      // Observation is the new root's first call, before any perspective key
      // can register there. The original's journal identifies the old route;
      // even an unsettled sibling in that root is not steerable here.
      evidence.set(key, { key, ...(state ? { state } : {}), noRoute: true, ...(settlement ? { settlement } : {}) });
    }
  }
  return [...evidence.values()];
}

function ledgerDigest(scope, row) {
  const { seq, kind, prev, body } = row;
  const requestDigest = canonicalDigest({ missionPath: body.missionPath, kind, round: body.round, body: body.body });
  const bodyDigest = sha256(canonicalJSON(body));
  return canonicalDigest({ scope, seq, kind, opKey: `${kind}:${seq}`, requestDigest, bodyDigest, prev });
}

function rebindRecords(scope, chain, originalStoreId, storeId) {
  const rebound = [], priorActive = {};
  for (const original of chain) {
    const row = JSON.parse(JSON.stringify(original));
    const body = row.body.body;
    // Prove that recovery retains *all* active context, not just the subset
    // of links present in a later native request. Caller-authored data is immutable.
    if (row.kind === "context") {
      if (canonicalJSON(body.priorActive ?? {}) !== canonicalJSON(priorActive))
        throw new Error("Architecture ledger integrity failure: invalid native context link.");
      for (const ref of Object.values(body.priorActive ?? {})) {
        ref.store.storeId = storeId;
        ref.digest = rebound[ref.store.seq - 1].digest;
      }
      for (const key of contextFields) {
        if (Object.hasOwn(body, key)) priorActive[key] = {
          store: {storeId: originalStoreId, scope, seq: row.seq}, digest: original.digest,
        };
      }
    }
    row.prev = rebound.at(-1)?.digest ?? null;
    row.digest = ledgerDigest(scope, row);
    rebound.push(row);
  }
  return rebound;
}

function nativeRecoveryRecords(missionPath, scope, expected, identity, root) {
  const missing = () => new Error("Architecture ledger integrity failure: native originals do not prove the retained ledger.");
  const read = file => {
    try { return nativeJSON(file); } catch (error) { if (error.code !== "ENOENT") throw missing(); }
  };
  const mission = read(missionPath);
  if (!identity || !expected.count || mission?.id !== path.basename(missionPath, ".json") ||
      mission.cwd !== root || !Array.isArray(mission.runs) || !Array.isArray(mission.workflowChildren))
    throw missing();
  const candidates = new Map(), recoveries = new Map();
  for (const run of mission.runs) {
    if (run.mode !== "workflow" || !path.isAbsolute(run.asyncDir ?? "") || path.basename(run.asyncDir) !== run.runId)
      continue;
    const status = read(path.join(run.asyncDir, "status.json"));
    if (status?.runId !== run.runId || status.cwd !== root || status.mode !== "workflow" ||
        status.workflow?.resource?.name !== "pitako.architecture" || status.workflow.resource.invocation !== "named")
      continue;
    const completed = mission.workflowChildren.filter(child => child.workflowRunId === run.runId &&
      child.agent === "pitako.architecture-ledger" && child.status === "completed" &&
      /^ledger-(?:observe-)?\d+(?:\.r[12])?$/.test(child.key));
    if (!completed.length) continue;
    let journal;
    try { journal = readFileSync(safePath(path.join(run.asyncDir, "workflow-children.jsonl")), "utf8"); }
    catch (error) { if (error.code !== "ENOENT") throw missing(); else continue; }
    const entries = journal.split("\n").filter(Boolean).map(line => {
      try { return JSON.parse(line); } catch { throw missing(); }
    });
    for (const child of completed) {
      const start = entries.find(entry => entry.type === "start" && entry.key === child.key && entry.runId === child.runId);
      if (!hash(start?.fingerprint)) continue;
      const matches = entries.filter(entry => entry.type === "settle" && entry.key === child.key &&
        entry.fingerprint === start.fingerprint && entry.result?.runId === child.runId);
      for (const { result } of matches) {
        const row = result.results?.length === 1 ? result.results[0] : undefined;
        if (!result.ok || result.agent !== child.agent || result.key !== child.key || row?.agent !== child.agent ||
            row.exitCode !== 0 || [result, row].some(item => item.error || item.stopped || item.interrupted ||
              item.detached || item.timedOut || item.outputPartial || item.terminalOutcome || item.outputSaveError) ||
            typeof row.task !== "string" || typeof result.output !== "string" || Buffer.byteLength(result.output) > 61440)
          continue;
        let request, receipt;
        try { request = JSON.parse(row.task); receipt = JSON.parse(result.output); validateExpected(request.expected); }
        catch { continue; }
        if (request.missionPath !== missionPath || `arch:${request.consultation}` !== scope || receipt.stale ||
            receipt.identity?.root !== root || typeof receipt.identity.storeId !== "string" ||
            (request.identity && request.identity.root !== root))
          continue;
        const storeId = receipt.identity.storeId;
        const key = `${storeId}:${receipt.head}`;
        if (request.observe === true) {
          if (receipt.recovered === true && typeof request.identity?.storeId === "string" &&
              request.identity.storeId !== storeId && hash(receipt.head) &&
              receipt.count === request.expected.count && Number(child.key.match(/^ledger-observe-(\d+)/)?.[1]) === receipt.count)
            recoveries.set(key, { ...request.expected, storeId: request.identity.storeId });
          continue;
        }
        const seq = request.expected.count + 1, prev = request.expected.head;
        const { kind, round, body } = request.record ?? {};
        // A transition can commit its new genesis after restoring the prior scope.
        if (request.identity && request.identity.storeId !== storeId &&
            !(seq === 1 && kind === "admission" && body?.priorDecision)) continue;
        if (seq > expected.count + 1 || !validRecord(kind, round, seq) || receipt.count !== seq ||
            Number(child.key.match(/^ledger-(\d+)/)?.[1]) !== seq - 1)
          continue;
        let originals;
        try { if (kind === "round") originals = archiveOriginals(body); }
        catch { continue; } // This native request cannot prove the corresponding stored row.
        const record = { seq, kind, prev, body: { round, missionPath, body, ...(originals ? {originals} : {}) } };
        const digest = ledgerDigest(scope, record);
        if (digest === receipt.head) candidates.set(key, { ...record, digest });
      }
    }
  }
  function prove({ count, head, storeId }, visited = new Set()) {
    const suffix = [];
    for (let seq = count; seq > 0; seq--) {
      const key = `${storeId}:${head}`;
      const row = candidates.get(key);
      if (row?.seq !== seq) {
        const earlier = recoveries.get(key);
        if (earlier?.count !== seq || visited.has(key)) throw missing();
        visited.add(key);
        const prefix = rebindRecords(scope, prove(earlier, visited), earlier.storeId, storeId);
        if (prefix.at(-1)?.digest !== head) throw missing();
        return [...prefix, ...suffix.reverse()];
      }
      suffix.push(row);
      head = row.prev;
    }
    if (head !== null) throw missing();
    return suffix.reverse();
  }
  const prefix = prove({ ...expected, storeId: identity.storeId });
  // A native success may have been journaled immediately before the lost cursor save.
  const suffix = [...candidates.entries()].filter(([key, row]) =>
    key.startsWith(`${identity.storeId}:`) && row.seq === expected.count + 1 && row.prev === expected.head);
  if (suffix.length > 1) throw missing();
  return suffix.length ? [...prefix, suffix[0][1]] : prefix;
}

function recoverLedger(cwd, scope, missionPath, expected, identity, decisionDigest) {
  const store = new PitakoStore(cwd);
  const chain = nativeRecoveryRecords(missionPath, scope, expected, identity, store.root);
  if (decisionDigest !== undefined) decisionAt(chain.slice(0, expected.count), decisionDigest);
  const current = store.verifyForWrite(validateRecords);
  const records = rebindRecords(scope, chain, identity.storeId, current.storeId);
  const target = new PitakoStore(cwd, () => null, current);
  let head = null;
  for (const { seq, kind, body, digest } of records) {
    const genesis = seq === 1;
    const result = target.commit(scope, head, `${kind}:${seq}`,
      canonicalDigest({ missionPath: body.missionPath, kind, round: body.round, body: body.body }),
      () => ({ kind, body }), { admit: genesis, restore: genesis });
    if (result.outcome === "superseded") throw new StoreError("superseded", "Architecture consultation was superseded.");
    if (!["appended", "replay"].includes(result.outcome) || result.head?.hash !== digest)
      throw new Error("Architecture ledger integrity failure: native replay conflicts with the restored scope.");
    head = result.head;
  }
  const pinned = records[expected.count - 1];
  return { identity: current, head: { seq: pinned.seq, hash: pinned.digest } };
}

// Reconstruct the old pin from native originals and apply the same rebind as
// recovery. A storeId substitution alone cannot prove the historical digests.
export function memoReceiptHistory(cwd, missionPath, consultation, gate, pin, items) {
  const scope = scopeFor(consultation);
  const store = new PitakoStore(cwd);
  const { identity, records } = store.readRecords(scope, undefined, true);
  validateRecords(scope, records);
  boundMission(records, missionPath);
  const { seq, storeId } = pin.store;
  const failure = () => new Error("Architecture ledger integrity failure: memo receipt correspondence failed.");
  const row = records[seq - 1];
  const closed = row?.kind === "round" && closedRoundProjection([row], identity);
  const memo = closed?.dispatch;
  if (storeId === identity.storeId || memo?.controlOutput?.action !== "finish" ||
      gate !== `v${memo.revision}-memo-${memo.key}-a${memo.attempt}-a1` ||
      !items.some(item => item.id === memo.originalId && item.store?.seq === seq))
    throw failure();
  const chain = nativeRecoveryRecords(missionPath, scope, { count: seq, head: pin.digest }, { storeId }, identity.root).slice(0, seq);
  const rebound = rebindRecords(scope, chain, storeId, identity.storeId);
  if (rebound.some((record, index) => record.digest !== records[index].digest)) throw failure();
  return items.map(item => {
    if (!item.store) return item;
    const current = records[item.store.seq - 1], historical = chain[item.store.seq - 1];
    const original = current?.body.body.originals?.find(entry => entry.id === item.id);
    if (item.store.scope !== scope || item.store.storeId !== identity.storeId ||
        current?.digest !== item.digest || !historical || current.kind !== "round" ||
        (original?.key ?? original?.id.split(".")[2]) !== item.key ||
        !Object.hasOwn(current.body.originals ?? {}, item.id) ||
        canonicalDigest(current.body.originals[item.id]) !== original.digest)
      throw failure();
    return { ...item, store: { ...item.store, storeId }, digest: historical.digest };
  });
}

export function verifyLedger(missionPath, consultation, expected, cwd = process.cwd()) {
  validateExpected(expected);
  if (expected.count === 0) return [];
  const scope = scopeFor(consultation);
  const { records } = new PitakoStore(cwd).readRecords(scope, storeHead(expected));
  validateRecords(scope, records);
  boundMission(records, missionPath);
  return records.map(row => ({ seq: row.seq, prev: row.prev, kind: row.kind, round: row.body.round, body: row.body.body }));
}

function architectureRetryPredecessors(prefix) {
  const predecessors = new Map();
  for (const row of prefix) {
    if (row.kind !== "context") continue;
    const body = row.body.body;
    const kind = body.validationRetry ? "validationRetry" : "factualRetry";
    for (const original of body.superseded ?? []) {
      if (!body[kind]?.originalIds.includes(original.id)) continue;
      if (predecessors.has(original.id))
        throw new Error(`Architecture ledger integrity failure: conflicting retries for ${original.id}.`);
      predecessors.set(original.id, {kind, original});
    }
  }
  return predecessors;
}

/** Project context from a verified, pinned prefix; never read or publish ledger rows here. */
export function pinnedArchitectureContext(prefix, identity, decisionDigest, slots = [], retryPredecessors = architectureRetryPredecessors(prefix)) {
  const context = activeContext(prefix, identity);
  const closedRound = decisionDigest === undefined ? undefined : closedRoundProjection(prefix, identity);
  const decisionRecord = prefix.findLast(row => ["admission", "decision"].includes(row.kind));
  const carried = decisionRecord?.kind === "decision" && !prefix.slice(decisionRecord.seq).some(row => row.kind === "round")
    ? decisionRecord.body.body.prior?.originals?.filter(item => item.round === decisionRecord.body.round) : undefined;
  const retry = prefix.findLast(row => row.kind === "context" && row.body.body.factualRetry)?.body.body.factualRetry;
  const predecessorIds = new Set(slots.flatMap(({association: {consultation, revision, key, attempt}}) =>
    predecessorKey(key) && attempt > 1 ? [`${consultation}.v${revision}.${key}.a${attempt - 1}`] : []));
  // Only immediate predecessors belong in the bounded observer receipt.
  const correctionPredecessors = [...predecessorIds].map(id => retryPredecessors.get(id)).filter(Boolean);
  return { ...(Object.keys(context).length ? { context } : {}),
    ...(decisionDigest !== undefined ? { decision: decisionAt(prefix, decisionDigest) } : {}),
    ...(closedRound === undefined ? {} : { closedRound }),
    ...(carried === undefined ? {} : { carried }),
    ...(correctionPredecessors.length ? { correctionPredecessors } : {}),
    ...(retry === undefined ? {} : { retry: {consultation: retry.consultation, revision: retry.revision, originalIds: retry.originalIds, authorization: true} }) };
}

/** Only the architecture runtime agent calls this writer; it never writes a file ledger. */
export function appendLedger(request, cwd = process.cwd()) {
  const { missionPath, consultation, expected, record, observe, memo, identity, decisionDigest, slots, steering, adoptHuman } = request;
  const scope = scopeFor(consultation);
  validateMissionPath(missionPath);
  validateExpected(expected);
  const names = `${adoptHuman === undefined ? "" : "adoptHuman,"}consultation,${decisionDigest === undefined ? "" : "decisionDigest,"}expected,${identity === undefined ? "" : "identity,"}`
    + (observe === true ? `${memo === undefined ? "" : "memo,"}missionPath,observe${slots === undefined ? "" : ",slots"}${steering === undefined ? "" : ",steering"}` : "missionPath,record");
  if (!keys(request, names) || (identity !== undefined && (!keys(identity, "root,storeId") ||
      typeof identity.root !== "string" || typeof identity.storeId !== "string")))
    throw new Error("Invalid architecture ledger request.");
  if (observe === true ? record !== undefined :
      !keys(record, "body,kind,round") || !validRecord(record.kind, record.round, expected.count + 1))
    throw new Error("Invalid architecture ledger request.");
  if (memo && (observe !== true || !keys(memo, "digest,path") || !hash(memo.digest)))
    throw new Error("Invalid memo reference.");
  if (decisionDigest !== undefined && (observe !== true || !hash(decisionDigest)))
    throw new Error("Invalid architecture decision reference.");
  if (adoptHuman !== undefined && (!decisionDigest || !(adoptHuman === true || hash(adoptHuman))))
    throw new Error("Invalid architecture answer adoption request.");
  if (steering !== undefined && (!decisionDigest || !slots || !keys(steering, "round,saved") ||
      !Array.isArray(steering.saved) || steering.saved.length > 3 ||
      steering.saved.some(item => !keys(item, "key,originalId,state"))))
    throw new Error("Invalid architecture steering observation.");
  if (slots !== undefined && (!decisionDigest || !Array.isArray(slots) || slots.length > 16 || slots.some(slot =>
      !keys(slot, slot.validationLimits === undefined ? "association,digest,runId,terminal" : "association,digest,runId,terminal,validationLimits") ||
      !validValidationLimits(slot.validationLimits) ||
      !keys(slot.association, "attempt,consultation,key,phase,producer,revision,round") ||
      slot.association.consultation !== consultation || !Number.isSafeInteger(slot.association.revision) ||
      !Number.isSafeInteger(slot.association.attempt) || !/^[\w-]{1,36}$/.test(slot.association.key) ||
      !(slot.digest === null || hash(slot.digest)) || !(slot.runId === null || typeof slot.runId === "string"))))
    throw new Error("Invalid architecture slot observation.");
  let store = new PitakoStore(cwd, () => null, identity);
  let pinned = { scope, head: storeHead(expected) }, current, recovered = false;
  const fresh = observe !== true && record.kind === "admission";
  const prior = fresh ? record.body?.priorDecision : undefined;
  let priorScope;
  if (prior !== undefined) {
    if (!identity || !keys(prior, "consultation,digest,head") || prior.consultation === consultation || !hash(prior.digest))
      throw new Error("Invalid prior architecture decision reference.");
    validateExpected(prior.head);
    if (prior.head.count === 0) throw new Error("Invalid prior architecture decision reference.");
    priorScope = scopeFor(prior.consultation);
    // The cursor-bound constructor already checked cwd. Verify the actual
    // store even on replacement, including a possible committed admission.
    store = new PitakoStore(cwd);
  }
  const verifyAndApply = () => {
    current = store.verifyForWrite(validateRecords, fresh ? undefined : pinned);
    return applyLedgerRequest(request, store, pinned, current, fresh, priorScope, false, cwd);
  };
  try {
    // Use the verified chains again for this call's tip read and commit, not across native calls.
    return priorScope ? verifyAndApply() : store.withSessionSync(verifyAndApply);
  } catch (error) {
    if (current || !lostStore(error)) throw error;
    if (priorScope && error.recovery) current = error.recovery;
    else {
      if (!observe || memo || !identity) throw error;
      const restored = recoverLedger(cwd, scope, missionPath, expected, identity, decisionDigest);
      current = restored.identity;
      pinned = { scope, head: restored.head };
      store = new PitakoStore(cwd, () => null, current);
      recovered = true;
    }
  }
  return applyLedgerRequest(request, store, pinned, current, fresh, priorScope, recovered, cwd);
}

function applyLedgerRequest(request, store, pinned, current, fresh, priorScope, recovered, cwd) {
  const { missionPath, consultation, expected, record, observe, memo, identity, decisionDigest, slots, steering, adoptHuman } = request;
  const { scope } = pinned;
  const prior = record?.body?.priorDecision;
  if (priorScope) store = new PitakoStore(cwd, () => null, current);
  const tip = store.readRecords(scope, undefined, !fresh);
  boundMission(tip.records, missionPath);
  if (observe) {
    const pendingKind = tip.records[expected.count]?.kind;
    const prefix = tip.records.slice(0, expected.count);
    if (adoptHuman !== undefined) {
      decisionAt(prefix, decisionDigest);
      const adopted = humanAdoption(tip.records, expected.count, adoptHuman, current, consultation, missionPath, steering, expected.head);
      if (adopted) return {...adopted, identity: current, ...(recovered ? {recovered: true} : {})};
    }
    const retryPredecessors = architectureRetryPredecessors(prefix);
    const context = pinnedArchitectureContext(prefix, current, decisionDigest, slots, retryPredecessors);
    const observation = slots === undefined ? undefined : observeSlots(missionPath, current.root, slots, retryPredecessors, pinnedDirectorRunId(prefix));
    let steeringResult, inferredSteering;
    if (steering !== undefined) {
      const peers = slots.filter(slot => slot.association.phase === "architecture-perspective" &&
        slot.association.round === steering.round && !predecessorKey(slot.association.key));
      const reports = peers.flatMap(slot => observation.native.filter(({entry}) => entry.key === slot.association.key && entry.round === steering.round && entry.runId && entry.digest && entry.relativePath));
      const refs = reports.map(({entry}) => ({key: entry.key, runId: entry.runId,
        path: `${entry.artifactRoot}/${entry.relativePath}`, digest: entry.digest}));
      const confirmed = reports.filter(({entry}) => peers.some(slot => slot.runId === entry.runId));
      const source = confirmed.length === 1 && confirmed[0].entry.sufficient && confirmed[0];
      const saved = steering.saved.length ? steering.saved : source
        ? peers.filter(({association}) => association.key !== source.entry.key)
          .map(({association}) => ({key: association.key, originalId: source.entry.id})) : [];
      if (!steering.saved.length && saved.length)
        inferredSteering = saved.map(item => ({...item, round: steering.round, state: "intended"}));
      const intentions = saved.map(({key, originalId}) => {
        const original = refs.find(ref => reports.some(({entry}) => entry.id === originalId && entry.key === ref.key));
        if (!original) throw new Error("Architecture ledger integrity failure: invalid steering intention.");
        return {key, original: original.key, digest: canonicalDigest({head: expected.head, round: steering.round, key, original})};
      });
      if (peers.length) steeringResult = observeSteering(missionPath, current.root, expected.head,
        {round: steering.round, keys: peers.map(slot => slot.association.key), refs, intentions});
    }
    let excerpt;
    if (memo) {
      const value = JSON.parse(readFileSync(safePath(memo.path), "utf8"));
      if (canonicalDigest(value) !== memo.digest || typeof value.memo !== "string") throw new Error("Memo digest/content mismatch.");
      excerpt = value.memo.slice(0, 240);
    }
    return { ...anchor(pinned.head), identity: current, ...(recovered ? { recovered: true } : {}),
      ...context,
      ...observation,
      ...(inferredSteering === undefined ? {} : {inferredSteering}),
      ...(steeringResult === undefined ? {} : { steering: steeringResult }),
      ...(pendingKind ? { pendingKind } : {}), ...(excerpt !== undefined ? { excerpt } : {}) };
  }
  const { kind, round, body } = record;
  // On replay the verified genesis and its request digest already pin this
  // admission. Do not try to restore a prior scope that it has superseded.
  if (priorScope && !tip.records.length) {
    let priorHead = storeHead(prior.head), records;
    if (current.storeId === identity.storeId) {
      try {
        records = store.readRecords(priorScope, priorHead).records;
      } catch (error) {
        if (!lostStore(error)) throw error;
        // Only a writer may quarantine a missing pin or a damaged chain.
        try {
          store.verifyForWrite(validateRecords, { scope: priorScope, head: priorHead });
          records = store.readRecords(priorScope, priorHead).records;
        } catch (failure) {
          if (!lostStore(failure)) throw failure;
        }
      }
    }
    if (!records) {
      const restored = recoverLedger(cwd, priorScope, missionPath, prior.head, identity, prior.digest);
      store = new PitakoStore(cwd, () => null, restored.identity);
      records = store.readRecords(priorScope, restored.head).records;
    }
    boundMission(records, missionPath);
    if (decisionAt(records, prior.digest).snapshot.brief.trim() === body.currentDecision.snapshot.brief.trim())
      throw new Error("A continuation cannot reset the same decision.");
  }
  const opKey = `${kind}:${expected.count + 1}`;
  const {pinnedDirectorLineage} = priorScope && body.directorRunId
    ? observeSlots(missionPath, current.root, [], undefined, body.directorRunId) : {};
  const originals = kind === "round" && !tip.records.some(row => row.seq === expected.count + 1)
    ? archiveOriginals(body, tip.records) : undefined;
  const committed = store.commit(scope, pinned.head, opKey, canonicalDigest({ missionPath, kind, round, body }),
    () => ({ kind, body: { round, missionPath, body, ...(originals === undefined ? {} : {originals}) } }), { admit: fresh });
  if (committed.outcome === "superseded")
    throw new StoreError("superseded", "Architecture consultation was superseded.");
  if (committed.outcome === "replay-differs") throw new Error("Architecture ledger publication conflict.");
  if (committed.outcome === "stale") {
    const {records} = store.readRecords(scope, committed.head, true);
    const suffix = records.slice(expected.count);
    const latest = suffix.findLast(row => row.kind === "decision" || row.kind === "round");
    const body = latest?.body.body;
    const recoveredDecision = records.findLast(row => row.kind === "decision" || row.kind === "admission")?.body.body.currentDecision;
    const closed = latest?.kind === "round" && body.comparison !== "failed" ? closedRoundProjection(records, committed.identity) : undefined;
    const source = latest?.kind === "decision" ? body.prior : body;
    const changes = suffix.filter(row => row.seq > (latest?.seq ?? 0) && row.kind === "context");
    const retry = changes.findLast(row => row.body.body.factualRetry)?.body.body;
    const answered = changes.findLast(row => row.body.body.humanAnswers)?.body.body.humanAnswers;
    return { ...anchor(committed.head), identity: committed.identity, stale: true, P: {
      ...(recoveredDecision ? { decision: {revision: recoveredDecision.revision, digest: canonicalDigest(recoveredDecision)} } : {}),
      ...(source ? { rounds: source.rounds, validRounds: source.validRounds, directorRunId: source.directorRunId,
        prepareAttempt: source.cursor?.prepareAttempt, closed } : {}),
      context: activeContext(records, committed.identity),
      ...(answered ? { answered: {round: answered.round, revision: answered.revision} } : {}),
      contextRound: Math.max(0, ...changes.map(row => row.body.round)),
      callerEvidence: changes.some(row => row.body.body.callerEvidence),
      validationRetry: changes.some(row => row.body.body.validationRetry),
      ...(retry ? { retry: retry.superseded.map(({key, attempt}) => ({key, attempt})) } : {}),
    } };
  }
  const closedRound = kind === "round" ? closedRoundProjection([{
    kind, body: committed.result, scope, seq: committed.head.seq, digest: committed.head.hash,
  }], committed.identity) : undefined;
  return { ...anchor(committed.head), identity: committed.identity,
    ...(pinnedDirectorLineage ? {pinnedDirectorLineage} : {}),
    ...(closedRound === undefined ? {} : { closedRound }) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const output = JSON.stringify(appendLedger(readRequest(readFileSync(0, "utf8"))));
    if (Buffer.byteLength(output) > 61440) throw new Error("Architecture ledger receipt exceeds 61440 bytes.");
    process.stdout.write(output + "\n");
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: "ledger-integrity", reason: String(error.message).slice(0, 1024),
      ...(error instanceof StoreError ? { code: error.code, recovery: error.recovery } : {}) }) + "\n");
    // A busy response is part of the writer protocol; native failures still veto retry.
    if (!(error instanceof StoreError && error.code === "store-busy")) process.exitCode = 1;
  }
}
