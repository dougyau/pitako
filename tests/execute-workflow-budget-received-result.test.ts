import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { executeControllerFixture, executeField, copy, nativeRunId, type ControllerHost, type Result } from "./fixtures/execute-workflow.ts";
import { RunFanoutLimitError } from "../node_modules/pi-subagents/src/runs/shared/run-fanout-budget.js";
import { canonicalDigest } from "../extensions/canonical.mjs";
import { PitakoStore } from "../extensions/pitako-store.ts";
import { W_MAX } from "../skills/execute/budget.ts";
import { executeScope } from "../skills/execute/ledger.mjs";
import { readWorkerOriginal } from "../skills/execute/loop.ts";

const { fixture } = executeControllerFixture();
const receipt = (key: string) => {
  const message = new RunFanoutLimitError({ code: "RUN_FANOUT_LIMIT", path: `workflow[${key}]`,
    used: 64, limit: 64, requested: 1, remaining: 0 }).message;
  return { key, ok: false, error: message, output: message, artifactPaths: [] };
};
const worker = "invoke-human-1.l1.t1.a1";
const checkpoint = (host: ControllerHost, key: string, file: string) =>
  existsSync(path.join(host.root, ".pi/subagents/checkpoints", key, file));
const checkpointIntent = (host: ControllerHost, key: string) => {
  const request = host.calls.find(call => call.key === key)!;
  return JSON.parse(request.task.split("PRE-WRITE CHECKPOINT INTENTION (not a backup until published):\n")[1]!.split("\n")[0]!);
};

// A relaunch is a new top-level run: it has no native receipt of the old run's
// children, and pi-subagents' status of a settled async child is a text receipt
// with results: [] and no structuredOutput (run-status.js, workflowChildResult).
function relaunchStatus(host: ControllerHost) {
  host.setStatus(ref => {
    if (host.current().budget.rejectedKeys.includes(canonicalDigest(ref))) throw new Error("Rejected admission has no native child to observe.");
    const child = host.native.get(ref);
    return child ? { ok: child.ok, runId: child.runId, output: `Run: ${ref}\nState: complete`, results: [] } as Result
      : { ok: true, output: "", results: [] };
  });
}
// Complete results gate before review; incomplete results retain grouped close.
function exhaustAfterWorker(host: ControllerHost, shape?: (result: Result) => Result) {
  let denied: string | undefined;
  host.setRespond((request, normal) => request.key === worker && shape ? shape(normal()) : normal());
  host.setLaunchRespond((request, normal) => {
    if (!denied && request.key === `${worker}.${shape ? "close" : "gate"}`) { denied = request.key; return receipt(request.key); }
    return normal();
  });
  return () => denied;
}

test("a complete worker result received before gate budget exhaustion is reviewed, sealed and admitted on relaunch, not restored", async () => {
  const host = fixture(undefined, { realCheckout: true, taskCount: 1 });
  const denied = exhaustAfterWorker(host);
  const first = await host.execute();
  expect(first.status, first.reason).toBe("budget-exhausted");
  expect(denied()).toBe(`${worker}.gate`);
  expect(host.current().loop.attempt).toMatchObject({ number: 1, stage: "launched" });
  expect(host.current().action).toMatchObject({ kind: "pending", op: "gate", opKey: `${worker}.gate` });
  expect(host.current().inFlight).toContainEqual({ key: worker, role: "worker", runId: host.native.get(worker)?.runId });
  expect(checkpoint(host, worker, "manifest.json")).toBe(true);
  expect(checkpoint(host, worker, "unit.json")).toBe(false);

  host.setRespond();
  relaunchStatus(host);
  const resumed = await host.execute();
  expect(resumed.status, resumed.reason).toBe("complete");
  expect(host.calls.some(call => call.key === "invoke-human-1.l1.t1.a2")).toBe(false);
  expect(host.calls.filter(call => call.key === worker)).toHaveLength(1);
  expect(host.calls.filter(call => call.key === `${worker}.seal`)).toHaveLength(1);
  expect(host.launches.filter(call => call.key === `${worker}.gate`)).toHaveLength(2);
  expect(checkpoint(host, worker, "unit.json")).toBe(true);
  expect(checkpoint(host, worker, "restore.json")).toBe(false);
  expect(host.calls.filter(call => call.key === `${worker}.gate`)).toHaveLength(1);
  expect(host.records().find((record: any) => record.kind === "unit").body.result).toMatchObject({ attempt: 1, status: "complete" });
  expect(host.current().inFlight.some((ref: any) => ref.key === worker)).toBe(false);
});

