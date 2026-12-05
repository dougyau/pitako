import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { backlogPath, cancelledScope, readBacklog, type Backlog } from "../skills/execute/loop.ts";
import { RunFanoutLimitError } from "../node_modules/pi-subagents/src/runs/shared/run-fanout-budget.js";
import { copy, cutAt, executeControllerFixture, nativeRunId, type Result } from "./fixtures/execute-workflow.ts";
import { gitFakeFixture } from "./fixtures/git-fake-fixture.ts";
import { canonicalDigest, sha256 } from "../extensions/canonical.mjs";
import { beginHookEffect, closeHookEffect } from "../extensions/execute-checkpoint.ts";
import { executeScope, executeStore, withExecuteStore } from "../skills/execute/ledger.mjs";
import { runOperation, transportOutput } from "../skills/execute/loop-io.mjs";
import { ACCEPTANCE_HISTORY_ENTRIES_MAX, ACCEPTANCE_HISTORY_MAX, CANCELLED_SCOPE_MAX, COMPLETED_TASKS_MAX,
  GROUPED_BOARD_VIEW_MAX, TASK_DELTA_PATHS_MAX, continuationBytes } from "../skills/execute/budget.ts";
import { StoreError } from "../extensions/pitako-store.ts";
import { pitakoAgentFamily } from "../skills/agent-names.mjs";
import { BOARD_VIEW_AUTHORITY } from "../extensions/board/store.ts";
import { structuredOutputRejection } from "./fixtures/structured-output-receipts.ts";

const { fixture } = executeControllerFixture();
const reviewChildren = (key: string) => /\.task-(reviewer|synthesis)$/.test(key);
const noUnit = (host: ReturnType<typeof fixture>) =>
  expect(host.records().some((record: { kind: string }) => record.kind === "unit")).toBe(false);
const settledSynthesis = (cursor: any) => cursor.review?.slots.some((slot: { key: string; runId: string | null }) =>
  slot.key.endsWith(".task-synthesis") && slot.runId);

test.each(["before-intent", "after-intent", "settled"] as const)("task reviewer correction survives a %s cut", async cut => {
  const host = fixture(); host.setLimit(1);
  const first = "invoke-human-1.l1.t1.a1.task-reviewer", corrected = `${first}.c1`;
  host.setRespond((request, normal) => {
    const response = normal();
    if (request.key === first) // A deduction without a finding.
      response.structuredOutput.completeness = { ...response.structuredOutput.completeness, score: 9 };
    if (request.key === corrected) {
      expect(request.resume).toBe(nativeRunId(first));
      expect(request.task).toContain(JSON.stringify([["task-review-answer", first, "completeness"]]));
    }
    return response;
  });
  const atCut = (cursor: ReturnType<typeof host.current>) =>
    cursor.action.key === corrected && !!cursor.action.runId === (cut === "settled");
  if (cut === "after-intent") host.setSaveObserver(cursor => {
    if (atCut(cursor)) throw new Error("Controlled cut after correction intent");
  });
  else cutAt(host, atCut);
  expect((await host.executeNative()).reason).toContain("Essential persistence failed");
  host.setFailSave();
  host.setSaveObserver(undefined);
  if (cut === "before-intent") {
    const publisher = `${first}.validation`;
    const status = (target: string) => {
      const native = host.native.get(target);
      return native ? copy({ ...native, output: `Run: ${native.runId}\nState: complete` })
        : { ok: true, output: "", results: [] };
    };
    const before = host.launches.length;
    host.setStatus(target => target === nativeRunId(publisher)
      ? { ok: true, output: `Run: ${target}\nState: running`, results: [] } : status(target));
    expect(await host.executeNative()).toMatchObject({ status: "blocked", reason: expect.stringContaining("native management activity") });
    expect(host.launches).toHaveLength(before);
    host.setStatus(status);
  }
  const resumed = await host.executeNative();
  expect(readBacklog(host.root, "spec").backlog!.tasks[0]!.status, resumed.reason).toBe("done");
  expect(host.launches.filter(call => [first, corrected].includes(call.key)).map(call => call.key)).toEqual([first, corrected]);
  expect(host.gateExecutions()).toBe(1);
  expect(host.launches.filter(call => call.agent === "pitako.worker")).toHaveLength(1);
});

test.each(["live", "cut"] as const)("task reviewer retains only the structured-output receipt on the %s path", async mode => {
  const host = fixture(); host.setLimit(1);
  const key = "invoke-human-1.l1.t1.a1.task-reviewer", runId = nativeRunId(key), agent = "pitako.task-review";
  const error = `Structured output validation failed: ${"é😀".repeat(160)}`;
  const failure = structuredOutputRejection(key, agent, error);
  host.setRespond((request, normal) => {
    if (request.key === key)
      return { ...failure, runId, state: "failed", results: [{ ...failure.results[0]!, runId }] };
    if (request.key === `${key}.c1`) {
      expect(request.resume).toBe(runId);
      expect(request.task).toContain(JSON.stringify([["structured-output", key]]));
    }
    return normal();
  });
  if (mode === "cut") {
    cutAt(host, cursor => cursor.action.key === key && cursor.action.runId === runId);
    expect((await host.executeNative()).reason).toContain("Essential persistence failed");
    expect(host.current().action).toMatchObject({ key, runId: null });
    expect(host.launches.some(call => call.key === `${key}.validation`)).toBe(false);
    host.setFailSave();
    host.setStatus(target => {
      if (target === key) return { ok: false, state: "unknown", output: "Async run not found. Provide id or dir." };
      if (target === runId) return { ok: true, output: `Run: ${runId}\nState: failed`, results: [] };
      const native = host.native.get(target);
      return native ? copy({ ...native, output: `Run: ${native.runId}\nState: complete` }) : { ok: true, output: "", results: [] };
    });
  }
  const resumed = await host.executeNative();
  expect(readBacklog(host.root, "spec").backlog!.tasks[0]!.status, resumed.reason).toBe("done");
  const row = pinned(host).find(row => row.opKey === `analysis-rejection:${key}`)?.body as any;
  expect(row.rejected.receipt).toEqual({ key, runId, agent, rule: "structured-output",
    excerpt: expect.any(String), sha256: sha256(error) });
  expect(error.startsWith(row.rejected.receipt.excerpt)).toBe(true);
  expect(Buffer.byteLength(row.rejected.receipt.excerpt)).toBeLessThanOrEqual(512);
  expect(row.rejected.rejectedRef).not.toHaveProperty("path");
  expect(host.launches.filter(call => [key, `${key}.c1`].includes(call.key)).map(call => call.key)).toEqual([key, `${key}.c1`]);
  expect(host.gateExecutions()).toBe(1);
  expect(host.launches.filter(call => call.agent === "pitako.worker")).toHaveLength(1);
});

