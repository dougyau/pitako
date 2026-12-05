import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Value } from "typebox/value";
import { executeControllerFixture, copy, cutAt, gaps, maximalCursor, nativeRunId } from "./fixtures/execute-workflow.ts";
import { missingStructuredOutput, structuredOutputRejection } from "./fixtures/structured-output-receipts.ts";
import { commitExecute, executeStore } from "../skills/execute/ledger.mjs";
import { openSqliteSync } from "../extensions/board/sqlite.ts";
import { canonicalDigest, sha256 } from "../extensions/canonical.mjs";
import { FINAL_ACCEPTANCE_COUNT_MAX, FINAL_ACCEPTANCE_ID_BYTES_MAX, FINAL_ACCEPTANCE_MAX, continuationBytes } from "../skills/execute/budget.ts";
import { backlogPath, readBacklog } from "../skills/execute/loop.ts";
import { RunFanoutLimitError } from "../node_modules/pi-subagents/src/runs/shared/run-fanout-budget.js";
import { EXECUTE_CURSOR_KEY, EXECUTE_CURSOR_MAX_BYTES, executeCursorSchema, validateExecuteCursor } from "../extensions/execute-cursor.ts";
import { boundRetainedAnalyses } from "../extensions/execute-retained.ts";

const { fixture } = executeControllerFixture();
const first = "invoke-human-1.l1.director";
const correction = first + ".c1";
const retry = first + ".d1";
const rejectionKey = `director-rejection:${first}`;
const selection = "invoke-human-1.l1.selection";
const selectionReplay = `${selection}IO.r1`;
const commands = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `a${i}`, command: "true", cwd: "." }));
const overCount = (count: number) => `Final acceptance has ${count} commands; maximum is ${FINAL_ACCEPTANCE_COUNT_MAX}`;
const overId = { ...commands(1)[0]!, id: "é".repeat((FINAL_ACCEPTANCE_ID_BYTES_MAX - 2) / 2) + "x" };
const overIds = `Final acceptance IDs use ${FINAL_ACCEPTANCE_ID_BYTES_MAX + 1} serialized UTF-8 bytes; maximum is ${FINAL_ACCEPTANCE_ID_BYTES_MAX}`;
const overDefinition = commands(1);
overDefinition[0]!.command += "x".repeat(FINAL_ACCEPTANCE_MAX + 1 - continuationBytes(overDefinition));

function selectionRows(host: ReturnType<typeof fixture>) {
  const { invocation, epoch } = host.current();
  const { store, scope } = executeStore(host.root, invocation, false, epoch);
  return store.readRecords(scope).records.filter(row => row.opKey.startsWith("operation:invoke-human-1.l1.selectionIO")).map(row => row.opKey);
}

function rejectionStore(host: ReturnType<typeof fixture>) {
  const { invocation, epoch } = host.current();
  return executeStore(host.root, invocation, false, epoch);
}

const directorKeys = (host: ReturnType<typeof fixture>) => host.launches.filter(call =>
  call.agent === "pitako.execution-director" || /\.director\.c[12]$/.test(call.key)).map(call => call.key);

const directorAgent = "pitako.execution-director";
function nativeRejection(key: string, error = missingStructuredOutput, lineage: string[] = []) {
  const result = structuredOutputRejection(key, directorAgent, error);
  const runId = nativeRunId(key);
  return { ...result, state: "failed", runId,
    continuation: { runIds: [...lineage, runId] },
    results: [{ ...result.results[0]!, runId }] };
}

function settledStatus(host: ReturnType<typeof fixture>, ref: string) {
  const native = host.native.get(ref);
  return native ? copy({ ...native, ok: true, output: `Run: ${native.runId}\nState: ${native.state ?? "complete"}` }) :
    { ok: true, output: "", results: [] };
}

test.each(["plan", "missing", "structured"] as const)("director corrects one confirmed %s output in the original child", async mode => {
  const host = fixture(undefined, { taskCount: 0 });
  host.setLimit(1);
  const invalid = { ...host.plan(), reason: "" };
  const prefix = "Structured output validation failed: ";
  const nativeExcerpt = prefix + "é".repeat(Math.floor((512 - Buffer.byteLength(prefix)) / 2));
  const nativeError = nativeExcerpt + "é".repeat(100);
  const receipt = { key: first, runId: nativeRunId(first), agent: directorAgent,
    rule: "structured-output", excerpt: nativeExcerpt, sha256: sha256(nativeError) };
  const violation = mode === "plan" ? ["director-plan-fields", first, "reason"] :
    mode === "missing" ? ["director-output-required", first] : ["structured-output", first];
  const rejectedDigest = () => canonicalDigest(copy(mode === "plan" ? invalid : mode === "structured" ? receipt : host.native.get(first)));
  host.setRespond((request, normal) => {
    if (request.key === first) return mode === "structured" ? nativeRejection(first, nativeError) :
      mode === "plan" ? host.result(request, invalid) :
        { key: first, runId: nativeRunId(first), agent: directorAgent, ok: true, results: [{ exitCode: 0 }] };
    if (request.key === correction) {
      expect(request.resume).toBe(nativeRunId(first));
      expect(request.agent).toBeUndefined();
      expect(request.task).toContain(JSON.stringify([violation]));
      if (mode === "structured") expect(request.task).toContain(`Native diagnostic: ${nativeExcerpt}`);
      expect(request.outputSchema).toEqual(host.launches.find(call => call.key === first)!.outputSchema);
      const cursor = host.current();
      const { store, scope } = rejectionStore(host);
      const marker = store.readRecords(scope, cursor.head).records.at(-1);
      expect(marker).toMatchObject({
        kind: "marker", opKey: rejectionKey, digest: cursor.head.hash,
        body: { advance: cursor.action.input, rejection: {
          rejectedRef: { key: first, runId: nativeRunId(first), digest: rejectedDigest() },
          violations: [{ rule: violation[0], ids: violation.slice(1) }],
        } },
      });
      if (mode === "structured") expect(marker?.body).toHaveProperty("rejection.receipt", receipt);
    }
    return normal();
  });
  const outcome = await host.executeNative();
  expect(outcome.status, outcome.reason).toBe("complete");
  expect(outcome.loopsConsumed).toBe(1);
  expect(directorKeys(host)).toEqual([first, correction]);
  expect(host.history()[0]!.plan).toMatchObject({
    ref: { key: correction },
    directorCorrection: { rejectedRef: { key: first, runId: nativeRunId(first), digest: rejectedDigest() } },
  });
});

test.each(["original-settlement", "marker-before-intent", "structured-original-settlement", "structured-marker-before-intent",
  "correction-intent", "before-correction-receipt", "correction-settlement", "selection-retry-intent"])
