import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { openBoard, viewBudget } from "../extensions/board/store.ts";
import { canonicalDigest } from "../extensions/canonical.mjs";
import { EXECUTE_STATE_VERSION, executionStatePath } from "../extensions/execute-state.ts";
import { readExecuteIntentContext } from "../extensions/execute-intent.ts";
import { PitakoStore, StoreError } from "../extensions/pitako-store.ts";
import { executionResource } from "../extensions/plan-execute.ts";
import { SPEC_SECTIONS } from "../extensions/spec-plans.ts";
import { baselineHistory, closeInputHistory, commitExecute, committedIntent, executeProjection, executeStore, isLedgerIntegrityError, storedGateEvidence, withExecuteStore } from "../skills/execute/ledger.mjs";
import { A_max, EXECUTE_TRANSPORT_MAX } from "../skills/execute/budget.ts";
import { boardView, postWorkerKnowledge, readWorkerOriginal, type GateResult } from "../skills/execute/loop.ts";
import { closeContinuation, recordBaselineInput, resolveStoredGroupedInput, runOperation, taskDeltaIntents, transportOutput } from "../skills/execute/loop-io.mjs";
import { pitakoAgentFamily } from "../skills/agent-names.mjs";
import { createJiti } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/jiti-loader.js";
import { runWorkflowScript } from "../node_modules/pi-subagents/src/workflows/scripted-workflow.js";
import { continuationCodec, executeControllerFixture, executeField, executeRecord } from "./fixtures/execute-workflow.ts";

const { fixture } = executeControllerFixture();
const a1 = "invoke-human-1.l1.t1.a1";
const a2 = "invoke-human-1.l1.t1.a2";
const a3 = "invoke-human-1.l1.t1.a3";
const acceptanceGate = "invoke-human-1.l2.acceptance.gate";
const incompatible = "execute-continuation-incompatible";
const { encodeContinuation, decodeLoopIOOutput } = continuationCodec();

const closeRequests = Array.from({ length: 70 }, (_, i) => ({
  v: 1, invocation: "human-1", requestId: "\\".repeat(240) + i,
  taskId: `unselected-${i}`, kind: "cancel", origin: "main", at: 1,
}));

const humanPosts = Array.from({ length: 6 }, (_, i) => ({
  id: i + 1, type: "HUMAN", content: (`Accepted ruling ${i}. `).padEnd(850, "h") + `view-${i}-sentinel`,
}));

function repairFixture({ pagedClose = false, failingTails, publishKnowledge = false }:
  { pagedClose?: boolean; failingTails?: number; publishKnowledge?: boolean } = {}) {
  const posts = [...humanPosts];
  // An incident-size view, eight gates and two worker originals occupy separate wire fields.
  const host = fixture(undefined, {
    humanPosts: posts,
    gateTail: (key, id) => {
      if (failingTails === undefined) return publishKnowledge ? "Gate diagnostic" : undefined;
      if (key === acceptanceGate && id === "excepted") return finalTail;
      if (key !== `${a2}.gate` && key !== `${a3}.gate`) return;
      const index = Number(id.slice("gate-".length));
      if (index < failingTails) return escapeHeavyTail(key, id);
      if (index === 7 && !failingTails) return reviewTail;
      return "Gate diagnostic";
    },
  });
  host.setLimit(failingTails === 0 ? 2 : 1);
  host.setTaskGatePass((key, gate) => {
    const index = Number(gate.slice("gate-".length));
    if (key === `${a2}.gate`) return index >= Math.max(1, failingTails ?? 0);
    if (key === `${a3}.gate`) return index >= (failingTails ?? 0);
    return !(failingTails !== undefined && key === `${a1}.gate` && index === 7);
  });
  host.setRespond(async (request, normal) => {
    if (publishKnowledge && [`${a1}.gate`, `${a2}.gate`].includes(request.key)) {
      const { operation, ...wire } = JSON.parse(request.task);
      const input = wire.refs ? resolveStoredGroupedInput(operation, wire) : wire;
      const board = await openBoard(path.join(host.root, "board.sqlite"));
      try {
        const topic = board.ensureOwnedTopic(host.root, "spec", { title: "Repair Board" });
        postWorkerKnowledge(board, host.root, topic.id, input, readWorkerOriginal(input).value.knowledge);
        const published = boardView(board, host.root, topic.id, { taskId: input.task.id,
          maxBytes: viewBudget(Buffer.byteLength(JSON.stringify(humanPosts))) }).posts;
        posts.splice(0, posts.length, ...humanPosts, ...published.map(post => ({ ...post, id: post.id + humanPosts.length })));
      } finally { board.close(); }
    }
    const result = normal();
    if (pagedClose && request.agent === "pitako.request-observer") {
      const { cursor } = JSON.parse(request.task);
      if (request.key.startsWith(`${a2}.close.`) || cursor > 0) {
        const page = JSON.parse(result.output!);
        result.output = JSON.stringify({ ...page, requests: closeRequests.slice(cursor) });
      }
    }
    if (failingTails === 0 && request.key === acceptanceGate) {
      const receipt = JSON.parse(result.output!);
      Object.assign(receipt.gates[1], { status: "fail", exit: 1 });
      result.output = JSON.stringify(receipt);
    }
    if (request.agent === "pitako.execution-director") {
      const task = result.structuredOutput.changes[0]?.task;
      if (task) task.gates = Array.from({ length: 8 }, (_, i) => ({ ...task.gates[0], id: `gate-${i}` }));
      if (failingTails === 0 && result.structuredOutput.acceptance) {
        const acceptance = result.structuredOutput.acceptance;
        acceptance.push({ ...acceptance[0], id: "excepted", exception: { humanRef: 1, reason: "Accepted ruling 0" } });
      }
    }
    // Preserve the two incident-sized originals; a3 is a new synthetic worker.
    if (request.agent === "pitako.worker" && request.key !== a3) {
      const number = Number(request.key.at(-1));
      result.structuredOutput.work = `a${number}-work-sentinel`;
      result.structuredOutput.knowledge = publishKnowledge && request.key === a1 ? {
        findings: Array.from({ length: 8 }, (_, i) =>
          (i === 7 ? "" : String(i).repeat(1410)) + `a1-finding-${i}-sentinel`),
        handoff: "k".repeat(1840) + "a1-handoff-sentinel",
      } : {
        findings: Array.from({ length: 8 }, (_, i) =>
          `a${number}-finding-${i}-sentinel`.padEnd(number === 1 ? 1450 : 1030, String(i))),
        handoff: `a${number}-handoff`.padEnd(1900, "k"),
      };
    }
    if (failingTails === undefined && request.key.endsWith(".a1.task-synthesis")) {
      Object.assign(result.structuredOutput, {
        correctness: { verdict: "Required change not implemented", score: 8, findings: [{
          summary: "Required error path remains open", evidence: "src/change1.ts:1",
          introducedByDelta: false, affectsTask: true,
        }] },
        diagnosis: "Repair the error path confirmed by the synthesis",
      });
    }
    return result;
  });
  return host;
}

const escapeHeavyTail = (key: string, id: string) => `${key}/${id}: `.padEnd(2048, "\\\"\n");
// Longer than the fold prefix, but small enough for the six-post gate to stay unpacked.
const reviewTail = "Focused gate diagnostics: ".padEnd(144, "r") + "review-tail-end";
const finalTail = escapeHeavyTail(acceptanceGate, "excepted");