test("task review does not correct a structured-output failure when native status timed out", async () => {
  const host = fixture(); host.setLimit(1);
  const key = "invoke-human-1.l1.t1.a1.task-reviewer", runId = nativeRunId(key);
  const failure = structuredOutputRejection(key, "pitako.task-review");
  host.setRespond((request, normal) => request.key === key
    ? { ...failure, runId, state: "failed", results: [{ ...failure.results[0]!, runId }] } : normal());
  host.setLaunchRespond((request, normal) => {
    if (request.key === `${key}.validation`) {
      const file = path.join(host.root, ".pi/native-review", runId, "status.json");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), timedOut: true }));
    }
    return normal();
  });
  const result = await host.executeNative();
  expect(result.status, result.reason).toBe("blocked");
  expect(result.reason).toContain(`structured-output status differs for ${key}`);
  expect(host.launches.some(call => call.key === `${key}.c1`)).toBe(false);
  const cursor = host.current(), { store, scope } = executeStore(host.root, cursor.invocation, false, cursor.epoch);
  expect(store.readRecords(scope).records.some(row => row.opKey === `analysis-rejection:${key}`)).toBe(false);
});

test("task synthesis Q41 exhaustion replays the exact resume lineage and consumes a human retry once", async () => {
  const host = fixture(undefined, { keepWalOpen: true }); host.setLimit(1);
  const first = "invoke-human-1.l1.t1.a1.task-synthesis", corrected = `${first}.c1`, retried = `${first}.c2`;
  host.setRespond((request, normal) => {
    const response = normal();
    if (request.key === first)
      response.structuredOutput.scope = { ...response.structuredOutput.scope, score: 9 };
    if (request.key === corrected) {
      expect(request.resume).toBe(nativeRunId(first));
      expect(request.task).toContain("task-review-answer");
      const failure = structuredOutputRejection(corrected, "pitako.task-synthesis");
      const runId = nativeRunId(corrected);
      return {...failure, runId, state: "failed", continuation: {runIds: [nativeRunId(first), runId]},
        results: [{...failure.results[0]!, runId}]};
    }
    if (request.key === retried) {
      expect(request.resume).toBe(nativeRunId(corrected));
      expect(request.task).toContain("structured-output");
    }
    return response;
  });
  const exhausted = await host.executeNative();
  expect(exhausted).toMatchObject({ status: "blocked", code: "validation-exhausted",
    reason: expect.stringContaining(JSON.stringify([["structured-output", corrected]])) });
  const { haltDigest } = exhausted.validationRetry;
  expect(host.current().halt.digest).toBe(haltDigest);
  host.setStatus(target => {
    const native = host.native.get(target);
    if (target === nativeRunId(corrected)) return { ok: true, output: `Run: ${target}\nState: failed`, results: [] };
    return native ? copy({...native, output: `Run: ${native.runId}\nState: complete`})
      : /\.c[12]$/.test(target) ? { ok: false, state: "unknown", output: "Async run not found. Provide id or dir." }
      : { ok: true, output: "", results: [] };
  });
  const before = host.launches.filter(call => call.key.startsWith(first) && !call.key.includes(".validation")).length;
  // Only replay without retry authorization in process; keep every retry drive native.
  expect((await host.execute()).loopReport.halt).toEqual(exhausted.loopReport.halt);
  expect(host.launches.filter(call => call.key.startsWith(first) && !call.key.includes(".validation"))).toHaveLength(before);
  host.setSaveObserver(cursor => {
    if (cursor.action.key === retried && cursor.action.runId === null) throw new Error("Cut after retry intent");
  });
  expect((await host.executeNative({ validationRetry: { haltDigest } })).reason).toContain("Cut after retry intent");
  host.setSaveObserver(undefined);
  const resumed = await host.executeNative();
  expect(readBacklog(host.root, "spec").backlog!.tasks[0]!.status, resumed.reason).toBe("done");
  expect(host.launches.filter(call => /^invoke-human-1\.l1\.t1\.a1\.task-synthesis(?:\.c[12])?$/.test(call.key))
    .map(call => call.key)).toEqual([first, corrected, retried]);
  expect(host.gateExecutions()).toBe(1);
  expect(host.launches.filter(call => call.agent === "pitako.worker")).toHaveLength(1);
  expect((await host.executeNative({ validationRetry: { haltDigest } })).reason)
    .toContain("current, unconsumed validation-exhausted halt");
});
function pinned(host: ReturnType<typeof fixture>, cursor = host.current()) {
  const scope = executeScope(cursor.invocation, cursor.epoch);
  const { store } = executeStore(host.root, cursor.invocation, false, cursor.epoch);
  return store.readRecords(scope, cursor.head).records;
}
function budget(key: string) {
  const error = new RunFanoutLimitError({ code: "RUN_FANOUT_LIMIT", path: `workflow[${key}]`,
    used: 64, limit: 64, requested: 1, remaining: 0 }).message;
  return { key, ok: false, error, output: error, artifactPaths: [] };
}
function reject(result: Result) {
  (result.structuredOutput as Record<string, unknown>).correctness = { verdict: "Required path incomplete", score: 8, findings: [{
    summary: "Required error path broken", evidence: "src/change1.ts:1", introducedByDelta: true, affectsTask: true,
  }] };
  writeFileSync(result.results![0]!.savedOutputPath!, JSON.stringify(result.structuredOutput));
}

