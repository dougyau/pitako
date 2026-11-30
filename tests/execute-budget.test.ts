import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PitakoStore, StoreError } from "../extensions/pitako-store.ts";
import { SPEC_SECTIONS } from "../extensions/spec-plans.ts";
import { ACCEPTANCE_HISTORY_ENTRIES_MAX, ACCEPTANCE_HISTORY_MAX, FINAL_ACCEPTANCE_COUNT_MAX, FINAL_ACCEPTANCE_MAX, GATE_TASK_MAX, SELECTED_TASK_MAX, SETTLEMENT_REMAINING_UNITS,
  continuationBytes, selectedTaskBudgetBytes, throwContinuationBudget } from "../skills/execute/budget.ts";
import { inspect } from "../skills/execute/inspect.ts";
import { executeScope, isLedgerIntegrityError } from "../skills/execute/ledger.mjs";
import { apply, backlogPath, readBacklog, validateBacklog, type AcceptanceHistory, type Backlog, type Command } from "../skills/execute/loop.ts";
import { executeControllerFixture, nativeRunId } from "./fixtures/execute-workflow.ts";

const { fixture } = executeControllerFixture();

function backlogWithGates(gates: Command[]): Backlog {
  return { version: 1, specId: "spec", authority: { specDigest: "a".repeat(64), amendmentDigests: [] },
    acceptance: [], acceptanceHistory: [], lastApplied: null,
    tasks: [{ id: "one", goal: "Implement one", expectedResult: "Observable result", status: "pending",
      origin: { kind: "spec", ref: "spec" }, specRefs: ["1"], dependsOn: [], gates,
      metric: null, parent: null, remaining: "", progress: { nonImproving: 0, last5: [] }, history: [] }] };
}

test("validateBacklog measures the complete gate definition array in UTF-8 bytes", () => {
  const gate = { id: "focused", command: "", cwd: ".", timeoutMs: 1000, verifies: [1] };
  const available = GATE_TASK_MAX - Buffer.byteLength(JSON.stringify([gate]));
  gate.command = "é".repeat(Math.floor(available / 2)) + "x".repeat(available % 2);
  const backlog = backlogWithGates([gate]);
  expect(Buffer.byteLength(JSON.stringify(backlog.tasks[0]!.gates))).toBe(GATE_TASK_MAX);
  expect(() => validateBacklog(backlog)).not.toThrow();

  gate.command += "x";
  expect(() => validateBacklog(backlog)).toThrow(expect.objectContaining({
    code: "execute-continuation-budget:backlog",
    message: expect.stringContaining(`use ${GATE_TASK_MAX + 1} UTF-8 bytes`),
  }));
  gate.command = gate.command.slice(0, -1);
  backlog.tasks[0]!.gates.push({ ...gate, id: "second", command: "true" });
  expect(() => validateBacklog(backlog)).toThrow(expect.objectContaining({
    code: "execute-continuation-budget:backlog",
  }));
});

test("validateBacklog admits persisted final acceptance over the definition byte budget", () => {
  const backlog = backlogWithGates([]);
  const exception = { humanRef: 1, reason: "Waive the optional check\n" };
  backlog.acceptance = [{ id: "full", command: "true # ", cwd: "." },
    { id: "optional", command: "false", cwd: "/project/é", exception }];
  const room = FINAL_ACCEPTANCE_MAX - Buffer.byteLength(JSON.stringify(backlog.acceptance));
  backlog.acceptance[0]!.command += "é".repeat(Math.floor(room / 2)) + "x".repeat(room % 2);
  expect(Buffer.byteLength(JSON.stringify(backlog.acceptance))).toBe(FINAL_ACCEPTANCE_MAX);
  expect(() => validateBacklog(backlog)).not.toThrow();

  exception.reason += "x";
  expect(Buffer.byteLength(JSON.stringify(backlog.acceptance))).toBe(FINAL_ACCEPTANCE_MAX + 1);
  expect(() => validateBacklog(backlog)).not.toThrow();
});

