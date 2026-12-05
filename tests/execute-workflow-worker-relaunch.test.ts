import { expect, test } from "bun:test";
import { readBacklog } from "../skills/execute/loop.ts";
import { executeControllerFixture, executeField, executeRecord } from "./fixtures/execute-workflow.ts";
import { readExecuteTimeoutProjection } from "../extensions/execute-progress.ts";
import { canonicalDigest } from "../extensions/canonical.mjs";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveStoredGroupedInput } from "../skills/execute/loop-io.mjs";
import { executeProjection, executeStore } from "../skills/execute/ledger.mjs";
import { PitakoStore } from "../extensions/pitako-store.ts";
import { pitakoAgentFamily } from "../skills/agent-names.mjs";

const { fixture } = executeControllerFixture();

test.each(["none", "worker", "legacy-halt", "before-report-intent", "report-intent", "before-report-o1", "report-o1",
  "before-c1", "c1", "before-report-o2", "report-o2", "gate"])(
  "worker report correction admits the same attempt after %s without a second resume", async cut => {
    const host = fixture(undefined, {realCheckout: true});
    host.setLimit(1);
    const key = "invoke-human-1.l1.t1.a1";
    let failed = false;
    host.setRespond((request, normal) => {
      const result = normal();
      if (request.key === key) Object.assign(result, {key, output: '{"invalid":'});
      return result;
    });
    host.setLaunchRespond(async (request, normal) => {
      const result = await normal();
      if (request.key === (["worker", "legacy-halt"].includes(cut) ? key : `${key}.${cut}`)) failed = true;
      return result;
    });
    if (cut !== "none") {
      if (cut.startsWith("before-")) host.setSaveObserver(cursor => {
        if ((cursor.action.opKey ?? cursor.action.key) === `${key}.${cut.slice("before-".length)}`)
          throw new Error("Cut after saving dispatch intention");
      });
      else host.setFailSave(() => failed);
      expect((await host.execute()).reason).toContain("Essential persistence failed");
      host.setFailSave();
      host.setSaveObserver(undefined);
      if (cut === "legacy-halt") {
        const cursor = host.current(), original = host.native.get(key)!;
        await host.state.set("pitako-execute", {...cursor, action: {...cursor.action, runId: original.runId},
          halt: {stage: "recovery", digest: canonicalDigest({status: "blocked", code: "recovery",
            reason: "Invalid complete worker binding JSON."})}});
        host.setStatus(() => original);
      }
      if (cut === "worker") host.setStatus(ref => {
        if (ref === key) return {ok: false, output: "Async run not found. Provide id or dir.", results: []};
        const result = host.native.get(ref);
        return result ? {ok: true, runId: result.runId, state: "complete", results: []} :
          {ok: true, output: "", results: []};
      });
    }
    const outcome = cut === "none" ? await host.executeNative() : await host.execute();
    if (cut === "legacy-halt") {
      expect(outcome.reason).toContain("Invalid complete worker binding JSON");
      expect(host.launches.filter(call => call.key.startsWith(`${key}.report-`) || call.key === `${key}.c1`)).toHaveLength(0);
      expect(host.gateExecutions()).toBe(0);
      return;
    }
    expect(outcome.status, outcome.reason).toBe("partial");
    const resumes = host.launches.filter(call => call.key === `${key}.c1`);
    expect(resumes).toHaveLength(1);
    expect(resumes[0]).toMatchObject({resume: host.native.get(key)?.runId, phase: "worker-report"});
    expect(resumes[0]!.task).toContain(`["worker-binding-json","${key}"]`);
    expect(host.gateExecutions(), outcome.reason).toBe(1);
    expect(host.records().find((row: {kind: string}) => row.kind === "unit")?.body.result, outcome.reason).toMatchObject({
      attempt: 1, status: "complete", workDone: "Corrected worker report",
      ref: {key: `${key}.c1`, runId: host.native.get(`${key}.c1`)?.runId},
    });
    const {store, scope} = executeStore(host.root, "human-1");
    const markers = store.readRecords(scope).records.filter(row => row.opKey.startsWith(`worker-correction:${key}`));
    for (const stage of ["intent", "o1", "o2"])
      expect(host.launches.filter(call => call.key === `${key}.report-${stage}`)).toHaveLength(1);
    expect(markers.map(row => row.opKey)).toEqual([
      `worker-correction:${key}`, `worker-correction:${key}:o1`, `worker-correction:${key}:o2`,
    ]);
    expect(executeField(markers[1]!.body, "candidate")).toEqual(executeField(markers[2]!.body, "candidate"));
  });