test.each(["reviewer", "synthesis"])("%s model failures block without gaps, retry or fallback", async stage => {
  for (const error of ["Unknown subagent model 'custom/missing' in the active Pi model registry.", "Provider authentication failed"]) {
    const host = fixture(); host.setLimit(1);
    host.setRespond((request, normal) => request.key.endsWith(`.task-${stage}`)
      ? { ...(error.startsWith("Provider") ? normal() : {}), ok: false, key: request.key,
        error, structuredOutput: undefined } : normal());
    const output = await host.execute();
    expect(output.status, output.reason).toBe("blocked");
    expect(output.reason).toContain(`pitako.execute.${stage === "reviewer" ? "taskReviewer" : "taskSynthesis"}`);
    expect(output.reason).toContain(stage === "reviewer" ? "openai-codex/gpt-6.1-sol:xhigh" : "anthropic/claude-opus-5-5:high");
    expect(output.reason).toContain(error);
    expect(output.reason).toContain("start a new invocation");
    expect(host.current().halt.stage).toBe("task-review-model");
    expect(host.current().loop.outcome).toBeNull();
    expect(host.launches.filter(call => reviewChildren(call.key))).toHaveLength(stage === "reviewer" ? 1 : 2);
    const count = host.launches.length;
    const replay = await host.execute();
    expect(replay.reason).toBe(output.reason);
    expect(replay.loopReport.halt).toEqual(output.loopReport.halt);
    expect(host.launches).toHaveLength(count);
    expect(readBacklog(host.root, "spec").backlog!.tasks[0]!.status).toBe("pending");
  }
});

test.each([...["reviewer", "synthesis"].flatMap(stage => ["Stop", "permission"].map(cause => ({ stage, cause, conflict: false }))),
  { stage: "reviewer", cause: "Stop", conflict: true }])(
  "$stage native $cause cannot settle done (observed agent conflict=$conflict)", async ({ stage, cause, conflict }) => {
  const host = fixture(); host.setLimit(1);
  host.setRespond((request, normal) => request.key.endsWith(`.task-${stage}`)
    ? cause === "Stop" ? { ...(stage === "reviewer" ? normal() : budget(request.key)),
      ok: false, stopped: true, structuredOutput: undefined }
      : { ok: false, key: request.key, error: "Blocked by pi-subagents permission rule: 'run' is denied." }
    : normal());
  const output = await host.execute();
  expect(output.status, output.reason).toBe("cancelled");
  expect(output.loopReport.halt.code).toBe("native-barrier");
  expect(host.current().action.key).toEndWith(`.task-${stage}`);
  noUnit(host);
  expect(readBacklog(host.root, "spec").backlog!.tasks[0]!.status).toBe("pending");
  const before = host.launches.length;
  if (stage === "reviewer" && cause === "Stop") {
    const ref = output.loopReport.halt.ref;
    expect(ref.agent).toBe("pitako.reviewer"); // Stable retained digest, not the launch name.
    expect(host.native.get(ref.runId)!.agent).toBe("pitako.task-review");
    if (conflict) host.setStatus(target => {
      const native = copy(host.native.get(target)!);
      return target === ref.runId ? { ...native, agent: "pitako.reviewer" } : native;
    });
  }
  const resumed = await host.execute();
  if (conflict) {
    expect(resumed.status, resumed.reason).toBe("blocked");
    expect(resumed.reason).toContain("Retained interruption producer integrity mismatch");
  } else {
    expect(resumed.status, resumed.reason).toBe("cancelled");
    expect(resumed.reason).toBe(output.reason);
    expect(resumed.loopReport.halt).toEqual(output.loopReport.halt);
  }
  expect(host.launches).toHaveLength(before);
});

const stages = ["gate", "delta", "reviewer", "verdict", "sealer", "repair"] as const;
test.each(["reviewer", "synthesis"])("saved %s projection replays with body-free settled native status", async stage => {
  const host = fixture(); host.setLimit(1);
  const legacy = stage === "synthesis";
  const next = stage === "reviewer" ? ".task-synthesis" : ".seal";
  let denied = false;
  host.setLaunchRespond((request, normal) => {
    if (!denied && request.key.endsWith(next)) { denied = true; return budget(request.key); }
    if (legacy && reviewChildren(request.key)) request.agent = "pitako.reviewer";
    return normal();
  });
  const first = await host.execute();
  expect(first.status, first.reason).toBe("budget-exhausted");
  const slot = host.current().review.slots.find((slot: { key: string }) => slot.key.endsWith(`.task-${stage}`));
  expect(slot).toMatchObject({ runId: host.native.get(slot.key)?.runId, phase: "reviewer" });
  expect(pinned(host).find(row => row.kind === "task-review-context")).toBeDefined();
  const reviewKeys = host.current().review.slots.filter((slot: { phase: string }) => slot.phase === "reviewer");
  host.setStatus(ref => {
    const result = copy(host.native.get(ref)!);
    if (result && reviewKeys.some((slot: { key: string; runId: string | null }) => slot.key === ref || slot.runId === ref)) {
      delete result.structuredOutput;
      result.state = "complete";
    }
    return result ?? { ok: false, state: "unknown" };
  });
  const output = await host.execute();
  expect(output.status, output.reason).toBe("partial");
  expect(readBacklog(host.root, "spec").backlog!.tasks[0]!.status).toBe("done");
  expect(host.records()).toContainEqual(expect.objectContaining({ kind: "unit" }));
  expect(host.records().find((record: { kind: string }) => record.kind === "loop")?.body.analysisCalls)
    .toEqual(["reviewer", "synthesis"].map(child => {
      const key = `invoke-human-1.l1.t1.a1.task-${child}`;
      const agent = legacy ? "pitako.reviewer" : child === "reviewer" ? "pitako.task-review" : "pitako.task-synthesis";
      return { key, stage: "receipt", ref: { key, agent, runId: host.native.get(key)!.runId } };
    }));
  for (const child of ["reviewer", "synthesis"])
    expect(host.calls.filter(call => call.key.endsWith(`.task-${child}`))).toHaveLength(1);
  expect(host.calls.filter(call => call.agent === "pitako.checkpoint-sealer").map(call => JSON.parse(call.task).kind))
    .toEqual(["unit"]);
});