test("validateBacklog caps acceptance history by entries and full serialized UTF-8 bytes", () => {
  const backlog = backlogWithGates([]);
  const entry: AcceptanceHistory = { invocation: "budget", loop: 1, kind: "init",
    reason: "Why", digest: "a".repeat(64) };
  backlog.acceptanceHistory = Array.from({ length: ACCEPTANCE_HISTORY_ENTRIES_MAX }, () => ({ ...entry }));
  const room = ACCEPTANCE_HISTORY_MAX - Buffer.byteLength(JSON.stringify(backlog.acceptanceHistory));
  backlog.acceptanceHistory[0]!.reason += "é".repeat(Math.floor(room / 2)) + "x".repeat(room % 2);
  expect(Buffer.byteLength(JSON.stringify(backlog.acceptanceHistory))).toBe(ACCEPTANCE_HISTORY_MAX);
  expect(() => validateBacklog(backlog)).not.toThrow();
  backlog.acceptanceHistory[0]!.reason += "x";
  expect(() => validateBacklog(backlog)).toThrow(expect.objectContaining({
    code: "execute-continuation-budget:backlog", message: expect.stringContaining(`${ACCEPTANCE_HISTORY_MAX + 1} UTF-8 bytes`),
  }));
  backlog.acceptanceHistory = Array.from({ length: ACCEPTANCE_HISTORY_ENTRIES_MAX + 1 }, () => entry);
  expect(() => validateBacklog(backlog)).toThrow(expect.objectContaining({
    code: "execute-continuation-budget:backlog", message: expect.stringContaining(`${ACCEPTANCE_HISTORY_ENTRIES_MAX + 1} entries`),
  }));
});

test.each(["gates", "task", "acceptance"] as const)("fresh admission distinguishes oversized %s without creating the store", async field => {
  const { root } = fixture(`---\npitako-spec: 1\nid: spec\nstatus: complete\n---\n${SPEC_SECTIONS.map(title =>
    `## ${title}\nAgreed ${title}.\n`).join("\n")}`);
  const file = backlogPath(root, "spec");
  mkdirSync(path.dirname(file), { recursive: true });
  const backlog = backlogWithGates([{ id: "focused", command: "true", cwd: ".", timeoutMs: 1000 }]);
  const task = backlog.tasks[0]!;
  if (field === "gates") task.gates[0]!.command = "x".repeat(GATE_TASK_MAX + 1);
  else if (field === "task") {
    task.progress.stalls = 0;
    const room = SELECTED_TASK_MAX - selectedTaskBudgetBytes(task);
    task.goal += "é".repeat(Math.floor(room / 2)) + "x".repeat(room % 2);
    expect(selectedTaskBudgetBytes(task)).toBe(SELECTED_TASK_MAX);
    expect(() => validateBacklog(backlog)).not.toThrow();
    task.goal += "x";
  } else backlog.acceptance = Array.from({ length: FINAL_ACCEPTANCE_COUNT_MAX + 1 },
    (_, i) => ({ id: `acceptance-${i}`, command: "true", cwd: "." }));
  const bytes = JSON.stringify(backlog);
  writeFileSync(file, bytes);
  const response = JSON.parse(await inspect([root, "spec", "", "admission", JSON.stringify({
    missionId: "mission", missionPath: path.join(root, "mission.json"), invocation: "budget", sourceRefs: [], amendments: [],
    admission: { sourceRefs: [], agentDir: path.join(root, "agent") },
  })]));
  if (field === "acceptance") {
    expect(response).toMatchObject({ admission: { maxCycles: expect.any(Number) } });
    expect(response).not.toHaveProperty("storeFailure");
  } else {
    expect(response).toMatchObject({ storeFailure: { code: "execute-continuation-budget:backlog" } });
    expect(response).not.toHaveProperty("admission");
  }
  expect(existsSync(new PitakoStore(root).file)).toBe(false);
  expect(readFileSync(file, "utf8")).toBe(bytes);
});

test("a task admitted at the selected-task cap retains director history and settles a failed gate at the cap", () => {
  const { root } = fixture();
  const backlog = backlogWithGates([{ id: "focused", command: "false", cwd: ".", timeoutMs: 1000 }]);
  const task = backlog.tasks[0]!;
  task.title = "Original task";
  backlog.acceptance = [{ id: "full", command: "true", cwd: "." }];
  const directorReason = "The director changed the task direction. ".padEnd(2300, "r");
  task.history = [{ invocation: "earlier", loop: 1, event: "add", reason: directorReason }];
  const sample = { fingerprint: "a".repeat(64), value: null, best: 0, gatesPassed: 0, gatesTotal: 1 };
  task.progress = { nonImproving: 2, stalls: 0, last5: Array(4).fill(sample) };
  task.goal += "g".repeat(SELECTED_TASK_MAX - selectedTaskBudgetBytes(task));
  expect(selectedTaskBudgetBytes(task)).toBe(SELECTED_TASK_MAX);
  const file = backlogPath(root, "spec");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(backlog));
  const position = { root, specId: "spec", invocation: "budget", loop: 1, authority: backlog.authority };
  const selection = apply({ ...position, key: "select", expectedDigest: readBacklog(root, "spec").digest,
    director: { select: task.id, reason: "Select task", changes: [{
      kind: "update", id: task.id, patch: { title: "Retitled task" }, reason: directorReason,
    }] } });
  expect(selection.selected?.history.at(-1)).toMatchObject({ event: "update", reason: directorReason });
  expect(continuationBytes(selection.selected)).toBeGreaterThan(7300);

  const last5 = [...task.progress.last5, { ...sample, fingerprint: "b".repeat(64) }];
  const remaining = "\x01".repeat(SETTLEMENT_REMAINING_UNITS);
  const diagnosis = "Three consecutive non-improving attempts; return the task to the director.";
  const settled = apply({ ...position, key: "settlement", settle: true, expectedDigest: selection.digest,
    progress: { taskId: task.id, progress: { nonImproving: 3, last5 }, remaining },
    director: { select: null, changes: [], reason: diagnosis } });
  const saved = readBacklog(root, "spec");
  expect(saved.digest).toBe(settled.digest);
  expect(saved.backlog?.tasks[0]).toMatchObject({ status: "pending", remaining, progress: { nonImproving: 3, stalls: 1, last5 },
    history: [...selection.selected!.history, { invocation: "budget", loop: 1, event: "stall", reason: diagnosis,
      definitionDigest: expect.stringMatching(/^[a-f0-9]{64}$/) }] });
  expect(selectedTaskBudgetBytes(saved.backlog!.tasks[0]!)).toBe(SELECTED_TASK_MAX);
});

