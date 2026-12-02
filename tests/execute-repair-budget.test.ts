import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { openBoard } from "../extensions/board/store.ts";
import { repositoryIdentity } from "../extensions/board/workspace.ts";
import { canonicalDigest } from "../extensions/canonical.mjs";
import { taskReviewProjection } from "../extensions/execute-state.ts";
import { SPEC_SECTIONS } from "../extensions/spec-plans.ts";
import { EXECUTE_TRANSPORT_MAX, GROUPED_BOARD_VIEW_MAX, SELECTED_TASK_MAX, TASK_REVIEW_PROJECTION_MAX } from "../skills/execute/budget.ts";
import { baselineHistory, executeStore, projectionWithRow, validateWorkerLaunch } from "../skills/execute/ledger.mjs";
import { transportOutput } from "../skills/execute/loop-io.mjs";
import { readBacklog, topicOwner } from "../skills/execute/loop.ts";
import { executeControllerFixture, executeField, maximalExecuteView, maximalExecuteViewOptions,
  realisticDirectorPublication, seedMaximalExecuteTask } from "./fixtures/execute-workflow.ts";
import { realCheckoutCompositionFixture } from "./fixtures/plan-execute-composition.ts";

const composition = realCheckoutCompositionFixture();
const scripts = composition.scripts;
const { fixture } = executeControllerFixture(composition.fake);
const spec = "---\npitako-spec: 1\nid: spec\nstatus: complete\n---\n" +
  SPEC_SECTIONS.map(section => `## ${section}\nKeep the assigned repair scoped.\n`).join("\n");
const a1 = "invoke-human-1.l1.t1.a1", a2 = "invoke-human-1.l1.t1.a2", a3 = "invoke-human-1.l1.t1.a3";
const baselineKey = `${a2}.baseline`, replayKey = `${a2}.baseline-replay.r1`;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const promptData = (task: string, heading: string) => JSON.parse(task.split(`${heading}\n`)[1]!.split("\n")[0]!);

function inspectBaseline(host: ReturnType<typeof fixture>, wire: string, label: string, worker = a2) {
  const receipt = JSON.parse(wire);
  const { store, scope } = executeStore(host.root, host.current().invocation);
  const { records } = store.readRecords(scope, receipt.head);
  const row = records.find(row => row.opKey === `operation:${worker}.baseline`)!;
  const request = executeField(row.body, "request") as {
    intent: Parameters<typeof validateWorkerLaunch>[0]; continuation: { view: Parameters<typeof validateWorkerLaunch>[2] };
  };
  // Rebuild the exact pre-intent projection validated by validateExecuteAppend.
  const launch = projectionWithRow(records.slice(0, row.seq), `intent:${worker}`, "intent", request.intent);
  const charge = validateWorkerLaunch(request.intent, launch, request.continuation.view);
  const outputBytes = Buffer.byteLength(wire);
  expect(charge).toBeLessThanOrEqual(EXECUTE_TRANSPORT_MAX);
  expect(outputBytes).toBeLessThanOrEqual(EXECUTE_TRANSPORT_MAX);
  const { ref, facts } = baselineHistory(row)!;
  const packet = receipt.P.prompt.execution.continuation;
  expect(packet.history).toEqual({ seq: row.seq, digest: row.digest, contentDigest: canonicalDigest(facts) });
  for (const field of ["results", "intentions", "taskState", "view", "taskFrame"])
    expect(packet).not.toHaveProperty(field);
  console.log(`${label}: ${charge} B launch charge (${61_440 - charge} B spare); ${outputBytes} B baseline transport (${61_440 - outputBytes} B spare)`);
  return { ref, facts, store, scope };
}

const maxViewVariants = ["max bytes", "max post count"] as const;
const maxRemaining = ["一", "二", "三", "四"].map(item => item.padEnd(360, "界"));
const maxDiagnosis = maxRemaining[0]!.padEnd(4096, "界");
const maxHandoff = "界".repeat(682) + "xx";
const maxRevival = "界".repeat(200);
const maximalContinue = {
  status: "continue", work: "Investigated the assigned behavior",
  // Gate diagnosis uses the first 4,096 units; remaining entries truncate independently.
  remaining: [maxDiagnosis, ...maxRemaining.slice(1)],
  continuation: { mode: "fresh", reason: maxRevival },
  knowledge: { findings: [], handoff: maxHandoff },
};

function expectMaxTask(wire: string) {
  expect(bytes(JSON.parse(wire).P.prompt.selectedTask)).toBe(SELECTED_TASK_MAX);
}