test.each(["running", "Stop", "permission", "wrong-run"])("saved projection cannot override body-free native %s", async defect => {
  const host = fixture(); host.setLimit(1);
  host.setLaunchRespond((request, normal) => request.key.endsWith(".seal") ? budget(request.key) : normal());
  expect((await host.execute()).status).toBe("budget-exhausted");
  const reviewKeys = host.current().review.slots.filter((slot: { phase: string }) => slot.phase === "reviewer");
  host.setStatus(ref => {
    const result = copy(host.native.get(ref)!);
    if (!result || !reviewKeys.some((slot: { key: string; runId: string | null }) => slot.key === ref || slot.runId === ref))
      return result ?? { ok: false, state: "unknown" };
    delete result.structuredOutput;
    result.state = "complete";
    if (defect === "running") result.state = "running";
    else if (defect === "Stop") result.stopped = true;
    else if (defect === "permission") {
      result.ok = false; result.error = "Blocked by pi-subagents permission rule: 'run' is denied.";
    } else if (defect === "wrong-run") result.runId = "another-producer";
    return result;
  });
  const before = host.launches.filter(call => reviewChildren(call.key) || call.agent === "pitako.checkpoint-sealer").length;
  const output = await host.execute();
  expect(output.status, output.reason).toBe(defect === "wrong-run" ? "blocked" : "cancelled");
  expect(host.launches.filter(call => reviewChildren(call.key) || call.agent === "pitako.checkpoint-sealer")).toHaveLength(before);
  noUnit(host);
  expect(readBacklog(host.root, "spec").backlog!.tasks[0]!.status).toBe("pending");
});

test.each(stages)("%s budget relaunch preserves admitted children and seal kind", async stage => {
  const host = fixture(); host.setLimit(1);
  let denied = false;
  host.setRespond((request, normal) => {
    const result = normal();
    if (stage === "repair" && request.key === "invoke-human-1.l1.t1.a1.task-synthesis") reject(result);
    return result;
  });
  host.setLaunchRespond((request, normal) => {
    const selected = stage === "gate" ? request.key.endsWith(".a1.gate")
      : stage === "delta" ? request.key.endsWith(".delta")
      : stage === "reviewer" ? request.key.endsWith(".task-reviewer")
      : stage === "verdict" ? request.key.endsWith(".task-synthesis")
      : stage === "sealer" ? request.agent === "pitako.checkpoint-sealer"
      : request.key.endsWith(".t1.a2");
    if (!denied && selected) { denied = true; return budget(request.key); }
    return normal();
  });
  const first = await host.execute();
  expect(denied).toBe(true);
  expect(first.status, first.reason).toBe("budget-exhausted");
  const rejected: string[] = copy(host.current().budget.rejectedKeys);
  expect(rejected).toHaveLength(1);
  const admitted = host.launches.filter(call => !rejected.includes(canonicalDigest(call.key))).map(call => call.key);
  host.setStatus(ref => {
    if (rejected.includes(canonicalDigest(ref))) throw Error("No child was launched for this admission");
    return host.native.get(ref) ?? { ok: false, state: "unknown" };
  });
  const output = await host.execute();
  expect(output.status, output.reason).toBe("partial");
  expect(readBacklog(host.root, "spec").backlog!.tasks[0]!.status).toBe("done");
  expect(host.current().budget.consumedLoops).toBe(1);
  for (const key of admitted) expect(host.launches.filter(call => call.key === key)).toHaveLength(1);
  expect(host.calls.filter(call => call.agent === "pitako.checkpoint-sealer").map(call => JSON.parse(call.task).kind))
    .toEqual(stage === "repair" ? ["pause", "unit"] : ["unit"]);
});

test.each(stages)("%s receipt-save cut replays without duplicate settled dispatch", async stage => {
  const host = fixture(); host.setLimit(1);
  host.setRespond((request, normal) => {
    const result = normal();
    if (stage === "repair" && request.key === "invoke-human-1.l1.t1.a1.task-synthesis") reject(result);
    return result;
  });
  let cut = false;
  host.setFailSave(value => {
    const attempt = value.loop?.attempt;
    cut ||= stage === "gate" ? value.action.op === "gate" && pinned(host, value).some(row => row.opKey.endsWith(".a1.gate") && row.kind === "marker")
      : stage === "delta" ? pinned(host, value).some(row => row.kind === "task-review-context")
      : stage === "reviewer" ? value.review?.slots.some((slot: { key: string, runId: string | null }) => slot.key.endsWith(".task-reviewer") && slot.runId)
      : stage === "verdict" ? value.review?.slots.some((slot: { key: string, runId: string | null }) => slot.key.endsWith(".task-synthesis") && slot.runId)
      : stage === "sealer" ? value.inFlight.some((ref: { role: string }) => ref.role === "checkpoint-sealer")
      : attempt?.number === 2 && value.action.kind === "launched" && value.action.role === "worker";
    return cut;
  });
  const first = await host.execute();
  expect(first.status, first.reason).toBe("partial");
  expect(cut).toBe(true);
  const admitted = host.launches.map(call => call.key);
  host.setFailSave();
  const output = await host.execute();
  expect(output.status, output.reason).toBe("partial");
  expect(readBacklog(host.root, "spec").backlog!.tasks[0]!.status).toBe("done");
  expect(host.current().budget.consumedLoops).toBe(1);
  for (const key of admitted) expect(host.launches.filter(call => call.key === key).map(call => call.key)).toEqual([key]);
  expect(host.calls.filter(call => call.agent === "pitako.checkpoint-sealer").map(call => JSON.parse(call.task).kind))
    .toEqual(stage === "repair" ? ["pause", "unit"] : ["unit"]);
});