test("baseline transport binds a complete slot intent prefix without carrying one body or reference per attempt", async () => {
  const host = fixture();
  host.setSaveObserver(cursor => {
    if (cursor.action?.role === "worker" && cursor.action?.runId === null)
      throw new Error("Cut after the first committed intent");
  });
  const halted = await host.execute();
  expect(halted.reason).toContain("Essential persistence failed");
  const invocation = host.current().invocation;
  const { store, scope } = executeStore(host.root, invocation);
  const first = store.readRecords(scope).records.find(row => row.opKey === `intent:${a1}`)!;
  const body = first.body as Parameters<typeof committedIntent>[0];
  const candidate = body.baseline!;
  const attempt = (number: number) => ({ ...body, attempt: number, key: a1.replace(/1$/, String(number)) });
  const request = (number: number, through: { seq: number; digest: string } | null) => ({
    intent: attempt(number), continuation: { version: EXECUTE_STATE_VERSION,
      attempt: { number, key: attempt(number).key }, results: [], intentions: [], taskState: null, view: null,
      taskFrame: { taskId: body.taskId, intents: { through } } },
  });
  const baseline = (number: number, through: { seq: number; digest: string }) => {
    const input = request(number, through);
    recordBaselineInput(input);
    const intent = committedIntent(input.intent, candidate);
    const { P, head, identity, records } = store.read(scope, { seq: intent.seq, hash: intent.digest });
    const source = baselineHistory(records.find(row => row.opKey === `operation:${input.intent.key}.baseline`)!)!;
    return { intent, source, raw: transportOutput("baseline", { P, head, storeId: identity.storeId, candidate, intent }) };
  };
  const firstRef = { seq: first.seq, digest: first.digest };
  const one = baseline(2, firstRef);
  const through = one.intent;
  const many = baseline(3, through);
  const receipt = JSON.parse(many.raw);
  const packet = receipt.P.prompt.execution.continuation;
  expect(packet.history).toEqual(many.source.ref);
  for (const field of ["results", "intentions", "taskState", "view", "taskFrame"]) expect(packet).not.toHaveProperty(field);
  const { decodeLoopIOOutput } = continuationCodec(undefined, [many.source]);
  expect(decodeLoopIOOutput(receipt).P.prompt.execution.continuation).toEqual(request(3, through).continuation);
  // Only ordinary position/sequence widths can grow, not the retained set.
  expect(Buffer.byteLength(many.raw)).toBeLessThanOrEqual(Buffer.byteLength(one.raw) + 32);
  expect(taskDeltaIntents({ root: host.root, invocation, key: attempt(3).key, intents: { through: many.intent } }))
    .toEqual(Array.from({ length: 3 }, (_, i) => attempt(i + 1)));
  const before = store.readRecords(scope).head;
  for (const invalid of [firstRef, { ...many.intent, digest: "f".repeat(64) }, { ...many.intent, seq: before!.seq + 10 }, null]) {
    expect(() => recordBaselineInput(request(4, invalid)))
      .toThrow(expect.objectContaining({ code: "execute-continuation-integrity" }));
    expect(store.readRecords(scope).head).toEqual(before);
  }
});

test("baseline request snapshots stay compact and recovery resolves the exact committed pages", async () => {
  const host = fixture();
  host.setSaveObserver(cursor => {
    if (cursor.action?.role === "worker" && cursor.action?.runId === null)
      throw new Error("Cut after the first committed intent");
  });
  expect((await host.execute()).reason).toContain("Essential persistence failed");
  const { root } = host, { invocation } = host.current();
  const { store, scope } = executeStore(root, invocation);
  const first = store.readRecords(scope).records.find(row => row.opKey === `intent:${a1}`)!;
  const source = first.body as Parameters<typeof committedIntent>[0];
  const { association, amendments, admissionBinding } = host.admitted() as {
    association: { missionId: string; missionPath: string; sourceRefs: unknown[] }; amendments: unknown[]; admissionBinding: string;
  };
  const requests = Array.from({ length: 102 }, (_, i) => ({
    v: 1, invocation, requestId: `observed-request-${i}`, taskId: `excluded-${i}`,
    kind: i % 2 ? "cancel" : "delete", origin: "main", at: i,
  }));
  const page = (requests: unknown[], next: number | null = null) => ({ version: 1, ok: true, invocation, requests, next });
  const observe = (cursor: number, result: ReturnType<typeof page>, observation?: object) => {
    const digest = canonicalDigest(result);
    const key = observation ? `${a2}.requests-20` : null;
    commitExecute(root, invocation, key ? `requests:${key}:${cursor}` : `requests:${cursor}:${digest}`,
      observation ? canonicalDigest({ invocation, cursor, observation }) : digest,
      "observation", { operation: "requests", result, ...(observation ? { observation } : {}) });
  };
  const input = (key: string, requests: object) => ({
    intent: { ...source, key, attempt: Number(key.at(-1)) },
    continuation: { version: EXECUTE_STATE_VERSION, attempt: { key }, view: { posts: [] }, requests },
  });
  const baseline = (key: string, snapshot: ReturnType<typeof page>) => {
    const summary = { count: snapshot.requests.length, cursor: 0, next: snapshot.next, digest: canonicalDigest(snapshot) };
    const request = input(key, summary);
    recordBaselineInput(request);
    const intent = committedIntent(request.intent, source.baseline!);
    const { P, head, identity, records } = store.read(scope, { seq: intent.seq, hash: intent.digest });
    const operation = records.find(row => row.opKey === `operation:${key}.baseline`)!;
    const wire = transportOutput("baseline", { P, head, storeId: identity.storeId, candidate: source.baseline, intent });
    const packet = JSON.parse(wire).P.prompt.execution.continuation;
    expect(JSON.stringify(packet)).not.toContain("observed-request-");
    const packed = packet.requests;
    expect(packed).toEqual(summary);
    const replay = () => resolveStoredGroupedInput("close", { root, invocation, key: `${key}.recover`, scope,
      storeId: identity.storeId, expectedHead: head,
      refs: { input: { seq: operation.seq, digest: operation.digest }, intent,
        worker: { key, runId: `native-${key}` }, gateFloorMs: 0,
        request: { associationDigest: canonicalDigest(association), admissionBinding, missionId: association.missionId,
          missionPath: association.missionPath, sourceRefs: association.sourceRefs, amendments, specId: "spec" } },
    });
    return { operation, packed, replay };
  };
  observe(0, page(requests.slice(0, 1)));
  const one = baseline(a2, page(requests.slice(0, 1)));
  observe(0, page(requests.slice(0, 60), 60), { key: `${a2}.requests-20`, number: 20,
    input: { seq: one.operation.seq, digest: one.operation.digest } });
  const snapshot = page(requests.slice(0, 100));
  observe(60, page(requests.slice(60, 100)));
  const many = baseline(a3, snapshot);
  // The fixed digest and position fields grow only by the width of the counters.
  expect(JSON.stringify(many.packed).length - JSON.stringify(one.packed).length).toBeLessThanOrEqual(2);
  observe(0, page(requests.slice(0, 101)));
  observe(101, page(requests.slice(101)), { key: `${a2}.requests-20`, number: 20,
    input: { seq: one.operation.seq, digest: "f".repeat(64) } });
  const before = store.readRecords(scope).head;
  expect(one.replay()).toMatchObject({ recovery: { predecessor: { steps: [
    { operation: "apply" }, { operation: "requests", result: page(requests.slice(0, 1)) },
  ] } } });
  expect(many.replay()).toMatchObject({ recovery: { predecessor: { steps: [
    { operation: "apply" }, { operation: "requests", result: snapshot },
  ] } } });
  for (const invalid of [{ ...many.packed, digest: "f".repeat(64) },
    { ...many.packed, count: requests.length, digest: canonicalDigest(page(requests)) }]) {
    expect(() => recordBaselineInput(input(a3.replace(/3$/, "4"), invalid)))
      .toThrow(expect.objectContaining({ code: "execute-continuation-integrity" }));
    expect(store.readRecords(scope).head).toEqual(before);
  }
});

