import { expect, test } from "bun:test";
import { expectProcessBudget } from "./fixtures/process-budget.ts";
import path from "node:path";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { continuationCodec, executeControllerFixture, executeRecord, nativeRunId, realisticDirectorPublication, seedMaximalExecuteTask } from "./fixtures/execute-workflow.ts";
import { realCheckoutCompositionFixture } from "./fixtures/plan-execute-composition.ts";
import { executeStore, validateWorkerLaunch } from "../skills/execute/ledger.mjs";
import { groupedBaselineBudget } from "../skills/execute/loop-io.mjs";
import { continuationBytes, EXECUTE_TRANSPORT_MAX, GATE_TASK_MAX, GROUPED_BOARD_VIEW_MAX,
  SELECTED_TASK_MAX, selectedTaskBudgetBytes, unpackSelectedTask } from "../skills/execute/budget.ts";
import { EXECUTE_TASK_GATES_MAX } from "../extensions/execute-cursor.ts";
import { openBoard } from "../extensions/board/store.ts";
import { repositoryIdentity } from "../extensions/board/workspace.ts";
import { backlogPath, boardView, readBacklog, topicOwner } from "../skills/execute/loop.ts";
import { readExecuteIntentContext } from "../extensions/execute-intent.ts";
import { canonicalDigest, canonicalJSON, sha256 } from "../extensions/canonical.mjs";
import { checkoutEvidence, digest, SPEC_SECTIONS } from "../extensions/spec-plans.ts";
import { pitakoAgentFamily } from "../skills/agent-names.mjs";

const composition = realCheckoutCompositionFixture();
const scripts = composition.scripts;
const { fixture } = executeControllerFixture(composition.fake);
const { decodeLoopIOOutput } = continuationCodec();

test("an incomplete attempt keeps grouped close and a folded baseline before reviewed completion", async () => {
  const host = fixture();
  host.setLimit(1);
  let workers = 0;
  host.setRespond((request, normal) => {
    const result = normal();
    if (request.agent === "pitako.worker" && workers++ === 0) {
      result.structuredOutput.status = "continue";
      result.structuredOutput.remaining = ["Finish assigned implementation"];
    }
    return result;
  });
  const output = await host.execute();
  expect(output.status, output.reason).toBe("partial");
  const workersCalls = host.launches.filter(call => call.agent === "pitako.worker");
  expect(workersCalls[1]!.task).toContain('"attempt":2');
  const second = host.snapshots.find(state => state.loop?.attempt?.number === 2 && state.loop.attempt.intent);
  const { intent } = readExecuteIntentContext(host.root, second);
  expect(intent.progress!.admitted.change1).toEqual(["continue"]);
  expect(intent.progress!.previous).toBeNull();
  for (const call of host.launches.filter(call => pitakoAgentFamily(call.agent) === "loop-io")) {
    const input = JSON.parse(call.task), gate = input.operation === "close" ? input.gate : input.operation === "gate" ? input : null;
    if (!gate?.checkpoint) continue;
    expect(gate).not.toHaveProperty("knowledge");
    expect(gate.worker).toEqual({ key: gate.checkpoint.key, runId: nativeRunId(gate.checkpoint.key) });
  }
});

test("an observed no-journal pause keeps the previous unit in its next baseline", async () => {
  const host = fixture(undefined, { taskCount: 2 });
  host.setLimit(2);
  host.setRespond((request, normal) => {
    if (request.agent === "pitako.worker" && request.key.includes(".l2.") && request.key.endsWith(".a1"))
      return host.result(request, { status: "continue", work: "No writes yet", remaining: ["Implement assigned task"] });
    return normal();
  });
  const output = await host.execute();
  expect(output.status, output.reason).toBe("partial");
  const second = host.snapshots.find(state => state.loop?.number === 2 && state.loop.attempt?.number === 2 && state.loop.attempt.intent);
  const { intent } = readExecuteIntentContext(host.root, second);
  expect(intent.progress!.admitted.change2).toEqual(["continue"]);
  expect(intent.progress!.previous).toMatchObject({ taskId: "change1", attempt: 1 });
  // Measured zero controller processes + one shared runtime, plus two.
  expectProcessBudget([host.processes(), composition.processes()], 3);
});

test.each(["step-order", "seal-kind", "after-candidate", "baseline-variant", "request-count", "native-artifacts"])("workflow rejects damaged %s close evidence before admission", async damage => {
  const host = fixture();
  host.setLimit(1);
  host.setRespond((request, normal) => request.agent === "pitako.worker"
    ? host.result(request, { status: "complete", work: "Confirmed no file changes", remaining: [] }) : normal());
  host.setLaunchRespond(async (request, normal) => {
    const response = await normal();
    if (pitakoAgentFamily(request.agent) === "loop-io" && JSON.parse(request.task).operation === "close") {
      const transport = JSON.parse(response.output!);
      const steps = transport.projection.steps;
      if (damage === "step-order") [steps[1], steps[2]] = [steps[2], steps[1]];
      if (damage === "seal-kind") steps.find((step: any) => step.operation === "seal").result.kind = "pause";
      if (damage === "after-candidate") steps.find((step: any) => step.operation === "seal").result.after.fingerprint = "f".repeat(64);
      if (damage === "baseline-variant") steps.find((step: any) => step.operation === "nextBaseline").result.variant = "sealed";
      if (damage === "request-count") steps.find((step: any) => step.operation === "requests").result.count = 1;
      response.output = JSON.stringify(transport);
      if (damage === "native-artifacts") delete response.externalAdapter;
    }
    return response;
  });
  expect((await host.execute()).status).toBe("blocked");
  expect(host.records().filter((entry: any) => entry.kind === "unit")).toEqual([]);
  expect(host.launches.filter(call => call.agent === "pitako.worker")).toHaveLength(1);
});