test.each([
  { retry: 1, state: "stopped", status: "cancelled", cause: "stopped" },
  { retry: 2, state: "running", status: "blocked", cause: "native management activity" },
])("delta receipt-save cut respects native $state on retry $retry", async ({ retry, state, status, cause }) => {
  const host = fixture(); host.setLimit(1);
  const delta = "invoke-human-1.l1.t1.a1.delta";
  const busy = [delta, `${delta}.r1`].slice(0, retry);
  const producer = `${delta}.r${retry}`;
  host.setLaunchRespond((request, normal) => busy.includes(request.key)
    ? { key: request.key, agent: request.agent, runId: nativeRunId(request.key), ok: false,
      output: JSON.stringify({ error: "loop-io", code: "store-busy", reason: "Store remained busy." }),
      results: [{ exitCode: 1 }] }
    : normal());
  host.setFailSave(value => pinned(host, value).some(row => row.kind === "task-review-context"));
  const cut = await host.execute();
  expect(cut.reason).toContain("Essential persistence failed");
  const deltaLaunches = () => host.launches.map(call => call.key).filter(key => key.startsWith(delta));
  expect(deltaLaunches()).toEqual([...busy, producer]);

  host.setFailSave();
  host.setStatus(ref => {
    const result = host.native.get(ref);
    return ref === producer
      ? { key: ref, runId: result!.runId, agent: result!.agent, ok: true, results: [],
        output: `Run: ${result!.runId}\nState: ${state}` }
      : result ?? { ok: false, state: "unknown" };
  });
  const output = await host.execute();
  expect(output.status, output.reason).toBe(status);
  expect(output.loopReport.halt).toMatchObject({ code: "native-barrier", cause, ref: { key: producer } });
  expect(deltaLaunches()).toEqual([...busy, producer]);
  expect(host.launches.some(call => reviewChildren(call.key) || call.agent === "pitako.checkpoint-sealer")).toBe(false);
  noUnit(host);
  expect(readBacklog(host.root, "spec").backlog!.tasks[0]!.status).toBe("pending");
});

function taskDeltaGateFixture(files: string[], reverted: string[] = []) {
  const host = fixture(undefined, { realCheckout: true });
  host.setLimit(1);
  const sentinel = path.join(host.root, ".pi/gate-ran");
  host.setRespond((request, normal) => {
    if (request.agent === "pitako.execution-director") {
      const plan = host.plan(), change = plan.changes[0];
      if (change?.kind !== "add") throw new Error("Expected the initial task");
      change.task.gates[0]!.command = 'printf ran >> .pi/gate-ran';
      return host.result(request, plan);
    }
    if (request.agent !== "pitako.worker") return normal();
    const intent = JSON.parse(request.task.split("PRE-WRITE CHECKPOINT INTENTION (not a backup until published):\n")[1]!.split("\n")[0]!);
    const create = beginHookEffect(intent, "apply_patch", [...files, ...reverted]);
    mkdirSync(path.join(host.root, "src"), { recursive: true });
    for (const file of [...files, ...reverted]) writeFileSync(path.join(host.root, file), "changed");
    closeHookEffect(intent, create);
    if (reverted.length) {
      const remove = beginHookEffect(intent, "apply_patch", reverted);
      for (const file of reverted) rmSync(path.join(host.root, file));
      closeHookEffect(intent, remove);
    }
    return normal();
  });
  const { store, scope } = executeStore(host.root, "human-1");
  let before: ReturnType<typeof store.readRecords> | undefined;
  host.setLaunchRespond(async (request, normal) => {
    if (!/\.a1\.gate(?:\.r1)?$/.test(request.key)) return normal();
    before ??= store.readRecords(scope);
    // Use the production gate admission and command runner, not the controller's receipt double.
    const { operation, ...input } = JSON.parse(request.task);
    const result = { key: request.key, agent: request.agent, runId: nativeRunId(request.key) };
    try {
      const receipt = await withExecuteStore(host.root, "human-1", () => runOperation(operation, input));
      return { ...result, ok: true, results: [{ exitCode: 0 }], output: transportOutput(operation, receipt) };
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      return { ...result, ok: false, results: [{ exitCode: 1 }],
        output: JSON.stringify({ error: "loop-io", reason: error.message, code: error.code }) };
    }
  });
  return { host, store, scope, sentinel, beforeGate: () => before };
}

test("24 changed paths reach task review unchanged after a committed gate replay", async () => {
  const files = Array.from({ length: 24 }, (_, i) => `src/change-${String(i).padStart(2, "0")}`.padEnd(48, "x"));
  const { host, store, scope, sentinel } = taskDeltaGateFixture(files);
  const fake = gitFakeFixture();
  try {
    fake.fakeRepo(host.root, { paths: files });
    host.setFailSave(value => pinned(host, value).some(row => row.kind === "task-review-context"));
    const cut = await host.execute();
    expect(cut.reason).toContain("Essential persistence failed");
    expect(readFileSync(sentinel, "utf8")).toBe("ran");
    expect(host.launches.some(call => reviewChildren(call.key))).toBe(false);
    const context = latestContext();
    expect(context).toBeDefined();
    host.setFailSave();
    const output = await host.execute();
    expect(output.status, output.reason).toBe("partial");
    expect(readBacklog(host.root, "spec").backlog!.tasks[0]!.status).toBe("done");
    expect(latestContext()).toEqual(context);
    const replay = host.native.get("invoke-human-1.l1.t1.a1.gate.r1")!;
    expect(replay?.ok, replay?.output).toBe(true);
    expect(Buffer.byteLength(replay.output!)).toBeLessThanOrEqual(61_440);
    expect(JSON.parse(replay.output!)).toMatchObject({ head: { seq: context!.seq, hash: context!.digest },
      gates: [{ status: "pass" }], reviewContext: { deltaRef: { seq: context!.seq, digest: context!.digest } } });
    const review = host.calls.find(call => call.key.endsWith(".task-reviewer"))!;
    const delta = JSON.parse(review.task.match(/^Changed-file evidence: (.*)\.$/m)![1]!);
    expect(delta).toMatchObject({ touched: files, netChanged: files });
    expect(readFileSync(sentinel, "utf8")).toBe("ran");
    function latestContext() {
      return store.readRecords(scope).records.find(row => row.kind === "task-review-context");
    }
  } finally { fake.dispose(); }
});