test("look-ahead rejects a transportable repair baseline before its intent, worker or gate", async () => {
  const host = repairFixture();
  let before: ReturnType<PitakoStore["readRecords"]> | undefined;
  host.setLaunchRespond(async (request, normal) => {
    if (request.key !== `${a2}.baseline`) return normal();
    const input = JSON.parse(request.task);
    const { store, scope } = executeStore(host.root, host.current().invocation);
    before = store.readRecords(scope);
    // The raw launch would still fit by itself. It lacks room for the new
    // worker and its gate/close outputs.
    // Revival reason is inline and bounded by the producer to 200 units.
    input.continuation.attempt.revival = { ...input.continuation.attempt.revival, reason: "界".repeat(8000) };
    try {
      const receipt = await runOperation("baseline", input);
      return { ok: true, output: transportOutput("baseline", receipt) };
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      return { ok: false, output: JSON.stringify({ error: "loop-io", reason: error.message, code: error.code }),
        results: [{ exitCode: 1 }] };
    }
  });
  const halt = await host.execute();
  expect(halt).toMatchObject({ status: "blocked", code: "execute-continuation-budget:baseline" });
  expect(halt.reason).toContain("reserved output");
  const { store, scope } = executeStore(host.root, host.current().invocation);
  expect(before).toBeDefined();
  expect(store.readRecords(scope)).toEqual(before!);
  expect(host.launches.some(call => call.key === a2 || call.key.startsWith(`${a2}.gate`))).toBe(false);
  const launches = host.launches.length;
  expect(await host.execute()).toMatchObject({ code: halt.code, reason: halt.reason });
  expect(host.launches).toHaveLength(launches);
  expect(store.readRecords(scope)).toEqual(before!);
});

test("grouped look-ahead measures the prospective folded launch, not the bare intent", async () => {
  const host = repairFixture({ failingTails: 2 });
  host.setLaunchRespond(async (request, normal) => {
    if (request.key === `${a2}.close`) {
      const input = JSON.parse(request.task);
      // Task state and results now come from the committed close input, but
      // recovery provenance still travels inline. It must be sized before a3.
      input.continuation.recoveries = [{ subject: a1, phase: "checkpoint", stage: "observed",
        disposition: "recovered", provenance: ["é".repeat(12_000)] }];
      request.task = JSON.stringify(input);
    }
    return normal();
  });
  const halt = await host.execute();
  expect(halt).toMatchObject({ status: "blocked", code: "execute-continuation-budget:baseline" });
  expect(halt.reason).toContain("reserved output");
  const { store, scope } = executeStore(host.root, host.current().invocation);
  const history = store.readRecords(scope);
  expect(history.records.some(row => row.opKey === `intent:${a2}`)).toBe(true);
  expect(history.records.some(row => row.opKey === `intent:${a3}` ||
    row.kind === "receipt" && executeField(row.body, "key") === `${a2}.close`)).toBe(false);
  expect(host.launches.some(call => call.key === a3 || call.key.startsWith(`${a3}.gate`))).toBe(false);
});

test("the next grouped intent beyond the slot maximum halts without launching its worker", async () => {
  const host = fixture();
  // Passing gates give the first attempt progress, so a3 remains useful and
  // the root really would select a4 instead of ending at the stall threshold.
  host.setTaskGatePass(() => true);
  host.setRespond((request, normal) => request.agent === "pitako.worker"
    ? host.result(request, { status: "continue", work: `Change for ${request.key}`,
      remaining: [`Repair for ${request.key}`], knowledge: { findings: [], handoff: "" } })
    : normal());
  const outcome = await host.execute();
  const nextKey = a1.replace(/1$/, String(A_max + 1));
  expect(outcome).toMatchObject({ status: "blocked", code: "execute-continuation-budget:baseline" });
  expect(outcome.reason).toContain(`Attempt ${A_max + 1} exceeds the slot maximum`);
  expect(host.launches.filter(call => call.agent === "pitako.worker").map(call => call.key)).toEqual([a1, a2, a3]);
  expect(host.launches.some(call => call.key.startsWith(`${nextKey}.gate`))).toBe(false);
  const { store, scope } = executeStore(host.root, host.current().invocation);
  const before = store.readRecords(scope);
  expect(before.records.some(row => row.kind === "receipt" && executeField(row.body, "key") === `${a3}.close`)).toBe(true);
  expect(before.records.some(row => row.opKey === `intent:${nextKey}` ||
    row.opKey === `operation:${nextKey}.baseline`)).toBe(false);
  const launches = host.launches.length;
  expect(await host.execute()).toMatchObject({ code: outcome.code, reason: outcome.reason });
  expect(host.launches).toHaveLength(launches);
  expect(store.readRecords(scope)).toEqual(before);
});

test("the append backstop covers task-review recovery without invalidating an older committed row", async () => {
  const host = fixture();
  host.setLaunchRespond(async (request, normal) => {
    const result = await normal();
    if (request.key === `${a1}.gate`) host.setFailSave(() => true);
    return result;
  });
  expect((await host.execute()).reason).toContain("Essential persistence failed");
  const { root } = host, { invocation } = host.current();
  const { store, scope } = executeStore(root, invocation);
  const before = store.readRecords(scope);
  const operation = before.records.find(row => row.opKey === `operation:${a1}.gate`)!;
  const gate = { seq: operation.seq, digest: operation.digest };
  const gateRow = before.records.find(row => row.opKey === `worker-gate:${a1}.gate`)!;
  const oldProjection = store.read(scope, { seq: gateRow.seq, hash: gateRow.digest }).P;
  // Size a legacy row so P fits the fold on read, but not with the operation reserve.
  const recovery = { gate, delta: { status: "complete", diagnostic: "" } };
  const proof = (body: typeof recovery) => executeProjection([
    ...before.records, { ...before.records.at(-1)!, seq: before.head!.seq + 1, kind: "task-review-recovery", body },
  ]);
  recovery.delta.diagnostic = "a".repeat(EXECUTE_TRANSPORT_MAX - 50 - Buffer.byteLength(JSON.stringify(proof(recovery))));
  expect(Buffer.byteLength(JSON.stringify(proof(recovery)))).toBe(EXECUTE_TRANSPORT_MAX - 50);
  const key = "task-review-recovery:budget-fixture", digest = canonicalDigest(recovery);
  expect(() => commitExecute(root, invocation, key, digest, "task-review-recovery", recovery))
    .toThrow(expect.objectContaining({ code: "execute-continuation-budget:task-review-recovery" }));
  expect(store.readRecords(scope, undefined, true)).toEqual(before);
  expect(store.read(scope, { seq: gateRow.seq, hash: gateRow.digest }).P).toEqual(oldProjection);

  const legacy = new PitakoStore(root, executeProjection);
  const saved = legacy.commit(scope, before.head, key, digest, () => ({ kind: "task-review-recovery", body: recovery }));
  expect(saved.outcome).toBe("appended");
  expect(store.read(scope).P).toEqual(proof(recovery));
  expect(commitExecute(root, invocation, key, digest, "task-review-recovery", recovery)).toMatchObject({
    outcome: "replay", head: saved.outcome === "appended" ? saved.head : undefined,
  });
});

