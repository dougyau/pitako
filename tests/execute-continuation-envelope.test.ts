import { beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { buildExternalCliPrompt } from "../node_modules/pi-subagents/src/runs/shared/external-cli-runner.js";
import { BOARD_VIEW_AUTHORITY, openBoard, viewBudget } from "../extensions/board/store.ts";
import { repositoryIdentity } from "../extensions/board/workspace.ts";
import { canonicalDigest } from "../extensions/canonical.mjs";
import { EXECUTE_CURSOR_KEY, EXECUTE_TASK_GATES_MAX } from "../extensions/execute-cursor.ts";
import { boundExecuteBaselineHistory } from "../extensions/execute-progress.ts";
import { restoreClosingArchiveBody, taskReviewProjection } from "../extensions/execute-state.ts";
import { digest } from "../extensions/spec-plans.ts";
import {
  ACCEPTANCE_HISTORY_ENTRIES_MAX, ACCEPTANCE_HISTORY_MAX, ADVANCE_DRAIN_MAX, A_max, CANCELLED_SCOPE_MAX,
  CLOSING_COMPLIANCE_INVENTORY_MAX, CLOSING_REVIEW_INVENTORY_MAX, DEMAND_OBSERVATION_MAX, EXECUTE_TRANSPORT_MAX, FINAL_ACCEPTANCE_MAX, FOLDED_GATE_TAIL_MAX,
  GATE_TASK_MAX, GROUPED_BOARD_VIEW_MAX, LOOP_SUMMARIES_MAX, LOOP_SUMMARY_TEXT_MAX,
  REQUEST_OBSERVATION_MAX, REQUEST_PAGE_MAX, SELECTED_TASK_MAX, SETTLEMENT_REMAINING_UNITS, TASK_DELTA_PATHS_MAX, TASK_REVIEW_PROJECTION_MAX, W_MAX,
  continuationBytes, selectedTaskProjection, unpackSelectedTask,
} from "../skills/execute/budget.ts";
import { closingArchive, closingCompliance } from "../skills/execute/closing.mjs";
import { admitExecuteRoot, appendLedger, closeGateWithoutView, closeInputHistory, closingAdvancePacket, closingArchiveSource, commitExecute, executeStore, ledgerPath, loopSummaries, taskReviewContextHistory, validateWorkerLaunch, verifyLedger } from "../skills/execute/ledger.mjs";
import { commitTaskReviewContext, resolveStoredGroupedInput, runOperation, transportOutput } from "../skills/execute/loop-io.mjs";
import { apply, backlogPath, cancelledScope, planBacklogApply, readBacklog, readTaskGateWire, topicOwner, validateBacklog, type Backlog } from "../skills/execute/loop.ts";
import { continuationCodec, executeControllerFixture, executeField, executeRecord, nativeRunId, type ControllerHost, type Result } from "./fixtures/execute-workflow.ts";
import { gitFakeBootstrap } from "./fixtures/git-fake-env.ts";

const { fixture } = executeControllerFixture();
const invocation = "human-1";
const spec = "COMPLETE IMMUTABLE SPECS";
const attemptKey = (attempt: number) => `invoke-${invocation}.l1.t1.a${attempt}`;
const maxProgress = { nonImproving: 0, stalls: 0, last5: Array.from({ length: 5 }, (_, i) =>
  ({ value: null, best: 0, fingerprint: canonicalDigest(i), gatesPassed: 0, gatesTotal: EXECUTE_TASK_GATES_MAX })) };

function maxView(bytes: number) {
  const post = { id: 1, type: "FINDING", content: "Retained observation ", metadata: null };
  const view = { topicId: 1, authority: BOARD_VIEW_AUTHORITY, posts: [post], omitted: 0 };
  const padding = bytes - continuationBytes(view);
  expect(padding, `Board view budget of ${bytes} bytes`).toBeGreaterThanOrEqual(0);
  post.content += "b".repeat(padding);
  expect(continuationBytes(view)).toBe(bytes);
  return view;
}

function taskGates(pad: "id" | "command" | "diagnosis") {
  const gates = Array.from({ length: EXECUTE_TASK_GATES_MAX }, (_, i) =>
    ({ id: `g${i}`, command: "true", cwd: ".", timeoutMs: 1_800_000, verifies: [1] }));
  if (pad === "diagnosis")
    for (const gate of gates) gate.id = gate.id.padEnd(100, "x");
  const field = pad === "id" ? "id" : "command";
  const padding = GATE_TASK_MAX - continuationBytes(gates);
  for (const [i, gate] of gates.entries())
    gate[field] += (field === "id" ? "x" : " ").repeat(Math.floor(padding / gates.length) + Number(i < padding % gates.length));
  expect(continuationBytes(gates)).toBe(GATE_TASK_MAX);
  return gates;
}

function maxAcceptanceHistory(acceptance: Backlog["acceptance"]) {
  const acceptanceHistory: Backlog["acceptanceHistory"] = Array.from({ length: ACCEPTANCE_HISTORY_ENTRIES_MAX }, (_, i) => ({
    invocation: `previous-${i + 1}`, loop: 1, kind: i === 0 ? "init" : "replace",
    reason: `Acceptance ruling ${i + 1}`, digest: i === ACCEPTANCE_HISTORY_ENTRIES_MAX - 1
      ? canonicalDigest(acceptance) : canonicalDigest(i),
  }));
  acceptanceHistory[0]!.reason += "x".repeat(ACCEPTANCE_HISTORY_MAX - continuationBytes(acceptanceHistory));
  expect(continuationBytes(acceptanceHistory)).toBe(ACCEPTANCE_HISTORY_MAX);
  return acceptanceHistory;
}

function maxAcceptance(acceptance: Backlog["acceptance"]) {
  acceptance[0]!.command += " ".repeat(FINAL_ACCEPTANCE_MAX - continuationBytes(acceptance));
  expect(continuationBytes(acceptance)).toBe(FINAL_ACCEPTANCE_MAX);
  return acceptance;
}

function expectMaxLoopSummaries(summaries: ReturnType<typeof loopSummaries>, count = LOOP_SUMMARIES_MAX) {
  expect(summaries).toHaveLength(count);
  for (const { gaps, review, compliance, rejection } of summaries)
    for (const field of [gaps, review, compliance, rejection]) expect(continuationBytes(field)).toBe(LOOP_SUMMARY_TEXT_MAX);
}

function commitFinishDrain(root: string, loop: number) {
  const key = `invoke-${invocation}.l${loop}.finishDrain.drain`;
  const requestDigest = canonicalDigest([]);
  const result = { invocation, steps: [] };
  return commitExecute(root, invocation, `loop-io:loop-io/receipts/${digest(key)}/000000.json`,
    requestDigest, "receipt", { key, seq: 0, requestDigest, resultDigest: canonicalDigest(result), result });
}

function seedBacklog(host: ControllerHost, pad: Parameters<typeof taskGates>[0] = "id", maximalTask = false) {
  const change = host.plan().changes[0];
  if (change?.kind !== "add") throw new Error("Expected the fixture's initial backlog task");
  const { task } = change;
  const acceptance = [{ id: "full", command: "true", cwd: "." }];
  const backlog: Backlog = { version: 1, specId: "spec", authority: { specDigest: digest(spec), amendmentDigests: [] },
    tasks: [{ ...task, gates: taskGates(pad), progress: maxProgress }],
    acceptance, acceptanceHistory: maxAcceptanceHistory(acceptance), lastApplied: null };
  if (maximalTask) {
    const selected = backlog.tasks[0]!;
    selected.history = [{ invocation, loop: 1, event: "add", reason: "Audit reason ".padEnd(2300, "r") }];
    selected.remaining = "\x01".repeat(SETTLEMENT_REMAINING_UNITS);
    selected.goal += "x".repeat(SELECTED_TASK_MAX - continuationBytes(selectedTaskProjection(selected)));
    expect(continuationBytes(selectedTaskProjection(selected))).toBe(SELECTED_TASK_MAX);
  }
  validateBacklog(backlog);
  const file = backlogPath(host.root, "spec");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(backlog));
  return backlog;
}

function requestPage(firstTaskId = "other0") {
  // By default, absent tasks keep the selection, baseline and close eligible.
  const requests = Array.from({ length: 16 }, (_, i) => ({ v: 1, invocation, requestId: `request-${i}`,
    taskId: i === 0 ? firstTaskId : `other${i}`, kind: "cancel" as const, origin: "main", at: "1" }));
  const page = { version: 1, ok: true, invocation, requests, next: null };
  let room = REQUEST_PAGE_MAX - continuationBytes(page);
  for (const request of requests) {
    const available = Math.min(room, 256 - request.requestId.length);
    request.requestId += "x".repeat(available);
    room -= available;
  }
  expect(continuationBytes(page)).toBe(REQUEST_PAGE_MAX);
  return page;
}

function preCapRequestPage(taskId: string) {
  const page = requestPage(taskId);
  page.requests.push({ ...page.requests.at(-1)!, taskId: "legacy-other", requestId: "legacy-extra" });
  expect(continuationBytes(page)).toBeGreaterThan(REQUEST_PAGE_MAX);
  return page;
}

function checkedOutput(operation: string, receipt: Record<string, unknown>) {
  const raw = transportOutput(operation, receipt);
  expect(raw).toMatch(/^[\x00-\x7f]+$/);
  expect(Buffer.byteLength(raw), operation).toBeLessThanOrEqual(61_440);
  return JSON.parse(raw);
}

function runCheckoutObserver(root: string, request: unknown) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(["node", "--import", gitFakeBootstrap,
    path.resolve("skills/execute/observe.mjs")], {
    cwd: root, env: { ...process.env, NODE_COMPILE_CACHE: path.join(root, ".pi", "compile-cache") },
    stdin: Buffer.from(buildExternalCliPrompt("Fixed actual-cwd observer", JSON.stringify(request))),
    stdout: "pipe", stderr: "pipe", timeout: 4000,
  });
  expect(exitCode, stderr.toString()).toBe(0);
  expect(stdout.byteLength).toBeLessThanOrEqual(EXECUTE_TRANSPORT_MAX);
  return { output: JSON.parse(stdout.toString()), stdout };
}

function resultOf(output: ReturnType<typeof checkedOutput>, operation: string) {
  return output.projection.steps.find((step: { operation: string }) => step.operation === operation).result;
}