test("over-cap task-delta path lists stop before the worker gate runs or appends", async () => {
  const changed = "src/change1.ts";
  const files = Array.from({ length: 40 }, (_, i) => `reverted-${i}`);
  const paths = () => ({ touched: [...files, changed], netChanged: [changed] });
  const padding = TASK_DELTA_PATHS_MAX + 1 - continuationBytes(paths());
  for (const [index, file] of files.entries())
    files[index] = file + "x".repeat(Math.floor(padding / files.length) + Number(index < padding % files.length));
  expect(continuationBytes(paths())).toBe(TASK_DELTA_PATHS_MAX + 1);
  const { host, store, scope, sentinel, beforeGate } = taskDeltaGateFixture([changed], files);
  const result = await host.execute();
  expect(result).toMatchObject({ status: "blocked", code: "execute-continuation-budget:task-delta" });
  expect(result.reason).toContain(`path lists use ${TASK_DELTA_PATHS_MAX + 1} UTF-8 bytes`);
  const before = beforeGate();
  expect(before?.head).toBeDefined();
  expect(store.readRecords(scope)).toEqual(before!);
  expect(existsSync(sentinel)).toBe(false);
  expect(host.launches.some(call => reviewChildren(call.key))).toBe(false);
  const count = host.launches.length;
  expect(await host.execute()).toMatchObject({ code: result.code, reason: result.reason });
  expect(host.launches).toHaveLength(count);
  expect(store.readRecords(scope)).toEqual(before!);
});

test("successive budget rejections after review progress do not falsely stall", async () => {
  const host = fixture(); host.setLimit(1);
  const denied = new Set<string>();
  host.setLaunchRespond((request, normal) => {
    if ([".gate", ".delta", ".task-reviewer", ".task-synthesis", ".seal"].some(suffix => request.key.endsWith(suffix)) &&
        !denied.has(request.key)) {
      denied.add(request.key); return budget(request.key);
    }
    return normal();
  });
  for (let i = 0; i < 5; i++) {
    const output = await host.execute();
    expect(output.status, output.reason).toBe("budget-exhausted");
  }
  const output = await host.execute();
  expect(output.status, output.reason).toBe("partial");
  expect(readBacklog(host.root, "spec").backlog!.tasks[0]!.status).toBe("done");
});

test("a sealed rejection replays as pause and repairs with the frozen model overrides", async () => {
  const host = fixture(); host.setLimit(1);
  host.setHostResponse((key, value) => key === "inspect-initial" && value.admission
    ? { ...value, admission: { ...value.admission, taskReviewer: "custom/reviewer:low", taskSynthesis: "custom/synthesis" } } : value);
  host.setRespond((request, normal) => {
    const result = normal();
    if (request.key === "invoke-human-1.l1.t1.a1.task-synthesis") reject(result);
    return result;
  });
  host.setFailSave(value => value.loop?.attempt?.number === 1 && value.loop.attempt.stage === "result");
  expect((await host.execute()).status).toBe("partial");
  host.setFailSave(); host.setHostResponse();
  const output = await host.execute();
  expect(output.status, output.reason).toBe("partial");
  expect(host.calls.filter(call => call.agent === "pitako.checkpoint-sealer").map(call => JSON.parse(call.task).kind))
    .toEqual(["pause", "unit"]);
  expect(host.launches.filter(call => reviewChildren(call.key)).map(call => call.model))
    .toEqual(["custom/reviewer:low", "custom/synthesis", "custom/reviewer:low", "custom/synthesis"]);
  expect(host.launches.filter(call => call.agent === "pitako.worker")).toHaveLength(2);
  expect(readBacklog(host.root, "spec").backlog!.tasks[0]!.status).toBe("done");
});

test("reviewer candidate mutation fails the saved gate candidate check", async () => {
  const host = fixture(undefined, { realCheckout: true }); host.setLimit(1);
  host.setRespond((request, normal) => {
    const result = normal();
    if (request.key.endsWith(".task-reviewer")) host.changeCheckout();
    return result;
  });
  const output = await host.execute();
  expect(output.status, output.reason).toBe("blocked");
  expect(output.reason).toContain("Sealer candidate differs from the saved gate receipt");
  expect(host.current().halt.stage).toBe("recovery");
  noUnit(host);
  expect(readBacklog(host.root, "spec").backlog!.tasks[0]!.status).toBe("pending");
  expect(host.launches.filter(call => call.key.endsWith(".gate"))).toHaveLength(1);
});