test("worker report correction fails closed when the committed intention loses its native publisher", async () => {
  const host = fixture(undefined, {realCheckout: true});
  host.setLimit(1);
  const key = "invoke-human-1.l1.t1.a1", publisher = `${key}.report-intent`;
  let published = false;
  host.setRespond((request, normal) => {
    const result = normal();
    if (request.key === key) Object.assign(result, {key, output: "{"});
    return result;
  });
  host.setLaunchRespond(async (request, normal) => {
    const result = await normal();
    if (request.key === publisher) published = true;
    return result;
  });
  host.setFailSave(() => published);
  expect((await host.execute()).reason).toContain("Essential persistence failed");
  host.setFailSave();
  const file = path.join(host.root, ".pi/subagents/native-missions/native-mission.json");
  const mission = JSON.parse(readFileSync(file, "utf8"));
  mission.workflowChildren = mission.workflowChildren.filter((record: {key: string}) => record.key !== publisher);
  writeFileSync(file, JSON.stringify(mission));
  const {store, scope} = executeStore(host.root, "human-1");
  const before = store.readRecords(scope).head;
  const outcome = await host.execute();
  expect(outcome.reason).toContain("missing or ambiguous intent publisher");
  expect(host.launches.filter(call => call.key === `${key}.c1`)).toHaveLength(0);
  expect(host.gateExecutions()).toBe(0);
  expect(store.readRecords(scope).head).toEqual(before);
});

test.each(["intent", "o1", "o2"])("worker report correction leaves an unconfirmed %s publisher alone on replay", async stage => {
  const host = fixture(undefined, {realCheckout: true});
  host.setLimit(1);
  const key = "invoke-human-1.l1.t1.a1", publisher = `${key}.report-${stage}`;
  host.setRespond((request, normal) => {
    const result = normal();
    if (request.key === key) Object.assign(result, {key, output: "{"});
    return result;
  });
  host.setLaunchRespond(async (request, normal) => {
    if (request.key === publisher) throw new Error("Lost report observation after native launch registration");
    return normal();
  });
  expect((await host.execute()).reason).toContain("Lost report observation");
  host.setLaunchRespond(undefined);
  const {store, scope} = executeStore(host.root, "human-1");
  const before = store.readRecords(scope).head;
  const outcome = await host.execute();
  expect(outcome.reason).toContain(`unconfirmed ${stage} publisher`);
  expect(store.readRecords(scope).head).toEqual(before);
  expect(host.launches.filter(call => call.key === publisher)).toHaveLength(1);
  expect(host.launches.filter(call => call.key === `${key}.c1`)).toHaveLength(stage === "o2" ? 1 : 0);
  expect(host.gateExecutions()).toBe(0);
});

test("worker report correction cannot observe a successful O2 against a stopped native step", async () => {
  const host = fixture(undefined, {realCheckout: true});
  host.setLimit(1);
  const key = "invoke-human-1.l1.t1.a1", correction = `${key}.c1`;
  let corrected = false;
  host.setRespond((request, normal) => {
    const result = normal();
    if (request.key === key) Object.assign(result, {key, output: "{"});
    return result;
  });
  host.setLaunchRespond(async (request, normal) => {
    const result = await normal();
    if (request.key === correction) corrected = true;
    return result;
  });
  host.setFailSave(() => corrected);
  expect((await host.execute()).reason).toContain("Essential persistence failed");
  host.setFailSave();
  const statusPath = path.join(host.root, ".pi/native-originals", host.native.get(correction)!.runId!, "status.json");
  const status = JSON.parse(readFileSync(statusPath, "utf8"));
  status.steps[0].stopped = true;
  writeFileSync(statusPath, JSON.stringify(status));
  const {store, scope} = executeStore(host.root, "human-1");
  const before = store.readRecords(scope).head;
  const outcome = await host.execute();
  expect(outcome.reason).toContain("correction is not the exact settled successor");
  expect(store.readRecords(scope).head).toEqual(before);
  expect(host.launches.filter(call => call.key === correction)).toHaveLength(1);
  expect(host.gateExecutions()).toBe(0);
});

const missingStructuredOutput = "Missing structured_output call; this step has outputSchema and must finish by calling structured_output.";