test("transportOutput fits selection and pre-cap cancellation replay with maximal gates and history", async () => {
  const view = maxView(GROUPED_BOARD_VIEW_MAX);
  const host = fixture(spec, { humanPosts: view.posts, boardAuthority: view.authority });
  host.setLimit(1);
  const backlog = seedBacklog(host);
  maxAcceptance(backlog.acceptance);
  backlog.acceptanceHistory = maxAcceptanceHistory(backlog.acceptance);
  const task = backlog.tasks[0]!;
  const page = preCapRequestPage(task.id);
  const { taskId, requestId, kind, origin } = page.requests[0]!;
  const priorCancellation = { ...task, id: "cancelled", status: "obsolete" as const, goal: "Earlier cancellation",
    history: [{ invocation, loop: 1, event: "cancel", reason: JSON.stringify({
      taskId: "cancelled", requestId: "earlier", kind, origin, reason: "Earlier cancellation",
    }) }] };
  backlog.tasks.push(priorCancellation);
  const file = backlogPath(host.root, "spec");
  writeFileSync(file, JSON.stringify(backlog));
  const before = readBacklog(host.root, "spec");
  const planned = planBacklogApply({ root: host.root, specId: "spec", invocation,
    loop: 1, key: "fixture-cancel", authority: backlog.authority, expectedDigest: before.digest,
    director: { select: null, changes: [], reason: "Cancel selected work" },
    cancellations: [{ taskId, requestId, kind, origin }] }, before, "selection");
  priorCancellation.goal += "x".repeat(CANCELLED_SCOPE_MAX - continuationBytes(planned.cancelledScope));
  writeFileSync(file, JSON.stringify(backlog));
  let selection: ReturnType<typeof checkedOutput>;
  let replay: ReturnType<typeof checkedOutput>;
  host.setRespond((request, normal) => request.agent === "pitako.request-observer"
    ? { ...normal(), output: JSON.stringify(request.key.endsWith(".selectionIO.requests") ? page :
        { ...page, requests: [] }) } : normal());
  host.setLaunchRespond(async (request, normal) => {
    const response = await normal();
    if (response.ok && request.key.endsWith(".selectionIO")) {
      const { projection: _, ...reference } = JSON.parse(response.output!);
      selection = checkedOutput("selection", reference);
      expect(continuationBytes(resultOf(selection, "requests"))).toBeLessThanOrEqual(REQUEST_PAGE_MAX);
      // The v11 producer before the grouped-page cap emitted the stored page whole when it fit.
      selection.projection.steps.find((step: { operation: string }) => step.operation === "requests").result = page;
      const output = JSON.stringify(selection);
      expect(Buffer.byteLength(output)).toBeLessThanOrEqual(61_440);
      return { ...response, output };
    }
    if (response.ok && request.key.endsWith(".selectionIO.committed.r1")) {
      replay = JSON.parse(response.output!);
      expect(Buffer.byteLength(response.output!)).toBeLessThanOrEqual(61_440);
    }
    return response;
  });
  host.setFailSave(cursor => {
    const { store, scope } = executeStore(host.root, invocation);
    const tip = store.readRecords(scope, cursor.head).records.at(-1);
    return tip?.kind === "receipt" && /\.cancellationDrain\d+$/.test(String(executeField(tip.body, "key")));
  });
  const outcome = await host.execute();
  expect(selection, outcome.reason).toBeDefined();
  const selected = selection.P.prompt.selectedTask;
  expect(unpackSelectedTask(selected)).toMatchObject({ gates: backlog.tasks[0]!.gates, progress: maxProgress });
  expect(resultOf(selection, "apply")).toMatchObject({
    acceptance: backlog.acceptance, acceptanceHistory: backlog.acceptanceHistory,
    selected: { same: ["P", "prompt", "selectedTask"], digest: canonicalDigest(selected) }, view,
  });
  expect(resultOf(selection, "requests")).toEqual(page);
  expect(outcome.reason).toContain("Essential persistence failed");
  const applied = readBacklog(host.root, "spec");
  const beforeRelaunch = host.launches.length;
  host.setFailSave();
  const resumed = await host.execute();
  expect(replay, resumed.reason).toBeDefined();
  expect(replay.selectionCancellation.backlogDigest).toBe(applied.digest);
  expect(replay.selectionCancellation.cancelledScope).not.toEqual(resultOf(replay, "apply").cancelledScope);
  expect(continuationBytes(replay.selectionCancellation.cancelledScope)).toBe(CANCELLED_SCOPE_MAX);
  expect(replay.selectionCancellation.cancelledScope).toEqual(resumed.cancelledScope);
  expect(resultOf(replay, "requests")).toEqual(page);
  expect(host.launches.slice(beforeRelaunch).some(call => call.agent === "pitako.request-observer")).toBe(false);
  expect(host.launches.filter(call => call.agent === "pitako.worker")).toHaveLength(0);
});

const selectionKey = `invoke-${invocation}.l1.selectionIO`;
const selectionReplayKey = `${selectionKey}.committed.r1`;
const isCancellationDrainKey = (key: string) => /\.cancellationDrain\d+$/.test(key);

function preCapSelection(page: Omit<ReturnType<typeof requestPage>, "next"> & { next: number | null },
  suffix: typeof page.requests = []) {
  const host = fixture(spec);
  host.setLimit(1);
  host.setRespond((request, normal) => {
    if (request.agent !== "pitako.request-observer") return normal();
    const { cursor } = JSON.parse(request.task);
    return { ...normal(), output: JSON.stringify(request.key === `${selectionKey}.requests` ? page :
      { ...page, next: null, requests: cursor === page.next ? suffix : [] }) };
  });
  return { host, legacySelection: (response: { output?: string }) => {
    const wire = JSON.parse(response.output!);
    const step = wire.projection.steps.find((step: { operation: string }) => step.operation === "requests");
    expect(step.result.next).not.toBe(page.next); // Today's wire starts a follow-on earlier.
    step.result = page;
    const output = JSON.stringify(wire);
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(61_440);
    return output;
  } };
}

test("selection replays a pre-cap observer split before and after the cancellation receipt", async () => {
  const page = preCapRequestPage("other0");
  const template = page.requests[0]!;
  const requests = Array.from({ length: 160 }, (_, i) =>
    ({ ...template, requestId: `pre-cap-${i}`.padEnd(i === 0 ? 0 : 224, "x") }));
  let bytes = 0;
  const cursor = requests.findIndex(request => (bytes += continuationBytes(request) + 1) > REQUEST_OBSERVATION_MAX);
  expect(cursor).toBeGreaterThan(0);
  requests[cursor] = { ...requests[cursor]!, taskId: "change1" };
  const suffix = requests.slice(cursor);
  const split = { ...page, requests: requests.slice(0, cursor), next: cursor };
  const { host, legacySelection } = preCapSelection(split, suffix);
  const { store, scope } = executeStore(host.root, invocation);
  let cutBeforeReceipt = false;
  let drainReturned = false;
  let committedReplay: ReturnType<typeof checkedOutput>;
  host.setLaunchRespond(async (request, normal) => {
    if (isCancellationDrainKey(request.key)) {
      if (!cutBeforeReceipt) {
        cutBeforeReceipt = true;
        throw new Error("Controlled cut before the cancellation drain receipt");
      }
      // The controller fixture's drain does not run the production preflight or append validator.
      const child = Bun.spawn(["node", "--import", gitFakeBootstrap, path.resolve("skills/execute/loop-io.mjs")], {
        cwd: host.root, env: { ...process.env, PI_CODING_AGENT_DIR: path.join(host.root, "private-agent") },
        stdin: "pipe", stdout: "pipe", stderr: "pipe",
      });
      child.stdin.write(request.task); child.stdin.end();
      const [output, stderr, exit] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ]);
      expect(exit, output + stderr).toBe(0);
      drainReturned = true;
      return { ...host.result(request, {}), output, asyncDir: "/native/drain",
        externalAdapter: { outputArtifacts: { stdoutPath: "/native/drain/stdout", stderrPath: "/native/drain/stderr" } } } as Result;
    }
    if (request.key === selectionReplayKey && !drainReturned) {
      const { operation, ...input } = JSON.parse(request.task);
      const forged = input.refs.cancellationDrain.replace(/\d+$/, (number: string) => String(Number(number) + 1));
      expect(() => resolveStoredGroupedInput(operation, {
        ...input, refs: { ...input.refs, cancellationDrain: forged },
      })).toThrow("Invalid selection cancellation reference.");
    }
    const response = await normal();
    if (request.key === selectionReplayKey && drainReturned && response.ok)
      committedReplay = JSON.parse(response.output!);
    return request.key === selectionKey ? { ...response, output: legacySelection(response) } : response;
  });
  host.setFailSave(() => cutBeforeReceipt);
  const first = await host.execute();
  expect(first.reason).toContain("Essential persistence failed");
  const committed = store.readRecords(scope);
  const selectionInput = committed.records.find(row => row.opKey === `operation:${selectionKey}`)!;
  const initialObservation = Number(executeField(selectionInput.body, "request", "requestObservation"));
  const selection = committed.records.find(row => row.kind === "receipt" && executeField(row.body, "key") === selectionKey)!;
  const observation = committed.records.find(row => row.seq > selection.seq && row.opKey.startsWith(`requests:${cursor}:`));
  expect(observation?.body).toMatchObject({ operation: "requests", result: { requests: suffix, next: null } });
  const drainKey = `invoke-${invocation}.l1.cancellationDrain${initialObservation + 2}`;
  expect(host.current().action).toMatchObject({ kind: "pending", op: "drain", opKey: drainKey });
  expect(committed.records.some(row => row.kind === "receipt" && executeField(row.body, "key") === drainKey)).toBe(false);
  const originalDrain = host.launches.find(call => call.key === drainKey)!;
  const { intentions } = JSON.parse(originalDrain.task);
  const before = readBacklog(host.root, "spec");
  expect(before.backlog!.tasks[0]!.status).toBe("pending");
  const expected = planBacklogApply(intentions[0].input, before, "selection");

  const starts = host.launches.length, saves = host.snapshots.length;
  // Lose the root again after the real drain commits, before the workflow saves its receipt.
  host.setFailSave(() => drainReturned);
  const second = await host.execute();
  expect(second.reason).toContain("Essential persistence failed");
  expect(host.snapshots[saves]!.action).toMatchObject({ kind: "pending", op: "drain", opKey: drainKey });
  expect(readBacklog(host.root, "spec").digest).toBe(expected.digest);
  expect(host.launches.slice(starts).map(call => call.key)).toEqual([selectionReplayKey, drainKey]);
  expect(host.launches[starts + 1]!.task).toBe(originalDrain.task);
  const drains = store.readRecords(scope).records.filter(row => row.kind === "receipt" && executeField(row.body, "key") === drainKey);
  expect(drains).toHaveLength(1);
  expect(host.current().action).toMatchObject({ kind: "pending", op: "drain", opKey: drainKey });
  expect(host.current().head.seq).toBeLessThan(drains[0]!.seq);
  const { result } = executeRecord(drains[0]!.body);
  expect(resultOf({ projection: result }, "apply")).toMatchObject({
    digest: expected.digest, cancelledScope: expected.cancelledScope,
  });

  const afterReceipt = host.launches.length;
  host.setFailSave();
  const resumed = await host.execute();
  expect(resumed.status, resumed.reason).toBe("partial");
  expect(resumed.cancelledScope).toEqual(expected.cancelledScope);
  expect(readBacklog(host.root, "spec").digest).toBe(expected.digest);
  expect(host.launches.slice(afterReceipt).map(call => call.key)).toEqual([
    selectionReplayKey, `invoke-${invocation}.l1.finishDrain`,
  ]);
  expect(committedReplay, resumed.reason).toBeDefined();
  expect(resultOf(committedReplay, "requests").next).toBe(cursor);
  expect(committedReplay.selectionCancellation).toMatchObject({
    backlogDigest: expected.digest, cancelledScope: expected.cancelledScope,
  });
  const { operation, refs: { cancellationDrain: _, ...refs }, ...stored } = JSON.parse(host.launches[afterReceipt]!.task);
  const forged = `invoke-${invocation}.l1.cancellationDrain${initialObservation + 3}`;
  const forgedApply = `invoke-${invocation}.l1.cancel-${initialObservation + 3}`;
  const requestDigest = canonicalDigest([{ ...intentions[0], key: forgedApply,
    input: { ...intentions[0].input, key: forgedApply } }]);
  const [step] = (executeRecord(result).steps as object[]);
  const forgedResult = { ...executeRecord(result), steps: [{ ...step, key: forgedApply }] };
  // A real store row with valid digests and a matching apply key, but no
  // additional request observation to justify the higher drain number.
  const forgedReceipt = commitExecute(host.root, invocation, `loop-io:loop-io/receipts/${digest(forged)}/000000.json`,
    requestDigest, "receipt", { key: forged, seq: 0, requestDigest,
      result: forgedResult, resultDigest: canonicalDigest(forgedResult) });
  expect(forgedReceipt.outcome).toBe("appended");
  expect(() => resolveStoredGroupedInput(operation, { ...stored, expectedHead: forgedReceipt.head, refs }))
    .toThrow("Selection cancellation differs from its committed application.");

  // A historical page can lead to the fresh follow-on, but that route needs an extra drain count.
  const unique = preCapSelection(split, suffix);
  const earlierPage = { ...page, requests: requests.slice(1, cursor), next: cursor };
  const earlierBytes = earlierPage.requests.reduce((size, request) => size + continuationBytes(request) + 1, 0);
  expect(earlierBytes + continuationBytes(requests[cursor]!) + 1).toBeGreaterThan(REQUEST_OBSERVATION_MAX);
  const earlierDigest = canonicalDigest(earlierPage);
  unique.host.setLaunchRespond(async (request, normal) => {
    if (request.key !== selectionKey) return normal();
    expect(commitExecute(unique.host.root, invocation, `requests:1:${earlierDigest}`, earlierDigest,
      "observation", { operation: "requests", result: earlierPage }).outcome).toBe("appended");
    const response = await normal();
    return { ...response, output: unique.legacySelection(response) };
  });
  expect((await unique.host.execute()).status).toBe("partial");
  const uniqueStore = executeStore(unique.host.root, invocation);
  const recorded = uniqueStore.store.readRecords(uniqueStore.scope);
  const selected = recorded.records.find(row => row.opKey === `operation:${selectionKey}`)!;
  const drained = recorded.records.find(row => row.kind === "receipt" && executeField(row.body, "key") === drainKey)!;
  const replay = resolveStoredGroupedInput("selection", {
    root: unique.host.root, invocation, key: selectionKey, scope: uniqueStore.scope, storeId: recorded.identity.storeId,
    expectedHead: { seq: drained.seq, hash: drained.digest },
    refs: { committed: true, input: { seq: selected.seq, digest: selected.digest } },
  });
  expect(resultOf(checkedOutput("selection", executeRecord(replay.replay)), "requests")).toEqual(split);

  // The actual follow-on deduplicates to the older row. The newer row at a
  // different cursor also reaches the end in one follow-on, but was not used.
  const ambiguous = preCapSelection(split, suffix);
  const historical = [cursor, cursor - 1].map(start => {
    const result = { ...page, requests: requests.slice(start) };
    const hash = canonicalDigest(result);
    return { key: `requests:${start}:${hash}`, hash, result };
  });
  let cutAmbiguous = false;
  ambiguous.host.setLaunchRespond(async (request, normal) => {
    if (request.key === selectionKey) {
      for (const { key, hash, result } of historical)
        expect(commitExecute(ambiguous.host.root, invocation, key, hash, "observation",
          { operation: "requests", result }).outcome).toBe("appended");
      const response = await normal();
      return { ...response, output: ambiguous.legacySelection(response) };
    }
    if (isCancellationDrainKey(request.key) && !cutAmbiguous) {
      cutAmbiguous = true;
      throw new Error("Controlled cut before the ambiguous cancellation drain receipt");
    }
    return normal();
  });
  ambiguous.host.setFailSave(() => cutAmbiguous);
  expect((await ambiguous.host.execute()).reason).toContain("Essential persistence failed");
  expect(ambiguous.host.current().action).toMatchObject({ kind: "pending", op: "drain", opKey: drainKey });
  expect(ambiguous.host.launches.filter(call => call.agent === "pitako.request-observer")
    .map(call => JSON.parse(call.task).cursor).filter(start => start > 0)).toEqual([cursor]);
  const replayStore = executeStore(ambiguous.host.root, invocation);
  const beforeReplay = replayStore.store.readRecords(replayStore.scope);
  const replaySelection = beforeReplay.records.find(row => row.kind === "receipt" && executeField(row.body, "key") === selectionKey)!;
  const retainedFollowOns = beforeReplay.records.filter(row => /^requests:[1-9]\d*:/.test(row.opKey));
  expect(retainedFollowOns.map(row => row.opKey)).toEqual(historical.map(row => row.key));
  expect(retainedFollowOns.every(row => row.seq < replaySelection.seq)).toBe(true);
  const pendingBacklog = readBacklog(ambiguous.host.root, "spec");
  expect(pendingBacklog.backlog!.tasks[0]!.status).toBe("pending");

  const replayStarts = ambiguous.host.launches.length;
  ambiguous.host.setFailSave();
  const budgetCode = "execute-continuation-budget:selection";
  expect(await ambiguous.host.execute()).toMatchObject({ status: "blocked", code: budgetCode });
  expect(await ambiguous.host.execute()).toMatchObject({ status: "blocked", code: budgetCode });
  expect(ambiguous.host.launches.slice(replayStarts).map(call => call.key)).toEqual([selectionReplayKey]);
  expect(replayStore.store.readRecords(replayStore.scope)).toEqual(beforeReplay);
  expect(readBacklog(ambiguous.host.root, "spec")).toEqual(pendingBacklog);
});