test.each((["before dispatch", "after settlement", "pending gate", "gate timeout"] as const).flatMap(cut =>
  (["intact", "missing", "changed", ...(cut === "pending gate" ? ["unbound"] : [])]).map(source => ({ cut, source, variant: "max bytes" })))
  .concat([{ cut: "before dispatch", source: "intact", variant: "max post count" }]))(
  "standalone successor a1 replays the committed 12,288-byte Board view ($cut, $source, $variant)", ({ cut, source, variant }) => composition.ownWorkflow(async () => {
    const worker = "invoke-human-1.l2.t1.a1";
    const gate = `${worker}.gate`;
    const settled = cut === "after settlement";
    const gateCut = cut === "pending gate" || cut === "gate timeout";
    const selectionKey = "invoke-human-1.l2.selectionIO";
    const many = variant === "max post count";
    const view = maximalExecuteView(true, many ? GROUPED_BOARD_VIEW_MAX : 5_000);
    // The max-byte variant spends most of its budget on text, not post IDs.
    const room = GROUPED_BOARD_VIEW_MAX - bytes(view);
    view.posts[0]!.content += "界".repeat(Math.floor(room / 3)) + "x".repeat(room % 3);
    const host = fixture(spec, { ...maximalExecuteViewOptions(many), realCheckout: true, taskCount: 2, rootPrefixBytes: 83 });
    seedMaximalExecuteTask(host, spec, "change2");
    host.setLimit(2);
    const dbPath = path.join(host.root, ".pi/board.db");
    const metadata = { ...scripts, root: host.root, boardPath: dbPath,
      missionPath: path.join(host.root, ".pi/native-mission.json") };
    host.setRespond((request, normal) => {
      if (cut === "gate timeout" && request.key === gate) {
        const result = host.result(request, null);
        return { ...result, key: request.key, ok: false, state: "failed", output: "", error: "Native deadline",
          results: result.results!.map(item => ({ ...item, exitCode: 1, timedOut: true })) };
      }
      const result = normal();
      if (request.key === "invoke-human-1.l2.director")
        // A real-sized session directory puts preflight close to the boundary.
        realisticDirectorPublication(host.root, request.key, result, ["retained-board-growth-cut"]);
      return result;
    });
    let wire: string | undefined, replay: string | undefined;
    const replayKey = cut === "pending gate" ? gate : cut === "gate timeout" ? `${worker}.g2.gate` :
      settled ? `${worker}.recover.r1` : `${worker}.baseline-replay.r1`;
    host.setLaunchRespond(async (request, normal) => {
      if (request.key === selectionKey) {
        const child = await composition.runtime.nativeCheckpointCase({
          ...composition.runtime.nativeCheckpointInput(), root: host.root, request, metadata, selectionKey,
        }, `async ({request, metadata, selectionKey}, _, respond) => {
          metadata.groupedHooks = { afterEffect: step => {
            if (step === selectionKey + ".apply") throw Error("Cut after apply effect");
          } };
          return respond(request.key, request, metadata);
        }`);
        expect(child?.[0], child?.[2]).toBe(0);
        const result = JSON.parse(child![1]);
        expect(JSON.parse(result.output)).toMatchObject({ reason: "Cut after apply effect" });
        expect(readBacklog(host.root, "spec").backlog?.lastApplied?.key).toBe(JSON.parse(request.task).apply.key);
        // The applied selection is durable, but its view marker is not. Real
        // posts added before replay can make only the grouped capture too large.
        const board = await openBoard(dbPath);
        try {
          const workspace = repositoryIdentity(host.root);
          const topicId = board.ensureOwnedTopic(workspace, topicOwner(host.root, "spec"), { title: "Execute spec" }).id;
          for (const { content } of view.posts) board.post(workspace, { topicId, type: "FINDING", content });
        } finally { board.close(); }
        return result;
      }
      if (request.key === `${selectionKey}.r1`)
        return scripts.runDeterministic(request.key, request, metadata, undefined);
      const result = await normal();
      if (request.key === `${worker}.baseline` && result.ok) {
        wire = transportOutput("baseline", JSON.parse(result.output!));
        return { ...result, output: wire };
      }
      if (request.key === replayKey && result.ok) replay = result.output;
      return result;
    });
    if (settled) host.setFailSave(() => host.native.has(worker));
    else if (cut === "pending gate") host.setSaveObserver(cursor => {
      if (cursor.action.kind !== "pending" || cursor.action.opKey !== gate) return;
      host.setFailSave(() => true);
      throw new Error("Cut at the saved standalone pending gate");
    });
    else if (cut === "before dispatch") host.setSaveObserver(cursor => {
      if (cursor.action?.key !== worker || cursor.action.role !== "worker" || cursor.action.runId !== null) return;
      host.setFailSave(() => true);
      throw new Error("Cut at the saved standalone baseline");
    });
    const first = await host.executeRegistered();
    if (cut === "gate timeout") {
      expect(first.loopReport?.halt, first.reason).toMatchObject({ class: "gate-transport", key: gate });
      host.setStatus(ref => {
        const original = host.native.get(ref);
        return original ? { ...original, ok: true,
          output: `Run: ${original.runId}\nState: ${original.key === gate ? "failed" : "complete"}` } : { ok: true };
      });
    } else expect(first.reason).toContain("Essential persistence failed");
    const cursor = host.current();
    if (gateCut) {
      expect(cursor.action).toMatchObject({ kind: "pending", op: "gate", opKey: gate });
      if (cut === "gate timeout") expect(cursor.halt?.stage).toBe("timeout");
      else expect(host.launches.some(call => call.key === gate)).toBe(false);
    } else expect(cursor.action).toMatchObject({ kind: "launched", role: "worker", op: "baseline", key: worker, runId: null });
    const original = host.native.get(worker);
    if (settled || gateCut) expect(original).toMatchObject({ ok: true, structuredOutput: { status: "complete" } });
    else expect(original).toBeUndefined();
    const { ref, facts, store, scope } = inspectBaseline(host, wire!, `standalone successor a1 (${source}, ${variant})`, worker);
    expectMaxTask(wire!);
    const expectedView = { ...view, posts: view.posts.slice().reverse() };
    expect(facts.view).toEqual(expectedView);
    expect(bytes(facts.view)).toBe(GROUPED_BOARD_VIEW_MAX);
    expect(JSON.parse(wire!).P.prompt.execution.continuation.requests).toMatchObject({ count: 0, cursor: 0, next: null });
    const before = store.readRecords(scope);
    expect(before.records.some(row => row.opKey === `worker-gate:${gate}`)).toBe(false);
    const selection = before.records.find(row => row.kind === "receipt" && executeField(row.body, "key") === selectionKey)!;
    const { steps } = executeField(selection.body, "result") as { steps: { operation: string; result: unknown }[] };
    expect(steps.find(step => step.operation === "requests")?.result).toMatchObject({ requests: [], next: null });
    expect(steps.find(step => step.operation === "baseline")?.result).toMatchObject({ captured: false, reason: "requests-changed" });
    const launches = host.launches.length, gates = host.gateExecutions();
    host.setSaveObserver(undefined);
    host.setFailSave();
    const outcome = await host.executeRegistered(script => script.replace(/^const config = (.+);$/m, (_, raw: string) => {
      const config = JSON.parse(raw);
      expect(config.baselineHistory).toEqual({ storeId: cursor.storeId, cursorHead: cursor.head, cursorBaseline: ref,
        sources: [{ key: worker, ref, facts }] });
      if (cut === "gate timeout") config.timeouts = { gateFloorMs: first.loopReport.halt.launchedMs + 1 };
      if (source === "missing") config.baselineHistory.sources.pop();
      if (source === "changed") config.baselineHistory.sources[0].facts.view.posts[0].content = "changed";
      if (source === "unbound") delete config.baselineHistory;
      return `const config = ${JSON.stringify(config)};`;
    }));
    const replayLaunches = host.launches.slice(launches);
    if (source !== "intact") {
      expect(outcome).toMatchObject({ status: "blocked", code: "execute-continuation-integrity" });
      expect(store.readRecords(scope)).toEqual(before);
      expect(replayLaunches.map(call => call.key)).toEqual(
        source === "unbound" || cut === "before dispatch" ? [replayKey] : []);
      expect(host.gateExecutions()).toBe(gates);
      expect(host.current()).toEqual(cursor);
      if (settled || gateCut) return;
    } else {
      expect(outcome.status, outcome.reason).toBe("partial");
      const dispatched = replayLaunches.filter(call => call.agent === "pitako.worker");
      expect(dispatched.map(call => call.key)).toEqual(cut === "before dispatch" ? [worker] : []);
      if (settled) {
        const recovered = store.readRecords(scope).records.find(row => row.opKey === `worker-original:${worker}.recover`);
        expect(recovered?.body).toMatchObject({ workerOriginal: { reference: { key: worker, runId: original!.runId } } });
        expect(replayLaunches.filter(call => call.key === `${worker}.gate`)).toHaveLength(1);
      } else if (gateCut) expect(replayLaunches.filter(call => call.key === replayKey)).toHaveLength(1);
      else expect(promptData(dispatched[0]!.task, "TASK CONTINUATION (data):").board).toEqual(expectedView);
      expect(host.gateExecutions()).toBe(gates + 1);
    }
    expect(Buffer.byteLength(replay!)).toBeLessThanOrEqual(61_440);
    if (!gateCut) {
      const continuation = (output: string) => {
        const execution = JSON.parse(output).P.prompt.execution;
        const { usage, ...packet } = execution.continuation;
        // Recovering W appends usage to execution; the original baseline usage is unchanged.
        if (!Array.isArray(usage)) {
          expect(usage).toEqual({ same: ["execution", "usage"], digest: canonicalDigest(execution.usage) });
          return { ...packet, usage: execution.usage };
        }
        return { ...packet, usage };
      };
      expect(continuation(replay!)).toEqual(continuation(wire!));
    }
  }),
);