test.each(["missing", "unparseable", "structured-output", "structured-output-cut", "fresh-a2", "fresh-a2-cut", "fresh-a2-absent-cut",
  "revived", "revived-cut", "revived-launch-cut", "revived-conflict", "revived-conflict-valid", "revived-conflict-binding",
  "revived-conflict-absent", "revived-conflict-valid-absent"] as const)(
  "worker report correction classifies the %s terminal receipt", async invalid => {
    const host = fixture(undefined, {realCheckout: true});
    host.setLimit(1);
    const revived = invalid.startsWith("revived");
    const conflict = invalid.startsWith("revived-conflict");
    const later = revived || invalid.startsWith("fresh-a2");
    const initial = "invoke-human-1.l1.t1.a1", key = later ? initial.replace(/a1$/, "a2") : initial;
    const violation = invalid === "missing" ? "worker-output-required" :
      invalid === "unparseable" ? "worker-report-json" : "structured-output";
    host.setRespond((request, normal) => {
      const result = normal();
      if (later && request.key === initial) Object.assign(result.structuredOutput, {
        status: "continue", remaining: ["Finish work"],
        continuation: {mode: revived ? "resume" : "fresh", reason: "Finish on the next attempt"},
      });
      if (revived && request.key === `${initial}.gate`) {
        const receipt = JSON.parse(result.output!);
        result.output = JSON.stringify({...receipt, contextPeak: 100});
      }
      if (request.key !== key) return result;
      result.key = key;
      if (revived) {
        expect(request.resume).toBe(host.native.get(initial)?.runId);
        if (invalid.endsWith("-absent")) delete result.continuation;
        else result.continuation = {runIds: [conflict ? "wrong-predecessor" : request.resume!, result.runId!]};
      }
      if (invalid.startsWith("revived-conflict-valid")) return result;
      if (invalid.startsWith("revived-conflict-binding")) {
        result.output = "{";
        return result;
      }
      if (invalid === "unparseable") result.structuredOutput = "{bad";
      else {
        for (const field of ["structuredOutput", "outputReference", "outputPathMapping"]) delete result[field];
        if (violation === "structured-output") {
          Object.assign(result, {ok: false, state: "failed", error: missingStructuredOutput});
          Object.assign(result.results![0]!, {exitCode: 1, structuredOutputFailed: true, error: missingStructuredOutput});
          if (!later) result.output = "{";
          if (later && !revived) {
            expect(request.resume).toBeUndefined();
            if (invalid.includes("-absent")) delete result.continuation;
            else result.continuation = {runIds: [result.runId!]};
          }
        }
      }
      return result;
    });
    if (invalid === "revived-launch-cut") {
      let committed = false;
      host.setLaunchRespond(async (request, normal) => {
        const result = await normal();
        if (request.key === `${key}.resumeIO` && result.ok) committed = true;
        return result;
      });
      host.setFailSave(() => committed);
      const interrupted = await host.execute();
      expect(interrupted.reason, host.launches.map(call => call.key).join("\n")).toContain("Essential persistence failed");
      expect(host.launches.some(call => call.key === key)).toBe(false);
      const {store, scope} = executeStore(host.root, "human-1");
      expect(store.readRecords(scope).records.some(row => row.opKey === `worker-resume:${key}`)).toBe(true);
      host.setFailSave();
    } else if (invalid.endsWith("-cut")) {
      let settled = false;
      host.setLaunchRespond(async (request, normal) => {
        const result = await normal();
        if (request.key === key) settled = true;
        return result;
      });
      host.setFailSave(() => settled);
      expect((await host.execute()).reason).toContain("Essential persistence failed");
      host.setFailSave();
    }
    const outcome = await host.execute();
    if (conflict) {
      expect(outcome.status, outcome.reason).toBe("blocked");
      expect(outcome.reason).toContain("Worker continuation identity conflicts with frozen attempt");
      expect(host.current().action).toMatchObject({key, kind: "launched", runId: null});
      const replay = await host.execute();
      expect(replay.status, replay.reason).toBe("blocked");
      expect(replay.reason).toContain("Worker continuation identity conflicts with frozen attempt");
      expect(host.launches.filter(call => call.key === `${key}.recover.r1`)).toHaveLength(1);
      expect(host.launches.filter(call => call.key === key)).toHaveLength(1);
      expect(host.launches.filter(call => call.key === `${key}.c1` || call.key.startsWith(`${key}.report-`))).toHaveLength(0);
      expect(host.gateExecutions()).toBe(1); // Only the predecessor ran gates.
      expect(host.launches.some(call => [`${key}.close`, `${key}.seal`, initial.replace(/a1$/, "a3")].includes(call.key))).toBe(false);
      const {store, scope} = executeStore(host.root, "human-1");
      expect(store.readRecords(scope).records.some(row => row.opKey.startsWith(`worker-correction:${key}`) ||
        row.opKey === `worker-original:${key}.recover`)).toBe(false);
      return;
    }
    expect(outcome.status, outcome.reason).toBe("partial");
    expect(host.launches.filter(call => call.key === key)).toHaveLength(1);
    const resumes = host.launches.filter(call => call.key === `${key}.c1`);
    expect(resumes).toHaveLength(1);
    expect(resumes[0]).toMatchObject({resume: host.native.get(key)?.runId, phase: "worker-report"});
    expect(resumes[0]!.task).toContain(`["${violation}","${key}"]`);
    expect(host.records().filter((row: {kind: string}) => row.kind === "unit").at(-1)?.body.result, outcome.reason)
      .toMatchObject({attempt: later ? 2 : 1, status: "complete", ref: {key: `${key}.c1`}});
    if (violation === "structured-output") {
      const {store, scope} = executeStore(host.root, "human-1");
      const witness = store.readRecords(scope).records.find(row => row.opKey === `worker-correction:${key}`)!;
      expect(executeField(witness.body, "rejected")).toMatchObject({
        key, runId: host.native.get(key)?.runId, agent: "pitako.worker", rule: violation,
        excerpt: missingStructuredOutput, sha256: new Bun.CryptoHasher("sha256").update(missingStructuredOutput).digest("hex"),
      });
    }
  });