test("selection stops a pending pre-cap unsplit drain before effects and retains the named halt", async () => {
  const page = preCapRequestPage("change1");
  const { host, legacySelection } = preCapSelection(page);
  let beforeReceipt = false;
  host.setLaunchRespond(async (request, normal) => {
    if (isCancellationDrainKey(request.key)) {
      beforeReceipt = true;
      throw new Error("Controlled cut before the cancellation drain receipt");
    }
    const response = await normal();
    return request.key === selectionKey ? { ...response, output: legacySelection(response) } : response;
  });
  host.setFailSave(() => beforeReceipt);
  const first = await host.execute();
  expect(first.reason).toContain("Essential persistence failed");
  const { store, scope } = executeStore(host.root, invocation);
  const before = store.readRecords(scope);
  const cursor = host.current();
  expect(cursor.action).toMatchObject({ kind: "pending", op: "drain" });
  expect(isCancellationDrainKey(cursor.action.opKey)).toBe(true);
  expect(cursor.halt).toBeNull();
  expect(before.records.some(row => row.kind === "receipt" &&
    executeField(row.body, "key") === cursor.action.opKey)).toBe(false);
  const backlog = readBacklog(host.root, "spec");
  expect(backlog.backlog!.tasks[0]!.status).toBe("pending");

  const starts = host.launches.length;
  host.setFailSave();
  const budgetCode = "execute-continuation-budget:selection";
  expect(await host.execute()).toMatchObject({ status: "blocked", code: budgetCode });
  expect(host.current().halt.stage).toBe(budgetCode);
  expect(await host.execute()).toMatchObject({ status: "blocked", code: budgetCode });
  expect(host.launches.slice(starts).map(call => call.key)).toEqual([selectionReplayKey]);
  expect(store.readRecords(scope)).toEqual(before);
  expect(readBacklog(host.root, "spec")).toEqual(backlog);
});

async function maximalAdvanceEnvelope(host: ControllerHost, transitionCancellation = false) {
  const backlog = seedBacklog(host);
  maxAcceptance(backlog.acceptance);
  backlog.acceptanceHistory = maxAcceptanceHistory(backlog.acceptance);
  const { root } = host;
  const taskId = backlog.tasks[0]!.id;
  const page = transitionCancellation ? preCapRequestPage(taskId) : requestPage();
  const key = `invoke-${invocation}.l${LOOP_SUMMARIES_MAX}.nextAdvance`;
  const applyKey = key.replace(/\.nextAdvance$/, ".cancel-1");
  const dbPath = path.join(root, "board.sqlite");
  const { requestId, kind, origin } = page.requests[0]!;
  const cancellationInput = { root, invocation, specId: "spec", dbPath, key: applyKey,
    loop: LOOP_SUMMARIES_MAX, authority: backlog.authority,
    director: { select: null, changes: [], reason: "Persist the transition cancellation" },
    cancellations: [{ taskId, requestId, kind, origin }] };
  const cancelled = { ...backlog.tasks[0]!, id: "cancelled", status: "obsolete" as const, goal: "Cancelled work",
    history: [{ invocation, loop: 1, event: "cancel", reason: JSON.stringify({
      taskId: "cancelled", requestId: "cancel", kind: "cancel", origin: "main", reason: "Cancelled".padEnd(LOOP_SUMMARY_TEXT_MAX, "c"),
    }) }] };
  backlog.tasks.push(cancelled);
  const file = backlogPath(root, "spec");
  let scopeBytes = continuationBytes(cancelledScope(backlog));
  if (transitionCancellation) {
    writeFileSync(file, JSON.stringify(backlog));
    const before = readBacklog(root, "spec");
    // Leave only enough room for the new cancellation, which must travel inline.
    const planned = planBacklogApply({ ...cancellationInput, expectedDigest: before.digest }, before, "advance");
    scopeBytes = continuationBytes(planned.cancelledScope);
  }
  cancelled.goal += "x".repeat(CANCELLED_SCOPE_MAX - scopeBytes);
  const scope = cancelledScope(backlog);
  writeFileSync(file, JSON.stringify(backlog));
  const board = await openBoard(dbPath);
  const view = maxView(GROUPED_BOARD_VIEW_MAX);
  try {
    const workspace = repositoryIdentity(root);
    const topic = board.ensureOwnedTopic(workspace, topicOwner(root, "spec"), { title: "Execute spec" });
    board.post(workspace, { topicId: topic.id, type: "FINDING", content: view.posts[0]!.content });
  } finally { board.close(); }
  const prepareInput = { root, invocation, specId: "spec", loop: LOOP_SUMMARIES_MAX + 1, dbPath, previousConfirmedUnit: null };
  const startedAt = 1_790_000_000_000;
  const request = { root, invocation, key, prepare: prepareInput, requests: { cursor: 0 }, requestObservation: 0,
    loopStartedAt: startedAt,
    transition: { taskId, tasks: { [taskId]: { completed: false, cancel: null } }, requestObservation: 0 } };
  const inputHead = commitExecute(root, invocation, `operation:${key}`, canonicalDigest({ operation: "advance", ...request }),
    "operation", { operation: "advance", request }).head!;
  const unit = appendLedger(root, invocation, {
    expected: { count: 0, head: null }, spec: { content: spec, digest: digest(spec) },
    record: { kind: "unit", loop: 1, body: { taskId, attempt: 1 } },
  });
  const { backlog: settledBacklog, ...settlement } = apply({
    root, invocation, specId: "spec", loop: 1, authority: backlog.authority, key: "settle-task",
    expectedDigest: readBacklog(root, "spec").digest, settle: true,
    progress: { taskId, progress: maxProgress, remaining: "Repair" },
    director: { select: null, changes: [], reason: "Record task progress" },
  });
  let loop = unit;
  const text = "x".repeat(LOOP_SUMMARY_TEXT_MAX);
  const summaryBody = {
    results: [{ taskId, remaining: [text] }], review: { reason: text }, compliance: { reason: text },
    plan: { rejection: { diagnostic: text } },
  };
  for (let number = 1; number <= LOOP_SUMMARIES_MAX; number++)
    loop = appendLedger(root, invocation, { expected: loop, record: { kind: "loop", loop: number, body: summaryBody } });
  const summaries = loopSummaries(root, invocation, loop);
  expectMaxLoopSummaries(summaries);
  // Store real step results in the grouped receipt shape read by transportOutput.
  function receipt(key: string, result: Record<string, unknown>) {
    const relative = `loop-io/receipts/${digest(key)}/000000.json`;
    const marker = { key, seq: 0, result, resultDigest: canonicalDigest(result) };
    const saved = commitExecute(root, invocation, `loop-io:${relative}`, marker.resultDigest, "receipt", marker);
    return { path: path.join(ledgerPath(root, invocation), relative), digest: canonicalDigest(marker),
      head: saved.head, storeId: saved.identity.storeId, P: saved.P };
  }
  const drainSteps = [
    { key: "unit-task", operation: "ledger", result: unit },
    { key: "settle-task", operation: "apply", result: { ...settlement,
      acceptance: settledBacklog!.acceptance, acceptanceHistory: settledBacklog!.acceptanceHistory } },
    { key: "archive-loop", operation: "ledger", result: { ...loop, summaries } },
  ];
  expect(drainSteps).toHaveLength(ADVANCE_DRAIN_MAX);
  const { P: _, ...drain } = receipt(`${key}.drain`, { invocation, steps: drainSteps });
  const prepared = await runOperation("prepare", prepareInput);
  const current = readBacklog(root, "spec");
  const prepareKey = `${key}.prepare`;
  commitExecute(root, invocation, `loop-io:loop-io/steps/${digest(prepareKey)}/000000.json`, canonicalDigest(prepareInput),
    "marker", { key: prepareKey, operation: "prepare", result: prepared, resultDigest: canonicalDigest(prepared),
      context: { tasks: current.backlog!.tasks, digest: current.digest, current: null } });
  const pageDigest = canonicalDigest(page);
  commitExecute(root, invocation, `requests:0:${pageDigest}`, pageDigest, "observation", { operation: "requests", result: page });
  const advance = receipt(key, { invocation, operation: "advance", steps: [
    { key: `${key}.drain`, operation: "drain", result: drain },
    { key: prepareKey, operation: "prepare", result: prepared },
    { key: `${key}.requests`, operation: "requests", result: page },
  ] });
  return { advance, backlog, cancellationInput: { ...cancellationInput, expectedDigest: current.digest },
    drainSteps, inputHead, key, loop, page, receipt, scope, startedAt, summaries, summaryBody, view };
}