test("capacity and positive activity prevent grouped redispatch", async () => {
  const capacity = fixture();
  capacity.setLaunchRespond((request, normal) => pitakoAgentFamily(request.agent) === "loop-io"
    ? { ok: false, key: request.key, error: "Active async run capacity exhausted: 1/1 used.", output: "", results: [] }
    : normal());
  const exhausted = await capacity.execute();
  expect(exhausted.status).toBe("partial");
  expect(exhausted.reason).toContain("Active async run capacity exhausted");
  expect(capacity.launches).toHaveLength(1);

  const host = fixture();
  host.setLimit(1);
  host.setRespond((request, normal) => request.agent === "pitako.worker"
    ? host.result(request, { status: "complete", work: "Confirmed no file changes", remaining: [] }) : normal());
  host.setLaunchRespond(async (request, normal) => {
    const response = await normal();
    if (pitakoAgentFamily(request.agent) === "loop-io" && JSON.parse(request.task).operation === "close")
      response.output = "missing transport receipt";
    return response;
  });
  host.setStatus(ref => ref.includes(".close") ? { ok: true, state: "running", runId: ref }
    : host.native.get(ref) ?? { ok: true, state: "unknown" });
  expect((await host.execute()).status).toBe("blocked");
  expect(host.launches.filter(call => pitakoAgentFamily(call.agent) === "loop-io" && JSON.parse(call.task).operation === "close")).toHaveLength(1);
});