test.each([0, 2, 3, 4, 8])("a3 gate transports a captured a2 pause with %i escape-heavy failing tails", async k => {
  const host = repairFixture({ failingTails: k });
  const outputs = new Map<string, string>();
  host.setLaunchRespond(async (request, normal) => {
    const result = await normal();
    if (!result.ok || pitakoAgentFamily(request.agent) !== "loop-io") return result;
    const { operation } = JSON.parse(request.task);
    if (["gate", "baseline", "close"].includes(operation)) {
      // The controller fixture already serializes grouped close with transportOutput.
      const output = operation === "close" ? result.output! : transportOutput(operation, JSON.parse(result.output!));
      outputs.set(request.key, output);
      if (k > 0 && request.key === `${a3}.gate`) host.setFailSave(() => true);
      return { ...result, output };
    }
    return result;
  });
  host.setSaveObserver(value => {
    if (value.loop?.attempt?.number === 3 && value.action?.role === "worker" && value.action?.runId === null) {
      host.setSaveObserver(undefined);
      throw new Error("Controlled cut before dispatching a3");
    }
  });
  const cut = await host.execute();
  expect(cut.reason).toContain("Essential persistence failed");
  expect(host.launches.some(call => call.key === a3)).toBe(false);
  const a2Close = JSON.parse(outputs.get(`${a2}.close`)!);
  const { store, scope } = executeStore(host.root, host.current().invocation);
  const marker = (key: string) => executeField(store.readRecords(scope).records.find(row =>
    row.kind === "marker" && row.opKey === `worker-gate:${key}.gate`)!.body, "result", "gates") as GateResult[];
  const a2Gates = marker(a2);
  const longFailures = (gates: GateResult[]) => gates.filter(g => g.status === "fail" && Buffer.byteLength(g.tail) === 2048);
  expect(longFailures(a2Gates).map(g => g.tail)).toEqual(Array.from({ length: k }, (_, i) => escapeHeavyTail(`${a2}.gate`, `gate-${i}`)));
  // The fold reads the close's gate marker, not the standalone gate result.
  const { records } = store.readRecords(scope, a2Close.head);
  const closeRow = records.find(row => row.kind === "receipt" && executeField(row.body, "key") === `${a2}.close`)!;
  const history = closeInputHistory(closeRow, records)!;
  const closed = decodeLoopIOOutput(a2Close, [history]).P.prompt.execution.foldedContinuation;
  expect(closed.seal).toMatchObject({ kind: "pause", outcome: "sealed" });
  expect(closed.checkpoint.key).toBe(a3);
  if (k === 8) {
    expect({ taskState: closed.taskState, results: closed.results }).toEqual(history.facts);
    expect(() => decodeLoopIOOutput(a2Close)).toThrow(expect.objectContaining({ code: "execute-continuation-integrity" }));
    const changed = { ...history, facts: { ...history.facts, results: [] } };
    expect(() => decodeLoopIOOutput(a2Close, [changed])).toThrow(expect.objectContaining({ code: "execute-continuation-integrity" }));
  }
  const gateRef = executeField(closeRow.body, "continuation", "gate") as { seq: number; digest: string };
  const closeGate = records.find(row => row.kind === "marker" && row.seq === gateRef.seq && row.digest === gateRef.digest)!;
  expect(executeField(closeGate.body, "result", "receipt", "gates")).toEqual(a2Gates);
  const truncated = a2Gates.map(g => ({ ...g, tail: g.tail.slice(0, 128) }));
  expect(closed.gate.receipt.gates).toEqual(truncated);
  const outcome = await host.execute();
  if (k === 0) expect(outcome.status, outcome.reason).toBe("complete");
  else expect(outcome.reason).toContain("Essential persistence failed");
  const a3Task = host.launches.find(call => call.key === a3)!.task;
  const continuation = JSON.parse(a3Task.split("TASK CONTINUATION (data):\n")[1]!.split("\n")[0]!);
  expect(continuation.gateFailures).toBe(a2Gates.filter(g => g.status === "fail")
    .map(g => `${g.id}: fail; ${g.logRef}; ${g.tail.slice(0, 128)}`).join("\n"));
  const a3Gate = outputs.get(`${a3}.gate`)!;
  expect(a3Gate, outcome.reason).toBeDefined();
  expect(Buffer.byteLength(a3Gate)).toBeLessThanOrEqual(61_440);
  expect(continuation.handoff).toBe("a2-handoff".padEnd(1900, "k"));
  const unit = records.find(row => row.kind === "ledger" &&
    (executeField(row.body, "entries") as any[]).some(entry => entry.kind === "unit"))!;
  const a1Knowledge = (executeField(unit.body, "entries") as any[]).find(entry => entry.kind === "unit")
    .body.frame.workerKnowledge[a1];
  const a2Knowledge = executeField(closeGate.body, "workerOriginal", "value", "knowledge") as { findings: string[] };
  for (const [attempt, knowledge] of [[1, a1Knowledge], [2, a2Knowledge]] as const)
    for (let i = 0; i < 8; i++) {
      const sentinel = `a${attempt}-finding-${i}-sentinel`;
      expect(knowledge.findings[i]).toContain(sentinel);
      expect(a3Gate).not.toContain(sentinel);
    }
  for (let i = 0; i < humanPosts.length; i++) {
    const sentinel = `view-${i}-sentinel`;
    expect(a3Gate.split(sentinel), sentinel).toHaveLength(2);
  }
  const wire = JSON.parse(a3Gate);
  expect(wire.view.posts).toEqual(humanPosts);
  const foldedReceipt = wire.P.prompt.execution.foldedContinuation.gate.receipt;
  expect(foldedReceipt.gates).toEqual(truncated);
  expect(longFailures(marker(a3)).map(g => g.tail)).toEqual(Array.from({ length: k }, (_, i) => escapeHeavyTail(`${a3}.gate`, `gate-${i}`)));
  expect(marker(a2)).toEqual(a2Gates);
  if (k === 8) {
    foldedReceipt.gates = a2Gates;
    wire.P.prompt.execution.foldedContinuation.worker = executeField(closeGate.body, "workerOriginal");
    wire.P.prompt.execution.foldedContinuation.drained[0].frame.workerKnowledge = { [a1]: a1Knowledge };
    expect(() => transportOutput("gate", wire)).toThrow("loop-io admission projection exceeds 61440 bytes");
  }
  if (k === 0) {
    expect(wire.gates[7].tail).toBe(reviewTail);
    expect(marker(a3)[7]!.tail).toBe(reviewTail);
    for (const phase of ["reviewer", "synthesis"])
      expect(host.launches.find(call => call.key === `${a3}.task-${phase}`)!.task).toContain(`"tail":${JSON.stringify(reviewTail)}`);
    expect(outcome.heading).toBe("Execution complete with exceptions");
    expect(JSON.parse(outputs.get(acceptanceGate)!).gates[1]).toMatchObject({ id: "excepted", status: "fail", tail: finalTail });
    for (const phase of ["review.director-prepare", "compliance"])
      expect(host.launches.find(call => call.key === `invoke-human-1.l2.${phase}`)!.task).toContain(`"tail":${JSON.stringify(finalTail)}`);
    const latest = store.readRecords(scope).records;
    const superseded = latest.map(row => row.seq === closeRow.seq ? { ...row, body: {
      ...executeRecord(row.body), continuation: noVersion(executeRecord(executeField(row.body, "continuation"))),
    } } : row);
    expect(executeProjection(superseded)).toEqual(executeProjection(latest));
  }
});