test("transportOutput fits a committed pre-cap advance cancellation replay at the inline scope cap", async () => {
  const host = fixture(spec);
  const { root } = host;
  const { advance, backlog, cancellationInput, inputHead, key, page, receipt, scope, view } =
    await maximalAdvanceEnvelope(host, true);
  const cancelledApply = await runOperation("apply", cancellationInput);
  expect(cancelledApply).toMatchObject({ acceptance: backlog.acceptance, acceptanceHistory: backlog.acceptanceHistory, view });
  expect(Array.isArray(executeField(cancelledApply, "completedTasks", "tasks"))).toBe(true);
  const appliedScope = cancelledApply.cancelledScope;
  if (!Array.isArray(appliedScope)) throw new Error("Expected the applied cancellation scope");
  const request = cancellationInput.cancellations[0]!;
  expect(appliedScope.find(task => executeField(task, "id") === request.taskId)).toMatchObject({ cancel: request });
  expect(continuationBytes(appliedScope)).toBe(CANCELLED_SCOPE_MAX);
  const cancellationKey = key.replace(/\.nextAdvance$/, ".cancellationDrain1");
  const cancellation = receipt(cancellationKey, { invocation,
    steps: [{ key: cancellationInput.key, operation: "apply", result: JSON.parse(JSON.stringify(cancelledApply)) }] });
  const { scope: storeScope, store } = executeStore(root, invocation);
  const beforeReplay = store.readRecords(storeScope);
  const storedInput = { root, invocation, key: `${key}.r1`, storeId: advance.storeId,
    scope: storeScope, expectedHead: advance.head,
    refs: { input: { seq: inputHead.seq, digest: inputHead.hash }, cancellationDrain: cancellationKey } };
  const replay = checkedOutput("advance", executeRecord(resolveStoredGroupedInput("advance", storedInput).replay));
  expect(replay.head).toEqual(cancellation.head);
  expect(replay.P.prompt.transition.drained).toEqual({ digest: cancelledApply.digest, cancelledScope: appliedScope });
  expect(replay.P.prompt.transition.drainedReference).toEqual({ path: cancellation.path, digest: cancellation.digest });
  expect(replay.P.prompt.selectedTask).toBeNull(); // prepare and cancellation apply do not select a worker.
  expectMaxLoopSummaries(replay.P.prompt.loopSummaries);
  expect(resultOf(replay, "prepare").cancelledScope).toEqual(scope);
  expect(resultOf(replay, "prepare").view).toEqual(view);
  expect(resultOf(replay, "requests")).toEqual(page);
  expect(() => resolveStoredGroupedInput("advance", { ...storedInput,
    refs: { ...storedInput.refs, cancellationDrain: cancellationKey.replace(/1$/, "2") },
  })).toThrow("Cancellation drain differs from its committed advance");
  expect(store.readRecords(storeScope)).toEqual(beforeReplay);
});