("a corrected plan can use the independent .d1 after a cut at %s", async cutCase => {
  const structured = cutCase.startsWith("structured-");
  const cut = cutCase.replace(/^structured-/, "");
  const host = fixture(undefined, { taskCount: 0 });
  host.setLimit(1);
  if (structured) host.setStatus(ref => settledStatus(host, ref));
  host.setRespond((request, normal) => {
    if (request.key === first) return structured ? nativeRejection(first) : host.result(request, { ...host.plan(), reason: "" });
    if (request.key === correction) return host.result(request, { ...host.plan(),
      ...(cut === "selection-retry-intent" ? { select: "missing" } : { acceptance: commands(7) }) });
    if (request.key === retry) {
      expect(request.resume).toBeUndefined();
      expect(request.task).toContain(`PREVIOUS SELECTION REJECTED: ${cut === "selection-retry-intent"
        ? "Selected task must be pending" : `${overCount(7)};`}`);
    }
    return normal();
  });
  const isCut = ({ action }: ReturnType<typeof host.current>) => action.kind === "launched" && (
    cut === "original-settlement" ? action.key === first && action.runId :
    cut === "correction-settlement" || cut === "before-correction-receipt" ? action.key === correction && action.runId :
    action.key === (["marker-before-intent", "correction-intent"].includes(cut) ? correction : retry) && !action.runId);
  if (cut === "marker-before-intent" || cut === "before-correction-receipt") cutAt(host, isCut);
  else host.setSaveObserver(value => {
    if (isCut(value)) throw new Error("Controlled cut after save");
  });
  expect((await host.executeNative()).reason).toContain("Essential persistence failed");
  const { store, scope } = rejectionStore(host);
  const marker = store.readRecords(scope).records.find(row => row.opKey === rejectionKey);
  if (cut === "marker-before-intent") {
    expect(host.current().action).toMatchObject({ key: first, runId: nativeRunId(first) });
    expect(marker?.prev).toBe(host.current().head.hash);
    expect(directorKeys(host)).toEqual([first]);
    if (structured) expect(marker?.body).toMatchObject({ rejection: { receipt: {
      rule: "structured-output", sha256: sha256(missingStructuredOutput),
    } } });
  }
  host.setSaveObserver(undefined);
  host.setFailSave();
  if (cut === "marker-before-intent") {
    if (!marker) throw new Error("Cut did not preserve the rejection marker");
    const writer = `${first}.validation`;
    const status = (ref: string) => settledStatus(host, ref);
    host.setStatus(ref => ref === nativeRunId(writer)
      ? { ok: true, output: `Run: ${ref}\nState: running`, results: [] }
      : ref === writer ? { ok: false, state: "unknown", results: [] } : status(ref));
    const launches = host.launches.length;
    const blocked = await host.executeNative();
    expect(blocked).toMatchObject({ status: "blocked", reason: expect.stringContaining("native management activity") });
    expect(host.launches).toHaveLength(launches);
    expect(store.readRecords(scope).head).toEqual({ seq: marker.seq, hash: marker.digest });
    host.setStatus(ref => ref === nativeRunId(writer)
      ? { ok: true, runId: ref, state: "failed", results: [{ timedOut: true }] } : status(ref));
    expect(await host.executeNative()).toMatchObject({ status: "blocked", reason: expect.stringContaining("Positive native barrier: timeout") });
    expect(host.launches).toHaveLength(launches);
    expect(store.readRecords(scope).head).toEqual({ seq: marker.seq, hash: marker.digest });
    host.setStatus(ref => ref === nativeRunId(writer)
      ? { ok: true, output: `Run: ${ref}\nState: failed`, results: [] } : status(ref));
  }
  if (cut === "before-correction-receipt") {
    expect(host.current().action).toMatchObject({ key: correction, runId: null });
    expect(directorKeys(host)).toEqual([first, correction]);
    const head = store.readRecords(scope).head;
    const status = (ref: string) => {
      const native = host.native.get(ref);
      return native ? { ...copy(native), state: "complete" } : { ok: false, state: "unknown", results: [] };
    };
    host.setStatus(ref => ref === correction
      ? { ok: false, state: "unknown", output: "Async run not found. Provide id or dir.", results: [] } : status(ref));
    expect(await host.executeNative()).toMatchObject({ status: "blocked", reason: expect.stringContaining("retry director already has a native producer") });
    expect(directorKeys(host)).toEqual([first, correction]);
    expect(host.gateExecutions()).toBe(0);
    expect(store.readRecords(scope).head).toEqual(head);
    host.setStatus(status);
  }
  if (cut === "correction-intent") {
    // Neither generic status unavailability nor lack of an inline result proves no launch.
    host.setStatus(ref => {
      if (ref === correction) throw new Error("Status observer unavailable");
      return host.native.get(ref) ?? { ok: true, output: "", results: [] };
    });
    const unconfirmed = await host.executeNative();
    expect(unconfirmed).toMatchObject({ status: "blocked", reason: expect.stringContaining("correction dispatch is unconfirmed") });
    expect(directorKeys(host)).toEqual([first]);
    host.setStatus(ref => {
      if (ref === correction) throw new Error(`Status '${ref}' failed: Status target: run ${ref}\nSpawn budget: 2/64 used\nActive async capacity: 0/4 used\nAsync run not found. Provide id or dir.`);
      const native = host.native.get(ref);
      return copy(native ? { ...native, output: `Run: ${native.runId}\nState: complete` } : { ok: true, output: "", results: [] });
    });
  }
  if (cutCase === "original-settlement") {
    // The replay itself can publish. A later relaunch must accept that actual
    // writer, not require a `.validation` child that never ran.
    host.setSaveObserver(cursor => {
      if (cursor.action.key === correction && !cursor.action.runId) throw new Error("Controlled cut after correction intent");
    });
    expect((await host.executeNative()).reason).toContain("Essential persistence failed");
    expect(host.current().action).toMatchObject({ key: correction, runId: null });
    expect(host.native.get(selectionReplay)?.ok).toBe(true);
    expect(host.native.has(`${first}.validation`)).toBe(false);
    expect(directorKeys(host)).toEqual([first]);
    host.setSaveObserver(undefined);
    host.setStatus(ref => {
      if (ref === correction) throw new Error("Async run not found. Provide id or dir.");
      return settledStatus(host, ref);
    });
  }
  const outcome = await host.executeNative();
  expect(outcome.status, outcome.reason).toBe("complete");
  expect(directorKeys(host)).toEqual([first, correction, retry]);
  expect(outcome.loopsConsumed).toBe(1);
  expect(host.history()[0]!.plan).toMatchObject({ ref: { key: retry },
    directorCorrection: { rejectedRef: { key: first } } });
  expect(store.readRecords(scope).records.filter(row => row.opKey === rejectionKey)).toEqual(
    marker ? [marker] : [expect.objectContaining({ kind: "marker" })]);
});

test.each(["missing", "changed", "changed after exhaustion", "wrong publisher role",
  "busy sibling without publisher", "selection readback without publisher", "settled publisher without marker"] as const)