function cutBeforeRepairWorker(host: ReturnType<typeof fixture>, worker = a2) {
  host.setSaveObserver(cursor => {
    if (cursor.action?.key !== worker || cursor.action.role !== "worker" || cursor.action.runId !== null) return;
    host.setFailSave(() => true);
    throw new Error("Cut at the saved repair baseline before dispatch");
  });
}

test.each(maxViewVariants)("grouped captured a2 follows a maximal useful a1 (%s)", async variant => {
  const host = fixture(spec, { ...maximalExecuteViewOptions(variant === "max post count"), rootPrefixBytes: 83 });
  seedMaximalExecuteTask(host, spec);
  host.setLimit(1);
  host.setRespond((request, normal) => {
    if (request.key === a1) return host.result(request, {
      ...maximalContinue, continuation: { mode: "resume", reason: maxRevival },
    });
    const result = normal();
    if (request.key === `${a1}.gate`)
      result.output = JSON.stringify({ ...JSON.parse(result.output!), contextPeak: 12000 });
    return result;
  });
  cutBeforeRepairWorker(host);
  const first = await host.executeRegistered();
  expect(first.reason).toContain("Essential persistence failed");
  const wire = host.native.get(`${a1}.close`)!.output!;
  const receipt = JSON.parse(wire);
  const { store, scope } = executeStore(host.root, host.current().invocation);
  expect(receipt.projection.steps.at(-1).result).toMatchObject({ captured: true });
  expectMaxTask(wire);
  const charge = validateWorkerLaunch(receipt.P.prompt.execution.checkpoint, store.read(scope, receipt.head).P, receipt.projection.view);
  expect(charge).toBeLessThanOrEqual(EXECUTE_TRANSPORT_MAX);
  expect(Buffer.byteLength(wire)).toBeLessThanOrEqual(EXECUTE_TRANSPORT_MAX);
  expect(host.gateExecutions()).toBe(1);
  const predecessor = host.native.get(a1)!;
  host.setSaveObserver(undefined);
  host.setFailSave();
  const result = await host.executeRegistered();
  expect(result.status, result.reason).toBe("partial");
  expect(host.launches.filter(call => call.key === a1)).toHaveLength(1);
  expect(host.launches.filter(call => call.key === a2)).toEqual([
    expect.objectContaining({ resume: predecessor.runId }),
  ]);
  expect(host.launches.find(call => call.key === a2)!.task).toContain(maxDiagnosis);
  expect(host.gateExecutions()).toBe(2);
  const replay = host.native.get(`${a2}.close-replay.r1`)!;
  expect(Buffer.byteLength(replay.output!)).toBeLessThanOrEqual(EXECUTE_TRANSPORT_MAX);
  console.log(`captured revived a2 (${variant}): ${charge} B launch charge (${EXECUTE_TRANSPORT_MAX - charge} B spare); ${Buffer.byteLength(wire)} B close transport`);
});