test("observe.mjs and closing replay fit maximal final inventories and summaries", async () => {
  const host = fixture(spec, { realCheckout: true });
  const { root } = host;
  const { advance, drainSteps, key, loop: advanceLoop, page, scope, startedAt, summaries, summaryBody, view } =
    await maximalAdvanceEnvelope(host);
  expect(continuationBytes(scope)).toBe(CANCELLED_SCOPE_MAX);
  const observation = { memo: "Advisory only", evidenceLimits: [], observations: [] };
  observation.memo += "x".repeat(DEMAND_OBSERVATION_MAX - continuationBytes(observation));
  const demandKey = `${key.replace(/\.nextAdvance$/, "")}.demand-observation`;
  const reference = { key: demandKey, runId: "d".repeat(36), path: path.join(root, `${demandKey}.json`),
    sha256: canonicalDigest(observation) };
  const analyses = [{ reference, digest: canonicalDigest(observation),
    result: { key: demandKey, runId: reference.runId, agent: "pitako.demand-observer", ok: true,
      results: [{ savedOutputPath: reference.path, exitCode: 0 }], structuredOutput: observation } }];
  const output = checkedOutput("advance", { ...advance, analyses });
  expect(output.analyses).toEqual(analyses);
  expect(resultOf(output, "drain").projection.steps.map((step: { key: string }) => step.key))
    .toEqual(drainSteps.map(step => step.key));
  expect(resultOf(output, "drain").projection.steps.at(-1).result.summaries).toEqual(summaries);
  expect(resultOf(output, "prepare").cancelledScope).toEqual(scope);
  expect(resultOf(output, "drain").projection.steps.find((step: { operation: string }) => step.operation === "apply")
    .result.cancelledScope).toEqual({ same: ["projection", "steps", "prepare", "result", "cancelledScope"], digest: canonicalDigest(scope) });
  expect(resultOf(output, "requests")).toEqual(page);
  expect(resultOf(output, "prepare").view).toEqual(view);
  expect(output.P.preview.pendingDemand.requests.total).toBe(page.requests.length);

  const candidate = host.observedCandidate();
  const hash = digest("retained evidence");
  const evaluation = { key: "pitako.reviewer", model: "anthropic/claude-opus-4-6" };
  const models = { r1: evaluation, r2: evaluation, synthesis: evaluation };
  const association = { invocation, root, commonDir: path.join(root, ".git"), digest: digest(spec), maxCycles: 30,
    source: path.join(root, ".pitako/plans/spec.md"), sourceRefs: [], loop: 0,
    missionId: nativeRunId(invocation), missionPath: path.join(root, ".pi/subagents/native-missions/native-mission.json") };
  admitExecuteRoot(root, invocation, { association, models: { ...models, taskReviewer: evaluation.model, taskSynthesis: evaluation.model },
    admissionBinding: hash, amendments: [], revivalContextPeak: 0, startedAt, timeouts: null });
  const acceptance = maxAcceptance(([
    ["typecheck", "bun run typecheck"], ["test", "bun run test"], ["diff", "git diff --check"],
    ["focused", "bun test tests/execute-loop.test.ts"], ["docs", "test -s README.md"], ["manifest", "test -s package.json"],
  ] as const).map(([id, command]) => ({ id, command, cwd: root })));
  const acceptanceHistory = maxAcceptanceHistory(acceptance);
  const gate = { before: candidate, after: candidate, mutated: false, metric: null,
    gates: acceptance.map(({ id }) => ({ id, status: "pass", exit: 0, ms: 12_345, tail: "g".repeat(512), logRef: hash })),
    progress: { nonImproving: 0, last5: [{ value: null, best: null, fingerprint: candidate.fingerprint,
      gatesPassed: acceptance.length, gatesTotal: acceptance.length }], stalls: 0 }, stalled: false, contextPeak: null };
  const gateReceipt = { ...gate, view: maxView(viewBudget(continuationBytes(gate) + ',"view":'.length)) };
  expect(continuationBytes(gateReceipt)).toBe(viewBudget(0));
  const reviewReference = (key: string) => {
    const runId = nativeRunId(key);
    const draft = path.join(root, ".pi/agent/sessions/--Users-doug-worktree-pitako--/subagent-artifacts/outputs", runId);
    const file = path.join(draft, "review", `${key}.json`);
    return { key, runId, agent: "pitako.reviewer", model: evaluation.model, outputReference: path.join(draft, `${key}.md`),
      results: [{ savedOutputPath: file, structuredOutputPath: path.join(draft, "structured-output", runId, "output.json") }] };
  };
  const stored = executeStore(root, invocation);
  const code = "execute-continuation-budget:advance";
  let loop = advanceLoop;
  for (const verdict of ["material-gaps", "clear"] as const) {
    const number = LOOP_SUMMARIES_MAX + (verdict === "material-gaps" ? 1 : 4);
    const base = `invoke-${invocation}.l${number}`, namespace = `${base}.review.`;
    const plan = { ref: { ...reviewReference(`${base}.director`), agent: "pitako.execution-director" }, barrier: null, reused: false };
    const usage = (key: string) => ({ id: `${nativeRunId(key)}:0`, tokens: 1_234_567 });
    const selectionKey = `${base}.selectionIO`;
    const selection = { key: selectionKey, apply: { loop: number }, plan, usage: [usage(plan.ref.key)], loopStartedAt: startedAt };
    const selectionHead = commitExecute(root, invocation, `operation:${selectionKey}`, canonicalDigest(selection), "operation",
      { operation: "selection", request: selection }).head!;
    const gateKey = `${base}.acceptance.gate`;
    const gateHead = commitExecute(root, invocation, `final-gate:${gateKey}`, canonicalDigest(gateReceipt), "final-gate",
      { receipt: gateReceipt }).head!;
    const reviewRefs = ["director-prepare", "independent-evidence-contract-r1", "independent-evidence-contract-r2",
      "independent-budget-soundness-r1", "independent-budget-soundness-r2", "director-synthesis"].map(role => reviewReference(namespace + role));
    const assessments = Array.from({ length: 8 }, (_, i) => ({
      findingId: `evidence-contract-r${1 + i % 2}-${1 + Math.floor(i / 2)}`, requirement: "continuation-budget-extra AC1, AC6",
      consequence: "The closing projection can exceed its transport budget.", material: true, reason: "Evidence: ",
    }));
    assessments[0]!.reason += "x".repeat(CLOSING_REVIEW_INVENTORY_MAX - continuationBytes(assessments));
    expect(continuationBytes(assessments)).toBe(CLOSING_REVIEW_INVENTORY_MAX);
    const review = { status: "completed", phase: "synthesis", verdict, reason: "é".repeat(108) + "\x01".repeat(144),
      unresolved: verdict === "clear" ? [] : assessments, nativeFailure: null,
      references: reviewRefs.map(ref => ({ ...ref, barrier: null, reused: false })) };
    const integratedReview = { version: 3, namespace, query: JSON.stringify(candidate), revision: 1,
      decision: { reference: { stateKey: `invoke-${invocation}`, loop: number } }, models, phase: "synthesis",
      receipts: [{ gate: `${namespace}synthesis`, digest: hash, accessible: true }],
      originals: reviewRefs.map(({ key, runId, results }) => ({ id: `${key}.v1.a1`, key, runId, path: results[0]!.savedOutputPath, sha256: hash })) };
    const complianceRef = reviewReference(`${base}.compliance`);
    const original = { key: complianceRef.key, runId: complianceRef.runId, path: complianceRef.results[0]!.savedOutputPath, digest: hash };
    const requirement = { id: "missing", source: "spec", status: "gap", reason: "Outstanding requirement",
      evidence: ["src/entry.ts"], checks: ["test"] };
    const value = { status: "gaps", reason: "Unresolved requirements", requirements: [requirement] };
    const projected = () => closingCompliance(value, original, "pitako.reviewer", candidate, scope);
    const inventoryBytes = ({ reason, unresolved }: ReturnType<typeof projected>) => continuationBytes({ reason, unresolved });
    requirement.reason += "x".repeat(CLOSING_COMPLIANCE_INVENTORY_MAX - inventoryBytes(projected()));
    const compliance = verdict === "clear" ? projected() : undefined;
    if (compliance) expect(inventoryBytes(compliance)).toBe(CLOSING_COMPLIANCE_INVENTORY_MAX);
    const timeoutMs = 86_400_000;
    const seed = { input: { seq: selectionHead.seq, digest: selectionHead.hash }, complianceTimeoutMs: timeoutMs, body: {
      number, cursor: 0, manifest: [], plan: { ...plan, stage: "admitted", association: { ...association, loop: number } },
      attempt: null, results: [], kind: "final", startedAt, acceptance, acceptanceHistory, cancelledScope: scope, candidate,
      finalAttempt: { key: `${base}.acceptance`, number: 1, gate: { key: gateKey, stage: "receipt", receipt: gateReceipt,
        record: { seq: gateHead.seq, digest: gateHead.hash } } },
      recoveries: [], analysisCalls: reviewRefs.map(({ key, runId }) => ({ key, stage: "receipt", ref: { key, runId }, timeoutMs, barrier: null })),
      review, integratedReview, usage: [...selection.usage, ...reviewRefs.map(({ key }) => usage(key))],
    } };
    commitExecute(root, invocation, `review-originals:${base}.reviewOriginals`, canonicalDigest(seed), "review-originals", { archiveSeed: seed });
    const record = closingArchive(seed, compliance, { input: 12_345, output: 12_345, cacheRead: 123_456, cacheWrite: 12_345 });
    const observation = { version: 1, ok: true, root, commonDir: association.commonDir, checkout: candidate };
    const expected = loop;
    const observe = (archive: typeof record) => runCheckoutObserver(root,
      { expected: { invocation, ...expected }, body: { record: archive } });
    let addedBytes = 0;
    if (verdict === "material-gaps") {
      // A legacy inventory can fit as an archive body yet overflow the replay,
      // after the committed source fields have been taken out of the wire.
      const before = stored.store.readRecords(stored.scope);
      const wire = closingAdvancePacket(before.records, stored.store.read(stored.scope, before.head).P, before.identity,
        { ...record.body, observation });
      addedBytes = EXECUTE_TRANSPORT_MAX - continuationBytes(wire) + 1_024;
      const reason = assessments[0]!.reason + "x".repeat(addedBytes);
      const oversized = { ...record, body: { ...record.body, review: {
        ...review, unresolved: [{ ...assessments[0], reason }, ...assessments.slice(1)],
      } } };
      const { output: rejected } = observe(oversized);
      expect(stored.store.readRecords(stored.scope)).toEqual(before);
      expect(verifyLedger(root, invocation, loop)).toHaveLength(loop.count);
      expect(rejected).toMatchObject({ ok: false, code, reason: expect.stringContaining("UTF-8 bytes") });
    }
    const cut = observe(record);
    expect(cut.output, cut.stdout.toString().slice(0, 512)).toMatchObject(observation);
    // The full reason appears in the live archive, even though the summaries truncate it.
    if (addedBytes) expect(cut.stdout.byteLength + addedBytes).toBeGreaterThan(EXECUTE_TRANSPORT_MAX);
    const published = stored.store.readRecords(stored.scope);
    const retained = verifyLedger(root, invocation, cut.output.ledger).at(-1)!;
    const measured = closingAdvancePacket(published.records, stored.store.read(stored.scope, published.head).P,
      published.identity, retained.body);
    expect(continuationBytes({ ...observation, ledger: cut.output.ledger,
      summaries: loopSummaries(root, invocation, cut.output.ledger), store: measured }) + 1).toBe(cut.stdout.byteLength);
    if (verdict === "clear") {
      // Lose the first stdout after the child commits, before the caller admits it.
      expect(observe(record).stdout.equals(cut.stdout)).toBe(true);
      expect(stored.store.readRecords(stored.scope)).toEqual(published);
    }
    loop = cut.output.ledger;
    record.body.observation = observation;
    const finish = commitFinishDrain(root, number);
    const prefix = stored.store.read(stored.scope, finish.head);
    const replay = transportOutput("advance", closingAdvancePacket(prefix.records, prefix.P, prefix.identity, retained.body));
    expect(Buffer.byteLength(replay)).toBeLessThanOrEqual(EXECUTE_TRANSPORT_MAX);
    const output = JSON.parse(replay);
    const closing = output.P.prompt.closing;
    const source = closingArchiveSource(prefix.records, number)!;
    expect(closing).toMatchObject({ body: { acceptance }, source: source.ref });
    expect(closing.body).not.toHaveProperty("finalAttempt");
    expect(restoreClosingArchiveBody(closing, output.head, source)).toEqual(record.body);
    expect(() => restoreClosingArchiveBody(closing, output.head)).toThrow(expect.objectContaining({ code: "execute-continuation-integrity" }));
    const altered = { ...source, fields: { ...source.fields, acceptanceHistory: [] } };
    expect(() => restoreClosingArchiveBody(closing, output.head, altered))
      .toThrow(expect.objectContaining({ code: "execute-continuation-integrity" }));
    const changed = { ...closing, source: { ...closing.source, digest: "0".repeat(64) } };
    expect(() => restoreClosingArchiveBody(changed, output.head, source))
      .toThrow(expect.objectContaining({ code: "execute-continuation-integrity" }));
    expect(closing.summaries).toEqual(loopSummaries(root, invocation, loop));
    expectMaxLoopSummaries(closing.summaries.slice(0, -1), LOOP_SUMMARIES_MAX - 1);
    expect(appendLedger(root, invocation, { expected, record })).toEqual(loop);
    expect(stored.store.readRecords(stored.scope).head).toEqual(finish.head);
    if (verdict === "material-gaps")
      for (const next of [number + 1, number + 2])
        loop = appendLedger(root, invocation, { expected: loop, record: { kind: "loop", loop: next, body: summaryBody } });
  }
});

test("observe.mjs rejects an oversized non-final envelope before publishing the loop", async () => {
  const host = fixture(spec);
  const { root } = host;
  const { loop, summaryBody } = await maximalAdvanceEnvelope(host);
  const { store, scope } = executeStore(root, invocation);
  // Retain a pre-cap advance input whose exact transition inventory leaves room
  // for the ledger projection, but not for the observer's outer summaries.
  const tip = store.readRecords(scope);
  const key = `invoke-${invocation}.l${LOOP_SUMMARIES_MAX + 1}.nextAdvance`;
  const request = { key, prepare: { loop: LOOP_SUMMARIES_MAX + 2 }, loopStartedAt: 1_790_000_000_000,
    transition: { tasks: Object.fromEntries(Array.from({ length: 930 }, (_, index) =>
      [`follow-up-task-${index}`, { completed: false, cancel: null }])) } };
  expect(store.commit(scope, tip.head, `operation:${key}`, canonicalDigest(request),
    () => ({ kind: "operation", body: { operation: "advance", request } })).outcome).toBe("appended");
  const before = store.readRecords(scope);
  const P = store.read(scope, before.head).P;
  expect(continuationBytes(P)).toBeLessThan(EXECUTE_TRANSPORT_MAX);
  expect(continuationBytes(P) + continuationBytes(loopSummaries(root, invocation, loop))).toBeGreaterThan(EXECUTE_TRANSPORT_MAX);
  const { output } = runCheckoutObserver(root, { expected: { invocation, ...loop },
    body: { record: { kind: "loop", loop: LOOP_SUMMARIES_MAX + 1, body: { kind: "task", ...summaryBody } } } });
  expect(store.readRecords(scope).head, JSON.stringify(output)).toEqual(before.head);
  expect(verifyLedger(root, invocation, loop)).toHaveLength(loop.count);
  expect(output).toMatchObject({ ok: false, code: "execute-continuation-budget:advance",
    reason: expect.stringContaining("UTF-8 bytes") });
});

test.each([0, 1])("closing review inventory checks the cap + %i bytes before publishing originals", async excess => {
  const host = fixture(spec, { taskCount: 0, findings: true });
  host.setLimit(1);
  const base = `invoke-${invocation}.l1`, checkoutKey = `${base}.checkout`;
  const synthesisKey = `${base}.review.director-synthesis`;
  const { store, scope } = executeStore(host.root, invocation);
  let before: ReturnType<typeof store.readRecords> | undefined;
  host.setRespond((request, normal) => {
    const result = normal();
    if (request.key === synthesisKey) {
      const { screening } = result.structuredOutput;
      screening.verdict = "material-gaps";
      screening.assessments[0].material = true;
      const assessments = screening.assessments.filter((entry: { material: boolean }) => entry.material);
      assessments[0].reason += "x".repeat(CLOSING_REVIEW_INVENTORY_MAX + excess - continuationBytes(assessments));
      expect(continuationBytes(assessments)).toBe(CLOSING_REVIEW_INVENTORY_MAX + excess);
    }
    if (request.key === `${base}.reviewOriginals`) before = store.readRecords(scope);
    return result;
  });
  host.setFailSave(() => host.native.has(checkoutKey));
  const cut = await host.execute();
  if (excess) {
    expect(cut).toMatchObject({ status: "blocked", code: "execute-continuation-budget:advance" });
    expect(before).toBeDefined();
    expect(store.readRecords(scope)).toEqual(before!);
    expect(host.launches.some(call => call.key === checkoutKey)).toBe(false);
  } else {
    expect(cut.reason).toContain("Essential persistence failed");
    const retained = store.readRecords(scope);
    expect(retained.records.at(-1)?.kind).toBe("ledger");
    host.setFailSave();
    const outcome = await host.execute();
    expect(outcome.status, outcome.reason).toBe("partial");
    expect(continuationBytes(outcome.loopReport.verification.adversarial.unresolved)).toBe(CLOSING_REVIEW_INVENTORY_MAX);
    expect(host.launches.filter(call => call.key === checkoutKey)).toHaveLength(1);
    expect(host.launches.filter(call => call.key === `${checkoutKey}.closing-replay.r1`)).toHaveLength(1);
    expect(store.readRecords(scope).records.slice(0, retained.records.length)).toEqual([...retained.records]);
  }
});