("director rejection marker integrity (%s) fails closed before any replay child, gate or row", async mode => {
  const host = fixture(undefined, { taskCount: 0 });
  host.setLimit(1);
  const exhausted = mode === "changed after exhaustion";
  const readback = mode === "selection readback without publisher";
  const beforeIntent = readback || mode === "busy sibling without publisher" || mode === "settled publisher without marker";
  const writer = `${first}.validation`;
  host.setRespond((request, normal) => request.key === first || exhausted && request.key === correction
    ? host.result(request, { ...host.plan(), reason: "" }) : normal());
  if (mode === "busy sibling without publisher") host.setLaunchRespond((request, normal) =>
    request.key !== writer ? normal() : { ok: false, key: writer, agent: request.agent, runId: nativeRunId(writer),
      output: JSON.stringify({ error: "loop-io", code: "store-busy", reason: "Store remained busy." }), results: [{ exitCode: 1 }] });
  if (beforeIntent) cutAt(host, cursor => cursor.action.key === correction && !cursor.action.runId);
  else if (!exhausted) host.setSaveObserver(cursor => {
    if (cursor.action.key === correction && !cursor.action.runId) throw new Error("Controlled cut after correction intent");
  });
  const interrupted = await host.executeNative();
  expect(interrupted.reason).toContain(exhausted ? "Director validation exhausted" : "Essential persistence failed");
  host.setSaveObserver(undefined);
  host.setFailSave();
  host.setStatus(ref => {
    if (mode === "busy sibling without publisher" && ref === nativeRunId(writer))
      return { ok: true, runId: ref, state: "failed", results: [] };
    if (ref === correction && !exhausted) throw new Error("Async run not found. Provide id or dir.");
    const result = host.native.get(ref);
    return copy(result ? { ...result, output: `Run: ${result.runId}\nState: complete` } : { ok: true, output: "", results: [] });
  });
  const cursor = copy(host.current());
  const { store, scope } = rejectionStore(host);
  const records = store.readRecords(scope).records;
  const row = records.at(-1)!;
  expect(row).toMatchObject({ opKey: exhausted ? `director-rejection:${correction}` : rejectionKey });
  if (beforeIntent) {
    expect(cursor.action).toMatchObject({ key: first, runId: nativeRunId(first) });
    expect(row.prev).toBe(cursor.head.hash);
    const publisher = host.native.get(mode === "busy sibling without publisher" ? `${writer}.r1` : writer);
    expect(publisher?.ok).toBe(true);
    expect(JSON.parse(publisher!.output!).head).toEqual({ seq: row.seq, hash: row.digest });
  } else expect(row.digest).toBe(cursor.head.hash);
  if (readback) {
    // The first publisher is still present. Cut again after a replay reads the
    // existing marker but before the correction intent can persist.
    cutAt(host, saved => saved.action.key === correction && !saved.action.runId);
    expect((await host.executeNative()).reason).toContain("Essential persistence failed");
    host.setFailSave();
    const replay = host.native.get(selectionReplay);
    expect(replay?.ok).toBe(true);
    expect(JSON.parse(replay!.output!)).toMatchObject({
      head: { seq: row.seq, hash: row.digest },
      selectionFailure: { validationRejection: { rejectedRef: { key: first, runId: nativeRunId(first) } } },
    });
    expect(host.current()).toEqual(cursor);
    expect(store.readRecords(scope).records).toEqual(records);
    expect(directorKeys(host)).toEqual([first]);
  }
  if (mode === "wrong publisher role" || mode === "busy sibling without publisher" || readback) {
    const { association, admissionBinding } = host.admitted();
    const mission = JSON.parse(readFileSync(association.missionPath, "utf8"));
    if (mode === "wrong publisher role") {
      const publisher = mission.workflowChildren.find((child: { key: string }) => child.key === writer);
      expect(publisher?.agent).toBe("pitako.loop-selection");
      publisher.agent = "pitako.loop-verify-selection";
    } else {
      expect(mission.workflowChildren).toContainEqual(expect.objectContaining({ key: writer, agent: "pitako.loop-selection" }));
      const missing = readback ? writer : `${writer}.r1`;
      mission.workflowChildren = mission.workflowChildren.filter((child: { key: string }) => child.key !== missing);
      if (readback) expect(mission.workflowChildren).toContainEqual(expect.objectContaining({
        key: selectionReplay, agent: "pitako.loop-selection",
      }));
    }
    writeFileSync(association.missionPath, JSON.stringify(mission));
    if (mode === "wrong publisher role")
      expect(() => boundRetainedAnalyses(host.root, association.commonDir, association.source, association.digest,
        admissionBinding, association)).toThrow("Analysis validation publisher identity mismatch");
  } else {
    const db = openSqliteSync(store.file);
    try { db.prepare("DELETE FROM records WHERE scope=? AND seq=?").run(scope, row.seq); }
    finally { db.close(); }
    if (mode === "missing" || mode === "settled publisher without marker") {
      // Leave a valid chain ending immediately before the required marker.
      cursor.head = { seq: row.seq - 1, hash: row.prev };
    } else {
      const body = copy(row.body) as { rejection: { rejectedRef: { digest: string } } };
      body.rejection.rejectedRef.digest = "0".repeat(64);
      // A self-consistent store row still has to agree with the actual native original.
      cursor.head = commitExecute(host.root, cursor.invocation, row.opKey, canonicalDigest(body), "marker", body).head;
    }
  }
  host.storage.set(EXECUTE_CURSOR_KEY, cursor);
  const before = store.readRecords(scope);
  const launches = host.launches.length;
  const gateRuns = host.gateExecutions();
  const replay = await host.executeNative();
  expect(replay).toMatchObject({ status: "blocked", reason: expect.stringContaining(
    mode === "missing" || mode === "settled publisher without marker" ? "missing director rejection marker" :
      mode === "wrong publisher role" || mode === "busy sibling without publisher" || readback
        ? "missing or mismatched native validation publisher" : "marker differs from its exact native original") });
  expect(host.current()).toEqual(cursor);
  expect(host.launches).toHaveLength(launches);
  expect(host.gateExecutions()).toBe(gateRuns);
  expect(store.readRecords(scope)).toEqual(before);
});

test.each(["live validation", "selection replay"] as const)
("a director rejection receipt from the wrong loop-io role cannot authorize the next effect (%s)", async mode => {
  const host = fixture(undefined, { taskCount: 0 });
  host.setLimit(1);
  const writer = mode === "selection replay" ? selectionReplay : `${first}.validation`;
  host.setRespond((request, normal) => request.key === first
    ? host.result(request, { ...host.plan(), reason: "" }) : normal());
  if (mode === "selection replay") {
    host.setSaveObserver(cursor => {
      if (cursor.action.key === first && cursor.action.runId) throw new Error("Controlled cut after director settlement");
    });
    expect((await host.executeNative()).reason).toContain("Essential persistence failed");
    host.setSaveObserver(undefined);
    const { store, scope } = rejectionStore(host);
    expect(store.readRecords(scope).records.some(row => row.opKey === rejectionKey)).toBe(false);
  }
  let published: { head: ReturnType<typeof host.current>["head"]; launches: number } | undefined;
  host.setLaunchRespond(async (request, normal) => {
    const result = await normal();
    if (request.key !== writer) return result;
    const { store, scope } = rejectionStore(host);
    const { records, head } = store.readRecords(scope);
    published = { head, launches: host.launches.length };
    expect(records.at(-1)).toMatchObject({ opKey: rejectionKey });
    expect(result.agent).toBe("pitako.loop-selection");
    return { ...result, agent: "pitako.loop-verify-selection" };
  });
  const outcome = await host.executeNative();
  expect(outcome).toMatchObject({ status: "blocked", reason: expect.stringContaining("Director rejection publisher identity mismatch") });
  expect(published).toBeDefined();
  expect(directorKeys(host)).toEqual([first]);
  expect(host.launches).toHaveLength(published!.launches);
  expect(host.gateExecutions()).toBe(0);
  const { store, scope } = rejectionStore(host);
  expect(store.readRecords(scope).head).toEqual(published!.head);
});

test("a committed selection from the corrected director replays without another selection effect", async () => {
  const host = fixture(undefined, { taskCount: 0 });
  host.setLimit(1);
  host.setRespond((request, normal) => request.key === first ? host.result(request, { ...host.plan(), reason: "" }) : normal());
  const operationKey = "invoke-human-1.l1.selectionIO";
  host.setLaunchRespond(async (request, normal) => {
    const result = await normal();
    if (request.key === operationKey) host.setFailSave(() => true);
    return result;
  });
  expect((await host.executeNative()).reason).toContain("Essential persistence failed");
  expect(host.current().action).toMatchObject({ kind: "launched", key: correction, runId: nativeRunId(correction) });
  expect(selectionRows(host)).toEqual([`operation:${operationKey}`]);
  host.setFailSave();
  host.setLaunchRespond();
  const outcome = await host.executeNative();
  expect(outcome.status, outcome.reason).toBe("complete");
  expect(directorKeys(host)).toEqual([first, correction]);
  expect(selectionRows(host)).toEqual([`operation:${operationKey}`]);
  expect(host.gateExecutions()).toBe(1);
  expect(host.history()[0]!.plan).toMatchObject({ ref: { key: correction },
    directorCorrection: { rejectedRef: { key: first } } });
});