test.each([{ cut: "live", variant: "ordinary" }, ...maxViewVariants.flatMap(variant =>
  ["live", "after close"].map(cut => ({ cut, variant })),
)])("standalone review repair close shares history without offering a3 ($cut, $variant)", async ({ cut, variant }) => {
  const maximal = variant !== "ordinary";
  const host = fixture(spec, maximal
    ? { ...maximalExecuteViewOptions(variant === "max post count"), rootPrefixBytes: 83 } : {});
  if (maximal) seedMaximalExecuteTask(host, spec);
  host.setLimit(1);
  const closeKey = `${a2}.close`;
  const { store, scope } = executeStore(host.root, "human-1", false);
  const summary = "Implement the remaining a1 review paths. ".padEnd(256, "界");
  const remaining = ["Finish the repair after the useful a2 continuation."];
  host.setRespond((request, normal) => {
    if (request.key === a2) return host.result(request, maximal ? maximalContinue : {
      status: "continue", work: "Completed part of the repair", remaining,
      knowledge: { findings: [], handoff: "Continue the a2 repair" },
    });
    const result = normal();
    if (maximal && request.key === a1) result.structuredOutput.knowledge.handoff = maxHandoff;
    if ([`${a1}.task-reviewer`, `${a1}.task-synthesis`].includes(request.key)) Object.assign(result.structuredOutput, {
      correctness: { verdict: "Required behavior is still missing", score: 8, findings: [{
        summary, evidence: "src/change1.ts:1", introducedByDelta: true, affectsTask: true,
      }] },
      remaining, diagnosis: summary, revival: "Finish those paths",
    });
    if (maximal && [`${a1}.task-reviewer`, `${a1}.task-synthesis`].includes(request.key)) {
      const body = result.structuredOutput;
      Object.assign(body, { remaining: maxRemaining, diagnosis: "界".repeat(360), revival: maxRevival });
      const findings = ["completeness", "correctness", "scope"].flatMap(question =>
        (body[question] = { verdict: "Repair required", score: 8, findings: Array.from({ length: 4 }, (_, i) => ({
          summary: `${question} finding ${i}: `, evidence: "src/change1.ts:1", introducedByDelta: true, affectsTask: true,
        })) }).findings);
      const reference = {
        key: request.key, runId: result.runId!, path: result.results![0]!.savedOutputPath!, digest: canonicalDigest(body),
      };
      const projectionBytes = () => bytes({ agent: result.agent, reference,
        projection: taskReviewProjection(body, reference, true) });
      let room = TASK_REVIEW_PROJECTION_MAX - projectionBytes();
      for (const finding of findings) {
        const fill = Math.min(room, 3 * (256 - finding.summary.length));
        finding.summary += "界".repeat(Math.floor(fill / 3)) + "x".repeat(fill % 3);
        room -= fill;
      }
      expect(projectionBytes()).toBe(TASK_REVIEW_PROJECTION_MAX);
      return host.result(request, body);
    }
    return result;
  });
  let closeWire: string | undefined, a2Wire: string | undefined;
  host.setLaunchRespond(async (request, normal) => {
    const result = await normal();
    if (request.key === closeKey && result.ok) closeWire = result.output;
    if (maximal && request.key === baselineKey && result.ok) {
      a2Wire = transportOutput("baseline", JSON.parse(result.output!));
      return { ...result, output: a2Wire };
    }
    return result;
  });
  if (cut === "after close") host.setFailSave(() => closeWire !== undefined);
  let outcome = await host.executeRegistered();
  if (maximal) {
    expect(a2Wire, outcome.reason).toBeDefined();
    expectMaxTask(a2Wire!);
    inspectBaseline(host, a2Wire!, `review-repair a2 (${variant})`);
  }
  expect(closeWire, outcome.reason).toBeDefined();
  const receipt = JSON.parse(closeWire!);
  const nextBaseline = receipt.projection.steps.find((step: { operation: string }) => step.operation === "nextBaseline").result;
  expect(nextBaseline.captured).toBe(false);
  const closed = store.readRecords(scope, receipt.head);
  const hasSuccessorIntent = () => store.readRecords(scope).records.some(row => row.opKey === `intent:${a3}`);
  expect(hasSuccessorIntent()).toBe(false);
  expect(receipt.projection.steps.find((step: { operation: string }) => step.operation === "nextRequests").result)
    .toMatchObject({ next: null });
  if (cut === "after close") {
    expect(outcome.reason).toContain("Essential persistence failed");
    const launches = host.launches.length;
    host.setFailSave();
    outcome = await host.executeRegistered();
    const calls = host.launches.slice(launches);
    const replay = calls.find(call => call.key.startsWith(`${a2}.close.r`));
    expect(replay, JSON.stringify(calls.map(call => call.key))).toBeDefined();
    const output = host.native.get(replay!.key)!.output!;
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(EXECUTE_TRANSPORT_MAX);
    expect(JSON.parse(output).projection.steps.at(-1).result).toEqual(nextBaseline);
    expect(calls.every(call => call.agent !== "pitako.worker")).toBe(true);
    expect(hasSuccessorIntent()).toBe(false);
  }

  const prior = baselineHistory(closed.records.find(row => row.opKey === `operation:${a2}.baseline`))!;
  const folded = receipt.P.prompt.execution.foldedContinuation;
  expect(folded.history).toEqual(prior.ref);
  for (const field of ["results", "taskState", "taskFrame"] as const)
    expect(folded[field]).toEqual({ same: ["baselineHistory", field], digest: canonicalDigest(prior.facts[field]) });
  expect(folded.drained).toHaveLength(1);
  const original = executeField(prior.facts.intentions[0], "input", "record", "body", "frame", "reviewProjections");
  if (maximal) for (const key of [`${a1}.task-reviewer`, `${a1}.task-synthesis`]) {
    const source = host.native.get(key)!;
    const path = source.results![0]!.savedOutputPath!;
    const body = JSON.parse(readFileSync(path, "utf8"));
    const reference = { key, runId: source.runId!, path, digest: canonicalDigest(body) };
    expect(executeField(original, key)).toEqual(taskReviewProjection(body, reference, true));
  }
  expect(folded.drained[0].frame.reviewProjections).toEqual({
    same: ["baselineHistory", 0, "reviewProjections"], digest: canonicalDigest(original),
  });
  expect(closeWire).not.toContain(summary);

  const outputBytes = Buffer.byteLength(closeWire!);
  expect(outputBytes).toBeLessThanOrEqual(61_440);
  console.log(`review-repair close without a successor (${cut}, ${variant}): ${outputBytes} B close transport (${61_440 - outputBytes} B spare)`);
  // An incomplete review repair exhausts the slot, without prechecking an a3.
  expect(outcome.status, outcome.reason).toBe("partial");
  expect(host.launches.filter(call => call.agent === "pitako.worker").map(call => call.key)).toEqual([a1, a2]);
  expect(host.gateExecutions()).toBe(2);
});