test("legacy checkpoint mismatch replays with the original reason and digest through both halt routes", async () => {
  const host = fixture(); host.setLimit(1);
  const journaled = "a".repeat(64), actual = "b".repeat(64);
  const paths = [{ path: "src/change1.ts", journaled, actual, partiallyApplied: false }];
  const reason = `Checkpoint journal integrity conflict: src/change1.ts: journaled sha256 ${journaled}, actual sha256 ${actual}, last step partially applied: false.\nReturn the files to their journaled bytes before starting a new invocation.`;
  let originalDigest = "";
  host.setRespond((request, normal) => {
    const result = normal();
    if (request.agent !== "pitako.checkpoint-sealer") return result;
    const { v, kind, candidate, capturedPaths } = JSON.parse(result.output!);
    const observed = { v, kind, candidate, ...(capturedPaths === undefined ? {} : { capturedPaths }), outcome: "mismatch", paths };
    originalDigest = canonicalDigest(observed);
    return { ...result, output: JSON.stringify(observed) };
  });
  const output = await host.execute();
  expect(output.status, output.reason).toBe("blocked");
  expect(output.reason).toBe(reason);
  const halt = output.loopReport.halt, cursor = copy(host.current());
  expect(halt).toMatchObject({ code: "checkpoint-integrity", reason, originalDigest });
  expect(cursor.halt).toEqual({ stage: "checkpoint-integrity", digest: canonicalDigest(halt) });
  expect(cursor.inFlight).toContainEqual({ key: halt.ref.key, runId: halt.ref.runId, role: "checkpoint-sealer" });
  const count = host.launches.length;
  const retained = await host.execute();
  expect(retained.reason).toBe(reason);
  expect(retained.loopReport.halt).toEqual(halt);

  // Replay an older task-review cursor that locates the sealer by the admitted
  // reviewer action and native settlement instead of its own in-flight ref.
  expect(cursor.action.role).toBe("reviewer");
  expect(cursor.action.key).toEndWith(".task-synthesis");
  await host.state.set("pitako-execute", { ...cursor, inFlight: cursor.inFlight.filter(
    (ref: { role: string }) => ref.role !== "checkpoint-sealer") });
  const before = host.statusCalls.length;
  const reviewed = await host.execute();
  expect(reviewed.reason).toBe(reason);
  expect(reviewed.loopReport.halt).toEqual(halt);
  expect(host.statusCalls.slice(before)).toContain(halt.ref.runId);
  expect(host.current().halt).toEqual(cursor.halt);
  expect(host.launches).toHaveLength(count);
  noUnit(host);
});

test("a settled sealer cannot admit a checkout changed before replay", async () => {
  const host = fixture(undefined, { realCheckout: true }); host.setLimit(1);
  host.setFailSave(value => value.inFlight.some((ref: { role: string }) => ref.role === "checkpoint-sealer"));
  expect((await host.execute()).reason).toContain("Essential persistence failed");
  host.setFailSave(); host.changeCheckout();
  const count = host.launches.length;
  const output = await host.execute();
  expect(output.status, output.reason).toBe("blocked");
  expect(output.reason).toContain("checkout differs from its settled seal");
  expect(host.launches.slice(count).map(call => call.key)).toEqual(["invoke-human-1.l1.t1.a1.task-synthesis.review-recovery.r1"]);
  noUnit(host);
  expect(readBacklog(host.root, "spec").backlog!.tasks[0]!.status).toBe("pending");
});