const exhaustionModes = ["correction", "selection-retry", "selection-retry-with-correction", "human-retry-invalid",
  "structured-correction", "structured-selection-retry"] as const;
const resuming = `${first}.c2`;

async function exhaustDirector(mode: (typeof exhaustionModes)[number], inspect = false) {
  const host = fixture(undefined, { taskCount: 0 });
  host.setLimit(1);
  const exhaustedCorrection = mode === "correction" || mode === "structured-correction";
  const structured = mode.startsWith("structured-");
  if (structured) host.setStatus(ref => settledStatus(host, ref));
  const last = exhaustedCorrection ? correction : retry;
  const expected = exhaustedCorrection ? [first, correction] :
    mode === "selection-retry" ? [first, retry] : [first, correction, retry];
  const firstPlan = mode === "selection-retry"
    ? { ...host.plan(), acceptance: commands(7) } : { ...host.plan(), reason: "" };
  const diagnostic = JSON.stringify([structured ? ["structured-output", last] : ["director-plan-fields", last, "reason"]]);
  host.setRespond((request, normal) => {
    if (request.key === first) {
      if (structured) return nativeRejection(first);
      const result = host.result(request, firstPlan);
      if (inspect) delete result.structuredOutput;
      return result;
    }
    if (inspect && request.agent === "pitako.execution-inspector") {
      const source = JSON.parse(request.task.split("Selection source (data): ")[1]!.split("\n")[0]!);
      return host.result(request, { status: "recovered", reason: "Exact director file survives",
        original: source.director.key === first ? firstPlan : host.plan(),
        originalAvailable: true, binding: "absent", comparison: "only-original", provenance: ["/native/plan"] });
    }
    if (request.key === correction && expected.length === 3)
      return host.result(request, { ...host.plan(), select: "missing" });
    if (request.key === last) {
      if (structured) return nativeRejection(last, undefined, exhaustedCorrection ? [nativeRunId(first)] : []);
      const invalid = { ...host.plan(), reason: " " };
      expect(Value.Check(request.outputSchema, invalid)).toBe(true);
      return host.result(request, invalid);
    }
    if (request.key === resuming) {
      expect(request.resume).toBe(nativeRunId(last));
      expect(request.task).toContain(diagnostic);
      if (mode === "human-retry-invalid") return host.result(request, { ...host.plan(), reason: "" });
      if (mode === "structured-selection-retry") return nativeRejection(resuming, undefined, [nativeRunId(last)]);
      if (inspect) {
        const result = host.result(request, host.plan());
        delete result.structuredOutput;
        return result;
      }
    }
    return normal();
  });
  const outcome = await host.executeNative();
  expect(outcome).toMatchObject({ status: "blocked", code: "validation-exhausted" });
  expect(outcome.reason).toContain(diagnostic);
  expect(host.current().halt).toEqual({ stage: outcome.code, digest: canonicalDigest(outcome.loopReport.halt) });
  expect(directorKeys(host)).toEqual(expected);
  return { host, expected, outcome };
}

test.each(["live", "inspector settlement replay"] as const)
("an inspector-recovered director.c2 admits its selection under a distinct subject on %s", async route => {
  const { host, expected, outcome: { validationRetry } } = await exhaustDirector("selection-retry", true);
  if (route !== "live") host.setSaveObserver(cursor => {
    if (cursor.action.role === "execution-inspector" && cursor.action.runId)
      throw new Error("Controlled cut after retry inspector settlement");
  });
  let resumed = await host.executeNative({ validationRetry });
  if (route !== "live") {
    expect(resumed.reason).toContain("Essential persistence failed");
    expect(host.current().action).toMatchObject({ role: "execution-inspector", runId: nativeRunId("invoke-human-1.l1.recover2") });
    expect(selectionRows(host)).toEqual([]);
    host.setSaveObserver(undefined);
    resumed = await host.executeNative();
  }
  expect(resumed.status, resumed.reason).toBe("complete");
  expect(directorKeys(host)).toEqual([...expected, resuming]);
  expect(host.launches.filter(call => call.agent === "pitako.execution-inspector").map(call => call.key))
    .toEqual(["invoke-human-1.l1.recover1", "invoke-human-1.l1.recover2"]);
  expect(selectionRows(host)).toEqual(["operation:invoke-human-1.l1.selectionIO.c2"]);
  expect(host.history()[0]!.plan.ref.key).toBe(resuming);
  expect(host.history()[0]!.recoveries).toEqual([
    expect.objectContaining({ subject: "loop-plan", source: expect.objectContaining({ key: first }) }),
    expect.objectContaining({ subject: "loop-plan:c2", source: expect.objectContaining({ key: resuming }) }),
  ]);
});

test.each(exhaustionModes)("invalid %s halts idempotently without another director", async mode => {
  const { host, expected, outcome } = await exhaustDirector(mode);
  // Keep SDK dispatch for exhaustion and the authorized retry; these replays only check retained state.
  const replayExecute = mode === "structured-selection-retry" ? host.executeControlledReplay : host.executeNative;
  const saved = copy(host.current());
  const records = selectionRows(host);
  const replay = await replayExecute();
  expect(replay).toMatchObject({ status: outcome.status, code: outcome.code, reason: outcome.reason });
  expect(replay.loopReport.halt).toEqual(outcome.loopReport.halt);
  expect(host.current()).toEqual(saved);
  expect(selectionRows(host)).toEqual(records);
  expect(host.gateExecutions()).toBe(0);
  expect(directorKeys(host)).toEqual(expected);
  const validationRetry = replay.validationRetry;
  expect(validationRetry).toEqual({ haltDigest: saved.halt.digest });
  if (mode === "selection-retry-with-correction") return; // The retry cuts use independent fixtures below.
  const resumed = await host.executeNative({ validationRetry });
  expect(directorKeys(host)).toEqual([...expected, resuming]);
  if (mode === "human-retry-invalid" || mode === "structured-selection-retry") {
    expect(resumed).toMatchObject({ status: "blocked", code: "validation-exhausted" });
    expect(resumed.validationRetry).toBeUndefined();
    const denied = await replayExecute({ validationRetry: { haltDigest: host.current().halt.digest } });
    expect(denied.reason).toContain("validation retry already consumed");
    expect(host.gateExecutions()).toBe(0);
  } else {
    expect(resumed.status, resumed.reason).toBe("complete");
    expect(host.gateExecutions()).toBe(1);
  }
  expect((await replayExecute({ validationRetry })).reason)
    .toContain("current, unconsumed validation-exhausted halt");
  expect(directorKeys(host)).toEqual([...expected, resuming]);
});

test("director validation retry interrupted before dispatch awaits its publisher's settlement", async () => {
  const { host, expected, outcome: { validationRetry } } = await exhaustDirector("selection-retry-with-correction");
  cutAt(host, cursor => cursor.action.key === resuming && cursor.action.runId === null);
  expect((await host.executeNative({ validationRetry })).reason).toContain("Essential persistence failed");
  expect(directorKeys(host)).toEqual(expected);
  host.setFailSave();
  const retryPublisher = `${retry}.validation-retry`;
  const { store, scope } = rejectionStore(host);
  const before = store.readRecords(scope).head;
  const savedStatus = (ref: string) => {
    const native = host.native.get(ref);
    return native ? copy({ ...native, output: `Run: ${native.runId}\nState: complete` }) :
      { ok: false, state: "unknown", results: [] };
  };
  const launches = host.launches.length;
  host.setStatus(ref => {
    if (ref === nativeRunId(retryPublisher)) throw new Error("Status observer unavailable");
    return savedStatus(ref);
  });
  expect(await host.executeNative({ validationRetry })).toMatchObject({ status: "blocked",
    reason: expect.stringContaining(`Director validation publisher lacks exact terminal settlement for ${retryPublisher}`) });
  expect(host.launches).toHaveLength(launches);
  expect(store.readRecords(scope).head).toEqual(before);
  expect(host.gateExecutions()).toBe(0);
  host.setStatus(savedStatus);
  const resumed = await host.executeNative({ validationRetry });
  expect(directorKeys(host)).toEqual([...expected, resuming]);
  expect(resumed.status, resumed.reason).toBe("complete");
  expect(host.gateExecutions()).toBe(1);
});