test.each([
  { label: "efpf", goalBytes: 1346, resultBytes: 455, gateCount: 3, viewTextBytes: 7000, glyph: "e", cut: false },
  { label: "native-ui mac-3", goalBytes: 1080, resultBytes: 385, gateCount: 7, viewTextBytes: 1640, glyph: "é", cut: false },
  { label: "native-ui mac-4", goalBytes: 1080, resultBytes: 385, gateCount: 7, viewTextBytes: 1640, glyph: "界", cut: true },
])("$label: a clean a1 gate followed by a review pause launches a2 with exact evidence", async shape => {
  const carried = shape.gateCount === 7;
  const posts = [{ type: "HUMAN", id: 1,
    content: "Retain the assigned work and repair only the missing paths.".padEnd(shape.viewTextBytes, "b") }];
  const host = fixture(spec, { humanPosts: posts });
  host.setLimit(1);
  const goal = "Implement the selected task, including its anchored behavior.".padEnd(shape.goalBytes, "g");
  const expectedResult = "Prove the requested behavior and the scoped negative path.".padEnd(shape.resultBytes, "e");
  const summary = (name: string) => name.padEnd(carried ? 256 : 190, shape.glyph);
  const blocking = [summary("The precondition path is not handled. "), summary("The durable result lacks its required status. ")];
  const remaining = Array.from({ length: 4 }, (_, i) => `Resolve repair item ${i + 1}. `.padEnd(256, shape.glyph));
  const diagnosis = "The review found incomplete required behavior despite passing checks. ".padEnd(360, shape.glyph);
  const revival = "Repair and recheck the exact missing behavior. ".padEnd(360, shape.glyph);
  host.setRespond((request, normal) => {
    const result = normal();
    if (request.key === "invoke-human-1.l1.director") {
      const task = result.structuredOutput.changes[0].task;
      const gates = Array.from({ length: shape.gateCount }, (_, i) => ({
        id: `schema-v6-${i + 1}`, command: `bun test tests/schema-v6-${i + 1}.test.ts`, cwd: ".", timeoutMs: 1_800_000,
      }));
      if (carried) gates.forEach((gate, i) => {
        gate.command += " ".repeat(Math.floor((1134 - bytes(gates)) / (gates.length - i)));
      });
      Object.assign(task, { goal, expectedResult, gates, remaining: carried ? "Finish outstanding schema-v6 behavior" : "" });
    }
    if ([`${a1}.task-reviewer`, `${a1}.task-synthesis`].includes(request.key)) {
      const findings = blocking.map((summary, i) => ({ summary, evidence: `src/change1.ts:${i + 1}`,
        affectsTask: true, introducedByDelta: true }));
      Object.assign(result.structuredOutput, {
        correctness: { verdict: "Required behavior is missing", score: 8, findings },
        remaining, diagnosis, revival,
      });
    }
    return result;
  });
  let wire: string | undefined, replay: string | undefined;
  host.setLaunchRespond(async (request, normal) => {
    const result = await normal();
    if (request.key === baselineKey && result.ok) {
      wire = transportOutput("baseline", JSON.parse(result.output!));
      return { ...result, output: wire };
    }
    if (request.key === replayKey && result.ok) replay = result.output;
    return result;
  });
  if (shape.cut) cutBeforeRepairWorker(host);
  let outcome = await host.executeRegistered();
  if (shape.cut) {
    expect(outcome.reason).toContain("Essential persistence failed");
    expect(host.current().action).toMatchObject({ kind: "launched", role: "worker", op: "baseline", key: a2, runId: null });
    expect(host.launches.filter(call => call.agent === "pitako.worker").map(call => call.key)).toEqual([a1]);
    host.setSaveObserver(undefined);
    host.setFailSave();
    outcome = await host.executeRegistered();
    expect(Buffer.byteLength(replay!)).toBeLessThanOrEqual(61_440);
    expect(JSON.parse(replay!).P.prompt.execution.continuation).toEqual(JSON.parse(wire!).P.prompt.execution.continuation);
  }
  expect(outcome.status, outcome.reason).toBe("partial");
  expect(host.launches.filter(call => call.agent === "pitako.worker").map(call => call.key)).toEqual([a1, a2]);
  expect(host.launches.filter(call => call.key === `${a1}.gate` || call.key.startsWith(`${a1}.gate.r`))).toHaveLength(1);
  expect(host.gateExecutions()).toBe(2); // One focused gate operation per worker.
  expect(host.calls.filter(call => call.key === `${a1}.seal`).map(call => JSON.parse(call.task).kind)).toEqual(["pause"]);
  expect(JSON.parse(host.native.get(`${a1}.gate`)!.output!).gates.every((gate: { status: string }) => gate.status === "pass")).toBe(true);
  const repair = host.launches.find(call => call.key === a2)!;
  const task = promptData(repair.task, "COMPLETE SELECTED TASK:");
  expect(task).toMatchObject({ goal, expectedResult });
  expect(task.gates).toHaveLength(shape.gateCount);
  if (carried) {
    expect(bytes(task.gates)).toBe(1134);
    expect(task.remaining).toBe("Finish outstanding schema-v6 behavior");
  }
  const synthesis = host.native.get(`${a1}.task-synthesis`)!;
  const path = synthesis.results![0]!.savedOutputPath!;
  expect(promptData(repair.task, "TASK REVIEW REPAIR (blocking findings and synthesis original; read that original in full):"))
    .toMatchObject({ blocking, diagnosis, remaining, source: {
      key: `${a1}.task-synthesis`, path, runId: synthesis.runId, digest: canonicalDigest(JSON.parse(readFileSync(path, "utf8"))),
    } });
  expect(promptData(repair.task, "TASK CONTINUATION (data):")).toMatchObject({ gateFailures: diagnosis, board: { posts } });
  expect(inspectBaseline(host, wire!, shape.label).facts.intentions).toHaveLength(1);
});