test.each(["invalid", "structured-output", "changed-cleared", "changed-unattributed"] as const)("worker report correction rejects %s without gating the rejected report or a tainted baseline", async kind => {
  const host = fixture(undefined, {realCheckout: true});
  host.setLimit(kind === "changed-cleared" ? 2 : 1);
  const key = "invoke-human-1.l1.t1.a1";
  const drift = path.join(host.root, "candidate-drift");
  host.setRespond((request, normal) => {
    const result = normal();
    if (request.key === key) Object.assign(result, {key, output: "{"});
    if (request.key === `${key}.c1`) {
      if (kind === "invalid") delete result.structuredOutput.work;
      else if (kind === "structured-output") {
        for (const field of ["structuredOutput", "outputReference", "outputPathMapping"]) delete result[field];
        Object.assign(result, {ok: false, state: "failed", error: missingStructuredOutput, output: "{"});
        Object.assign(result.results![0]!, {exitCode: 1, structuredOutputFailed: true, error: missingStructuredOutput});
      } else writeFileSync(drift, "Unattributed checkout drift\n");
    }
    return result;
  });
  if (kind === "changed-cleared") {
    let observed = false;
    host.setLaunchRespond(async (request, normal) => {
      const result = await normal();
      if (request.key === `${key}.report-o2`) observed = true;
      return result;
    });
    host.setFailSave(() => observed);
    expect((await host.execute()).reason).toContain("Essential persistence failed");
    host.setFailSave();
    // External drift was removed by its owner, not restored by Pitako.
    unlinkSync(drift);
  }
  const outcome = await host.execute();
  expect(host.launches.filter(call => call.key === `${key}.c1`)).toHaveLength(1);
  expect(host.launches.some(call => call.key === `${key}.gate`)).toBe(false);
  const {store, scope} = executeStore(host.root, "human-1");
  const rows = store.readRecords(scope).records;
  const o2 = rows.find(row => row.opKey === `worker-correction:${key}:o2`);
  expect(o2).toBeDefined();
  const intents = rows.filter(row => row.kind === "intent");
  if (kind === "changed-cleared") {
    expect(outcome.status, outcome.reason).toBe("partial");
    const o1 = rows.find(row => row.opKey === `worker-correction:${key}:o1`)!;
    expect(executeField(o2!.body, "candidate")).not.toEqual(executeField(o1.body, "candidate"));
    expect(intents.map(row => executeField(row.body, "key"))).toEqual([key, key.replace(".l1.", ".l2.")]);
    expect(executeField(intents[1]!.body, "baseline")).toEqual(executeField(o1.body, "candidate"));
    expect(existsSync(drift)).toBe(false);
  } else {
    expect(host.gateExecutions()).toBe(0);
    expect(host.records().some((row: {kind: string}) => row.kind === "unit")).toBe(false);
    expect(intents.map(row => executeField(row.body, "key"))).toEqual([key]);
    if (kind === "structured-output") expect(outcome.status, outcome.reason).toBe("partial");
    if (kind === "changed-unattributed") {
      expect(outcome.loopReport?.halt?.code, outcome.reason).toBe("checkpoint-integrity");
      expect(readFileSync(drift, "utf8")).toBe("Unattributed checkout drift\n");
    }
  }
});

test.each(["none", "committed-close", "missing-o2-publisher"] as const)(
  "worker report correction preserves pause admission across %s", async cut => {
  const host = fixture(undefined, {realCheckout: true});
  host.setLimit(1);
  const key = "invoke-human-1.l1.t1.a1";
  host.setRespond((request, normal) => {
    const result = normal();
    if (request.key === key) Object.assign(result, {key, output: "{"});
    if (request.key === `${key}.c1`) Object.assign(result.structuredOutput, {
      status: "continue", remaining: ["Finish the assigned implementation."],
      knowledge: {findings: [], handoff: "Work remains in the assigned source."},
    });
    return result;
  });
  const {store, scope} = executeStore(host.root, "human-1");
  if (cut !== "none") {
    let closed = false;
    host.setLaunchRespond(async (request, normal) => {
      const result = await normal();
      if (request.key === `${key}.close`) closed = true;
      return result;
    });
    host.setFailSave(() => closed);
    expect((await host.execute()).reason).toContain("Essential persistence failed");
    host.setFailSave();
    if (cut === "missing-o2-publisher") {
      const file = path.join(host.root, ".pi/subagents/native-missions/native-mission.json");
      const mission = JSON.parse(readFileSync(file, "utf8"));
      mission.workflowChildren = mission.workflowChildren.filter((child: {key: string}) => child.key !== `${key}.report-o2`);
      writeFileSync(file, JSON.stringify(mission));
    }
  }
  const before = cut === "missing-o2-publisher" ? store.readRecords(scope).head : null;
  const outcome = await host.execute();
  expect(host.launches.filter(call => call.key === `${key}.c1`)).toHaveLength(1);
  if (cut === "missing-o2-publisher") {
    expect(outcome.reason).toContain("Worker correction publisher integrity mismatch");
    expect(store.readRecords(scope).head).toEqual(before);
    expect(host.launches.some(call => call.key === key.replace(/a1$/, "a2"))).toBe(false);
    return;
  }
  expect(outcome.status, outcome.reason).toBe("partial");
  const rows = store.readRecords(scope).records;
  const o2 = rows.find(row => row.opKey === `worker-correction:${key}:o2`)!;
  const next = rows.find(row => row.kind === "intent" && executeField(row.body, "attempt") === 2);
  expect(next, outcome.reason).toBeDefined();
  expect(executeField(next!.body, "baseline")).toEqual(executeField(o2.body, "candidate"));
  expect(host.records().filter((row: {kind: string}) => row.kind === "unit")
    .map((row: {body: {result: {attempt: number; status: string; ref: {key: string}}}}) =>
      [row.body.result.attempt, row.body.result.status, row.body.result.ref.key]))
    .toEqual([[1, "continue", `${key}.c1`], [2, "complete", key.replace(/a1$/, "a2")]]);
});