test("a pause result received before budget exhaustion continues from its seal on relaunch, not a rollback", async () => {
  const host = fixture(undefined, { realCheckout: true, taskCount: 1 });
  exhaustAfterWorker(host, result => {
    const value = copy(result);
    Object.assign(value.structuredOutput, { status: "continue", remaining: ["Finish src/change1.ts"],
      knowledge: { findings: [], handoff: "src/change1.ts contains the first half." } });
    return value;
  });
  expect((await host.execute()).status).toBe("budget-exhausted");

  host.setRespond();
  relaunchStatus(host);
  const resumed = await host.execute();
  expect(resumed.status, resumed.reason).toBe("complete");
  expect(checkpoint(host, worker, "pause.json")).toBe(true);
  expect(checkpoint(host, worker, "restore.json")).toBe(false);
  const next = checkpointIntent(host, "invoke-human-1.l1.t1.a2");
  expect(next).not.toHaveProperty("restore");
  const previous = host.records().filter((record: any) => record.kind === "unit")[0].body.result;
  expect(previous.ref).toMatchObject({ key: worker, runId: host.native.get(worker)?.runId });
  expect(host.calls.find(call => call.key === "invoke-human-1.l1.t1.a2")!.task).toContain(previous.ref.path);
  expect(host.records().filter((record: any) => record.kind === "unit").map((record: any) => record.body.result.status)).toEqual(["continue", "complete"]);
});

test.each([
  { status: "complete", over: 0, operation: "gate" },
  { status: "complete", over: 1, operation: "gate" },
  { status: "continue", over: 1, operation: "close" },
])("worker original at W_MAX + $over ($status) is checked before the real $operation can run a gate",
  async ({ status, over, operation }) => {
    const host = fixture(undefined, { realCheckout: true });
    host.setLimit(1);
    const { root } = host;
    const store = new PitakoStore(root), scope = executeScope("human-1");
    const gateRan = path.join(root, ".pi/gate-ran");
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
    let before: ReturnType<PitakoStore["readRecords"]> | undefined;
    let original: ReturnType<typeof readWorkerOriginal> | undefined;
    let report: Record<string, unknown> | undefined;
    host.setRespond((request, normal) => {
      if (request.agent === "pitako.execution-director") {
        const plan = host.plan();
        const change = plan.changes[0];
        if (!change || !("task" in change)) throw new Error("Expected a new backlog task");
        change.task.gates[0]!.command = "printf ran > .pi/gate-ran";
        return host.result(request, plan);
      }
      const response = normal();
      if (request.key !== worker) return response;
      const value = Object.assign(response.structuredOutput, {
        status, work: "", remaining: status === "continue" ? ["Finish the task"] : [],
      });
      const runId = response.runId!;
      const reference = { key: worker, runId,
        path: path.join(root, ".pi/native-originals", runId, `${worker}.json`), sha256: "0".repeat(64) };
      const usage = response.results![0]!.usage;
      const available = W_MAX + over - bytes({ value, reference, usage });
      value.work = "é".repeat(Math.floor(available / 2)) + "x".repeat(available % 2);
      report = copy(value);
      return response;
    });
    host.setLaunchRespond((request, normal) => {
      if (request.key !== `${worker}.${operation}`) return normal();
      before = store.readRecords(scope);
      const workerBinding = { key: worker, runId: nativeRunId(worker) };
      const intent = checkpointIntent(host, worker);
      original = readWorkerOriginal({ root, checkpoint: intent, worker: workerBinding });
      expect(bytes(original)).toBe(W_MAX + over);
      expect(bytes({ value: original.value, reference: original.reference })).toBeLessThan(W_MAX);
      const child = spawnSync("node", [path.resolve("skills/execute/loop-io.mjs")], {
        cwd: root, input: request.task, encoding: "utf8", timeout: 4000,
      });
      if (child.error) throw child.error;
      return { ok: child.status === 0, key: request.key, agent: request.agent, runId: nativeRunId(request.key),
        output: child.stdout, results: [{ exitCode: child.status ?? -1 }] };
    });

    const output = await host.executeNative();
    expect(original?.value).toEqual(report);
    if (!original || !before) throw new Error("Worker original did not reach admission");
    expect(JSON.parse(readFileSync(original.reference.path, "utf8"))).toEqual(report);
    if (!over) {
      expect(output.status, output.reason).toBe("partial");
      expect(readFileSync(gateRan, "utf8")).toBe("ran");
      const gate = store.readRecords(scope).records.find(record => record.opKey === `worker-gate:${worker}.gate`);
      expect(executeField(gate?.body, "workerOriginal")).toEqual(original);
    } else {
      expect(output).toMatchObject({ status: "blocked", code: "execute-continuation-budget:worker" });
      expect(output.reason).toContain(`Worker original uses ${W_MAX + 1} UTF-8 bytes`);
      expect(existsSync(gateRan)).toBe(false);
      const launched = host.launches.length;
      const replay = await host.executeNative();
      expect(replay).toMatchObject({ status: "blocked", code: output.code, reason: output.reason });
      expect(host.launches).toHaveLength(launched);
      expect(store.readRecords(scope)).toEqual(before);
    }
  });