test.each([0, 1])("closing advance checks the compliance inventory at the cap + %i bytes", async excess => {
  const host = fixture(spec, { taskCount: 0 });
  host.setLimit(1);
  const checkoutKey = `invoke-${invocation}.l1.checkout`;
  const complianceKey = `invoke-${invocation}.l1.compliance`;
  const { store, scope } = executeStore(host.root, invocation);
  const acceptance = [{ id: "full", command: "true", cwd: "." }];
  const acceptanceHistory = maxAcceptanceHistory(acceptance);
  const file = backlogPath(host.root, "spec");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 1, specId: "spec", authority: { specDigest: digest(spec), amendmentDigests: [] },
    tasks: [], acceptance, acceptanceHistory, lastApplied: null } satisfies Backlog));
  const inventory = {
    reason: "g".repeat(360),
    unresolved: [
      { id: "missing", source: "spec:expected behavior", status: "gap", reason: "Retained reason: " },
      { id: "blocked", source: "spec:verification", status: "blocked", reason: "Evidence is not accessible." },
    ],
  };
  inventory.unresolved[0]!.reason += "x".repeat(CLOSING_COMPLIANCE_INVENTORY_MAX + excess - continuationBytes(inventory));
  expect(continuationBytes(inventory)).toBe(CLOSING_COMPLIANCE_INVENTORY_MAX + excess);
  let admissionHead: ReturnType<typeof store.readRecords>["head"] | undefined;
  host.setRespond((request, normal) => {
    const result = normal();
    if (request.key === complianceKey) {
      admissionHead = store.readRecords(scope).head;
      result.structuredOutput = { status: "gaps", reason: inventory.reason,
        requirements: inventory.unresolved.map(requirement => ({ ...requirement, evidence: ["src/entry.ts"], checks: ["final"] })) };
    }
    return result;
  });
  host.setFailSave(() => host.native.has(checkoutKey));
  const cut = await host.execute();
  const before = store.readRecords(scope);
  const cursor = host.current();
  const replay = { root: host.root, invocation, key: `${complianceKey}.closing-replay`,
    scope, storeId: cursor.storeId, expectedHead: cursor.head,
    refs: { input: cursor.action.input, closing: { key: complianceKey, runId: cursor.action.runId, loop: 1 } } };
  if (excess) {
    const code = "execute-continuation-budget:advance";
    expect(cut).toMatchObject({ status: "blocked", code });
    expect(admissionHead).toBeDefined();
    expect(before.head).toEqual(admissionHead!);
    expect(host.launches.some(call => call.key === checkoutKey || call.key.includes("Drain"))).toBe(false);

    // A retained archive may have been written before the producer cap.
    const producer = host.native.get(complianceKey)!;
    const ref = { key: complianceKey, runId: producer.runId! };
    const original = { ...ref, path: producer.results![0]!.structuredOutputPath!,
      digest: canonicalDigest(producer.structuredOutput) };
    const seed = executeField(before.records.find(row => row.kind === "review-originals")!.body, "archiveSeed") as
      Parameters<typeof closingArchive>[0] & { expected: Parameters<typeof verifyLedger>[2] };
    const record = closingArchive(seed, { ...inventory, status: "gaps", original,
      ref: { ...ref, agent: producer.agent, results: [{ savedOutputPath: original.path }] } },
      producer.results![0]!.usage);
    record.body.observation = { version: 1, ok: true, root: host.root, checkout: record.body.candidate };
    const frozen = { content: spec, digest: digest(spec) };
    const append = { expected: seed.expected, spec: frozen, record };
    expect(() => appendLedger(host.root, invocation, append)).toThrow(code);
    expect(store.readRecords(scope).head).toEqual(before.head);
    const first = { seq: 0, prev: null, kind: "spec", loop: 0, body: frozen };
    const legacy = store.commit(scope, before.head, "ledger:0", canonicalDigest(append),
      () => ({ kind: "ledger", body: { entries: [first, { ...record, seq: 1, prev: canonicalDigest(first) }] } }));
    expect(legacy.outcome).toBe("appended");
    const retained = store.readRecords(scope);
    expect(() => resolveStoredGroupedInput("advance", replay)).toThrow(code);
    expect(store.readRecords(scope)).toEqual(retained);

    // The same legacy inventory remains replayable if its finish receipt was
    // already committed before the cap. It fits the unchanged transport limit.
    const finish = commitFinishDrain(host.root, 1);
    const completed = store.readRecords(scope);
    expect(finish.outcome).toBe("appended");
    const output = checkedOutput("advance", resolveStoredGroupedInput("advance", replay).replay as Record<string, unknown>);
    expect(output.head).toEqual(finish.head);
    expect(restoreClosingArchiveBody(output.P.prompt.closing, output.head, closingArchiveSource(completed.records, 1))).toEqual(record.body);
    expect(store.readRecords(scope)).toEqual(completed);
    return;
  }
  expect(cut.reason).toContain("Essential persistence failed");
  const archive = before.records.find(row => row.kind === "ledger")!;
  const entries = executeField(archive.body, "entries") as { kind: string; body: Record<string, unknown> }[];
  const body = entries.find(entry => entry.kind === "loop")!.body;
  expect(body.compliance).toMatchObject(inventory);
  expect(body.acceptanceHistory).toEqual(acceptanceHistory);
  const output = checkedOutput("advance", resolveStoredGroupedInput("advance", replay).replay as Record<string, unknown>);
  expect(restoreClosingArchiveBody(output.P.prompt.closing, output.head, closingArchiveSource(before.records, 1))).toEqual(body);
  const after = store.readRecords(scope);
  expect(after.records.slice(0, -1)).toEqual([...before.records]);
  expect(after.records.at(-1)).toMatchObject({ kind: "receipt", body: { key: `invoke-${invocation}.l1.finishDrain.drain` } });
  expect(checkedOutput("advance", resolveStoredGroupedInput("advance", replay).replay as Record<string, unknown>)).toEqual(output);
  expect(store.readRecords(scope).head).toEqual(after.head);
});

function maximalRepair(workHeavy = false, { a2Continues = false } = {}) {
  const capturedA3 = workHeavy && !a2Continues;
  const tail = "\\".repeat(FOLDED_GATE_TAIL_MAX);
  const last = attemptKey(A_max);
  const host = fixture(spec, {
    humanPosts: maxView(GROUPED_BOARD_VIEW_MAX).posts,
    boardAuthority: BOARD_VIEW_AUTHORITY,
    gateTail: key => key.includes(".t1.a")
      ? (capturedA3 || key.startsWith(`${last}.`) ? tail : "") : undefined,
    gatePosts: (_key, evidence) => {
      // A captured close shares the folded gate, including all its escaped
      // tails, with the Board view. Don't allocate the same room twice.
      const payload = capturedA3 ? closeGateWithoutView(evidence, evidence.gates) : evidence;
      const view = maxView(viewBudget(continuationBytes({ ...payload, view: null }) - 4));
      expect(continuationBytes({ ...payload, view })).toBe(viewBudget(0));
      return view.posts;
    },
  });
  const backlog = seedBacklog(host, capturedA3 ? "diagnosis" : "command", true);
  const page = requestPage();
  const outputs = new Map<string, ReturnType<typeof checkedOutput>>();
  const capturedWorkers = new Map<string, number>();
  const reviewProjections = new Map<string, number>();
  let cut: string | undefined;
  let lostCloseDispatch = false;
  host.setLimit(1);
  host.setTaskGatePass(key => capturedA3 ? key.startsWith(`${last}.`) : !key.startsWith(`${attemptKey(1)}.`));
  host.setRespond((request, normal) => {
    if (request.agent === "pitako.request-observer" && request.key.startsWith(`${last}.close.`))
      return { ...normal(), output: JSON.stringify(page) };
    if (request.agent === "pitako.worker") {
      const result = request.key === attemptKey(2) && !a2Continues ? normal() : host.result(request, {
        status: request.key === last ? "complete" : "continue", work: "Maximal worker report ", remaining: [],
    });
      const value = result.structuredOutput;
      const continuesAtA2 = request.key === attemptKey(2) && a2Continues;
      if (continuesAtA2) value.remaining = ["Finish the repair."];
      else if (request.key !== last) value.remaining = Array.from({ length: 4 }, (_, i) => `repair ${i}: `.padEnd(360, "r"));
      const reference = { key: request.key, runId: result.runId, sha256: "a".repeat(64),
        path: path.join(host.root, ".pi/native-originals", result.runId!, `${request.key}.json`) };
      const usage = result.results?.[0]?.usage;
      value.knowledge = (workHeavy && request.key === attemptKey(1)) || continuesAtA2
        ? { findings: [], handoff: request.key === attemptKey(1) ? "first repair handoff" : "second repair handoff" }
        : { findings: Array.from({ length: 8 }, (_, i) => `${i}`.repeat(2048)), handoff: "h".repeat(2048) };
      value.continuation = { mode: "fresh", reason: "r".repeat(200) };
      value.work += "w".repeat(W_MAX - continuationBytes({ value, reference, usage }));
      capturedWorkers.set(request.key, continuationBytes({ value, reference, usage }));
      return result;
    }
    if ([`${attemptKey(2)}.task-reviewer`, `${attemptKey(2)}.task-synthesis`].includes(request.key)) {
      const result = normal();
      const body = result.structuredOutput;
      for (const name of ["completeness", "correctness", "scope"])
        body[name] = { verdict: "Repair required", score: 8, findings: Array.from({ length: 8 }, (_, i) => ({
          summary: `${name} ${i}: `, evidence: "src/change1.ts:1", introducedByDelta: true, affectsTask: true,
        })) };
      body.remaining = Array.from({ length: 4 }, (_, i) => `repair ${i}: `.padEnd(256, "r"));
      body.diagnosis = "d".repeat(360);
      body.revival = "v".repeat(360);
      const projected = () => {
        const reference = { key: request.key, runId: result.runId!, path: result.results![0]!.savedOutputPath!,
          digest: canonicalDigest(body) };
        return { reference, agent: result.agent, projection: taskReviewProjection(body, reference, true) };
      };
      let slack = TASK_REVIEW_PROJECTION_MAX - continuationBytes(projected());
      for (const answer of [body.completeness, body.correctness, body.scope])
        for (const finding of answer.findings) {
          const units = 256 - finding.summary.length;
          const bytes = Math.min(slack, 2 * units);
          const escapes = Math.max(0, bytes - units);
          finding.summary += "\\".repeat(escapes) + "s".repeat(bytes - 2 * escapes);
          slack -= bytes;
        }
      reviewProjections.set(request.key, continuationBytes(projected()));
      return result;
    }
    return normal();
  });
  host.setLaunchRespond(async (request, normal) => {
    if (cut === request.key && cut === `${attemptKey(2)}.close`) {
      lostCloseDispatch = true;
      throw new Error("Controlled loss before close dispatch");
    }
    const result = await normal();
    if (!result.ok || !request.agent?.startsWith("pitako.loop-")) return result;
    const { operation } = JSON.parse(request.task);
    if ((["baseline", "gate", "close"].includes(operation) && (capturedA3 || request.key === `${last}.${operation}`)) ||
        (workHeavy && [`${attemptKey(1)}.close`, `${attemptKey(2)}.gate`].includes(request.key))) {
      const parsed = JSON.parse(result.output!);
      // The shared controller already uses production transportOutput for close.
      const wire = operation === "close" ? parsed : checkedOutput(operation, parsed);
      if (operation === "close") expect(Buffer.byteLength(result.output!), request.key).toBeLessThanOrEqual(61_440);
      const { history: _, ...definition } = backlog.tasks[0]!;
      expect(unpackSelectedTask(wire.P.prompt.selectedTask)).toEqual(definition);
      expect(continuationBytes(wire.P.prompt.selectedTask)).toBe(SELECTED_TASK_MAX);
      outputs.set(request.key, wire);
      if (operation !== "close") return { ...result, output: JSON.stringify(wire) };
    }
    return result;
  });
  host.setFailSave(() => lostCloseDispatch || cut !== undefined && outputs.has(cut));
  return { host, last, outputs, capturedWorkers, reviewProjections, backlog, page, tail,
    cutAfterGate: (value: boolean, attempt = last) => { cut = value ? `${attempt}.gate` : undefined; },
    cutBeforeA2Close: (value: boolean) => {
      cut = value ? `${attemptKey(2)}.close` : undefined;
      lostCloseDispatch = false;
    } };
}