test.each(["conflict", "identity", "stop", "permission", "timeout", "running"] as const)(
  "worker report correction leaves %s a barrier", async cause => {
    const host = fixture();
    host.setLimit(1);
    const key = "invoke-human-1.l1.t1.a1";
    host.setRespond((request, normal) => {
      const result = normal();
      if (request.key !== key) return result;
      Object.assign(result, {key, output: cause === "conflict" ? '{"other":true}' : "{"});
      if (cause === "identity") result.results![0]!.agent = "pitako.reviewer";
      if (cause === "stop") result.stopped = true;
      if (cause === "permission") result.error = "Blocked by pi-subagents permission rule: controlled refusal";
      if (cause === "timeout") Object.assign(result.results![0]!, {timedOut: true, exitCode: 1});
      if (cause === "running") result.state = "running";
      return result;
    });
    const outcome = await host.execute();
    expect(outcome.status, outcome.reason).toBe(cause === "stop" ? "cancelled" : "blocked");
    if (cause === "identity") expect(outcome.reason).toContain("Worker producer/run identity");
    if (cause === "conflict") expect(outcome.reason).toContain("Changed/conflicting worker binding");
    expect(host.launches.filter(call => call.key.startsWith(`${key}.c1`) || call.key.includes(".report-"))).toHaveLength(0);
    expect(host.gateExecutions()).toBe(0);
  });

test.each([false, true, "divergent-routing"] as const)("large received results preserve normal admission; only a pre-admission crash needs recovery (%s)", async cut => {
  const host = fixture(); host.setLimit(1);
  let received = false, gated = false;
  host.setRespond((request, normal) => {
    const result = normal();
    if (request.agent === "pitako.worker") {
      // The original is admissible under W_MAX, while the received cache
      // would retain both the JSON output and the structured body.
      result.structuredOutput.work = "w".repeat(16_000);
      result.output = JSON.stringify(result.structuredOutput);
    }
    return result;
  });
  host.setLaunchRespond(async (request, normal) => {
    const result = await normal();
    if (request.agent === "pitako.worker") received = true;
    if (request.key.endsWith(".a1.gate")) gated = true;
    return result;
  });
  if (cut) {
    host.setFailSave(() => cut === "divergent-routing" ? gated : received);
    expect((await host.execute()).reason).toContain("Essential persistence failed");
    expect(host.current().action).toMatchObject(cut === "divergent-routing"
      ? { kind: "pending", op: "gate" } : { kind: "launched", role: "worker" });
    host.setFailSave();
    host.setStatus(ref => {
      const original = host.native.get(ref)!;
      if (cut === "divergent-routing" && original.agent === "pitako.worker") {
        const observed = structuredClone(original);
        delete observed.agent;
        observed.outputReference = original.outputReference + ".status";
        return observed;
      }
      return { ok: true, key: original.key, runId: original.runId, state: "complete", results: [] };
    });
  }
  const output = await host.execute();
  // HUMAN #3434(a): recover the terminal original, never re-launch its model.
  expect(host.launches.filter(call => call.agent === "pitako.worker")).toHaveLength(1);
  expect(host.launches.filter(call => call.key.endsWith(".recover.r1"))).toHaveLength(cut === true ? 1 : 0);
  expect(output.status, output.reason).toBe("partial");
  expect(host.current().halt).toBeNull();
  expect(readBacklog(host.root, "spec").backlog!.tasks[0]!.status, output.reason).toBe("done");
  const unit = host.records().find((record: any) => record.kind === "unit");
  expect(unit.body.result.status).toBe("complete");
  expect(unit.body.result.workDone).toBe("w".repeat(360));
  expect(host.current().loop.attempt).toBeNull();
  const saved = JSON.stringify(unit), count = host.launches.length, gates = host.gateExecutions();
  expect(gates).toBe(1);
  await host.execute();
  expect(JSON.stringify(host.records().find((record: any) => record.kind === "unit"))).toBe(saved);
  expect(host.launches).toHaveLength(count);
  expect(host.gateExecutions()).toBe(gates);
});