test.each(["intact", "relaunch", "paged-close", "baseline-operation", "baseline-inline-fact", "baseline-missing", "gate-digest"] as const)("a2 review-repair transports the pending pause through baseline, gate and close (%s)", async seam => {
  const host = repairFixture({ pagedClose: seam === "paged-close", publishKnowledge: true });
  const tamperedBaseline = seam.startsWith("baseline-");
  const outputs = new Map<string, string>();
  let a1View: unknown, a2View: unknown;
  let cut = false;
  host.setLaunchRespond(async (request, normal) => {
    const executions = host.gateExecutions();
    const result = await normal();
    if (request.key === `${a1}.gate` && result.ok) {
      const receipt = JSON.parse(result.output!);
      a1View = receipt.view;
      return { ...result, output: transportOutput("gate", receipt) };
    }
    if ([`${a2}.gate`, `${a2}.baseline`, `${a2}.close`, `${a2}.gate.r1`].includes(request.key) && result.ok) {
      const operation = JSON.parse(request.task).operation;
      const receipt = JSON.parse(result.output!);
      if (request.key === `${a2}.gate`) a2View = receipt.view;
      const packet = receipt.P.prompt.execution.continuation;
      if (operation === "baseline" && seam === "baseline-operation")
        receipt.P.control.operation.input.digest = "f".repeat(64);
      if (operation === "gate" && seam === "gate-digest")
        packet.history.contentDigest = "f".repeat(64);
      if (operation === "baseline" && seam === "baseline-inline-fact")
        packet.taskFrame = null;
      if (operation === "baseline" && seam === "baseline-missing")
        delete receipt.P.prompt.execution.continuation;
      // Grouped close already uses transportOutput in the controller fixture.
      const wire = operation === "close" ? result.output! : transportOutput(operation, receipt);
      outputs.set(request.key, wire);
      if (seam === "relaunch" && request.key === `${a2}.gate`) cut = true;
      if (request.key.endsWith(".r1") || operation === "close") expect(host.gateExecutions()).toBe(executions);
      return { ...result, output: wire };
    }
    return result;
  });
  host.setFailSave(() => cut);
  let outcome = await host.execute();
  if (tamperedBaseline || seam === "gate-digest") {
    expect(outcome).toMatchObject({ status: "blocked", code: "execute-continuation-integrity",
      reason: expect.stringContaining("Missing or changed execute baseline history") });
    expect([...outputs.keys()]).toEqual(tamperedBaseline ? [`${a2}.baseline`] : [`${a2}.baseline`, `${a2}.gate`]);
    expect(host.launches.filter(call => call.key === a2)).toHaveLength(tamperedBaseline ? 0 : 1);
    expect(host.launches.some(call => call.key.startsWith(`${a2}.task-`) || call.key === `${a2}.seal`)).toBe(false);
    return;
  }
  if (seam === "relaunch") {
    expect(outcome.reason).toContain("Essential persistence failed");
    expect(host.current().action).toMatchObject({ kind: "pending", op: "gate", opKey: `${a2}.gate` });
    cut = false;
    outcome = await host.execute();
    const uninterrupted = repairFixture({ publishKnowledge: true });
    expect((await uninterrupted.execute()).status).toBe(outcome.status);
    const units = (h: typeof host) => JSON.parse(JSON.stringify(h.records()
      .filter((row: any) => row.kind === "unit").map((row: any) => row.body)).replaceAll(h.root, "<root>"));
    expect(units(host)).toEqual(units(uninterrupted));
    const launches = host.launches.map(call => call.key);
    expect(launches.filter(key => key.endsWith(".r1"))).toEqual([`${a2}.gate.r1`]);
    expect(launches.filter(key => key !== `${a2}.gate.r1`)).toEqual(uninterrupted.launches.map(call => call.key));
    expect(host.gateExecutions()).toBe(uninterrupted.gateExecutions());

    const invocation = host.current().invocation;
    const { store, scope } = executeStore(host.root, invocation);
    const { records, identity, head } = store.readRecords(scope);
    const key = `${a2}.close`;
    const input = records.find(row => row.opKey === `operation:${key}`)!;
    const close = JSON.parse(outputs.get(key)!);
    const request = {
      root: host.root, invocation, key, storeId: identity.storeId, scope, expectedHead: close.head,
      refs: { input: { seq: input.seq, digest: input.digest }, committed: true },
    };
    expect(() => resolveStoredGroupedInput("close", { ...request, refs: {
      ...request.refs, input: { seq: input.seq, digest: "f".repeat(64) },
    } })).toThrow();
    const { replay } = resolveStoredGroupedInput("close", request);
    outputs.set(`${key}.r1`, transportOutput("close", replay as Record<string, unknown>));
    expect(store.readRecords(scope).head).toEqual(head);
  }
  expect(outcome.status, `${outcome.reason ?? ""}; transports: ${[...outputs.keys()].join(", ")}`).toBe("partial");
  expect([...outputs.keys()], outcome.reason).toEqual([`${a2}.baseline`, `${a2}.gate`,
    ...(seam === "relaunch" ? [`${a2}.gate.r1`] : []), `${a2}.close`,
    ...(seam === "relaunch" ? [`${a2}.close.r1`] : [])]);
  const a1Finding = expect.objectContaining({ type: "FINDING", content: "a1-finding-7-sentinel" });
  expect(a2View).toMatchObject({ posts: expect.arrayContaining([a1Finding]) });
  const { store, scope } = executeStore(host.root, host.current().invocation);
  const history = baselineHistory(store.readRecords(scope).records.find(row => row.opKey === `operation:${a2}.baseline`)!)!;
  const { decodeLoopIOOutput } = continuationCodec(undefined, [history]);

  for (const [key, wire] of outputs) {
    const operation = key.split(".")[4];
    expect(Buffer.byteLength(wire)).toBeLessThan(operation === "baseline" ? 61_440 - 7_669 : 61_440);
    const receipt = JSON.parse(wire);
    const execution = receipt.P.prompt.execution;
    const decoded = decodeLoopIOOutput(receipt);
    if (operation === "close") {
      const folded = execution.foldedContinuation;
      const step = (operation: string) => receipt.projection.steps.find((step: any) => step.operation === operation).result;
      expect(folded).not.toHaveProperty("view");
      expect(folded.gate.receipt).not.toHaveProperty("view");
      expect(step("nextBaseline")).toMatchObject({ captured: false, variant: null });
      expect(folded.worker).toEqual({ same: ["execution", "worker"], digest: canonicalDigest(execution.worker) });
      expect(wire.split("a2-finding-0-sentinel")).toHaveLength(2);
      expect(wire.split("view-0-sentinel")).toHaveLength(2);
      const restoredExecution = decoded.P.prompt.execution;
      expect(restoredExecution.foldedContinuation.worker).toEqual(restoredExecution.worker);
      expect(restoredExecution.worker.reference.key).toBe(a2);
      expect(decoded.projection.view).toEqual(a2View);
      const restoredGate = decoded.projection.steps.find((step: any) => step.operation === "gate").result.receipt;
      expect(restoredGate.gates).toEqual(folded.gate.receipt.gates.map((gate: any) => ({ ...gate, tail: "" })));
      if (seam === "intact") {
        const changed = JSON.parse(wire);
        changed.P.prompt.execution.foldedContinuation.gate.receipt.gates[0].tail += "Changed target";
        expect(() => decodeLoopIOOutput(changed)).toThrow(expect.objectContaining({ code: "execute-continuation-integrity" }));
      }
      const page = step("nextRequests");
      expect(folded.requestWindow).toEqual({ same: ["projection", "steps", "nextRequests", "result"], digest: canonicalDigest(page) });
      expect(restoredExecution.foldedContinuation).not.toHaveProperty("requestWindow");
      if (seam === "paged-close") {
        expect(page.next).toBeGreaterThan(0);
        expect(page.next).toBeLessThan(closeRequests.length);
        expect(page.requests).toEqual(closeRequests.slice(0, page.next));
        expect(page.observed).toEqual({ count: closeRequests.length, next: null, requested: false, taskId: "change1" });
        const { store, scope } = executeStore(host.root, host.current().invocation);
        const { P, records } = store.read(scope, receipt.head);
        const committed = executeField(records.at(-1)!.body, "result") as typeof receipt.projection;
        const exact = committed.steps.find((step: any) => step.operation === "nextRequests").result;
        expect(exact.requests).toEqual(closeRequests);
        expect(folded.requests).toEqual({ count: closeRequests.length, cursor: 0, next: null, digest: canonicalDigest(exact) });
        expect(P.prompt.execution!.foldedContinuation).toMatchObject({ requests: folded.requests });
      } else {
        expect(folded.requests).toEqual({ count: page.requests.length, cursor: 0, next: page.next, digest: canonicalDigest(page) });
      }
      expect(restoredExecution.foldedContinuation.requests).toEqual(folded.requests);
      for (const [field, fact, encoded, path] of [
        ["checkpoint", restoredExecution.checkpoint, execution.checkpoint, ["execution", "checkpoint"]],
        ["seal", step("seal").receipt, step("seal").receipt, ["projection", "steps", "seal", "result", "receipt"]],
      ] as const) {
        expect(folded[field]).toEqual({ same: path, digest: canonicalDigest(fact) });
        expect(wire.split(JSON.stringify(encoded))).toHaveLength(2);
        const restored = restoredExecution.foldedContinuation[field];
        expect(restored).toEqual(fact);
        expect(restored).not.toBe(fact);
      }
      const { store, scope } = executeStore(host.root, host.current().invocation);
      const intent = store.readRecords(scope, receipt.head).records[folded.intent.seq - 1];
      expect(intent).toMatchObject({ kind: "intent", digest: folded.intent.digest, body: restoredExecution.checkpoint });
      expect(JSON.stringify(receipt)).toBe(wire);
      if (key.endsWith(".r1")) {
        expect(receipt).toEqual(JSON.parse(outputs.get(`${a2}.close`)!));
        const changed = JSON.parse(wire);
        changed.projection.steps.find((step: any) => step.operation === "nextRequests").result.next = 1;
        expect(() => decodeLoopIOOutput(changed)).toThrow("Execute continuation pointer integrity mismatch");
      }
      continue;
    }
    const packet = receipt.P.prompt.execution.continuation;
    expect(packet.history).toEqual(history.ref);
    for (const field of Object.keys(history.facts)) expect(packet).not.toHaveProperty(field);
    const frame = executeRecord(history.facts.taskFrame);
    const { through } = executeRecord(frame.intents) as { through: { seq: number; digest: string } };
    const source = store.readRecords(scope, { seq: through.seq, hash: through.digest }).records.at(-1)!;
    expect(source.kind).toBe("intent");
    expect(packet.attempt.pauseSource.key).toBe(a1);
    expect(source.body).toMatchObject({ key: a1 });
    expect(wire).not.toContain(JSON.stringify(source.body));
    expect(packet.attempt).not.toHaveProperty("checkpoint");
    if (operation === "baseline") expect(wire).not.toContain("a1-handoff-sentinel");
    if (operation === "gate") {
      expect(wire.split("a2-finding-0-sentinel")).toHaveLength(2);
      expect(decoded.view).toEqual(a2View);
    }
    const expanded = decoded.P.prompt.execution.continuation;
    expect(expanded.view).toEqual(a1View);
    expect(expanded.view.posts).toEqual(expect.arrayContaining([
      a1Finding,
      expect.objectContaining({ type: "HANDOFF", content: expect.stringContaining("a1-handoff-sentinel") }),
    ]));
    expect(JSON.stringify(receipt)).toBe(wire);
    const restored = expanded.intentions[0].input.record.body;
    expect(restored.frame.intents).toEqual(expanded.taskFrame.intents);
    expect(restored.result).toEqual(expanded.taskState.last);
    expect(restored.result).not.toBe(expanded.taskState.last);
    expect(restored.checkpoint).toEqual(expanded.lastConfirmed);
    expect(restored.checkpoint).not.toBe(expanded.lastConfirmed);
    expect(expanded.attempt.pauseSource.key).toBe(a1);
    restored.frame.intents.through.seq++;
    expect(expanded.taskFrame.intents.through).toEqual(through);
  }
  const legacy = decodeLoopIOOutput(JSON.parse(outputs.get(`${a2}.gate`)!));
  const { continuation, checkpoint } = legacy.P.prompt.execution;
  // Recreate the older duplicated selected-task gates as well as the pending report.
  legacy.P.control.selectedTask.gates = legacy.P.prompt.selectedTask.gates;
  continuation.attempt.checkpoint = checkpoint;
  const a1Marker = store.readRecords(scope).records.find(row => row.opKey === `worker-gate:${a1}.gate`)!;
  continuation.intentions[0].input.record.body.frame.workerKnowledge[a1] =
    executeField(a1Marker.body, "workerOriginal", "value", "knowledge");
  expect(() => transportOutput("gate", legacy)).toThrow("loop-io admission projection exceeds 61440 bytes");

  // The pending unit must retain its frozen references if the live targets have changed.
  continuation.taskFrame.intents = {};
  continuation.taskState.last.workDone = "A different result";
  continuation.lastConfirmed = null;
  expect(encodeContinuation(structuredClone(continuation))).toEqual(continuation);
});