test("director validation retry replays after settlement and cannot be consumed again", async () => {
  const { host, expected, outcome: { validationRetry } } = await exhaustDirector("selection-retry-with-correction");
  host.setSaveObserver(cursor => {
    if (cursor.action.key === resuming && cursor.action.runId) throw new Error("Controlled cut after retry settlement");
  });
  expect((await host.executeNative({ validationRetry })).reason).toContain("Essential persistence failed");
  host.setSaveObserver(undefined);
  const resumed = await host.executeNative();
  expect(directorKeys(host)).toEqual([...expected, resuming]);
  expect(resumed.status, resumed.reason).toBe("complete");
  expect(host.gateExecutions()).toBe(1);
  expect((await host.executeNative({ validationRetry })).reason)
    .toContain("current, unconsumed validation-exhausted halt");
  expect(directorKeys(host)).toEqual([...expected, resuming]);
});

test.each(["stopped", "timedOut", "outputSaveError", "pending", "nonzero", "changed-original"] as const)
("local director invalidity does not correct across %s", async barrier => {
  const host = fixture(undefined, { taskCount: 0 });
  host.setLimit(1);
  host.setRespond((request, normal) => {
    if (request.key !== first) return normal();
    const result = host.result(request, { ...host.plan(), reason: "" });
    if (barrier === "stopped" || barrier === "timedOut" || barrier === "outputSaveError")
      Object.assign(result.results![0]!, { [barrier]: true });
    if (barrier === "pending") result.state = "pending";
    if (barrier === "nonzero") result.results![0]!.exitCode = 1;
    return result;
  });
  if (barrier === "changed-original") host.setSaveObserver(value => {
    if (value.action.key === first && value.action.runId) {
      const file = host.native.get(first)!.results![0]!.savedOutputPath!;
      writeFileSync(file, JSON.stringify({ ...host.plan(), reason: "Different from the native settlement" }));
    }
  });
  const outcome = await host.executeNative();
  expect(outcome.status, outcome.reason).toBe(barrier === "stopped" ? "cancelled" : "blocked");
  expect(outcome.code).not.toBe("validation-exhausted");
  expect(directorKeys(host)).toEqual([first]);
  expect(selectionRows(host)).toEqual([]);
});

test.each(["stopped", "permission", "timedOut", "status-timeout", "outputPartial", "wrong-run", "external-cli", "binding"] as const)
("an apparent structured-output rejection does not correct across %s", async barrier => {
  const host = fixture(undefined, { taskCount: 0 });
  host.setLimit(1);
  if (barrier === "status-timeout") host.setSaveObserver(cursor => {
    if (cursor.action.key !== first || !cursor.action.runId) return;
    const file = path.join(host.root, ".pi/native-review", nativeRunId(first), "status.json");
    const status = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...status, timedOut: true }));
  });
  host.setRespond((request, normal) => {
    if (request.key !== first) return normal();
    const result = nativeRejection(first);
    const child = result.results[0]!;
    switch (barrier) {
      case "stopped": case "timedOut": case "outputPartial": Object.assign(child, { [barrier]: true }); break;
      case "permission": result.error = "Blocked by pi-subagents permission rule: no resume"; break;
      case "wrong-run": child.runId = nativeRunId("different producer"); break;
      case "external-cli": Object.assign(child, { runner: { type: "external-cli" } }); break;
      case "binding": result.output = JSON.stringify(host.plan()); break;
    }
    return result;
  });
  const outcome = await host.executeNative();
  expect(outcome.status, outcome.reason).toBe(barrier === "stopped" ? "cancelled" : "blocked");
  expect(outcome.code).not.toBe("validation-exhausted");
  if (barrier === "binding") expect(outcome.loopReport.halt.code).toBe("plan-conflict");
  expect(directorKeys(host)).toEqual([first]);
  const { store, scope } = rejectionStore(host);
  expect(store.readRecords(scope).records.some(row => row.opKey === rejectionKey)).toBe(false);
  expect(selectionRows(host)).toEqual([]);
});

test("a validation-exhausted director cursor fits the mission-state byte bound", () => {
  const value = maximalCursor(executeCursorSchema);
  const cursor = { ...value, halt: { stage: "validation-exhausted", digest: "f".repeat(64) }, hostHalt: null };
  validateExecuteCursor(EXECUTE_CURSOR_KEY, cursor);
  expect(Buffer.byteLength(JSON.stringify({ [EXECUTE_CURSOR_KEY]: cursor }, null, 2))).toBeLessThanOrEqual(EXECUTE_CURSOR_MAX_BYTES);
});

test.each([
  ["count", commands(22), overCount(22)],
  ["ID bytes", [overId], overIds],
] as const)("persisted over-cap acceptance (%s) gets one retry and a compliant replacement runs", async (_, acceptance, diagnostic) => {
  const host = fixture(undefined, { taskCount: 0 });
  host.setLimit(1);
  const file = backlogPath(host.root, "spec");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({
    version: 1, specId: "spec", authority: { specDigest: sha256(readFileSync(path.join(host.root, ".pitako/plans/spec.md"))), amendmentDigests: [] },
    tasks: [], acceptance, acceptanceHistory: [{ invocation: "earlier", loop: 1, kind: "init", reason: "Full acceptance", digest: canonicalDigest(acceptance) }],
    lastApplied: null,
  }));
  const replacement = commands(FINAL_ACCEPTANCE_COUNT_MAX);
  host.setRespond((request, normal) => {
    if (request.key !== retry) return normal();
    expect(readBacklog(host.root, "spec").backlog!.acceptance).toEqual([...acceptance]);
    expect(request.task).toContain(`PREVIOUS SELECTION REJECTED: ${diagnostic}; replace acceptance within these limits (merge commands).`);
    return host.result(request, { ...host.plan(), reason: "Merge acceptance commands", acceptance: replacement });
  });
  const outcome = await host.executeNative();
  expect(outcome.status, outcome.reason).toBe("complete");
  expect(JSON.stringify(outcome)).not.toContain("resolve the budget violation");
  expect(host.launches.filter(call => call.agent === "pitako.execution-director").map(call => call.key)).toEqual([first, retry]);
  const gates = host.calls.filter(call => call.key.endsWith(".acceptance.gate"));
  expect(gates).toHaveLength(1);
  expect(JSON.parse(gates[0]!.task).task.gates.map(({ id }: { id: string }) => id)).toEqual(replacement.map(gate => gate.id));
  expect(readBacklog(host.root, "spec").backlog!.acceptanceHistory.at(-1)).toMatchObject({
    kind: "replace", digest: canonicalDigest(replacement),
  });
});