test.each(["before", "after"])("gate timeout generations recover %s commit without relaunching the worker", async seam => {
  const host = fixture(); host.setLimit(1);
  host.setStatus(ref => ({ ...structuredClone(host.native.get(ref)!), state: "complete" }));
  host.setLaunchRespond(async (request, normal) => {
    if (pitakoAgentFamily(request.agent) !== "loop-io" || !/\.a1(?:\.g2)?\.gate$/.test(request.key)) return normal();
    const result = seam === "after" ? await normal() : host.result(request, {});
    const failure = { ...result, ok: false, key: request.key, agent: request.agent,
      results: result.results!.map(entry => ({ ...entry, timedOut: true, exitCode: 1 })) };
    delete failure.structuredOutput;
    return failure;
  });
  let output = await host.execute();
  for (let generation = 1; generation <= 2; generation++) {
    const halt = output.loopReport?.halt;
    expect(halt?.code, output.reason).toBe("timeout");
    const count = host.launches.length;
    expect((await host.execute()).status).toBe("partial");
    expect(host.launches).toHaveLength(count);
    output = await host.execute({ timeouts: { gateFloorMs: halt.launchedMs + 1 } });
  }
  expect(output.status, output.reason).toBe("partial");
  expect(host.current().halt, output.reason).toBeNull();
  expect(readBacklog(host.root, "spec").backlog!.tasks[0]!.status).toBe("done");
  expect(host.launches.filter(call => call.agent === "pitako.worker")).toHaveLength(1);
  expect(host.launches.filter(call => /\.recover/.test(call.key))).toHaveLength(0);
  expect(host.launches.filter(call => pitakoAgentFamily(call.agent) === "loop-io" &&
    JSON.parse(call.task).operation === "gate").map(call => call.key))
    .toEqual(["invoke-human-1.l1.t1.a1.gate", "invoke-human-1.l1.t1.a1.g2.gate", "invoke-human-1.l1.t1.a1.g3.gate"]);
  expect(host.gateExecutions()).toBe(seam === "after" ? 3 : 1);
  expect(host.records().filter((record: any) => record.kind === "unit")).toHaveLength(1);
});

test("renewal deadlines retain per-gate inputs rather than the old aggregate", async () => {
  const deadlines: number[] = [], aggregates: number[] = [];
  for (const timeouts of [[1800000], [900000, 900000]]) {
    function setup() {
      const host = fixture(); host.setLimit(1);
      host.setStatus(ref => ({ ...structuredClone(host.native.get(ref)!), state: "complete" }));
      host.setRespond((request, normal) => {
        const result = normal();
        if (request.agent === "pitako.execution-director") {
          const task = result.structuredOutput.changes.find((change: any) => change.kind === "add").task;
          task.gates = timeouts.map((timeoutMs, index) => ({ ...task.gates[0], id: `gate${index}`, timeoutMs }));
        }
        return result;
      });
      return host;
    }
    const host = setup();
    host.setLaunchRespond(async (request, normal) => {
      const result = await normal();
      return request.key.endsWith(".a1.gate") ? { ...result, ok: false,
        results: result.results!.map(entry => ({ ...entry, timedOut: true, exitCode: 1 })) } : result;
    });
    const output = await host.execute(), halt = output.loopReport.halt;
    aggregates.push(halt.launchedMs);
    expect(host.current().action.gateTimeouts).toEqual(timeouts);
    await host.execute({ timeouts: { gateFloorMs: halt.launchedMs + 1 } });
    const renewal = host.launches.find(call => call.key.endsWith(".g2.gate"))!;
    deadlines.push(renewal.timeoutMs!);
    const ordinary = setup();
    await ordinary.execute({ timeouts: { gateFloorMs: halt.launchedMs + 1 } });
    const normal = ordinary.launches.find(call => call.key.endsWith(".a1.gate"))!;
    expect(renewal.timeoutMs).toBe(normal.timeoutMs);
  }
  expect(aggregates[0]).toBe(aggregates[1]);
  expect(deadlines[0]).not.toBe(deadlines[1]);
});