test.each(["pending gate result", "sealer activity"])("a settled review recovers from %s without replacement", async cut => {
  const pending = cut === "pending gate result";
  const view = { topicId: 1, authority: BOARD_VIEW_AUTHORITY, omitted: 0,
    posts: [{ id: 1, type: "FINDING", content: "Earlier observation", metadata: null }] };
  view.posts[0]!.content += "v".repeat(GROUPED_BOARD_VIEW_MAX - continuationBytes(view));
  const spec = "COMPLETE IMMUTABLE SPECS";
  const host = fixture(spec, { realCheckout: !pending,
    ...(pending ? { humanPosts: view.posts, boardAuthority: view.authority } : {}) });
  host.setLimit(1);
  const base = `invoke-human-1.l1.t1.a${pending ? 2 : 1}`;
  const lateRequest = { v: 1, invocation: "human-1", taskId: "change1", requestId: "late-cancel", origin: "main", kind: "cancel", at: "1" };
  let seal: Result | undefined;
  let applied: ReturnType<typeof readBacklog> | undefined;
  if (pending) {
    const plan = host.plan(), change = plan.changes[0];
    if (change?.kind !== "add") throw new Error("Expected the initial task");
    const { task } = change;
    const acceptance = [{ id: "full", command: "true", cwd: host.root }];
    const acceptanceHistory: Backlog["acceptanceHistory"] = Array.from({ length: ACCEPTANCE_HISTORY_ENTRIES_MAX },
      (_, i) => ({ invocation: "earlier", loop: i + 1, kind: i === 0 ? "init" : "replace",
        reason: "Acceptance ruling", digest: i === ACCEPTANCE_HISTORY_ENTRIES_MAX - 1 ? canonicalDigest(acceptance) : canonicalDigest(i) }));
    acceptanceHistory[0]!.reason += "h".repeat(ACCEPTANCE_HISTORY_MAX - continuationBytes(acceptanceHistory));
    const earlier = { ...task, id: "cancelled", status: "obsolete" as const,
      history: [{ invocation: "earlier", loop: 1, event: "cancel", reason: JSON.stringify({ kind: "cancel",
        taskId: "cancelled", requestId: "earlier-cancel", origin: "main", reason: "Cancelled earlier" }) }] };
    const { invocation, taskId, requestId, origin, kind } = lateRequest;
    const late = { ...task, status: "done" as const, history: [{ invocation, loop: 1,
      event: "late-cancel", reason: JSON.stringify({ taskId, requestId, origin, kind, reason: "cancellation arrived after settlement" }) }] };
    const backlog: Backlog = { version: 1, specId: "spec", authority: { specDigest: sha256(spec), amendmentDigests: [] },
      tasks: [task, earlier], acceptance, acceptanceHistory, lastApplied: null };
    earlier.goal += "c".repeat(CANCELLED_SCOPE_MAX - continuationBytes(cancelledScope({ ...backlog, tasks: [late, earlier] })));
    const completed = Array.from({ length: 13 }, (_, i) => ({ ...task, id: `completed-${i}`, status: "done" as const,
      title: `Completed ${i}`.padEnd(80, "t"), history: [{ invocation: "earlier", loop: 1, event: "done", reason: "d".repeat(170) }] }));
    const file = backlogPath(host.root, "spec");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ ...backlog, tasks: [task, earlier, ...completed] }));
    host.setRespond((request, normal) => {
      const result = normal();
      if (request.key === "invoke-human-1.l1.t1.a1")
        Object.assign(result.structuredOutput, { status: "continue", remaining: ["Finish the assigned API"] });
      if (request.agent === "pitako.request-observer" && JSON.parse(request.task!).observation)
        result.output = JSON.stringify({ ...JSON.parse(result.output!), requests: [lateRequest] });
      return result;
    });
    host.setLaunchRespond(async (request, normal) => {
      const result = await normal();
      if (!result.ok || !request.key.includes(".review-recovery.")) return result;
      const output = transportOutput("gate", JSON.parse(result.output!));
      expect(Buffer.byteLength(output)).toBeLessThanOrEqual(61_440);
      return { ...result, output };
    });
    host.setFailSave(value => value.loop?.phase === "implementation" && value.loop.cursor === 1);
  } else host.setRespond((request, normal) => {
    const result = normal();
    if (request.key !== `${base}.seal`) return result;
    // The seal can already be on disk while native status still reports activity.
    seal = result;
    return { ok: false, key: result.key, runId: result.runId, agent: result.agent, state: "running" };
  });

  const first = await host.execute();
  if (pending) {
    expect(first.reason).toContain("Essential persistence failed");
    expect(host.current()).toMatchObject({
      action: { kind: "pending", op: "gate", opKey: `${base}.gate` },
      loop: { attempt: { number: 2, stage: "result" } }, halt: null,
    });
    const { store, scope } = executeStore(host.root, "human-1");
    expect(store.read(scope, host.current().head).P.prompt.selectedTask).toBeNull();
    applied = readBacklog(host.root, "spec");
    expect(continuationBytes(cancelledScope(applied.backlog!))).toBe(CANCELLED_SCOPE_MAX);
    const drain = host.launches.find(call => call.key.includes(".cancellationDrain"))!;
    const body = JSON.parse(readFileSync(JSON.parse(host.native.get(drain.key)!.output!).path, "utf8"));
    const applies = body.result.steps.filter((step: { operation: string }) => step.operation === "apply");
    expect(applies.map((step: { key: string }) => step.key)).toEqual([
      "invoke-human-1.l1.settlement", expect.stringMatching(/^invoke-human-1\.l1\.cancel-\d+$/),
    ]);
    for (const { result } of applies) {
      expect(continuationBytes(result.acceptanceHistory)).toBe(ACCEPTANCE_HISTORY_MAX);
      expect(continuationBytes(result.completedTasks)).toBeGreaterThan(COMPLETED_TASKS_MAX - 512);
    }
    host.setFailSave();
  } else {
    expect(first.reason).toContain("Positive native barrier: running");
    expect(host.current()).toMatchObject({
      action: { kind: "launched", role: "reviewer", key: `${base}.task-synthesis` },
      halt: { stage: "sealer-activity" },
    });
    host.setStatus(ref => ref === seal?.runId ? { ...seal, ok: true, state: "complete" }
      : host.native.get(ref) ?? { ok: false, state: "unknown" });
  }

  const before = host.launches.length, gates = host.gateExecutions();
  const resumed = await host.execute();
  expect(resumed.status, resumed.reason).toBe("partial");
  expect(readBacklog(host.root, "spec").backlog!.tasks[0]!.status).toBe("done");
  if (applied) {
    expect(readBacklog(host.root, "spec").digest).toBe(applied.digest);
    expect(resumed.cancelledScope).toEqual(cancelledScope(applied.backlog!));
  }
  expect(host.records()).toContainEqual(expect.objectContaining({ kind: "unit" }));
  expect(host.gateExecutions()).toBe(gates);
  expect(host.launches.slice(before).filter(call => call.key.startsWith(`${base}.`)).map(call => call.key))
    .toEqual([`${base}.task-synthesis.review-recovery.r1`]);
});

test.each(["disk-digest", "native-digest", "missing"])("replayed review original fails closed: %s", async defect => {
  const host = fixture(); host.setLimit(1);
  host.setFailSave(settledSynthesis);
  expect((await host.execute()).reason).toContain("Essential persistence failed");
  const slot = host.current().review.slots.find((slot: { key: string }) => slot.key.endsWith(".task-reviewer"));
  const original = host.native.get(slot.runId)!;
  const path = original.results?.[0]?.savedOutputPath;
  if (!path) throw new Error("Reviewer original path unavailable");
  host.setFailSave();
  host.setStatus(ref => {
    const result = copy(host.native.get(ref) ?? { ok: false, state: "unknown" });
    if (pitakoAgentFamily(result.agent) === "reviewer") { delete result.structuredOutput; result.state = "complete"; }
    return result;
  });
  if (defect === "missing") rmSync(path);
  else if (defect === "disk-digest") {
    const body = JSON.parse(readFileSync(path, "utf8"));
    body.correctness.verdict = "Altered report";
    writeFileSync(path, JSON.stringify(body));
  } else host.setStatus(ref => {
    const result = copy(host.native.get(ref) ?? { ok: false, state: "unknown" });
    if (result.runId === original.runId) (result.structuredOutput as { correctness: { verdict: string } }).correctness.verdict = "Altered native body";
    return result;
  });
  const before = host.launches.filter(call => reviewChildren(call.key)).length;
  const output = await host.execute();
  expect(output.status, output.reason).toBe("blocked");
  expect(output.reason).toMatch(defect === "missing" ? /missing|ENOENT/i : /integrity|digest mismatch/i);
  expect(host.launches.filter(call => reviewChildren(call.key))).toHaveLength(before);
  noUnit(host);
  expect(readBacklog(host.root, "spec").backlog!.tasks[0]!.status).toBe("pending");
});