const archived = (host: ControllerHost) => JSON.stringify((host.records() as ReturnType<typeof verifyLedger>)
  .flatMap<unknown>(record => record.kind === "unit" ? [record.body] :
    record.kind === "loop" ? [record.body.results] : [])).replaceAll(host.root, "<root>");

test("first-attempt gate replay fits and verifies the committed delta without script history", async () => {
  const host = fixture(spec, { gateTail: () => "", gatePosts: (_key, evidence) =>
    maxView(viewBudget(continuationBytes({ ...evidence, view: null }) - 4)).posts });
  const first = attemptKey(1), gateKey = `${first}.gate`;
  seedBacklog(host, "id", true);
  host.setLimit(1);
  host.setRespond((request, normal) => {
    if (request.agent !== "pitako.worker") return normal();
    const value = { status: "complete", work: "Complete", remaining: [] };
    const result = host.result(request, value);
    const reference = { key: first, runId: result.runId, sha256: "a".repeat(64),
      path: path.join(host.root, ".pi/native-originals", result.runId!, `${first}.json`) };
    value.work += "x".repeat(W_MAX - continuationBytes({ value, reference, usage: result.results?.[0]?.usage }));
    return result;
  });
  host.setFailSave(() => host.native.has(gateKey));
  expect((await host.execute()).reason).toContain("Essential persistence failed");
  const { store, scope } = executeStore(host.root, invocation);
  const { records, identity } = store.readRecords(scope);
  const intent = records.find(row => row.opKey === `intent:${first}`)!;
  const gate = records.find(row => row.opKey === `operation:${gateKey}`)!;
  const { requestObservation } = executeRecord(executeField(gate.body, "request"));
  const netChanged = Array.from({ length: 200 }, (_, i) => `src/${i}`);
  const touched = ["reverted", ...netChanged];
  let padding = TASK_DELTA_PATHS_MAX - continuationBytes({ touched, netChanged });
  for (let i = 0; i < netChanged.length && padding > 1; i++) {
    const extra = Math.min(64, Math.floor(padding / 2));
    touched[i + 1] = netChanged[i] += "x".repeat(extra);
    padding -= 2 * extra;
  }
  touched[0] += "x".repeat(padding);
  expect(continuationBytes({ touched, netChanged })).toBe(TASK_DELTA_PATHS_MAX);
  const patch = "Controlled patch\n";
  const body = { patch, overflow: [] };
  const requestDigest = canonicalDigest(body);
  const { head: diff } = commitExecute(host.root, invocation, `task-delta:${requestDigest}`, requestDigest, "task-delta", body);
  if (!diff) throw new Error("Missing committed task delta");
  const delta = { touched, netChanged, overflow: null, diff: {
    store: { scope, storeId: identity.storeId, seq: diff.seq }, digest: diff.hash,
    sha256: digest(patch), bytes: Buffer.byteLength(patch), lines: 1, omitted: 0,
  } };
  const saved = commitTaskReviewContext({ root: host.root, invocation, intents: [intent.body], requestObservation }, delta);
  const { replay } = resolveStoredGroupedInput("gate", { root: host.root, invocation, scope,
    key: gateKey, storeId: identity.storeId, expectedHead: saved.head,
    refs: { input: { seq: gate.seq, digest: gate.digest }, committed: true } });
  const wire = checkedOutput("gate", executeRecord(replay));
  expect(continuationBytes(wire.P.prompt.execution.worker)).toBe(W_MAX);
  const { decodeLoopIOOutput } = continuationCodec();
  expect(decodeLoopIOOutput(wire).reviewContext.delta).toEqual(delta);
  wire.reviewContext.delta.touched[0] = "different";
  expect(() => decodeLoopIOOutput(wire)).toThrow(expect.objectContaining({ code: "execute-continuation-integrity" }));
});

async function uninterruptedMaximalRepair(workHeavy = false) {
  const { host, last, outputs, capturedWorkers, reviewProjections, backlog, page, tail } = maximalRepair(workHeavy);
  const outcome = await host.execute();
  expect([...outputs.keys()], outcome.reason).toEqual([
    ...(workHeavy ? [`${attemptKey(1)}.close`, `${attemptKey(2)}.gate`, `${attemptKey(2)}.close`] : [`${last}.baseline`]),
    `${last}.gate`, `${last}.close`,
  ]);
  expect([...reviewProjections.values()]).toEqual(workHeavy ? [] : Array(2).fill(TASK_REVIEW_PROJECTION_MAX));
  expect([...capturedWorkers.values()]).toEqual(Array(A_max).fill(W_MAX));
  expect(outcome.loopReport.halt).toBeNull();
  const lastWorker = host.launches.find(call => call.key === last)!;
  const inlineTask = JSON.parse(lastWorker.task.split("COMPLETE SELECTED TASK:\n")[1]!.split("\nTASK CONTINUATION")[0]!);
  expect(inlineTask).toMatchObject({ remaining: backlog.tasks[0]!.remaining, progress: backlog.tasks[0]!.progress,
    goal: backlog.tasks[0]!.goal, expectedResult: backlog.tasks[0]!.expectedResult });
  expect(inlineTask).not.toHaveProperty("history");
  const baseline = outputs.get(workHeavy ? `${attemptKey(2)}.close` : `${last}.baseline`);
  expect(baseline.P.prompt.execution.checkpoint.attempt).toBe(A_max);
  expect(baseline.P.prompt.selectedTask.gates).toEqual(backlog.tasks[0]!.gates);
  if (workHeavy) {
    // The two repair baselines are captured inside their predecessor closes.
    const { store, scope } = executeStore(host.root, invocation);
    for (let attempt = 1; attempt < A_max; attempt++) {
      const predecessor = outputs.get(`${attemptKey(attempt)}.close`);
      const next = attemptKey(attempt + 1);
      expect(resultOf(predecessor, "nextBaseline")).toMatchObject({ captured: true });
      expect(predecessor.P.prompt.execution.checkpoint.key).toBe(next);
      const charge = validateWorkerLaunch(predecessor.P.prompt.execution.checkpoint,
        store.read(scope, predecessor.head).P, predecessor.projection.view);
      const wireBytes = Buffer.byteLength(host.native.get(`${attemptKey(attempt)}.close`)!.output!);
      expect(charge).toBeLessThanOrEqual(EXECUTE_TRANSPORT_MAX);
      expect(wireBytes).toBeLessThanOrEqual(EXECUTE_TRANSPORT_MAX);
      console.log(`captured a${attempt + 1} after maximal failing predecessor: ${charge} B launch charge (${EXECUTE_TRANSPORT_MAX - charge} B spare); ${wireBytes} B close transport`);
      const fold = predecessor.P.prompt.execution.foldedContinuation;
      if (attempt === 2) expect(resultOf(predecessor, "seal").receipt).toMatchObject({ kind: "pause", outcome: "sealed" });
      const expected = fold.gate.receipt.gates.map((gate: { tail: string; status: string; logRef: string }, index: number) => {
        expect(gate).toMatchObject({ status: "fail", tail });
        return `${backlog.tasks[0]!.gates[index]!.id}: fail; ${gate.logRef}; ${tail}`;
      }).join("\n");
      expect(fold.gate.receipt.gates).toHaveLength(EXECUTE_TASK_GATES_MAX);
      expect(expected.length).toBeGreaterThan(4096);
      const launch = host.launches.find(call => call.key === next)!;
      const continuation = JSON.parse(launch.task.split("TASK CONTINUATION (data):\n")[1]!.split("\n")[0]!);
      expect(continuation.gateFailures).toBe(expected.slice(0, 4096));
    }
  }
  const gate = outputs.get(`${last}.gate`);
  const original = gate.P.prompt.execution.worker;
  const decodedGate = readTaskGateWire(gate, backlog.tasks[0]!.gates);
  expect(decodedGate.progress.last5).toHaveLength(5);
  expect(continuationBytes(original)).toBe(W_MAX);
  expect(original.reference.key).toBe(last);
  const close = outputs.get(`${last}.close`);
  expect(Buffer.byteLength(JSON.stringify(close))).toBeLessThanOrEqual(61_440);
  expect(JSON.stringify(close)).toMatch(/^[\x00-\x7f]+$/);
  expect(close.P.prompt.execution.checkpoint.attempt).toBe(A_max);
  expect(close.P.prompt.execution.worker).toEqual(original);
  expect(close.P.prompt.execution.foldedContinuation.gate.receipt.gates.map((g: { tail: string }) => g.tail))
    .toEqual(Array(EXECUTE_TASK_GATES_MAX).fill(tail));
  expect(resultOf(close, "nextRequests")).toEqual(page);
  const { store, scope } = executeStore(host.root, invocation);
  const before = store.readRecords(scope);
  if (workHeavy) {
    // At A_max the gate carries a review-context reference. The standalone
    // delta has no gate evidence and can use that room for the path lists.
    const gateRow = before.records.find(row => row.opKey === `operation:${last}.gate`)!;
    const { replay } = resolveStoredGroupedInput("gate", { root: host.root, invocation, scope,
      key: `${last}.gate`, storeId: gate.storeId, expectedHead: before.head,
      refs: { input: { seq: gateRow.seq, digest: gateRow.digest }, committed: true } });
    const wire = executeRecord(replay);
    const review = taskReviewContextHistory(before.records.find(row => row.opKey === `task-review-context:${last}`)!);
    const netChanged = Array.from({ length: 200 }, (_, index) => `src/${String(index).padStart(3, "0")}`.padEnd(12, "x"));
    const touched = ["reverted", ...netChanged];
    const paths = { touched, netChanged };
    touched[0] += "x".repeat(TASK_DELTA_PATHS_MAX - continuationBytes(paths));
    expect(continuationBytes(paths)).toBe(TASK_DELTA_PATHS_MAX);
    const seq = Number.MAX_SAFE_INTEGER, hash = "f".repeat(64), storeId = "f".repeat(36);
    const overflow = { store: { storeId, scope: `exec:${"f".repeat(128)}.e${seq}`, seq }, digest: hash };
    const diff = { ...overflow, sha256: hash, bytes: seq, lines: seq, omitted: seq };
    expect(checkedOutput("taskDelta", { ...paths, overflow, diff, storeId, head: { seq, hash }, P: wire.P }))
      .toMatchObject(paths);
    const recovered = checkedOutput("gate", wire);
    expect(recovered.reviewContext).toEqual({ deltaRef: review.ref, requestObservation: review.context.requestObservation });
    const closeInputs = before.records.filter(row => row.kind === "receipt" && executeField(row.body, "key") === `${attemptKey(2)}.close`)
      .flatMap(row => closeInputHistory(row, before.records) ?? []);
    const { decodeLoopIOOutput } = continuationCodec();
    const decoded = decodeLoopIOOutput(recovered, closeInputs, review);
    expect(decoded.gateTask).toEqual(wire.gateTask);
    expect(decoded.reviewContext.delta).toEqual(review.context.delta);
    const forged = { ...review, context: { ...review.context, delta: paths } };
    expect(() => decodeLoopIOOutput(recovered, closeInputs, forged)).toThrow("Missing or changed task review delta history");
    const changed = structuredClone(recovered);
    changed.P.prompt.execution.foldedContinuation.gate.receipt.progress.nonImproving++;
    expect(() => decodeLoopIOOutput(changed, closeInputs, review)).toThrow(expect.objectContaining({ code: "execute-continuation-integrity" }));
  }
  const row = before.records.find(record => record.opKey === `operation:${last}.close`)!;
  const { replay } = resolveStoredGroupedInput("close", { root: host.root, invocation, scope,
    key: `${last}.close`, storeId: close.storeId, expectedHead: close.head,
    refs: { input: { seq: row.seq, digest: row.digest }, committed: true } });
  expect(checkedOutput("close", replay as Record<string, unknown>)).toEqual(close);
  expect(store.readRecords(scope)).toEqual(before);
  return { status: outcome.status, archived: archived(host), gateExecutions: host.gateExecutions(),
    launches: host.launches.map(call => call.key) };
}