test("ordinary tasks continue after repairs and timeout generations", async () => {
  const taskCount = 3, repairLoops = [1, taskCount];
  const host = fixture(undefined, { taskCount, retainSnapshots: false, keepWalOpen: true });
  const knowledge = (number: number) => ({
    findings: [`worker-finding-loop-${number}-sentinel`],
    handoff: `worker-handoff-loop-${number}-sentinel`,
  });
  let thirdTaskClose: string | undefined;
  host.setLimit(12);
  host.storage.set("unrelated", { text: "Independent mission state" });
  host.setStatus(ref => ({ ...structuredClone(host.native.get(ref)!), state: "complete" }));
  host.setRespond((request, normal) => {
    const result = normal();
    const repairLoop = repairLoops.some(loop => request.key.includes(`.l${loop}.`));
    if (request.agent === "pitako.worker" && request.key.endsWith(".a1"))
      result.structuredOutput.knowledge = knowledge(Number(request.key.match(/\.l(\d+)\./)![1]));
    if (repairLoop && request.agent === "pitako.worker" && request.key.endsWith(".a1"))
      Object.assign(result.structuredOutput, { status: "continue", remaining: ["Finish scoped implementation"] });
    if (request.key === "invoke-human-1.l3.t1.a1.gate") {
      const input = JSON.parse(request.task), receipt = JSON.parse(result.output!);
      const { findings, handoff } = knowledge(3);
      receipt.view.posts.push(...[["FINDING", findings[0], ":0"], ["HANDOFF", handoff, ""]]
        .map(([type, content, suffix], index) => ({ id: 100 + index, type, content,
          metadata: { taskId: input.task.id, idempotencyKey: `execute:human-1:l3:a1:${type}${suffix}` } })));
      result.output = JSON.stringify(receipt);
    }
    if (/\.a2(?:\.g[23])?\.task-(reviewer|synthesis)$/.test(request.key))
      Object.assign(result.structuredOutput, { correctness: { verdict: "Required repair", score: 8, findings: [{
        summary: "Repair the scoped branch", evidence: "src/change1.ts:1", introducedByDelta: true, affectsTask: true,
      }] }, remaining: ["Repair the scoped branch"], diagnosis: "Repair the scoped branch", revival: "Continue repairing" });
    if (/\.a2(?:\.g2)?\.(gate|task-reviewer|task-synthesis)$/.test(request.key) &&
        repairLoop) {
      const failure = { ...result, ok: false, state: "complete",
        results: result.results!.map(entry => ({ ...entry, timedOut: true, exitCode: 1 })) };
      delete failure.structuredOutput;
      return failure;
    }
    return result;
  });
  host.setLaunchRespond(async (request, normal) => {
    const result = await normal();
    if (request.key === "invoke-human-1.l3.t1.a1.close" && result.ok) thirdTaskClose = result.output;
    return result;
  });
  let output = await host.execute(), generations = 0;
  expect(output.loopReport.halt?.code, output.reason).toBe("timeout");
  const expectedGenerations = 12;
  while (output.loopReport?.halt?.code === "timeout" && generations < expectedGenerations) {
    const halt = output.loopReport.halt;
    generations++;
    output = await host.execute({ timeouts: {
      [halt.class === "gate-transport" ? "gateFloorMs" : "reviewerMs"]: halt.launchedMs + 1,
    } });
  }
  expect(output.status, output.reason).toBe("complete");
  expect(generations).toBe(expectedGenerations);
  expect(readBacklog(host.root, "spec").backlog!.tasks.map(task => task.status)).toEqual(["done", "done", "done"]);
  const attempts = taskCount + 4;
  expect(host.launches.filter(request => request.agent === "pitako.worker")).toHaveLength(attempts);
  expect(host.current().action.kind).toBe("terminal");
  expect(host.current().inFlight).toEqual([]);
  expect(host.storage.size).toBe(2);
  const retained: ReturnType<typeof import("../skills/execute/ledger.mjs").verifyLedger> = host.records();
  const units = retained.filter(record => record.kind === "unit");
  expect(units).toHaveLength(attempts);
  expect(thirdTaskClose).toBeDefined();
  for (let number = 1; number <= taskCount; number++) {
    const key = `invoke-human-1.l${number}.t1.a1`;
    const facts = knowledge(number);
    const firstUnit = units.find(unit => unit.loop === number && unit.body.attempt === 1)!;
    expect(firstUnit.body.frame).toMatchObject({ workerKnowledge: { [key]: facts } });
    for (const fact of [...facts.findings, facts.handoff])
      expect(thirdTaskClose!.split(fact)).toHaveLength(number === taskCount ? 2 : 1);
  }
  const repairTask = host.launches.find(call => call.key === "invoke-human-1.l3.t1.a2")!.task;
  const repair = JSON.parse(repairTask.split("TASK CONTINUATION (data):\n")[1]!.split("\n")[0]!);
  expect(repair.handoff).toBe(knowledge(3).handoff);
  expect(repair.board.posts).toContainEqual(expect.objectContaining({ id: 101, content: knowledge(3).handoff }));
  // Exercise the CLI's fold with verified unit rows outside the live slot.
  const { store, scope } = executeStore(host.root, host.current().invocation);
  const { records } = store.readRecords(scope, JSON.parse(thirdTaskClose!).head);
  const close = records.at(-1)!;
  const continuation = executeRecord(executeField(close.body, "continuation"));
  const refs = units.filter(unit => unit.loop < taskCount).map(unit => {
    const row = records.find(row => row.kind === "ledger" &&
      (executeField(row.body, "entries") as unknown[]).some(entry => canonicalDigest(entry) === canonicalDigest(unit)))!;
    return { seq: row.seq, digest: row.digest };
  });
  const fold = (extra: typeof refs) => executeProjection([...records.slice(0, -1), { ...close, body: {
    ...executeRecord(close.body), continuation: { ...continuation,
      ledgerRefs: [...continuation.ledgerRefs as unknown[], ...extra] },
  } }]).prompt.execution?.foldedContinuation;
  expect(fold([])).toBeDefined();
  expect(fold(refs)).toEqual(fold([]));
  expect(() => fold([{ ...refs[0]!, digest: "f".repeat(64) }])).toThrow("Close continuation reference integrity mismatch");
  expect(host.launches.filter(call => /\.recover/.test(call.key))).toHaveLength(0);
  for (const number of repairLoops) for (const stage of ["task-reviewer", "task-synthesis"]) {
    const base = `invoke-human-1.l${number}.t1.a2`;
    const calls = host.launches.filter(call =>
      [1, 2, 3].some(generation => call.key === `${base}${generation === 1 ? "" : `.g${generation}`}.${stage}`));
    expect(calls).toHaveLength(3);
    for (const call of calls.slice(1))
      expect(call).toEqual({ ...calls[0], key: call.key, output: `${call.key}.json`, timeoutMs: call.timeoutMs });
  }
});