async function groupedScenario(continuation: boolean, uninterrupted?: { root: string; launches: any[] }) {
  const host = fixture(undefined, { realCheckout: true });
  host.setLimit(1);
  const storedInputs = new Map<string, any>();
  host.setSaveObserver(() => {
    const value = host.current();
    const pending = value.action;
    if (pending.kind === "pending" && ["advance", "selection", "close"].includes(pending.op))
      storedInputs.set(pending.opKey, { operation: pending.op, key: pending.opKey,
        root: value.root, invocation: value.invocation, storeId: value.storeId,
        scope: `exec:${value.invocation}.e${value.epoch}`, expectedHead: value.head,
        refs: { input: pending.input } });
  });
  let workers = 0;
  host.setRespond((request, normal) => {
    const result = normal();
    if (request.agent === "pitako.execution-director")
      for (const change of result.structuredOutput.changes) for (const gate of change.task.gates) gate.command = "true";
    if (request.agent === "pitako.worker" && workers++ === 0 && continuation) {
      result.structuredOutput.status = "continue";
      result.structuredOutput.remaining = ["Finish assigned task"];
    }
    return result;
  });
  const entry = path.resolve("skills/execute/loop-io.mjs");
  const metadata = { ...scripts, root: host.root, missionPath: path.join(host.root, ".pi/native-mission.json") };
  const closeKey = "invoke-human-1.l1.t1.a1.close";
  let replayedClose = false;
  host.setLaunchRespond(async (request, normal) => {
    if (request.agent === "pitako.checkpoint-sealer" ||
        pitakoAgentFamily(request.agent) === "loop-io" && JSON.parse(request.task).operation === "taskDelta")
      return scripts.runDeterministic(request.key, request, { ...metadata, inlineSealer: true }, undefined);
    if (pitakoAgentFamily(request.agent) !== "loop-io") return normal();
    const input = JSON.parse(request.task), dbPath = path.join(host.root, ".pi/board.db");
    if (!["advance", "selection", "close", "drain"].includes(input.operation)) return normal();
    const originalClose = request.key === `${closeKey}.r1` ? host.native.get(closeKey) : null;
    const retained = executeStore(host.root, "human-1");
    const before = originalClose ? { checkout: checkoutEvidence(host.root),
      ledger: canonicalJSON(host.records()), head: retained.store.readRecords(retained.scope).head } : null;
    for (const name of ["prepare", "apply", "gate"]) if (input[name]) input[name].dbPath = dbPath;
    for (const intention of input.intentions ?? []) if (intention.operation === "apply") intention.input.dbPath = dbPath;
    // Exercise stdin/stdout on advance and on both sides of the close cut.
    // The uninterrupted close control uses the same operations in the warm fixture runtime.
    let observation: [number, string, string] | undefined;
    if ((!continuation && input.operation === "advance") ||
        (uninterrupted && (request.key === closeKey || request.key === `${closeKey}.r1`))) {
      const child = Bun.spawn(["node", entry], { cwd: host.root,
        env: { ...process.env, PI_CODING_AGENT_DIR: path.join(host.root, ".pi/private-agent"),
          NODE_COMPILE_CACHE: path.join(host.root, ".pi/node-compile-cache") },
        stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      const lifecycle = composition.checkpointLifecycle(child, value => value);
      child.stdin.write(JSON.stringify(input)); child.stdin.end();
      observation = await lifecycle.result;
    } else {
      const response = await scripts.runDeterministic(request.key, { ...request, task: JSON.stringify(input) },
        metadata, undefined);
      observation = [response.results[0].exitCode, response.output + "\n", ""];
    }
    expect(observation).toBeDefined();
    const [exit, stdout, stderr] = observation!;
    expect(exit, stdout + stderr).toBe(0);
    const transport = JSON.parse(stdout);
    if (originalClose) {
      const original = JSON.parse(originalClose.output!);
      expect(transport.digest).toBe(original.digest);
      expect(transport.head).toEqual(original.head);
      const committed = retained.store.read(retained.scope, original.head);
      const folded = transport.P.prompt.execution.foldedContinuation;
      const step = (operation: string) => transport.projection.steps.find((value: any) => value.operation === operation).result;
      const page = step("nextRequests"), seal = step("seal").receipt;
      expect(folded.requestWindow).toEqual({ same: ["projection", "steps", "nextRequests", "result"], digest: canonicalDigest(page) });
      expect(folded.requests).toEqual({ count: page.requests.length, cursor: 0, next: page.next, digest: canonicalDigest(page) });
      expect(folded.seal).toEqual({ same: ["projection", "steps", "seal", "result", "receipt"], digest: canonicalDigest(seal) });
      const decoded = decodeLoopIOOutput(transport).P;
      // The committed fold also contains same-output pointers, but no wire-only copies.
      const expected = decodeLoopIOOutput({ P: committed.P, head: committed.head }).P;
      expect(canonicalJSON(decoded)).toBe(canonicalJSON(expected));
      expect(checkoutEvidence(host.root)).toEqual(before!.checkout);
      expect(canonicalJSON(host.records())).toBe(before!.ledger);
      expect(retained.store.readRecords(retained.scope).head).toEqual(before!.head);
      replayedClose = true;
    }
    expect(Buffer.byteLength(stdout)).toBeLessThanOrEqual(61441);
    const row = retained.store.readRecords(retained.scope, transport.head).records.at(-1)!;
    expect(row.kind).toBe("receipt");
    expect(canonicalDigest(row.body)).toBe(transport.digest);
    const asyncDir = path.join(host.root, ".pi/native-groups", request.key);
    mkdirSync(asyncDir, { recursive: true });
    const stdoutPath = path.join(asyncDir, "stdout.log"), stderrPath = path.join(asyncDir, "stderr.log");
    writeFileSync(stdoutPath, stdout); writeFileSync(stderrPath, stderr);
    return { ok: true, key: request.key, agent: request.agent, runId: `cli-${request.key}`,
      asyncDir, externalAdapter: { outputArtifacts: { stdoutPath, stderrPath } },
      output: stdout.slice(-65536), results: [{ exitCode: exit }] } as any;
  });
  // This case owns the CLI transport; native sandbox dispatch is covered by composition.
  if (uninterrupted) host.setFailSave(() => host.native.has(closeKey));
  let output = await host.execute();
  if (uninterrupted) {
    expect(output.reason).toContain("Essential persistence failed");
    expect(host.launches.at(-1)!.key).toBe(closeKey);
    expect(host.native.get(closeKey)?.ok).toBe(true);
    const cut = host.launches.length;
    host.setFailSave();
    output = await host.execute();
    const resumed = host.launches.slice(cut);
    expect(resumed[0]?.key).toBe(`${closeKey}.r1`);
    expect(JSON.parse(resumed[0]!.task)).toMatchObject({ key: closeKey, operation: "close", refs: { committed: true } });
    expect(resumed.filter(call => /\.r\d+$/.test(call.key)).map(call => call.key)).toEqual([`${closeKey}.r1`]);
    expect(replayedClose, output.reason).toBe(true);
    const originalIndex = uninterrupted.launches.findIndex(call => call.key === closeKey);
    const normalize = (calls: any[], root: string) => {
      const { store, scope } = executeStore(root, "human-1");
      return canonicalJSON(calls).replaceAll(root, "<root>")
        .replaceAll(store.readRecords(scope).identity.storeId, "<store-id>")
        .replace(/[a-f0-9]{64}/g, "<root-bound-digest>");
    };
    expect(normalize(resumed.slice(1), host.root))
      .toBe(normalize(uninterrupted.launches.slice(originalIndex + 1), uninterrupted.root));
    expect(host.launches).toHaveLength(uninterrupted.launches.length + 1);
    expect(host.launches.filter(call => ["worker", "reviewer"].includes(pitakoAgentFamily(call.agent) ?? "")).map(call => call.key))
      .toEqual(uninterrupted.launches.filter(call => ["worker", "reviewer"].includes(pitakoAgentFamily(call.agent) ?? "")).map(call => call.key));
  }
  expect(output.status, output.reason).toBe("partial");
  expect(output.reason).toContain("1 authorized loops consumed");
  expect(host.records().map((record: any) => record.kind)).toEqual(continuation ? ["spec", "unit", "unit", "loop"] : ["spec", "unit", "loop"]);
  const { store, scope } = executeStore(host.root, host.current().invocation);
  const control = store.read(scope, host.current().head).P.control;
  if (!("finishDrain" in control)) throw new Error("Expected committed final drain.");
  expect(control.finishDrain).toEqual({
    key: `invoke-human-1.l1.finishDrain${continuation ? ".v1" : ""}`, generation: continuation ? 1 : 0,
  });
  expect(new Set([...storedInputs.values()].map(input => input.operation)))
    .toEqual(new Set(continuation ? ["advance", "selection", "close"] : ["advance", "selection"]));
  for (const input of storedInputs.values()) {
    expect(Object.keys(input).sort()).toEqual([
      "expectedHead", "invocation", "key", "operation", "refs", "root", "scope", "storeId",
    ]);
    const prefix = store.read(scope, input.expectedHead);
    expect(input.storeId).toBe(prefix.identity.storeId);
    expect(input.scope).toBe(scope);
    const row = prefix.records.find(row => row.seq === input.refs.input.seq);
    expect(row?.digest).toBe(input.refs.input.digest);
    expect(row?.kind).toBe("operation");
    const body = row?.body;
    if (!body || typeof body !== "object" || !("operation" in body) ||
        !("request" in body) || !body.request || typeof body.request !== "object" || !("key" in body.request))
      throw new Error("Expected committed operation request.");
    expect(body.operation).toBe(input.operation);
    expect(body.request.key).toBe(input.key);
  }
  return { root: host.root, launches: host.launches };
}

test.each([false, true])("workflow admits actual grouped CLI projections and drains linked intentions (continuation: %s)", continuation => composition.ownWorkflow(async () => {
  const uninterrupted = await groupedScenario(continuation);
  if (continuation) await groupedScenario(true, uninterrupted);
}));

const selectionSpec = "---\npitako-spec: 1\nid: spec\nstatus: complete\n---\n" +
  SPEC_SECTIONS.map(section => `## ${section}\nImplement and verify the scoped change.\n`).join("\n");

async function selectionBoard(root: string, dbPath: string, bytes: number, many: boolean) {
  const board = await openBoard(dbPath);
  try {
    const workspace = repositoryIdentity(root);
    const topicId = board.ensureOwnedTopic(workspace, topicOwner(root, "spec"), { title: "Execute spec" }).id;
    if (many) {
      const view = boardView(board, workspace, topicId);
      // Fill with the shortest legal non-binding posts until only the final
      // fitting post remains. Use its content to fill the last few bytes.
      const sample = { id: 1, type: "FINDING", content: "x", metadata: null } as const;
      let room = bytes - continuationBytes(view);
      for (let id = 1; ; id++) {
        const entryBytes = continuationBytes({ ...sample, id }) + Number(id > 1);
        const nextBytes = continuationBytes({ ...sample, id: id + 1 }) + 1;
        if (room < entryBytes + nextBytes) {
          board.post(workspace, { topicId, type: "FINDING", content: "x".repeat(room - entryBytes + 1) });
          break;
        }
        board.post(workspace, { topicId, type: "FINDING", content: "x" });
        room -= entryBytes;
      }
    } else {
      const view = boardView(board, workspace, topicId);
      // Long text measures the serialized UTF-8 budget, not JS string length.
      const post = { id: 1, type: "FINDING", content: "", metadata: null };
      const room = bytes - continuationBytes({ ...view, posts: [post] });
      board.post(workspace, { topicId, type: "FINDING", content: "界".repeat(Math.floor(room / 3)) + "x".repeat(room % 3) });
    }
    const view = boardView(board, workspace, topicId, { taskId: "change1" });
    expect(continuationBytes(view)).toBe(bytes);
    return view;
  } finally { board.close(); }
}

test.each(["live", "cut"])("production close refuses an over-budget a3 after a maximal failing a2 (%s)", mode => composition.ownWorkflow(async () => {
  // Keep the registered script and real grouped producers; the SDK worker is
  // not needed to prove launch sizing or replay of the saved a2 baseline.
  const host = fixture(selectionSpec, { realCheckout: true, rootPrefixBytes: 83, controlledRegisteredWorkflow: true });
  host.setLimit(1);
  const invocation = "human-1", prefix = `invoke-${invocation}.l1.t1`;
  const a1 = `${prefix}.a1`, a2 = `${prefix}.a2`, a3 = `${prefix}.a3`, closeKey = `${a2}.close`;
  const dbPath = path.join(host.root, ".pi/private-agent/pitako/board.db");
  const view = await selectionBoard(host.root, dbPath, GROUPED_BOARD_VIEW_MAX, true);
  // On macOS /bin/sh re-execs the system shell. Use Bash in sh mode directly
  // in the private gate producer; all 32 real POSIX gate commands still run.
  const shellBin = process.platform === "darwin" ? path.join(host.root, ".pi/gate-bin") : null;
  if (shellBin) {
    mkdirSync(shellBin);
    symlinkSync("/bin/bash", path.join(shellBin, "sh"));
  }
  seedMaximalExecuteTask(host, selectionSpec);
  const file = backlogPath(host.root, "spec");
  const backlog = readBacklog(host.root, "spec").backlog!;
  const task = backlog.tasks[0]!;
  task.goal = "Implement assigned behavior";
  task.gates = Array.from({ length: EXECUTE_TASK_GATES_MAX }, (_, i) => ({
    id: `schema-${i}`.padEnd(100, "x"),
    // Build 680 characters as 640 + 40, without a shell loop per gate.
    command: `s=界界界界界; t=$s$s$s$s$s$s$s$s; s=$t$t$t$t; printf %s "$s$s$s$s$t"; exit 1`,
    cwd: ".", timeoutMs: 1_800_000,
  }));
  task.gates[0]!.command += " ".repeat(GATE_TASK_MAX - continuationBytes(task.gates));
  task.goal += "g".repeat(SELECTED_TASK_MAX - selectedTaskBudgetBytes(task));
  writeFileSync(file, JSON.stringify(backlog));
  const metadata = { ...scripts, root: host.root, boardPath: dbPath,
    missionPath: path.join(host.root, ".pi/native-mission.json") };
  host.setRespond((request, normal) => {
    const result = normal();
    if (request.agent === "pitako.execution-director") {
      realisticDirectorPublication(host.root, request.key, result);
      expect(result.artifactPaths).toHaveLength(3);
    }
    if (request.agent === "pitako.worker" && [a1, a2].includes(request.key)) {
      Object.assign(result.structuredOutput, {
        ...(request.key === a1 ? { status: "continue" } : {}),
        remaining: Array.from({ length: 4 }, (_, index) => `${index}`.padEnd(360, "界")),
        continuation: { mode: "fresh", reason: "界".repeat(200) },
        knowledge: { findings: [], handoff: "界".repeat(682) + "xx" },
      });
    }
    if (request.agent === "pitako.worker" || request.agent === "pitako.execution-director")
      result.results![0]!.usage = { input: 18_743, output: 4_281, cacheRead: 215_986, cacheWrite: 17_914, cost: 0, turns: 12 };
    return result;
  });
  const { store, scope } = executeStore(host.root, invocation, false);
  let closeResponse: { ok: boolean; output: string } | undefined;
  let preflightHead: ReturnType<typeof store.readRecords>["head"] | undefined;
  host.setLaunchRespond(async (request, normal) => {
    if (pitakoAgentFamily(request.agent) !== "loop-io") return normal();
    const operation = JSON.parse(request.task).operation;
    // A lost gate transport must not switch the retry to the fixture's passing gate.
    const standaloneGate = operation === "gate" && (request.key === `${a2}.gate` || request.key.startsWith(`${a2}.gate.r`));
    if (!standaloneGate && !["advance", "selection", "close", "drain"].includes(operation)) return normal();
    const child = await composition.runtime.nativeCheckpointCase({
      ...composition.runtime.nativeCheckpointInput(), root: host.root, request, metadata, closeKey, invocation, shellBin, standaloneGate,
    }, `async ({request, metadata, closeKey, invocation, shellBin, standaloneGate}, _, respond) => {
      const priorPath = process.env.PATH;
      if (shellBin) process.env.PATH = [shellBin, priorPath].filter(Boolean).join(require("node:path").delimiter);
      try {
        const {executeStore, withExecuteStore} = await import(${JSON.stringify(new URL("../skills/execute/ledger.mjs", import.meta.url).href)});
        if (standaloneGate) {
          const {runOperation, transportOutput} = await import(${JSON.stringify(new URL("../skills/execute/loop-io.mjs", import.meta.url).href)});
          const {operation, ...input} = JSON.parse(request.task);
          const output = await withExecuteStore(input.root, input.invocation, async () => transportOutput(operation, await runOperation(operation, input)),
            0, {storeId: input.storeId, expectedHead: input.expectedHead});
          return {output};
        }
        let beforeCapture;
        if (request.key === closeKey || request.key === closeKey + ".r1") {
          metadata.groupedHooks = { afterStep: step => {
            if (step !== closeKey + ".nextRequests") return;
            const {store, scope} = executeStore(metadata.root, invocation);
            beforeCapture = store.readRecords(scope).head;
          } };
        }
        const result = await respond(request.key, request, metadata);
        return {result, beforeCapture};
      } finally {
        if (shellBin) {
          if (priorPath === undefined) delete process.env.PATH;
          else process.env.PATH = priorPath;
        }
      }
    }`);
    expect(child?.[0], child?.[2]).toBe(0);
    const { result, beforeCapture, output } = JSON.parse(child![1]);
    if (standaloneGate) return { ok: true, key: request.key, agent: request.agent, runId: nativeRunId(request.key),
      asyncDir: `/native/async/${request.key}`, externalAdapter: { outputArtifacts: {
        stdoutPath: `/native/async/${request.key}/stdout.log`, stderrPath: `/native/async/${request.key}/stderr.log` } },
      output, results: [{ exitCode: 0 }] };
    if (request.key.endsWith(".selectionIO") && result.ok)
      expect(JSON.parse(result.output).projection.view).toEqual(view);
    if (request.key === closeKey || request.key === `${closeKey}.r1`) {
      closeResponse = result;
      preflightHead = beforeCapture;
    }
    return result;
  });
  if (mode === "cut") host.setSaveObserver(cursor => {
    if (cursor.action.kind !== "launched" || cursor.action.key !== a2 || cursor.action.runId !== null) return;
    host.setFailSave(() => true);
    throw new Error("Cut at saved grouped a2 baseline");
  });
  let outcome = await host.executeRegistered();
  const marker = (name: string) => `loop-io:loop-io/steps/${sha256(`${closeKey}.${name}`)}/000000.json`;
  if (mode === "cut") {
    expect(outcome.reason).toContain("Essential persistence failed");
    expect(host.current().action).toMatchObject({ kind: "launched", key: a2, runId: null });
    expect(closeResponse).toBeUndefined();
    const starts = host.launches.length;
    host.setSaveObserver(undefined);
    host.setFailSave();
    outcome = await host.executeRegistered();
    expect(host.launches.slice(starts).filter(call => call.key === a1 || call.key === `${a1}.gate` ||
      call.key === `${a1}.close`)).toEqual([]);
  }
  expect({ status: outcome.status, code: outcome.code }, outcome.reason)
    .toEqual({ status: "blocked", code: "execute-continuation-budget:baseline" });
  expect(closeResponse?.ok).toBe(false);
  const rejection = JSON.parse(closeResponse!.output);
  expect(rejection).toMatchObject({ error: "loop-io", code: "execute-continuation-budget:baseline" });
  expect(rejection).not.toHaveProperty("P");
  const charge = Number(rejection.reason.match(/reserved output use (\d+) UTF-8 bytes; limit is 61440\./)?.[1]);
  expect(charge).toBeGreaterThan(EXECUTE_TRANSPORT_MAX);
  const snapshot = store.read(scope);
  if (!preflightHead) throw new Error("Missing ledger head from before a3 capture");
  expect(snapshot.head).toEqual(preflightHead);
  const gate = snapshot.records.find(row => row.opKey === marker("gate"));
  expect(gate?.body).toMatchObject({ attempt: { number: 2, checkpoint: { key: a2 } },
    result: { receipt: { gates: Array.from({ length: EXECUTE_TASK_GATES_MAX }, () => ({ status: "fail", exit: 1 })) } } });
  const { gates } = (gate!.body as { result: { receipt: { gates: { logRef: string }[] } } }).result.receipt;
  for (const logRef of new Set(gates.map(result => result.logRef)))
    expect(store.readBlob(logRef).bytes.toString("utf8")).toBe("界".repeat(680));
  expect(snapshot.P.control.lastAttempt).toMatchObject({ number: 2, checkpoint: { key: a2 } });
  expect(continuationBytes(snapshot.P.prompt.selectedTask)).toBe(SELECTED_TASK_MAX);
  expect(snapshot.records.at(-1)).toMatchObject({ opKey: marker("nextRequests"),
    body: { result: { requests: [], next: null } } });
  const input = executeRecord(executeRecord(snapshot.records.find(row => row.opKey === `operation:${closeKey}`)!.body).request);
  const steps = ["drain", "requests", "gate", "seal", "nextRequests"].map(operation =>
    executeRecord(snapshot.records.find(row => row.opKey === marker(operation))!.body));
  const { receipt: { outcome: variant } } = steps[3]!.result as { receipt: { outcome: "sealed" | "observed" } };
  const next = (input.nextBaseline as Record<typeof variant, Parameters<typeof validateWorkerLaunch>[0]>)[variant];
  // Distinguish the launch charge from the pending-close replay reserve checked next.
  expect(() => {
    try {
      groupedBaselineBudget("close", input, "nextBaseline", next, { variant, sealOutcome: variant }, steps);
    } catch (error) {
      expect((error as Error).stack).toContain("assertWorkerLaunchBudget");
      throw error;
    }
  }).toThrow(rejection.reason);
  expect(snapshot.records.some(row => row.opKey === `intent:${a3}`)).toBe(false);
  expect(host.launches.filter(call => call.agent === "pitako.worker").map(call => call.key)).toEqual([a1, a2]);
  expect(host.launches.some(call => call.key.startsWith(a3))).toBe(false);
  console.log(`production grouped failing a2 → a3 (${mode}): ${charge} B launch charge (${charge - EXECUTE_TRANSPORT_MAX} B over); no continuation transport published`);
}));

test.each([
  { label: "erb-20261130b l2 live", carry: true, cut: false, viewBytes: 7600, max: false, many: false },
  { label: "erb-20261130b l2 cut", carry: true, cut: true, viewBytes: 7600, max: false, many: false },
  { label: "native-ui mac-2 live", carry: false, cut: false, viewBytes: 4300, max: false, many: false },
  { label: "native-ui mac-2 cut", carry: false, cut: true, viewBytes: 4300, max: false, many: false },
  { label: "maximal selection, max Board bytes", carry: true, cut: false, viewBytes: GROUPED_BOARD_VIEW_MAX, max: true, many: false },
  { label: "maximal selection, max Board post count", carry: true, cut: true, viewBytes: GROUPED_BOARD_VIEW_MAX, max: true, many: true },
  { label: "near-limit apply-effect cut", carry: true, cut: false, viewBytes: 4300, max: true, many: false, applyCut: "board" },
  { label: "cancelled deferred-baseline cut", carry: true, cut: false, viewBytes: 4300, max: true, many: false, applyCut: "cancel" },
  { label: "out-of-contract launch", carry: false, cut: false, viewBytes: 4300, max: false, many: false, reject: true },
])("$label: assembled workflow preflights the actual captured selection", shape => composition.ownWorkflow(async () => {
  // Keep the serialized launch charge independent of the host's TMPDIR.
  const host = fixture(selectionSpec, { realCheckout: true, rootPrefixBytes: 83 });
  // The cancellation cut only needs the carried backlog, not three worker
  // attempts in this invocation before reaching the selection under test.
  const priorLoop = shape.carry && shape.applyCut !== "cancel";
  const invocation = "human-1", loop = priorLoop ? 2 : 1;
  const loopKey = `invoke-${invocation}.l${loop}`, key = `${loopKey}.selectionIO`, worker = `${loopKey}.t1.a1`;
  const dbPath = path.join(host.root, ".pi/board.db");
  const board = await selectionBoard(host.root, dbPath, shape.viewBytes, shape.many);
  host.setLimit(loop);
  if (shape.carry) {
    // A carried backlog may already include progress from an earlier invocation.
    const initial = host.plan(), change = initial.changes[0]!;
    if (change.kind !== "add") throw new Error("Expected the initial task");
    const file = backlogPath(host.root, "spec");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ specId: "spec", version: 1,
      authority: { specDigest: digest(selectionSpec), amendmentDigests: [] },
      acceptance: initial.acceptance, acceptanceHistory: [], lastApplied: null,
      tasks: [{ ...change.task, history: [{ invocation: "earlier", loop: 1, event: "add", reason: "Initial required work." }],
        progress: { stalls: 0, nonImproving: 0, last5: [0, 1, 2, 3, 4].map(value =>
          ({ value: null, best: null, fingerprint: canonicalDigest(value), gatesPassed: 0, gatesTotal: 1 })) } }],
    }));
  }
  host.setRespond((request, normal) => {
    // The maximal routes need the full progress column. A rejected third
    // report ends the loop without the stall reset on the next selection.
    if (priorLoop && request.agent === "pitako.worker" && request.key.includes(".l1."))
      return host.result(request, { status: "continue", work: shape.max && request.key.endsWith(".a3") ? "" : `Investigated ${request.key}`,
        remaining: ["\x01".repeat(256)], knowledge: { findings: [], handoff: "Still working on the assigned task." } });
    const result = normal();
    if (shape.carry && !shape.max && pitakoAgentFamily(request.agent) === "loop-io" && /\.l1\.t1\.a[1-3]\.gate$/.test(request.key)) {
      const receipt = JSON.parse(result.output!);
      const attempt = Number(request.key.match(/\.a([1-3])\./)![1]);
      receipt.gates[0] = { ...receipt.gates[0], status: "fail", exit: 1 };
      receipt.progress.last5.at(-1).gatesPassed = 0;
      receipt.progress.nonImproving = attempt;
      receipt.stalled = attempt === 3;
      return { ...result, output: JSON.stringify(receipt) };
    }
    if (request.key !== `${loopKey}.director`) return result;
    // A long but valid native artifact path leaves little launch headroom.
    realisticDirectorPublication(host.root, request.key, result,
      shape.applyCut ? ["nested-project-with-long-absolute-workflow-artifact-path".padEnd(164, "x")] : []);
    const prior = readBacklog(host.root, "spec").backlog?.tasks[0];
    const change = result.structuredOutput.changes[0];
    const task = structuredClone(prior ?? change.task);
    task.gates = Array.from({ length: shape.max ? EXECUTE_TASK_GATES_MAX : 7 }, (_, i) => ({
      id: `schema-v6-${i + 1}`, command: `true # Check schema v6 behavior ${i + 1}`, cwd: ".", timeoutMs: 1_800_000,
    }));
    task.gates[0].command += " ".repeat((shape.max ? GATE_TASK_MAX : 1134) - continuationBytes(task.gates));
    task.goal = "Implement the remaining selected behavior.";
    if (shape.max) task.remaining = "\x01".repeat(256);
    const taskBytes = selectedTaskBudgetBytes(task);
    task.goal += "g".repeat((shape.max ? SELECTED_TASK_MAX : shape.carry ? 5470 : 4300) - taskBytes);
    if (prior) result.structuredOutput.changes.push({ kind: "update", id: prior.id,
      reason: "Carry forward incomplete work and focus the required checks.".padEnd(640, "r"),
      patch: { goal: task.goal, gates: task.gates, remaining: task.remaining } });
    else Object.assign(change.task, task);
    return result;
  });
  let selectedWire: any, replayWire: any, wireBytes = 0, charge = 0;
  let rejected: { before: unknown; after: unknown } | undefined;
  let grownView = board, appliedBacklog: Buffer | undefined, cutAtDeferredBaseline = false;
  host.setLaunchRespond(async (request, normal) => {
    if (request.agent === "pitako.checkpoint-sealer")
      return scripts.runDeterministic(request.key, request,
        { ...scripts, root: host.root, inlineSealer: true }, undefined);
    if (pitakoAgentFamily(request.agent) !== "loop-io" || JSON.parse(request.task).operation !== "selection")
      return normal();
    const input = JSON.parse(request.task);
    const reject = shape.reject && request.key === key;
    const { store, scope } = executeStore(host.root, invocation);
    const backlog = backlogPath(host.root, "spec");
    const snapshot = () => ({ prefix: store.readRecords(scope), backlog: existsSync(backlog) ? readFileSync(backlog) : null });
    const before = reject ? snapshot() : null;
    if (reject)
      input.recoveries = [{ subject: worker, phase: "checkpoint", stage: "observed",
        disposition: "recovered", provenance: ["界".repeat(3500)] }];
    const child = { ...request, task: JSON.stringify(input) };
    const missionPath = path.join(host.root, ".pi/native-mission.json");
    const metadata = { ...scripts, root: host.root, boardPath: dbPath, missionPath };
    const cut = shape.applyCut && input.key === key
      ? request.key === key ? "apply" : shape.applyCut === "cancel" && request.key === `${key}.r1` ? "baseline" : null
      : null;
    const result = cut ? await composition.runtime.nativeCheckpointCase({
      ...composition.runtime.nativeCheckpointInput(), root: host.root, missionPath, key, child, metadata, cut, invocation,
    }, `async ({key,child,metadata,cut,invocation}, _, respond) => {
      metadata.groupedHooks = {
        afterEffect: step => {
          if (cut === "apply" && step === key + ".apply") throw Error("Cut after apply effect");
        },
        afterStep: async step => {
          if (cut !== "baseline") return;
          if (step === key + ".apply") {
            const {appendExecuteTodoRecords} = await import(${JSON.stringify(new URL("../extensions/pitako-store.ts", import.meta.url).href)});
            appendExecuteTodoRecords(metadata.root, invocation, "request", [{v:1, invocation,
              requestId:"late-cancel", taskId:"change1", kind:"cancel", origin:"main", at:1}]);
          }
          if (step === key + ".baseline") throw Error("Cut after deferred baseline marker");
        },
      };
      return respond(child.key, child, metadata);
    }`, ([exit, output, error]) => {
      expect(exit, error).toBe(0);
      return JSON.parse(output);
    }) : await scripts.runDeterministic(request.key, child, metadata, undefined);
    if (cut === "apply") {
      expect(JSON.parse(result.output)).toMatchObject({ reason: "Cut after apply effect" });
      const { records } = store.readRecords(scope);
      expect(readBacklog(host.root, "spec").backlog?.lastApplied?.key).toBe(input.apply.key);
      expect(records.some(row => row.opKey === `loop-io:loop-io/steps/${sha256(`${key}.apply`)}/000000.json`)).toBe(false);
      const current = await openBoard(dbPath);
      try {
        const workspace = repositoryIdentity(host.root);
        for (let i = 0; i < 230; i++)
          current.post(workspace, { topicId: board.topicId, type: "FINDING", content: "x" });
        grownView = boardView(current, workspace, board.topicId, { taskId: "change1" });
      } finally { current.close(); }
      expect(grownView.posts.length).toBeGreaterThan(board.posts.length);
      expect(continuationBytes(grownView)).toBeLessThanOrEqual(GROUPED_BOARD_VIEW_MAX);
      appliedBacklog = readFileSync(backlog);
    }
    if (cut === "baseline") {
      expect(JSON.parse(result.output)).toMatchObject({ reason: "Cut after deferred baseline marker" });
      const { records } = store.readRecords(scope);
      const marker = records.find(row => row.opKey === `loop-io:loop-io/steps/${sha256(`${key}.baseline`)}/000000.json`);
      expect(marker?.body).toMatchObject({ request: { capture: false, reason: "requests-changed" },
        result: { captured: false, reason: "cancelled" } });
      cutAtDeferredBaseline = true;
    }
    if (before) rejected ??= { before, after: snapshot() };
    if (!result.ok || input.key !== key) return result;
    const wire = JSON.parse(result.output);
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(EXECUTE_TRANSPORT_MAX);
    if (input.refs) {
      replayWire = wire;
    } else {
      wireBytes = Buffer.byteLength(result.output);
      const { P, records } = store.read(scope, wire.head);
      const receipt = records.at(-1)!.body as { result: { steps: { operation: string; result: { view: typeof board } }[] } };
      const { steps } = receipt.result;
      const view = steps.find(step => step.operation === "apply")!.result.view;
      expect(view).toEqual(grownView);
      const launch = records.find(row => row.opKey === `intent:${worker}`);
      if (shape.applyCut) {
        // A refused grouped capture does not undo, repeat or reject apply.
        expect(steps.at(-1)?.result).toMatchObject({ captured: false,
          reason: shape.applyCut === "cancel" ? "cancelled" : "requests-changed" });
        expect(appliedBacklog?.equals(readFileSync(backlog))).toBe(true);
        expect(launch).toBeUndefined();
      } else {
        const intent = launch!.body as Parameters<typeof validateWorkerLaunch>[0];
        charge = validateWorkerLaunch(intent, P, view);
        expect(charge).toBeLessThanOrEqual(EXECUTE_TRANSPORT_MAX);
      }
      if (shape.carry) {
        const history = readBacklog(host.root, "spec").backlog!.tasks[0]!.history;
        expect(history.map(entry => entry.event)).toEqual(expect.arrayContaining(["add", "update"]));
      }
      if (priorLoop) {
        const attempts = records.filter(row => row.kind === "intent" && /^intent:invoke-human-1\.l1\.t1\.a[1-3]$/.test(row.opKey));
        expect(attempts.map(row => row.opKey)).toEqual([1, 2, 3].map(attempt => `intent:invoke-human-1.l1.t1.a${attempt}`));
        expect(host.launches.filter(call => call.agent === "pitako.worker")).toHaveLength(3);
      }
      if (shape.max)
        expect(continuationBytes(wire.P.prompt.selectedTask), JSON.stringify({
          progress: unpackSelectedTask(wire.P.prompt.selectedTask).progress,
          remaining: unpackSelectedTask(wire.P.prompt.selectedTask).remaining.length,
        })).toBe(SELECTED_TASK_MAX);
      selectedWire = wire;
    }
    return result;
  });
  if (shape.cut || shape.applyCut === "board")
    host.setFailSave(() => selectedWire !== undefined && replayWire === undefined);
  let outcome = await host.executeRegistered();
  if (shape.reject) {
    expect(rejected).toBeDefined();
    expect(rejected!.after).toEqual(rejected!.before);
    expect(outcome).toMatchObject({ status: "blocked", code: "execute-continuation-budget:selection" });
    expect(outcome.reason).toContain("The selected worker launch does not fit");
    expect(host.launches.some(call => call.agent === "pitako.worker")).toBe(false);
    return;
  }
  expect(selectedWire, outcome.reason).toBeDefined();
  if (shape.applyCut === "board") {
    // Stop at the accepted selection. A later standalone launch still has
    // its own actual-size check for this changed Board.
    expect(outcome.reason).toContain("Essential persistence failed");
    expect(host.launches.some(call => call.key === worker)).toBe(false);
    return;
  }
  if (shape.applyCut === "cancel") {
    expect(cutAtDeferredBaseline).toBe(true);
    expect(host.launches.some(call => call.key === worker || call.key === `${worker}.gate`)).toBe(false);
    expect(readBacklog(host.root, "spec").backlog!.tasks[0]!.status).toBe("obsolete");
    return;
  }
  if (shape.cut) {
    expect(outcome.reason).toContain("Essential persistence failed");
    const prior = host.launches.length, gates = host.gateExecutions();
    expect(host.launches.some(call => call.key === worker)).toBe(false);
    const current = await openBoard(dbPath);
    try {
      current.post(repositoryIdentity(host.root), { topicId: board.topicId, type: "FINDING", content: "Posted after the committed cut".repeat(5) });
    } finally { current.close(); }
    host.setFailSave();
    outcome = await host.executeRegistered();
    expect(replayWire).toMatchObject({ digest: selectedWire.digest, head: selectedWire.head, projection: selectedWire.projection });
    const resumed = host.launches.slice(prior);
    expect(resumed.filter(call => call.agent === "pitako.worker").map(call => call.key)).toEqual([worker]);
    expect(host.gateExecutions()).toBe(gates + 1);
  }
  expect(outcome.status, outcome.reason).toBe("partial");
  const launched = host.launches.filter(call => call.key === worker);
  expect(launched).toHaveLength(1);
  const task = JSON.parse(launched[0]!.task.split("COMPLETE SELECTED TASK:\n")[1]!.split("\n")[0]!);
  const selected = unpackSelectedTask(selectedWire.P.prompt.selectedTask);
  expect(task).toMatchObject({ id: selected.id, goal: selected.goal, progress: selected.progress, gates: selected.gates });
  if (!shape.carry) {
    expect(task.gates).toHaveLength(7);
    expect(continuationBytes(task.gates)).toBe(1134);
  }
  const continuation = JSON.parse(launched[0]!.task.split("TASK CONTINUATION (data):\n")[1]!.split("\n")[0]!);
  expect(continuation.board.posts).toEqual(grownView.posts);
  console.log(`${shape.label}: ${charge} B launch charge (${EXECUTE_TRANSPORT_MAX - charge} B spare); ${wireBytes} B selection transport`);
}));