test("a continuation budget StoreError is neither retried as busy nor quarantined as corruption", () => {
  const store = new PitakoStore(fixture().root);
  const scope = "exec:budget.e0", digest = "a".repeat(64);
  const first = store.commit(scope, null, "admission", digest, () => ({ kind: "admission", body: {} }), { admit: true });
  if (first.outcome !== "appended") throw new Error(`Expected admission, got ${first.outcome}`);
  const before = store.readRecords(scope);
  let attempts = 0;
  const append = () => store.commit(scope, first.head, "baseline", digest, () => {
    attempts++;
    // Diagnostic text is not a SQLite or Ledger error when the typed code says otherwise.
    throwContinuationBudget("baseline", "Ledger publication conflict; not a database; database is locked");
  });
  let caught: unknown;
  try { append(); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(StoreError);
  expect(caught).toMatchObject({ code: "execute-continuation-budget:baseline" });
  expect((caught as StoreError).recovery).toBeUndefined();
  expect(isLedgerIntegrityError(caught)).toBe(false);
  expect(attempts).toBe(1);
  expect(store.readRecords(scope, undefined, true)).toEqual(before);
});

test("an oversized selection halts the workflow before workers, without retry or relaunch", async () => {
  const host = fixture();
  const store = new PitakoStore(host.root), scope = executeScope("human-1");
  let before: ReturnType<PitakoStore["readRecords"]> | undefined;
  host.setLaunchRespond((request, normal) => {
    if (request.key !== "invoke-human-1.l1.selectionIO") return normal();
    before = store.readRecords(scope);
    // Let the real loop-io admission boundary handle the selection, not the fixture's grouped steps.
    const child = spawnSync("node", [path.resolve("skills/execute/loop-io.mjs")], {
      cwd: host.root, input: request.task, encoding: "utf8", timeout: 4000,
    });
    if (child.error) throw child.error;
    return { ok: child.status === 0, key: request.key, agent: request.agent, runId: nativeRunId(request.key),
      output: child.stdout, results: [{ exitCode: child.status ?? -1 }] };
  });
  host.setRespond((request, normal) => {
    if (request.agent !== "pitako.execution-director") return normal();
    const plan = host.plan();
    const change = plan.changes[0];
    if (!change || !("task" in change)) throw new Error("Expected a new backlog task");
    change.task.gates[0]!.command = "x".repeat(GATE_TASK_MAX + 1);
    return host.result(request, plan);
  });
  const blocked = { status: "blocked", code: "execute-continuation-budget:backlog" };
  const first = await host.executeNative();
  expect(first, first.reason).toMatchObject(blocked);
  expect(first.reason).toContain("Task change1 gate definitions");
  expect(host.launches.filter(call => call.key.includes(".selectionIO")).map(call => call.key))
    .toEqual(["invoke-human-1.l1.selectionIO"]);
  expect(host.launches.some(call => call.agent === "pitako.worker")).toBe(false);
  expect(host.gateExecutions()).toBe(0);
  expect(readBacklog(host.root, "spec").backlog).toBeNull();
  expect(before?.head).toBeDefined();
  expect(store.readRecords(scope)).toEqual(before!);
  const launched = host.launches.length;
  const current = host.current();
  const replay = await host.executeNative();
  expect(replay, replay.reason).toMatchObject({ ...blocked, reason: first.reason });
  expect(host.launches).toHaveLength(launched);
  expect(host.current()).toEqual(current);
  expect(store.readRecords(scope)).toEqual(before!);
});