test("continuation copies reject pointer/target drift and require the same worker original", () => {
  const key = a2;
  const original = { reference: { key, runId: "same-run" }, value: {
    knowledge: { handoff: "worker-knowledge-sentinel", findings: ["Nested fact"] },
  } };
  const packet = {
    attempt: { key, launch: original.reference },
    taskFrame: { workerKnowledge: { [key]: structuredClone(original.value.knowledge) } },
  };
  const differentRun = { ...original, reference: { key, runId: "different-run" } };
  expect(encodeContinuation(structuredClone(packet), differentRun)).toEqual({ ...packet, version: EXECUTE_STATE_VERSION });

  const receipt = { P: { prompt: { execution: {
    foldedContinuation: { ...encodeContinuation(structuredClone(packet), original), worker: original },
  } } } };
  const wire = JSON.stringify(receipt);
  expect(wire.split("worker-knowledge-sentinel")).toHaveLength(2);
  const restored = decodeLoopIOOutput(JSON.parse(wire)).P.prompt.execution.foldedContinuation;
  const restoredKnowledge = restored.taskFrame.workerKnowledge[key];
  expect(restoredKnowledge).toEqual(original.value.knowledge);
  restoredKnowledge.findings.push("Local edit");
  expect(restored.worker.value.knowledge).toEqual(original.value.knowledge);

  for (const tamper of [
    (folded: any) => { folded.taskFrame.workerKnowledge[key].same = ["taskState", "last"]; },
    (folded: any) => { folded.taskFrame.workerKnowledge[key].digest = "f".repeat(64); },
    (folded: any) => { folded.worker.value.knowledge.findings[0] = "Changed target"; },
    (folded: any) => { folded.worker.reference.runId = "different-run"; },
  ]) {
    const changed = JSON.parse(wire);
    tamper(changed.P.prompt.execution.foldedContinuation);
    expect(() => decodeLoopIOOutput(changed)).toThrow("Execute continuation pointer integrity mismatch");
  }
});

test("normalized worker knowledge retains only findings and handoff that differ from W", () => {
  const key = a2;
  const finding = "same-worker-normalized-finding-sentinel";
  const original = { reference: { key, runId: "same-run" }, value: {
    knowledge: { findings: [false, finding], handoff: "original-worker-handoff" },
  } };
  const normalized = { findings: [finding], handoff: "normalized-worker-handoff" };
  const packet = encodeContinuation({
    attempt: { key, launch: original.reference },
    taskFrame: { workerKnowledge: { [key]: normalized } },
  }, original);
  const post = { id: 1, type: "FINDING", content: finding,
    metadata: { taskId: "change1", idempotencyKey: "execute:human-1:l1:a2:FINDING:0" } };
  const receipt = { gates: [], view: { posts: [post] }, P: { preview: { view: { items: [post] } }, prompt: {
    execution: { continuation: packet, worker: original, checkpoint: {
      key, taskId: "change1", loop: 1, attempt: 2, association: { invocation: "human-1" },
    } },
  } } };
  const raw = transportOutput("gate", receipt);
  expect(raw.split(finding)).toHaveLength(2);
  expect(raw.split(normalized.handoff)).toHaveLength(2);
  const decoded = decodeLoopIOOutput(JSON.parse(raw));
  expect(decoded.P.prompt.execution.continuation.taskFrame.workerKnowledge[key]).toEqual(normalized);
  expect(decoded.view).toEqual(receipt.view);
  expect(decoded.P.preview).toEqual(receipt.P.preview);
  const changed = JSON.parse(raw);
  changed.P.prompt.execution.worker.value.knowledge.findings[1] += " changed";
  expect(() => decodeLoopIOOutput(changed)).toThrow("Execute continuation pointer integrity mismatch");
  const changedSource = JSON.parse(raw);
  changedSource.view.posts[0].metadata.idempotencyKey = "execute:human-1:l1:a1:FINDING:0";
  expect(() => decodeLoopIOOutput(changedSource)).toThrow("Execute continuation pointer integrity mismatch");
});