test("timeout inspection is read-only and identical to loop-io at the cursor head, not the tip", async () => {
  const host = fixture(); host.setLimit(1);
  let delta: any;
  host.setLaunchRespond(async (request, normal) => {
    const result = await normal();
    if (request.key.endsWith(".delta")) delta = JSON.parse(result.output!);
    if (request.key.endsWith(".task-reviewer")) {
      const failure = { ...result, ok: false,
        results: result.results!.map(entry => ({ ...entry, timedOut: true, exitCode: 1 })) };
      delete failure.structuredOutput;
      return failure;
    }
    return result;
  });
  expect((await host.execute()).loopReport.halt.code).toBe("timeout");
  const cursor = host.current(), file = `${host.root}/.pi/pitako/pitako.db`;
  const store = new PitakoStore(host.root), scope = `exec:${cursor.invocation}.e${cursor.epoch}`;
  const suffix = store.commit(scope, cursor.head, "unpublished-review", canonicalDigest({ originals: [] }),
    () => ({ kind: "review-originals", body: { originals: [] } }));
  expect(suffix.outcome).toBe("appended");
  if (suffix.outcome !== "appended") throw new Error("Expected unpublished suffix");
  const bytes = readFileSync(file);
  const packet = readExecuteTimeoutProjection(host.root, cursor)!;
  expect(JSON.stringify(packet.P)).toBe(JSON.stringify(delta.P));
  expect(packet.head).toEqual(cursor.head);
  expect(packet.head).not.toEqual(suffix.head);
  const replay = resolveStoredGroupedInput("gate", { root: host.root, invocation: cursor.invocation,
    key: packet.P.control.operation!.key, storeId: cursor.storeId, scope: `exec:${cursor.invocation}.e${cursor.epoch}`,
    expectedHead: cursor.head, refs: { input: cursor.action.input } }).replay as { P: unknown; head: unknown; [key: string]: unknown };
  const { P, head, ...gate } = replay;
  expect(packet.gate).toEqual(gate);
  expect(readFileSync(file)).toEqual(bytes);
  expect(() => readExecuteTimeoutProjection(host.root, { ...cursor,
    head: { ...cursor.head, hash: "f".repeat(64) } })).toThrow();
  expect(readExecuteTimeoutProjection(host.root, { ...cursor, halt: null })).toBeUndefined();
  const count = host.launches.length;
  const timeoutRecovery = { packet, digest: canonicalDigest(packet) };
  for (const digest of [undefined, "f".repeat(64)]) {
    host.setHostResponse((_key, value) => ({ ...value, timeoutDigest: digest }));
    const output = await host.execute({ timeoutRecovery, timeouts: { reviewerMs: cursor.timeouts.reviewerMs + 1 } });
    expect(output.reason).toContain("digest integrity mismatch");
    expect(host.launches).toHaveLength(count);
    expect(host.current()).toEqual(cursor);
  }
  host.setHostResponse();
  const ordinary = fixture(); ordinary.setLimit(1);
  expect((await ordinary.execute({ timeoutRecovery })).reason).toContain("digest integrity mismatch");
  expect(ordinary.launches).toHaveLength(0);
  const output = await host.execute({ timeoutRecovery,
    timeouts: { reviewerMs: cursor.timeouts.reviewerMs + 1 } });
  expect(output.reason).not.toContain("digest integrity mismatch");
  expect(host.launches.filter(call => /\.recover/.test(call.key))).toHaveLength(0);
  expect(host.launches.slice(count).map(call => call.key)).toEqual(["invoke-human-1.l1.t1.a1.g2.task-reviewer"]);
});