test.each(["live", "cut", "changed"] as const)("write-free useful continue preserves the in-cap result through a grouped a2 (%s)", seam => composition.ownWorkflow(async () => {
  const host = fixture(spec, { realCheckout: true });
  host.setLimit(1);
  const remaining = Array.from({ length: 4 }, (_, index) => `${index + 1}`.padEnd(360, "é"));
  // A clean gate builds its continuation diagnosis from the work still needed.
  const reportedRemaining = [...remaining, "Additional scoped work: ".padEnd(3000, "é")];
  const diagnosis = reportedRemaining.join("; ").slice(0, 4096);
  const handoff = "Write-free a1 handoff";
  host.setRespond((request, normal) => {
    if (request.key === a1) return host.result(request, {
      status: "continue", work: "Investigated the scoped change without writing",
      remaining: reportedRemaining, continuation: { mode: "fresh", reason: "Finish the selected task" },
      knowledge: { findings: [], handoff },
    });
    const result = normal();
    if (request.key === "invoke-human-1.l1.director") {
      result.structuredOutput.changes[0].task.gates[0].command = "true";
      realisticDirectorPublication(host.root, request.key, result);
    }
    return result;
  });
  const gate = `${a2}.gate`, close = `${a1}.close`;
  let gateWire: string | undefined, cut = false;
  host.setLaunchRespond(async (request, normal) => {
    if (request.key === close)
      return scripts.runDeterministic(request.key, request, { ...scripts, root: host.root }, undefined);
    const result = await normal();
    if (request.key === gate && result.ok && seam !== "live") {
      gateWire = result.output;
      cut = true;
    }
    if (request.key === `${gate}.r1` && result.ok) {
      const receipt = JSON.parse(result.output!);
      const fold = receipt.P.prompt.execution.foldedContinuation;
      expect(fold).toEqual(JSON.parse(gateWire!).P.prompt.execution.foldedContinuation);
      if (seam === "changed") {
        fold.worker.valueRef.contentDigest = "f".repeat(64);
        return { ...result, output: JSON.stringify(receipt) };
      }
    }
    return result;
  });
  host.setFailSave(() => cut);
  let outcome = await host.executeRegistered();
  const wire = host.native.get(close)?.output;
  expect(wire, outcome.reason).toBeDefined();
  const receipt = JSON.parse(wire!);
  const { store, scope } = executeStore(host.root, host.current().invocation);
  expect(receipt.projection.steps.at(-1).result).toMatchObject({ captured: true });
  const { P, records } = store.read(scope, receipt.head);
  const input = records.find(row => row.opKey === `operation:${close}`)!;
  expect(executeField(input.body, "request", "intentions")).toEqual([]);
  expect(receipt.projection.steps.find((step: { operation: string }) => step.operation === "seal").result.receipt)
    .toMatchObject({ kind: "pause", outcome: "observed" });
  const folded = receipt.P.prompt.execution.foldedContinuation;
  expect(folded).toMatchObject({ drained: [],
    gate: { receipt: { gates: [{ status: "pass" }] } },
    worker: { value: { remaining: reportedRemaining } } });
  const checkpoint = P.prompt.execution?.checkpoint;
  if (!checkpoint) throw new Error("Missing captured a2 checkpoint");
  const charge = validateWorkerLaunch(checkpoint, P, receipt.projection.view);
  expect(charge).toBeLessThanOrEqual(EXECUTE_TRANSPORT_MAX);
  expect(Buffer.byteLength(wire!)).toBeLessThanOrEqual(EXECUTE_TRANSPORT_MAX);
  console.log(`write-free grouped a2 (${seam}): ${charge} B launch charge (${EXECUTE_TRANSPORT_MAX - charge} B spare)`);
  const repair = host.launches.find(call => call.key === a2)!;
  expect(promptData(repair.task, "TASK CONTINUATION (data):")).toMatchObject({ gateFailures: diagnosis, handoff });
  if (seam !== "live") {
    expect(outcome.reason).toContain("Essential persistence failed");
    expect(host.current().action).toMatchObject({ kind: "pending", op: "gate", opKey: gate });
    const before = store.readRecords(scope);
    const launches = host.launches.length, gates = host.gateExecutions();
    cut = false;
    outcome = await host.executeRegistered();
    const calls = host.launches.slice(launches);
    expect(calls.filter(call => call.key === `${gate}.r1`)).toHaveLength(1);
    expect(host.gateExecutions()).toBe(gates);
    if (seam === "changed") {
      expect(outcome).toMatchObject({ status: "blocked", code: "execute-continuation-integrity",
        reason: "Missing or changed execute closed worker decision." });
      expect(calls.map(call => call.key)).toEqual([`${gate}.r1`]);
      expect(store.readRecords(scope)).toEqual(before);
      return;
    }
  }
  expect(outcome.status, outcome.reason).toBe("partial");
  expect(outcome.loopReport.work).toContainEqual(expect.objectContaining({ attempt: 1, remaining }));
  expect(host.launches.filter(call => call.agent === "pitako.worker").map(call => call.key)).toEqual([a1, a2]);
  expect(host.launches.filter(call => call.key === close)).toHaveLength(1);
  expect(host.launches.filter(call => call.key === gate)).toHaveLength(1);
}));