test("retained v10 is blocked by the registered execute resource before any host or child call", async () => {
  const spec = "---\npitako-spec: 1\nid: spec\nstatus: complete\n---\n" +
    SPEC_SECTIONS.map(section => `## ${section}\nRetain the exact admitted subject.\n`).join("\n");
  const host = fixture(spec);
  expect((await host.execute()).status).toBe("complete");
  const cursor = host.current();
  expect(cursor.version).toBe(11);
  await host.state.set("pitako-execute", { ...cursor, version: 10 });
  const { association } = host.admitted() as { association: { root: string; invocation: string; missionId: string; missionPath: string } };
  const { root, invocation, missionId, missionPath } = association;
  const statePath = executionStatePath(association);
  const retained = readFileSync(statePath, "utf8");
  const { store, scope } = executeStore(root, invocation);
  const before = store.readRecords(scope);
  const snapshots = host.snapshots.length;
  const calls: string[] = [];
  const unexpected = async (key: string) => { calls.push(key); throw new Error("Unexpected dispatch"); };
  const { script } = executionResource().resolve({ id: "spec", root, invocation, missionId, missionPath });
  const result = await runWorkflowScript({ script, state: host.state, launch: unexpected, status: unexpected, host: unexpected });
  expect(result.value).toMatchObject({ status: "blocked", code: incompatible, reason: expect.stringContaining("contract v10") });
  expect(calls).toEqual([]);
  expect(host.snapshots).toHaveLength(snapshots);
  expect(readFileSync(statePath, "utf8")).toBe(retained);
  expect(store.readRecords(scope, undefined, true)).toEqual(before);
});

function noVersion(packet: Record<string, unknown>) {
  const { version: _, ...old } = packet;
  return old;
}

function expectIncompatible(read: () => unknown) {
  let error: unknown;
  try { read(); } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(StoreError);
  expect(error).toMatchObject({ code: incompatible, recovery: undefined });
  expect(isLedgerIntegrityError(error)).toBe(false);
}

test("old packets fail in the baseline fold, gate evidence, close fold and stored close replay", async () => {
  const host = repairFixture();
  expect((await host.execute()).status).toBe("partial");
  const { root } = host;
  const { invocation } = host.current();
  const { store, scope } = executeStore(root, invocation);
  const before = store.readRecords(scope);
  const { records } = before;
  const projectionAt = (seq: number) => records.slice(0, seq).map(row => ({ ...row }));
  const baseline = records.find(row => row.opKey === `operation:${a2}.baseline`)!;
  const baselineRequest = executeRecord(executeField(baseline.body, "request"));
  const legacyBaseline = { ...baselineRequest, continuation: noVersion(executeRecord(baselineRequest.continuation)) };
  const baselinePrefix = projectionAt(records.find(row => row.opKey === `intent:${a2}`)!.seq);
  baselinePrefix[baseline.seq - 1]!.body = { operation: "baseline", request: legacyBaseline };
  expect(() => executeProjection(projectionAt(baselinePrefix.length))).not.toThrow();
  expectIncompatible(() => executeProjection(baselinePrefix));
  expectIncompatible(() => recordBaselineInput(legacyBaseline));

  // Gate replay independently reads the predecessor's view from the raw row.
  const gateRequest = executeRecord(executeField(records.find(row => row.opKey === `operation:${a2}.gate`)!.body, "request"));
  const gatePrefix = projectionAt(records.find(row => row.opKey === `worker-gate:${a2}.gate`)!.seq);
  expect(storedGateEvidence(gatePrefix, gateRequest).boardPostIds).toEqual(humanPosts.map(post => post.id));
  gatePrefix[baseline.seq - 1]!.body = { operation: "baseline", request: legacyBaseline };
  gatePrefix[baseline.seq - 1]!.requestDigest = canonicalDigest({ operation: "baseline", ...legacyBaseline });
  expectIncompatible(() => storedGateEvidence(gatePrefix, gateRequest));

  const close = records.find(row => row.kind === "receipt" && executeField(row.body, "key") === `${a2}.close`)!;
  const closeInput = records.find(row => row.opKey === `operation:${a2}.close`)!;
  const closeRequest = executeRecord(executeField(closeInput.body, "request"));
  const legacyClose = { ...closeRequest, continuation: noVersion(executeRecord(closeRequest.continuation)) };
  const folded = projectionAt(close.seq);
  expect(executeProjection(folded).prompt.execution!.foldedContinuation).toBeDefined();
  folded[closeInput.seq - 1]!.body = { operation: "close", request: legacyClose };
  expectIncompatible(() => executeProjection(folded));
  folded[closeInput.seq - 1]!.body = closeInput.body;
  const closeBody = executeRecord(close.body);
  folded[close.seq - 1]!.body = { ...closeBody, continuation: noVersion(executeRecord(closeBody.continuation)) };
  expectIncompatible(() => executeProjection(folded));
  expectIncompatible(() => closeContinuation(legacyClose, []));
  expect(store.readRecords(scope, undefined, true)).toEqual(before);

  // Append authenticated legacy inputs through a raw store, as a retained
  // store from a previous version would have done, then use the real readers.
  const raw = new PitakoStore(root);
  const key = `${a2}.close.old`;
  const request = { ...legacyClose, key };
  const old = raw.commit(scope, before.head, `operation:${key}`, canonicalDigest({ operation: "close", ...request }),
    () => ({ kind: "operation", body: { operation: "close", request } }));
  if (old.outcome !== "appended" || !old.head) throw new Error("Missing retained close fixture");
  const { head, identity } = old;
  const storedClose = { root, invocation, key, scope, storeId: identity.storeId, expectedHead: head,
    refs: { input: { seq: head.seq, digest: head.hash } } };
  const names = durableStoreFiles(store.file);
  await expect(withExecuteStore(root, invocation, () => resolveStoredGroupedInput("close", storedClose), 0,
    { storeId: identity.storeId, expectedHead: head })).rejects.toMatchObject({ code: incompatible, recovery: undefined });
  expect(store.readRecords(scope, undefined, true)).toMatchObject({ head, identity });
  expect(store.readRecords("exec:human-1.e1").records).toHaveLength(0);
  expect(durableStoreFiles(store.file)).toEqual(names);
});

const durableStoreFiles = (file: string) => readdirSync(path.dirname(file)).filter(name => !/-(wal|shm)$/.test(name));