test.each([1, 2])("two over-cap proposals publish no selection row and close gaps (%d authorized loops)", async limit => {
  const host = fixture(undefined, { taskCount: 0 });
  host.setLimit(limit);
  const secondDiagnostic = limit === 1 ? overIds :
    `Final acceptance definitions use ${FINAL_ACCEPTANCE_MAX + 1} serialized UTF-8 bytes; maximum is ${FINAL_ACCEPTANCE_MAX}`;
  host.setRespond((request, normal) => {
    if (request.key === retry) {
      expect(request.task).toContain(`PREVIOUS SELECTION REJECTED: ${overCount(7)};`);
      expect(selectionRows(host)).toEqual([]);
      expect(readBacklog(host.root, "spec").backlog).toBeNull();
    }
    return request.key === first || request.key === retry ? host.result(request, {
      ...host.plan(), acceptance: request.key === first ? commands(7) : limit === 1 ? [overId] : overDefinition,
    }) : normal();
  });
  const outcome = await host.executeNative();
  expect(outcome.status, outcome.reason).toBe(limit === 1 ? "partial" : "complete");
  expect(outcome.reason).not.toContain("Final selection rejection lacks its committed drain");
  expect(outcome).not.toHaveProperty("code");
  expect(JSON.stringify(outcome)).not.toContain("resolve the budget violation");
  expect(host.current()).toMatchObject({ action: { kind: "terminal" }, halt: null });
  expect(host.history()[0]).toMatchObject({ outcome: "gaps", plan: { stage: "rejected", rejection: {
    diagnostic: `${secondDiagnostic}; replace acceptance within these limits (merge commands).`,
    previous: { diagnostic: `${overCount(7)}; replace acceptance within these limits (merge commands).` },
  } } });
  expect(host.launches.filter(call => call.agent === "pitako.execution-director" && call.key.startsWith("invoke-human-1.l1.")).map(call => call.key))
    .toEqual([first, retry]);
  expect(host.launches.some(call => call.key.startsWith("invoke-human-1.l1.selectionIO"))).toBe(false);
  expect(selectionRows(host)).toEqual([]);
  if (limit === 1) {
    expect(host.gateExecutions()).toBe(0);
    expect(readBacklog(host.root, "spec").backlog).toBeNull();
    const launches = host.launches.length;
    expect((await host.executeNative()).status).toBe("partial");
    expect(host.launches).toHaveLength(launches);
  }
});

test.each(["director settlement", "retry intention", "retry intention after inspector recovery", "retry settlement",
  "final drain intention", "final drain intention after inspector recovery", "final drain receipt",
])("row-free acceptance rejection survives a cut at %s", async stage => {
  const host = fixture(undefined, { taskCount: 0 });
  host.setLimit(1);
  const plan = { ...host.plan(), acceptance: commands(7) };
  const inspected = stage === "retry intention after inspector recovery" ? first :
    stage === "final drain intention after inspector recovery" ? retry : undefined;
  const drain = stage.startsWith("final drain");
  const drainCommitted = stage === "final drain receipt";
  const rejectsRetry = drain || stage === "retry settlement";
  host.setRespond((request, normal) => {
    if (request.key === first) {
      const result = host.result(request, plan);
      if (inspected === first) delete result.structuredOutput;
      return result;
    }
    if (inspected && request.agent === "pitako.execution-inspector")
      return host.result(request, { status: "recovered", reason: "Exact director file survives",
        original: inspected === first ? plan : { ...host.plan(), acceptance: [overId] },
        originalAvailable: true, binding: "absent", comparison: "only-original", provenance: ["/native/plan"] });
    if (request.key === retry) {
      expect(request.task).toContain(`PREVIOUS SELECTION REJECTED: ${overCount(7)};`);
      const result = host.result(request, { ...host.plan(), ...(rejectsRetry ? { acceptance: [overId] } : {}) });
      if (inspected === retry) delete result.structuredOutput;
      return result;
    }
    return normal();
  });
  const key = stage === "director settlement" ? first : retry;
  const settled = stage.endsWith("settlement");
  if (drainCommitted) cutAt(host, value => value.action.kind === "terminal");
  else host.setSaveObserver(value => {
    if (drain ? value.action.kind === "pending" && value.action.op === "drain" :
      value.action.kind === "launched" && value.action.key === key && !!value.action.runId === settled)
      throw new Error("Controlled cut after save");
  });
  expect((await host.executeNative()).reason).toContain("Essential persistence failed");
  expect(host.current().action).toMatchObject(drain ? { kind: "pending", op: "drain" } :
    { kind: "launched", key, runId: settled ? host.native.get(key)!.runId : null });
  expect(selectionRows(host)).toEqual([]);
  const cursor = host.current();
  const { store, scope } = executeStore(host.root, cursor.invocation, false, cursor.epoch);
  const committed = drainCommitted ? store.readRecords(scope) : undefined;
  if (committed) expect(committed.records).toContainEqual(expect.objectContaining({
    kind: "receipt", body: expect.objectContaining({ key: cursor.action.opKey }),
  }));
  host.setFailSave();
  host.setSaveObserver(undefined);
  const resumed = await host.executeNative();
  expect(resumed.status, resumed.reason).toBe(rejectsRetry ? "partial" : "complete");
  expect(resumed).not.toHaveProperty("code");
  expect(JSON.stringify(resumed)).not.toContain("resolve the budget violation");
  expect(host.launches.filter(call => call.agent === "pitako.execution-director").map(call => call.key)).toEqual([first, retry]);
  if (inspected) expect(host.launches.filter(call => call.agent === "pitako.execution-inspector")).toHaveLength(1);
  expect(selectionRows(host)).toEqual(rejectsRetry ? [] : ["operation:invoke-human-1.l1.selectionIO.d1"]);
  if (rejectsRetry) expect(host.history()[0]?.plan.rejection).toMatchObject({
    diagnostic: expect.stringContaining(overIds), previous: { diagnostic: expect.stringContaining(overCount(7)) },
  });
  if (committed) expect(store.readRecords(scope)).toEqual(committed);
});

test("a retained #148 final acceptance budget halt replays unchanged", async () => {
  const host = fixture(undefined, { taskCount: 0 });
  // Use the pre-upgrade loop-io settlement; new calls no longer produce it.
  const code = "execute-continuation-budget:backlog";
  const reason = `${code}: Final acceptance has 22 commands; maximum is 6.`;
  host.setLaunchRespond((request, normal) => request.key !== `${first.replace(/\.director$/, "")}.selectionIO` ? normal() : {
    ok: false, output: JSON.stringify({ error: "loop-io", code, reason }), results: [{ exitCode: 1 }],
  });
  const firstOutcome = await host.executeNative();
  expect(firstOutcome).toMatchObject({ status: "blocked", code, reason,
    action: { operation: "resolve the budget violation before authorizing a new invocation" } });
  const before = copy(host.current());
  expect(before.halt).toEqual({ stage: code, reason, digest: canonicalDigest({ action: before.action, stage: code, reason }) });
  const launches = host.launches.length;
  const replay = await host.executeNative();
  expect(replay).toEqual(firstOutcome);
  expect(host.current()).toEqual(before);
  expect(host.launches).toHaveLength(launches);
});