test.each([
  ...(["gate", "task-synthesis"] as const).flatMap(stage =>
    (["intact", "missing", "changed facts", "changed row digest"] as const).map(seam => ({ stage, seam }))),
  ...(["gate-timeout", "settled-worker"] as const).flatMap(stage =>
    (["intact", "missing", "changed facts"] as const).map(seam => ({ stage, seam }))),
  { stage: "gate", seam: "preliminary store read unavailable" } as const,
  { stage: "settled-worker", seam: "preliminary store read unavailable" } as const,
])(
  "a2 $stage cut checks the saved baseline history before replay ($seam)", async ({ stage, seam }) => {
    const host = fixture(spec);
    host.setLimit(1);
    const gate = `${a2}.gate`;
    const synthesis = `${a2}.task-synthesis`;
    host.setRespond((request, normal) => {
      if (stage === "gate-timeout" && request.key === gate) {
        const result = host.result(request, null);
        return { ...result, key: request.key, ok: false, state: "failed", output: "", error: "Native deadline",
          results: result.results!.map(item => ({ ...item, exitCode: 1, timedOut: true })) };
      }
      const result = normal();
      if (request.key === `${a1}.task-synthesis`) Object.assign(result.structuredOutput, {
        correctness: { verdict: "Required path is missing", score: 8, findings: [{
          summary: "The required error path is missing", evidence: "src/change1.ts:1",
          introducedByDelta: true, affectsTask: true,
        }] },
        remaining: ["Implement the required error path"], diagnosis: "Repair the missing error path",
        revival: "Include the missing error path",
      });
      return result;
    });
    if (stage === "gate") {
      host.setSaveObserver(cursor => {
        if (cursor.action.kind !== "pending" || cursor.action.opKey !== gate) return;
        host.setFailSave(() => true);
        throw new Error("Cut at the saved pending gate before dispatch");
      });
    } else if (stage === "task-synthesis") {
      // The synthesis has settled, but the saved cursor has not acknowledged it.
      host.setFailSave(() => host.native.has(synthesis));
    } else if (stage === "settled-worker") {
      host.setFailSave(() => host.native.has(a2));
    }
    const first = await host.executeRegistered();
    if (stage === "gate-timeout") {
      expect(first.loopReport?.halt, first.reason).toMatchObject({ class: "gate-transport", key: gate });
      host.setStatus(ref => {
        const original = host.native.get(ref);
        return original ? { ...original, ok: true,
          output: `Run: ${original.runId}\nState: ${original.key === gate ? "failed" : "complete"}` } : { ok: true };
      });
    } else {
      expect(first.reason).toContain("Essential persistence failed");
    }
    const cursor = host.current();
    if (stage === "gate" || stage === "gate-timeout") {
      expect(cursor.action).toMatchObject({ kind: "pending", op: "gate", opKey: gate });
      if (stage === "gate") expect(host.launches.some(call => call.key === gate)).toBe(false);
      else expect(cursor.halt?.stage).toBe("timeout");
    } else if (stage === "task-synthesis") {
      expect(cursor.action).toMatchObject({ kind: "launched", role: "reviewer", key: synthesis, runId: null });
      expect(host.native.has(synthesis)).toBe(true);
    } else {
      expect(cursor.action).toMatchObject({ kind: "launched", role: "worker", op: "baseline", key: a2, runId: null });
      expect(host.native.get(a2)).toMatchObject({ ok: true, structuredOutput: { status: "complete" } });
    }
    host.setSaveObserver(undefined);
    host.setFailSave();
    const { store, scope } = executeStore(host.root, cursor.invocation);
    const before = store.readRecords(scope);
    if (stage !== "task-synthesis")
      expect(before.records.some(row => row.opKey === `worker-gate:${gate}`)).toBe(false);
    const launches = host.launches.length, gates = host.gateExecutions();

    const outcome = await host.executeRegistered(script => {
      let inspected = false;
      const resolved = script.replace(/^const config = (.+);$/m, (_, raw: string) => {
        const config = JSON.parse(raw);
        const { sources } = config.baselineHistory;
        expect(sources.map((source: { key: string }) => source.key)).toEqual([a2]);
        expect(sources[0].ref.seq).toBeLessThan(cursor.head.seq);
        inspected = true;
        if (stage === "gate-timeout") config.timeouts = { gateFloorMs: first.loopReport.halt.launchedMs + 1 };
        if (seam === "missing") sources.pop();
        if (seam === "changed facts") sources[0].facts.taskFrame = null;
        if (seam === "changed row digest") sources[0].ref.digest = "f".repeat(64);
        if (seam === "preliminary store read unavailable") {
          delete config.baselineHistory;
          config.preliminaryStoreFailure = { code: "store-busy", reason: "Controlled preliminary contention" };
        }
        return `const config = ${JSON.stringify(config)};`;
      });
      expect(inspected).toBe(true);
      return resolved;
    });
    const newLaunches = host.launches.slice(launches);
    if (seam === "intact") {
      expect(outcome.status, outcome.reason).toBe("partial");
      expect(host.gateExecutions()).toBe(gates + (stage === "task-synthesis" ? 0 : 1));
      const replay = stage === "gate" ? gate : stage === "gate-timeout" ? `${a2}.g2.gate` :
        stage === "settled-worker" ? `${a2}.recover.r1` : `${synthesis}.review-recovery.r1`;
      expect(newLaunches.filter(call => call.key === replay)).toHaveLength(1);
      expect(newLaunches.some(call => call.agent === "pitako.worker")).toBe(false);
      if (stage === "task-synthesis") expect(newLaunches.some(call => call.key === synthesis)).toBe(false);
    } else {
      expect(outcome).toMatchObject({ status: "blocked", code: "execute-continuation-integrity",
        reason: "Missing or changed execute baseline history." });
      expect(host.gateExecutions()).toBe(gates);
      expect(store.readRecords(scope)).toEqual(before);
      // Pending gate replay can defer its prefix check to the writer when discovery failed.
      expect(newLaunches.map(call => call.key)).toEqual(
        stage === "gate" && seam === "preliminary store read unavailable" ? [gate] : []);
      expect(host.current()).toEqual(cursor);
    }
  },
);