describe("maximal ASCII repair envelope", () => {
  let uninterrupted: Awaited<ReturnType<typeof uninterruptedMaximalRepair>>;
  beforeAll(async () => { uninterrupted = await uninterruptedMaximalRepair(); });

  test("settled maximal a2 reviews recover the same repair", async () => {
    const { host } = maximalRepair();
    const synthesis = `${attemptKey(2)}.task-synthesis`;
    host.setFailSave(() => host.native.has(synthesis));
    expect((await host.execute()).reason).toContain("Essential persistence failed");
    host.setFailSave();
    const outcome = await host.execute();
    expect(outcome.status, outcome.reason).toBe(uninterrupted.status);
    expect(archived(host)).toBe(uninterrupted.archived);
    expect(host.gateExecutions()).toBe(uninterrupted.gateExecutions);
  });

  test("baseline, gate and close fit; relaunch matches uninterrupted admission", async () => {
    const repair = maximalRepair();
    const { host, last } = repair;
    const cut = await cutMaximalRepairAfterGate(repair);
    const executions = host.gateExecutions();
    const relaunched = await host.execute();
    expect(relaunched.status, relaunched.reason).toBe("partial");
    expect(relaunched.status).toBe(uninterrupted.status);
    const records = host.records() as ReturnType<typeof verifyLedger>;
    const units = records.filter(record => record.kind === "unit");
    expect(units.map(unit => executeField(unit.body, "result", "attempt"))).toEqual([2]);
    expect(records.at(-1)?.kind).toBe("loop");
    expect(records.at(-1)?.body.results?.at(-1)).toMatchObject({ attempt: A_max, status: "complete",
      ref: { key: last, runId: host.native.get(last)?.runId } });
    expect(archived(host)).toEqual(uninterrupted.archived);
    const afterCut = cut.store.readRecords(cut.scope).records;
    const request = executeField(cut.baseline.body, "request", "continuation");
    const closeInput = afterCut.find(row => row.opKey === `operation:${last}.close`)!;
    const intentions = executeField(closeInput.body, "request", "intentions") as unknown[];
    const drain = afterCut.find(row => row.kind === "receipt" && executeField(row.body, "key") === `${last}.close.drain`)!;
    expect(intentions).toHaveLength((executeField(request, "intentions") as unknown[]).length);
    expect(executeField(drain.body, "requestDigest")).toEqual(canonicalDigest(intentions));
    const frozenResult = executeField(request, "taskState", "last");
    expect(executeField(intentions[0], "input", "record", "body", "result")).toEqual(frozenResult);
    expect(units[0]?.body.result).toEqual(frozenResult);
    expect(host.gateExecutions()).toBe(executions);
    expect(executions).toBe(uninterrupted.gateExecutions);
    const replayKey = `${last}.gate.r1`;
    const launches = host.launches.map(call => call.key);
    expect(launches.filter(key => key === replayKey)).toHaveLength(1);
    expect(launches.filter(key => key !== replayKey)).toEqual(uninterrupted.launches);
  });
});

describe("maximal failing predecessors capture a3", () => {
  let uninterrupted: Awaited<ReturnType<typeof uninterruptedMaximalRepair>>;
  beforeAll(async () => { uninterrupted = await uninterruptedMaximalRepair(true); });

  test("both repair gates replay without rerunning", async () => {
    const { host, outputs, cutAfterGate } = maximalRepair(true);
    const first = attemptKey(1), second = attemptKey(2);
    cutAfterGate(true, second);
    const cut = await host.execute();
    expect(cut.reason).toContain("Essential persistence failed");
    expect(host.current().action).toMatchObject({ kind: "pending", op: "gate", opKey: `${second}.gate` });
    expect(resultOf(outputs.get(`${first}.close`), "nextBaseline")).toMatchObject({ captured: true });
    const gate = outputs.get(`${second}.gate`);
    expect(gate.P.prompt.execution.worker.reference.key).toBe(second);
    expect(continuationBytes(gate.P.prompt.execution.worker)).toBe(W_MAX);
    const { store, scope } = executeStore(host.root, invocation);
    const marker = store.readRecords(scope).records.find(row => row.kind === "marker" &&
      executeField(row.body, "key") === `${first}.close.gate`)!;
    const original = executeField(marker.body, "workerOriginal");
    expect(continuationBytes(original)).toBe(W_MAX);
    const work = executeField(original, "value", "work") as string;
    expect(work.length).toBeGreaterThan(W_MAX / 2);
    expect(JSON.stringify(gate)).not.toContain(work);
    cutAfterGate(true);
    expect((await host.execute()).reason).toContain("Essential persistence failed");
    expect(host.current().action).toMatchObject({ kind: "pending", op: "gate", opKey: `${attemptKey(3)}.gate` });
    cutAfterGate(false);
    const relaunched = await host.execute();
    expect(relaunched.status, relaunched.reason).toBe(uninterrupted.status);
    expect(archived(host)).toEqual(uninterrupted.archived);
    expect(host.gateExecutions()).toBe(uninterrupted.gateExecutions);
    const launches = host.launches.map(call => call.key);
    const replays = [`${second}.gate.r1`, `${attemptKey(3)}.gate.r1`];
    expect(launches.filter(key => replays.includes(key))).toEqual(replays);
    expect(launches.filter(key => !replays.includes(key))).toEqual(uninterrupted.launches);
  });
});

test("pending close replay fits a W_MAX a2 continue after a work-heavy W_MAX a1", async () => {
  const { host, capturedWorkers, outputs, cutBeforeA2Close } = maximalRepair(true, { a2Continues: true });
  const first = attemptKey(1), second = attemptKey(2), closeKey = `${second}.close`;
  cutBeforeA2Close(true);
  expect((await host.execute()).reason).toContain("Essential persistence failed");
  const cursor = [...host.snapshots].reverse().find(value => value.action.kind === "pending" &&
    value.action.opKey === closeKey && !value.halt && value.inFlight.length);
  expect(cursor?.loop.attempt.number).toBe(2);
  expect(resultOf(outputs.get(`${first}.close`), "nextBaseline")).toMatchObject({ captured: true });
  expect([...capturedWorkers.values()]).toEqual([W_MAX, W_MAX]);
  host.storage.set(EXECUTE_CURSOR_KEY, structuredClone(cursor));
  cutBeforeA2Close(false);

  const relaunched = await host.execute();
  expect(relaunched.status, relaunched.reason).toBe("partial");
  expect(relaunched.loopReport.halt).toBeNull();
  const replayKey = `${second}.pending-close-replay.r1`;
  // The controller sends the real stored-input replay through production transportOutput.
  const replay = host.native.get(replayKey);
  expect(replay?.ok).toBe(true);
  expect(Buffer.byteLength(replay!.output!)).toBeLessThanOrEqual(61_440);
  const original = JSON.parse(replay!.output!).recoveredWorker;
  expect(continuationBytes(original)).toBe(W_MAX);
  expect(original).toMatchObject({ value: { status: "continue" }, reference: { key: second } });

  const uninterrupted = maximalRepair(true, { a2Continues: true }).host;
  const expected = await uninterrupted.execute();
  expect(relaunched.status).toBe(expected.status);
  expect(archived(host)).toEqual(archived(uninterrupted));
  expect(host.gateExecutions()).toBe(uninterrupted.gateExecutions());
  const closes = host.launches.filter(call => call.key === closeKey);
  expect(closes).toHaveLength(2);
  expect(closes[1]).toEqual(closes[0]);
  const admitted = host.launches.filter(call => call.key !== closeKey && call.key !== replayKey).map(call => call.key);
  expect(admitted).toEqual(uninterrupted.launches.filter(call => call.key !== closeKey).map(call => call.key));
});

async function cutMaximalRepairAfterGate({ host, last, outputs, cutAfterGate }: ReturnType<typeof maximalRepair>) {
  cutAfterGate(true);
  expect((await host.execute()).reason).toContain("Essential persistence failed");
  const cursor = host.current();
  expect(cursor.action).toMatchObject({ kind: "pending", op: "gate", opKey: `${last}.gate` });
  const { store, scope } = executeStore(host.root, invocation);
  const before = store.readRecords(scope);
  const baseline = before.records.find(row => row.opKey === `operation:${last}.baseline`)!;
  const ref = outputs.get(`${last}.baseline`).P.prompt.execution.continuation.history;
  expect(ref).toMatchObject({ seq: baseline.seq, digest: baseline.digest });
  expect(outputs.get(`${last}.gate`).P.prompt.execution.continuation.history).toEqual(ref);
  cutAfterGate(false);
  return { cursor, store, scope, before, baseline };
}

test.each(["missing", "changed"] as const)("maximal repair relaunch rejects %s retained baseline history", async seam => {
  const repair = maximalRepair();
  const { host } = repair;
  const { cursor, store, scope, before, baseline } = await cutMaximalRepairAfterGate(repair);
  const executions = host.gateExecutions();
  const association = executeField(baseline.body, "request", "intent", "association") as
    { invocation: string; missionId: string; missionPath: string };
  const retained = boundExecuteBaselineHistory(host.root, association, cursor);
  const changed = structuredClone(retained!);
  expect(changed.sources).toHaveLength(1);
  changed.sources[0]!.facts.results = [];
  const launches = host.launches.length;
  const outcome = await host.execute({ baselineHistory: seam === "changed" ? changed : null });
  expect(outcome).toMatchObject({ status: "blocked", code: "execute-continuation-integrity",
    reason: "Missing or changed execute baseline history." });
  expect(host.launches.slice(launches)).toEqual([]);
  expect(host.gateExecutions()).toBe(executions);
  expect(store.readRecords(scope)).toEqual(before);
  expect(host.current()).toEqual(cursor);
});