test.each(["admission-rejected", "before-dispatch", "inspector-rejected"])("first validation rejection retries after integrated-review gaps (%s)", async mode => {
  const inspector = mode === "inspector-rejected";
  const { host: uninterrupted, nextDirector: control } = await run(false);
  const { host, cursor, nextDirector: replay } = await run(true);
  const { maxCycles, consumedLoops } = control.budget;
  expect(replay.budget).toMatchObject({ maxCycles, consumedLoops, rejectedKeys: [] });
  expect(host.current().budget).toEqual(replay.budget);
  expect(maxCycles).toBe(cursor.budget.maxCycles);
  expect(replay.budget.lastProgress).toBe(cursor.budget.lastProgress);

  const retryKey = "invoke-human-1.l2.director.d1";
  if (mode === "before-dispatch") {
    const retryRequest = (owner: typeof host) => {
      const request = owner.calls.find(call => call.key === retryKey)!;
      return { ...request, cwd: "<root>", task: request.task.replaceAll(owner.root, "<root>")
        .replace(/("ledgerPath":"[^"]+","head":)"[a-f0-9]{64}"/, '$1"<ledger-head>"')
        .replace(/(CURRENT BACKLOG DIGEST: )"[a-f0-9]{64}"/, '$1"<backlog-digest>"') };
    };
    expect(retryRequest(host)).toEqual(retryRequest(uninterrupted));
  }
  const demandRing = (owner: typeof host) => {
    const saved = owner.current();
    const { store, scope } = executeStore(owner.root, saved.invocation, false, saved.epoch);
    const advance = store.readRecords(scope, saved.head).records.find(row =>
      row.opKey === "operation:invoke-human-1.l2.nextAdvance");
    const { observations } = (advance!.body as { request: { demand: { observations: unknown } } }).request.demand;
    expect(observations).toMatchObject([{ loop: 2, ref: { key: "invoke-human-1.l2.demand-observation" } }]);
    return JSON.stringify(observations).replaceAll(owner.root, "<root>");
  };
  expect(demandRing(host)).toBe(demandRing(uninterrupted));
  // Separate roots bind different backlog/ledger digests. Compare the demand payload
  // itself across roots and the entire redispatched request within the same root.
  for (const key of [retryKey, "invoke-human-1.l3.director"]) {
    const prompts = [host, uninterrupted].map(owner =>
      owner.calls.find(call => call.key === key)!.task.match(/^PREVIOUS OBSERVATIONS AND EXACT ORIGINAL SOURCES: (.+)$/m)![1]!
        .replaceAll(owner.root, "<root>"));
    expect(prompts[0]).toBe(prompts[1]);
  }

  async function run(interrupt: boolean) {
    const host = fixture(undefined, { taskCount: 0, findings: true, retainSnapshots: false });
    const retryKey = "invoke-human-1.l2.director.d1";
    const inspectorKey = "invoke-human-1.l2.recover1";
    const rejectedKey = inspector ? inspectorKey : retryKey;
    const backlog = path.join(host.root, ".pitako/backlog/spec.json");
    let before: string | undefined;
    let nextDirector: ReturnType<typeof host.current> | undefined;
    host.setRespond((request, normal) => {
      if (request.key === "invoke-human-1.l3.director") {
        nextDirector = copy(host.current());
        // The comparison ends at the next director's input. Only the resumed
        // run needs to perform the final closing phase and prove completion.
        if (!interrupt) host.setFailSave(() => true);
      }
      if (request.key === "invoke-human-1.l2.selection") before = readFileSync(backlog, "utf8");
      if (request.key === retryKey) {
        expect(readFileSync(backlog, "utf8")).toBe(before!);
        expect(request.task).toContain("PREVIOUS SELECTION REJECTED: Selected task must be pending");
        expect(host.current().loop.attempt).toBeNull();
      }
      if (request.key === "invoke-human-1.l2.selection.d1") {
        expect(JSON.parse(request.task).key).toBe(request.key);
        expect(readFileSync(backlog, "utf8")).toBe(before!);
      }
      if (request.key === inspectorKey)
        return host.result(request, { status: "recovered", reason: "Exact original plan", original: host.plan(),
          workerResult: null, originalAvailable: true, binding: "absent", comparison: "only-original", provenance: ["/native/plan"] });
      const result = request.key === retryKey ? host.result(request, host.plan()) : normal();
      if (request.key === retryKey && inspector) delete result.structuredOutput;
      if (request.key === "invoke-human-1.l1.review.director-synthesis") {
        result.structuredOutput.screening.verdict = "material-gaps";
        result.structuredOutput.screening.reason = "Required parser branch missing";
        result.structuredOutput.screening.assessments.forEach((entry: any) => { entry.material = true; });
      }
      if (request.key === "invoke-human-1.l2.compliance") return gaps(result);
      if (request.key === "invoke-human-1.l2.director") result.structuredOutput.select = "unknown";
      return result;
    });
    if (!interrupt) {
      // The control compares workflow output; only the cut needs native admission.
      const outcome = await host.execute();
      expect(outcome.status, outcome.reason).toBe("partial");
      if (!nextDirector) throw new Error("Control never reached the next director");
      return { host, cursor: host.current(), nextDirector };
    }
    if (mode === "before-dispatch") host.setSaveObserver((value: any) => {
      if (value.action.kind !== "launched" || value.action.key !== retryKey || value.action.runId !== null) return;
      host.setFailSave(() => true);
      throw new Error("Controlled cut after saving the retry director launch");
    });
    else host.setLaunchRespond((request, normal) => {
      if (request.key !== rejectedKey) return normal();
      const error = new RunFanoutLimitError({ code: "RUN_FANOUT_LIMIT", path: `workflow[${rejectedKey}]`,
        used: 64, limit: 64, requested: 1, remaining: 0 }).message;
      return { key: rejectedKey, ok: false, error, output: error, artifactPaths: [] };
    });
    const interrupted = await host.executeNative();
    expect(interrupted.status, interrupted.reason).toBe(mode === "before-dispatch" ? "partial" : "budget-exhausted");
    const cursor = copy(host.current());
    expect(cursor.action).toMatchObject({ kind: "launched", key: rejectedKey, runId: null });
    expect(cursor.budget.rejectedKeys).toEqual(mode === "before-dispatch" ? [] : [canonicalDigest(rejectedKey)]);
    expect(host.native.get(rejectedKey)?.runId).toBeUndefined();
    const { store, scope } = executeStore(host.root, cursor.invocation, false, cursor.epoch);
    expect(store.readRecords(scope, cursor.head).records.at(-1)).toMatchObject({
      kind: "review-originals", opKey: "review-originals:invoke-human-1.l2.demandOriginals",
    });
    const earlier = host.launches.map(call => call.key).filter(key => key !== rejectedKey);
    const rejected = host.launches.find(call => call.key === rejectedKey);
    expect(Boolean(rejected)).toBe(mode !== "before-dispatch");
    host.setLaunchRespond();
    host.setSaveObserver(undefined);
    host.setFailSave();
    host.setLimit(cursor.budget.maxCycles + 1);
    const offset = host.launches.length;
    const resumed = await host.executeNative();
    expect(resumed.status, resumed.reason).toBe("complete");
    expect(host.current().budget.rejectedKeys).toEqual([]);
    const launched = host.launches.slice(offset);
    expect(launched.some(call => earlier.includes(call.key))).toBe(false);
    const retryLaunches = launched.filter(call => call.key === rejectedKey);
    expect(retryLaunches).toHaveLength(1);
    if (rejected) expect(retryLaunches[0]).toEqual(rejected);
    expect(launched.slice(0, 2).map(call => call.key)).toEqual([`${retryKey}.advance-replay.r1`, rejectedKey]);
    expect(host.calls.filter(call => call.key === "invoke-human-1.l2.demandOriginals")).toHaveLength(1);
    expect(host.calls.filter(call => call.key === "invoke-human-1.l2.demand-observation")).toHaveLength(1);
    expect(host.calls.filter(call => call.agent === "pitako.execution-director" && call.key.startsWith("invoke-human-1.l2.")).map(call => call.key))
      .toEqual(["invoke-human-1.l2.director", retryKey]);
    if (!nextDirector) throw new Error("Replay never reached the next director");
    return { host, cursor, nextDirector };
  }
});

test("a second rejection closes gaps with both diagnostics and no third director", async () => {
  const host = fixture(); host.setLimit(1);
  host.setRespond((request, normal) => {
    const result = (request.key.endsWith(".director.d1") ? host.result(request, host.plan()) : normal());
    if (request.key === first) result.structuredOutput.select = "unknown";
    if (request.key === retry) result.structuredOutput.changes[0].task.title = "";
    return result;
  });
  const outcome = await host.executeNative();
  expect(outcome.status, outcome.reason).toBe("partial");
  expect(host.current().loop).toMatchObject({ outcome: "gaps", attempt: null });
  expect(host.history()[0]).toMatchObject({ outcome: "gaps", plan: { stage: "rejected",
    rejection: { diagnostic: expect.any(String), previous: { diagnostic: "Selected task must be pending", rejectedRef: { key: first } } } } });
  expect(host.history()[0].plan.rejection.diagnostic).not.toBe("Selected task must be pending");
  expect(host.calls.filter(call => call.agent === "pitako.execution-director").map(call => call.key)).toEqual([first, retry]);
  expect(host.calls.filter(call => call.agent === "pitako.worker")).toEqual([]);
  expect(existsSync(path.join(host.root, ".pitako/backlog/spec.json"))).toBe(false);
});

test("retry diagnostic is bounded before persistence and delivery", async () => {
  const host = fixture(); host.setLimit(1);
  const diagnostic = "invalid ".repeat(500);
  host.setRespond((request, normal) => {
    if (request.key === selection) return { ...host.result(request, {}), ok: false, output: JSON.stringify({ error: "loop-io", selectionRejected: true, reason: diagnostic }) };
    if (request.key === retry) {
      expect(request.task).toContain(diagnostic.slice(0, 2000));
      expect(request.task).not.toContain(diagnostic);
    }
    return (request.key.endsWith(".director.d1") ? host.result(request, host.plan()) : normal());
  });
  const outcome = await host.executeNative();
  expect(outcome.status, outcome.reason).toBe("partial");
  const cursor = host.current();
  const { store, scope } = executeStore(host.root, cursor.invocation, false, cursor.epoch);
  const row = store.readRecords(scope, cursor.head).records.find(row => row.opKey === "operation:invoke-human-1.l1.selectionIO.d1");
  expect(row?.body).toMatchObject({ request: { rejectionArchive: { previous: {
    diagnostic: diagnostic.slice(0, 2000), rejectedRef: { key: first },
  } } } });
});

test.each(["complete", "stopped", "interrupted"])("retry intention replay preserves %s status without redispatching the director", async state => {
  const host = fixture();
  host.setRespond((request, normal) => {
    const result = (request.key.endsWith(".director.d1") ? host.result(request, host.plan()) : normal());
    if (request.key === first) result.structuredOutput.select = "unknown";
    return result;
  });
  cutAt(host, value => value.action.kind === "launched" && value.action.key === retry && value.action.runId !== null);
  const outcome = await host.executeNative();
  expect(outcome.status, outcome.reason).toBe("partial");
  expect(host.current().action).toMatchObject({ kind: "launched", key: retry, runId: null });
  host.setFailSave();
  let barrier = state !== "complete";
  host.setStatus(ref => {
    if (ref === retry && barrier) return { ok: false, output: `Run: ${retry}\nState: ${state}`, results: [] };
    const native = host.native.get(ref);
    return copy(native ? { ...native, output: `Run: ${native.runId}\nState: complete` } : { ok: true, output: "", results: [] });
  });
  const before = copy(host.current()), launches = host.launches.length;
  const resumed = await host.executeNative();
  if (barrier) {
    expect(resumed.status, resumed.reason).toBe("cancelled");
    expect(resumed.reason).toContain(state);
    const held = copy(host.current());
    expect(held.hostHalt).not.toBeNull();
    expect({ ...held, hostHalt: null }).toEqual(before);
    barrier = false;
    const observed = host.statusCalls.length;
    const relaunched = await host.executeNative();
    expect(relaunched.status).toBe(resumed.status);
    expect(relaunched.reason).toBe(resumed.reason);
    expect(relaunched.loopReport.halt).toEqual(resumed.loopReport.halt);
    expect(host.current()).toEqual(held);
    expect(host.launches).toHaveLength(launches);
    expect(host.statusCalls).toHaveLength(observed);
    return;
  }
  expect(resumed.status, resumed.reason).toBe("complete");
  expect(host.calls.filter(call => call.key === retry)).toHaveLength(1);
  expect(host.statusCalls).toContain(retry);
  expect(host.calls.filter(call => call.key === selection + ".d1")).toHaveLength(1);
});

test.each(["authority", "binding", "backlog-conflict", "final-requirement", "replay-after-write"])("%s rejection is not retried", async mode => {
  const host = fixture(); host.setLimit(1);
  host.setRespond((request, normal) => {
    const result = (request.key.endsWith(".director.d1") ? host.result(request, host.plan()) : normal());
    if (request.key === first && mode === "authority") result.agent = "pitako.worker";
    if (request.key === first && mode === "binding") {
      result.structuredOutput.reason = "";
      result.output = JSON.stringify({ ...result.structuredOutput, reason: "different binding" });
    }
    if (request.key === selection && !["authority", "binding"].includes(mode))
      return { ...result, ok: false, output: JSON.stringify({ error: "loop-io", selectionRejected: mode === "backlog-conflict",
        reason: mode === "backlog-conflict" ? "backlog-conflict: controlled" : mode === "final-requirement"
          ? "Final phase requires non-empty acceptance commands" : "backlog-conflict: controlled (replay differs)" }) };
    return result;
  });
  const outcome = await host.executeNative();
  expect(outcome.status, outcome.reason).toBe("blocked");
  expect(directorKeys(host)).toEqual([first]);
  expect(host.calls.some(call => call.agent === "pitako.worker")).toBe(false);
});

test("replay-after-write selection rejection closes gaps without a director retry", async () => {
  const host = fixture(); host.setLimit(1);
  const reason = "Acceptance exception loader: humanRef 7 is not a current HUMAN of this topic";
  host.setRespond((request, normal) => {
    const result = (request.key.endsWith(".director.d1") ? host.result(request, host.plan()) : normal());
    if (request.key === selection)
      return { ...result, ok: false, output: JSON.stringify({ error: "loop-io", selectionRejected: true, replayRejected: true, reason }) };
    return result;
  });
  const outcome = await host.executeNative();
  expect(outcome.status, outcome.reason).toBe("partial");
  expect(host.current().loop).toMatchObject({ outcome: "gaps" });
  expect(host.history()[0]).toMatchObject({ outcome: "gaps", plan: { stage: "rejected", rejection: { diagnostic: reason } } });
  expect(host.history()[0].plan.rejection).not.toHaveProperty("previous");
  expect(directorKeys(host)).toEqual([first]);
  expect(host.calls.some(call => call.key === selection + ".d1")).toBe(false);
  expect(host.calls.some(call => call.agent === "pitako.worker")).toBe(false);
});

test.each(["stopped", "permission"])("retry preserves %s barriers", async mode => {
  const host = fixture();
  host.setRespond((request, normal) => {
    if (request.key === retry) {
      if (mode === "permission") throw Error("Blocked by pi-subagents permission rule: 'run' is denied.");
      return { ...(request.key.endsWith(".director.d1") ? host.result(request, host.plan()) : normal()), ok: false, stopped: true };
    }
    const result = (request.key.endsWith(".director.d1") ? host.result(request, host.plan()) : normal());
    if (request.key === first) result.structuredOutput.select = "unknown";
    return result;
  });
  const outcome = await host.executeNative();
  expect(outcome.status, outcome.reason).toBe(mode === "stopped" ? "cancelled" : "blocked");
  expect(host.calls.filter(call => call.key === retry)).toHaveLength(1);
  expect(host.calls.some(call => call.key === selection + ".d1")).toBe(false);
  expect(host.calls.some(call => call.agent === "pitako.worker")).toBe(false);
});