test("a committed legacy baseline is rejected while active and ignored when a newer baseline supersedes it", async () => {
  const host = repairFixture();
  host.setLaunchRespond(async (request, normal) => {
    const result = await normal();
    if (request.key === `${a2}.gate`) host.setFailSave(() => true);
    return result;
  });
  expect((await host.execute()).reason).toContain("Essential persistence failed");
  const cursor = host.current();
  const { root } = host, { invocation } = cursor;
  const { store, scope } = executeStore(root, invocation);
  const raw = new PitakoStore(root);
  const { head, identity, records } = raw.readRecords(scope);
  const baseline = records.find(row => row.opKey === `operation:${a2}.baseline`)!;
  const baselineRequest = executeRecord(executeField(baseline.body, "request"));
  const legacyBaseline = { ...baselineRequest, continuation: noVersion(executeRecord(baselineRequest.continuation)) };
  const oldBaseline = raw.commit(scope, head, "legacy-baseline", canonicalDigest({ operation: "baseline", ...legacyBaseline }),
    () => ({ kind: "operation", body: { operation: "baseline", request: legacyBaseline } }));
  if (oldBaseline.outcome !== "appended" || !oldBaseline.head) throw new Error("Missing retained baseline fixture");
  const names = durableStoreFiles(store.file);
  expectIncompatible(() => store.read(scope, oldBaseline.head));
  expectIncompatible(() => readExecuteIntentContext(root, { ...cursor, head: oldBaseline.head }));
  // A direct gate must validate its commit projection even without a dispatch baseline.
  const gate = executeRecord(executeField(records.find(row => row.opKey === `operation:${a2}.gate`)!.body, "request"));
  const checkpoint = executeRecord(gate.checkpoint);
  delete checkpoint.baseline;
  const sentinel = ".pi/legacy-gate-ran";
  const task = { ...executeRecord(gate.task),
    gates: [{ id: "check", command: `printf ran > ${sentinel}`, cwd: ".", timeoutMs: 1000 }] };
  await expect(withExecuteStore(root, invocation, () => runOperation("gate", {
    ...gate, checkpoint, task, dbPath: path.join(root, "board.sqlite"),
  }))).rejects
    .toMatchObject({ code: incompatible, recovery: undefined });
  expect(existsSync(path.join(root, sentinel))).toBe(false);
  expect(store.readRecords(scope, undefined, true)).toMatchObject({ head: oldBaseline.head, identity });
  const next = { ...baselineRequest, key: `${a3}.baseline`, intent: {
    ...executeRecord(baselineRequest.intent), key: a3, attempt: 3,
  }, continuation: {
    ...executeRecord(baselineRequest.continuation), attempt: { key: a3, number: 3 }, taskFrame: null,
  } };
  const currentBaseline = raw.commit(scope, oldBaseline.head, `operation:${next.key}`, canonicalDigest({ operation: "baseline", ...next }),
    () => ({ kind: "operation", body: { operation: "baseline", request: next } }));
  if (currentBaseline.outcome !== "appended" || !currentBaseline.head) throw new Error("Missing superseding baseline fixture");
  const intent = raw.commit(scope, currentBaseline.head, `intent:${a3}`, canonicalDigest(next.intent),
    () => ({ kind: "intent", body: next.intent }));
  if (intent.outcome !== "appended") throw new Error("Missing superseding intent fixture");
  const retained = raw.readRecords(scope).records;
  expect(store.read(scope).P).toEqual(executeProjection(retained.filter(row => row.opKey !== "legacy-baseline")));
  expect(store.readRecords(scope, undefined, true)).toMatchObject({ head: intent.head, identity });
  expect(store.readRecords("exec:human-1.e1").records).toHaveLength(0);
  expect(durableStoreFiles(store.file)).toEqual(names);
});

test.each([true, false])("worker recovery checks the committed successor outside its cursor prefix (current: %s)", async current => {
  const host = fixture();
  let cut = false;
  host.setFailSave(() => cut);
  host.setLaunchRespond(async (request, normal) => {
    const result = await normal();
    if (request.key === a1) cut = true;
    return result;
  });
  expect((await host.execute()).reason).toContain("Essential persistence failed");
  const cursor = host.current();
  const { root } = host, { invocation } = cursor;
  const { store, scope } = executeStore(root, invocation);
  const { head, identity, records } = store.readRecords(scope);
  const worker = { key: a1, runId: host.native.get(a1)!.runId };
  const { seq, digest } = cursor.loop.attempt.intent;
  const source = executeRecord(records.find(row => row.seq === seq && row.digest === digest)!.body);
  const { baseline, ...unbound } = source;
  const intent = { ...unbound, key: a2, attempt: 2 };
  const key = `${a2}.baseline`;
  const request = { root, invocation, key, intent, continuation: {
    ...(current ? { version: EXECUTE_STATE_VERSION } : {}),
    attempt: { key: a2, restore: { producer: worker } }, taskFrame: { intents: { [a1]: source } },
  } };
  const raw = new PitakoStore(root);
  const operation = raw.commit(scope, head, `operation:${key}`, canonicalDigest({ operation: "baseline", ...request }),
    () => ({ kind: "operation", body: { operation: "baseline", request } }));
  if (operation.outcome !== "appended") throw new Error("Missing restoration operation");
  const committed = raw.commit(scope, operation.head, `intent:${a2}`, canonicalDigest({ ...intent, baseline }),
    () => ({ kind: "intent", body: { ...intent, baseline } }));
  if (committed.outcome !== "appended") throw new Error("Missing restoration intent");
  const { association, amendments, admissionBinding } = host.admitted() as {
    association: { missionId: string; missionPath: string; sourceRefs: unknown[] }; amendments: unknown[]; admissionBinding: string;
  };
  const replay = () => resolveStoredGroupedInput("close", {
    root, invocation, key: `${a1}.recover`, scope, storeId: identity.storeId, expectedHead: cursor.head,
    refs: { input: cursor.action.input, intent: { seq, digest }, worker, gateFloorMs: cursor.timeouts.gateFloorMs,
      request: { associationDigest: canonicalDigest(association), admissionBinding, missionId: association.missionId,
        missionPath: association.missionPath, sourceRefs: association.sourceRefs, amendments, specId: "spec" } },
  });
  const before = store.readRecords(scope, undefined, true);
  const files = durableStoreFiles(store.file);
  if (current) expect(replay()).toMatchObject({ replay: { replayOperation: "baseline", head: committed.head } });
  else expectIncompatible(replay);
  expect(store.readRecords(scope, undefined, true)).toEqual(before);
  expect(store.readRecords("exec:human-1.e1").records).toHaveLength(0);
  expect(durableStoreFiles(store.file)).toEqual(files);
});

test("sandbox emits coded continuation errors under jiti", async () => {
  const jiti = createJiti(import.meta.url, { fsCache: false, moduleCache: false, tryNative: false });
  const loaded = await jiti.import<typeof import("../extensions/execute-state.ts")>("../extensions/execute-state.ts");
  const script = loaded.executeContinuationScript();
  const { decodeLoopIOOutput, admitTaskReviewProjection, StoreError } = continuationCodec(script);
  for (const field of ["continuation", "foldedContinuation"]) {
    const wire = { P: { prompt: { execution: { [field]: { attempt: { key: a2 } } } } } };
    const decode = () => decodeLoopIOOutput(wire);
    expect(decode).toThrow(StoreError);
    expect(decode).toThrow(expect.objectContaining({ code: incompatible, recovery: undefined }));
  }
  const reference = { key: `${a2}.task-reviewer`, runId: "review-run", path: "/review.json", digest: "f".repeat(64) };
  const report = (findings: unknown[]) => {
    const answer = { score: 10, verdict: "Reviewed", findings };
    return { completeness: answer, correctness: answer, scope: answer, conflict: false };
  };
  expect(admitTaskReviewProjection(report([]), reference, "pitako.task-review", false).projection.admitted).toBe(true);
  const large = report(Array.from({ length: 8 }, (_, index) => ({
    summary: `Malformed path ${index} ${"\\".repeat(200)}`, evidence: "src/change1.ts:1",
    introducedByDelta: true, affectsTask: true,
  })));
  const admit = () => admitTaskReviewProjection(large, reference, "pitako.task-review", false);
  expect(admit).toThrow(StoreError);
  expect(admit).toThrow(expect.objectContaining({ code: "execute-continuation-budget:task-review-recovery" }));
});

test("old sandbox packet on a committed gate replay does not start a replacement", async () => {
  const host = repairFixture();
  let cut = false;
  host.setFailSave(() => cut);
  host.setLaunchRespond(async (request, normal) => {
    const result = await normal();
    if (request.key === `${a2}.gate`) cut = true;
    if (request.key !== `${a2}.gate.r1`) return result;
    const receipt = JSON.parse(result.output!);
    const execution = receipt.P.prompt.execution;
    execution.continuation = noVersion(execution.continuation);
    const { operation } = JSON.parse(request.task);
    return { ...result, output: transportOutput(operation, receipt) };
  });
  expect((await host.execute()).reason).toContain("Essential persistence failed");
  const saved = structuredClone(host.current());
  const { store, scope } = executeStore(host.root, saved.invocation);
  const before = store.readRecords(scope);
  const launches = host.launches.length;
  const gates = host.gateExecutions();
  cut = false;
  expect(await host.execute()).toMatchObject({ status: "blocked", code: incompatible });
  expect(host.launches.slice(launches).map(call => call.key)).toEqual([`${a2}.gate.r1`]);
  expect(host.gateExecutions()).toBe(gates);
  expect(host.current()).toEqual(saved);
  expect(store.readRecords(scope, undefined, true)).toEqual(before);
});
