import * as loopOperations from "../skills/execute/loop.ts";
import { beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadSkills, formatSkillsForPrompt, parseFrontmatter, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerAgent } from "pi-subagents/agents";
import { loadPromptTemplates, expandPromptTemplate } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/prompt-templates.js";
import { resolveWorkflowResource } from "../node_modules/pi-subagents/src/workflows/workflow-resources.js";
import { consumeWorkflowResourcePermit } from "../node_modules/pi-subagents/src/shared/workflow-child-permit.js";
import { runWorkflowScript, validateWorkflowScript, type WorkflowScriptChildResult } from "../node_modules/pi-subagents/src/workflows/scripted-workflow.js";
import { validateStructuredOutputValue } from "../node_modules/pi-subagents/src/runs/shared/structured-output.js";
import { buildExternalCliPrompt } from "../node_modules/pi-subagents/src/runs/shared/external-cli-runner.js";
import { formatAcceptancePrompt, resolveEffectiveAcceptance } from "../node_modules/pi-subagents/src/runs/shared/acceptance.js";
import { resolvePiLaunchToolPlan } from "../node_modules/pi-subagents/src/runs/shared/child-tool-plan.js";
import { discoverAgents, discoverAgentsAll } from "../node_modules/pi-subagents/src/agents/agents.js";
import { resolveSkills } from "../node_modules/pi-subagents/src/agents/skills.js";
import { buildEffectiveSystemPrompt } from "../node_modules/pi-subagents/src/runs/shared/effective-system-prompt.js";
import { handleManagementAction } from "../node_modules/pi-subagents/src/agents/agent-management.js";
import { handleMissionAction } from "../node_modules/pi-subagents/src/missions/actions.js";
import { captureBaseline, captureCheckpoint, restoreCheckpoint, sealCheckpoint } from "../extensions/execute-checkpoint.ts";
import { executeMaxCycles } from "../extensions/execute-settings.ts";
import { EXECUTE_STATE_VERSION } from "../extensions/execute-state.ts";
import { readExecuteIntentContext } from "../extensions/execute-intent.ts";
import { readExecuteAdmission } from "../extensions/execute-progress.ts";
import registerPlanExecute, { analysisResource, executionResource } from "../extensions/plan-execute.ts";
import { verifyGate } from "../extensions/access-receipts.mjs";
import { PitakoStore } from "../extensions/pitako-store.ts";
import { saveReview } from "../skills/review/store-io.mjs";
import { canonicalDigest } from "../extensions/canonical.mjs";
import { profileNote } from "../extensions/profile.ts";
import { DEFAULT_SKILL_NAMES } from "../extensions/catalog.ts";
import { checkoutEvidence, digest, MAX_SPEC_BYTES, preliminarySpec, SPEC_SECTIONS, validateSpec } from "../extensions/spec-plans.ts";
import { controlledWorkflow, planExecute, checkout, synchronousHostRelease, read, assignmentSpec, missionFiles, resourceWithAgentDir, childResponse, realCheckoutCompositionFixture, nativeCheckpointFixture } from "./fixtures/plan-execute-composition.ts";
import { intercomStructuredOutputRejection, structuredOutputLane, structuredOutputReceiptCases, structuredOutputRejection } from "./fixtures/structured-output-receipts.ts";
import { PITAKO_LOOP_OPERATIONS, pitakoAgentFamily, pitakoLoopAgent } from "../skills/agent-names.mjs";

const composition = realCheckoutCompositionFixture();
const { execFileSync } = composition;
const deterministicScripts = composition.scripts;
const { roots, disposers, workflowSettlements, checkpointCancellations, settleWorkflows, checkpointLifecycle, repository } = composition;
const native = composition.runtime;
const nodeNative = nativeCheckpointFixture(composition);
// The retained review replay has no worker and does not load a checkpoint tool.
beforeAll(() => nodeNative.startNativeCheckpoint({ native: true, extension: false }));
const { startNativeCheckpoint, nativeCheckpointCase, nativeCheckpointInput } = native;

function linkedWorktrees(main: string, siblings: string[]) {
  const members = [main, ...siblings];
  const worktrees = members.map(root => `worktree ${root}\0HEAD ${"1".repeat(40)}\0branch refs/heads/${path.basename(root)}\0\0`).join("");
  for (const root of members) composition.fake.fakeRepo(root, { commonDir: path.join(main, ".git"), worktrees });
}

describe("plan/execute packaged composition", () => {
  // SDK/Node loader preparation is file-owned setup, not checkpoint-case work.
  beforeAll(async () => { if (!native.nativeCheckpoint) await startNativeCheckpoint(); });

  test.each(["complete", "failure", "cancel"])("checkpoint lifecycle settlement observes exit, streams and continuation: %s", async mode => {
    const root = repository(), marker = path.join(root, "ready"), release = path.join(root, "released");
    let ready!: () => void;
    const started = new Promise<void>(resolve => { ready = resolve; });
    const watcher = watch(root, (_event, name) => { if (name === "ready") ready(); });
    const child = Bun.spawn(["node", "-e", `
      ${synchronousHostRelease(release)}
      const fs=require('node:fs');
      fs.writeSync(1,'owned stdout');fs.writeSync(2,'owned stderr');
      fs.writeFileSync(process.argv[1],'ready');
      process.stdin.once('data',()=>{fs.writeFileSync(process.argv[2],'finished');process.exit(${mode === "failure" ? 7 : 0});});
    `, marker, path.join(root, "finished")], { cwd: root, env: { ...process.env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    let continuations = 0;
    const primary = new Error("Controlled checkpoint child failed");
    const lifecycle = checkpointLifecycle(child, ([exit]) => {
      continuations++;
      expect(existsSync(root)).toBe(true);
      if (exit !== 0) throw primary;
      expect(readFileSync(path.join(root, "finished"), "utf8")).toBe("finished");
    }, { marker: release, roots: [root] });
    try {
      await started;
      if (mode === "cancel") await settleWorkflows();
      else child.stdin.write("finish");
      child.stdin.end();
      if (mode === "complete") await lifecycle.result;
      else if (mode === "failure") {
        let failure: unknown;
        try { await lifecycle.result; } catch (error) { failure = error; }
        expect(failure).toBe(primary);
      } else expect(await lifecycle.result).toBeUndefined();
      await lifecycle.settled;
      const [exit, stdout, stderr] = await lifecycle.observed;
      expect(exit).toBe(mode === "complete" ? 0 : mode === "failure" ? 7 : 143);
      expect(stdout).toBe("owned stdout"); expect(stderr).toBe("owned stderr");
      expect(child.signalCode).toBeNull();
      expect(child.exitCode).toBe(exit);
      expect(checkpointCancellations.size).toBe(0);
      expect(readFileSync(release, "utf8")).toBe("released");
      expect(continuations).toBe(mode === "cancel" ? 0 : 1);
      rmSync(root, { recursive: true });
      // The registered teardown join cannot run a consumer against deleted roots.
      await lifecycle.settled;
      expect(continuations).toBe(mode === "cancel" ? 0 : 1);
    } finally {
      watcher.close();
      lifecycle.cancel();
      await lifecycle.settled;
    }
  });

  test("checkpoint lifecycle settlement waits for an owned synchronous host before cleanup", async () => {
    const root = repository(), marker = path.join(root, "ready"), finished = path.join(root, "finished"),
      release = path.join(root, "released");
    let ready!: () => void;
    const started = new Promise<void>(resolve => { ready = resolve; });
    const watcher = watch(root, (_event, name) => { if (name === "ready") ready(); });
    const host = `
      const fs=require('node:fs');
      fs.writeFileSync(${JSON.stringify(marker)},'ready');
      process.stdin.once('data',()=>{fs.writeFileSync(${JSON.stringify(finished)},'settled host');console.log('host settled');});
    `;
    const child = Bun.spawn(["node", "-e", `
      ${synchronousHostRelease(release)}
      hostPending = true;
      const output=require('node:child_process').execFileSync('node',['-e',${JSON.stringify(host)}],
        {stdio:['inherit','pipe','pipe'],encoding:'utf8'});
      hostPending = false;
      process.stdout.write(output);process.stderr.write('outer settled');
      setImmediate(()=>{});
    `], { cwd: root, env: { ...process.env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    let continuations = 0;
    const lifecycle = checkpointLifecycle(child, () => { continuations++; }, { marker: release, roots: [root] });
    try {
      await started;
      lifecycle.cancel();
      expect(existsSync(finished)).toBe(false);
      expect(existsSync(release)).toBe(false);
      expect(existsSync(root)).toBe(true);
      child.stdin.write("release host"); child.stdin.end();
      expect(await lifecycle.result).toBeUndefined();
      const [exit, stdout, stderr] = await lifecycle.observed;
      await lifecycle.settled;
      expect(exit).toBe(143);
      expect(stdout).toBe("host settled\n"); expect(stderr).toBe("outer settled");
      expect(readFileSync(finished, "utf8")).toBe("settled host");
      expect(readFileSync(release, "utf8")).toBe("released");
      expect(continuations).toBe(0); expect(checkpointCancellations.size).toBe(0);
      rmSync(root, { recursive: true });
      await lifecycle.settled;
      expect(continuations).toBe(0);
    } finally {
      watcher.close();
      child.stdin.end();
      lifecycle.cancel();
      await lifecycle.settled;
    }
  });

  test("checkpoint lifecycle settlement retains roots without a descendant release witness", async () => {
    const root = repository(), release = path.join(root, "released");
    const primary = new Error("Controlled host failure");
    const child = Bun.spawn(["node", "-e", `
      ${synchronousHostRelease(release)}
      hostPending = true;
      process.exit(7);
    `], { cwd: root, env: { ...process.env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const lifecycle = checkpointLifecycle(child, ([exit]) => {
      expect(exit).toBe(7);
      throw primary;
    }, { marker: release, roots: [root] });
    try {
      await expect(lifecycle.result).rejects.toBe(primary);
      await lifecycle.settled;
      expect(roots).not.toContain(root);
      expect(existsSync(root)).toBe(true);
      expect(existsSync(release)).toBe(false);
    } finally {
      lifecycle.cancel();
      await lifecycle.settled;
      // This controlled child launched no descendants; its exit establishes release.
      rmSync(root, { recursive: true, force: true });
    }
  });

  describe("retained Node recovery wiring", () => {
    let finish: () => Promise<void>;
    beforeAll(async () => { finish = await prepareRetainedRecovery("clear"); });
    test("bound admission recovery admits retained rephrased screening: clear", () => finish());
  });
  test("bound admission recovery admits retained rephrased screening: material-gaps", () =>
    composition.ownWorkflow(async () => (await prepareRetainedRecovery("material-gaps"))()));

  test.each(["native", "file", "pending", "unknown-settlement", "conflict", "missing", "wrong-association", "changed-after-capture", "persistence"])(
    "bound admission recovery reconciles exact retained query: %s", mode =>
      composition.ownWorkflow(async () => (await prepareRetainedRecovery("query", mode))()));

  async function prepareRetainedRecovery(verdict: string, mode?: string) {
    const query = verdict === "query";
    const root = repository(), spec = assignmentSpec(root);
    const { missionPath, statePath } = missionFiles(repository());
    const { head, fingerprint } = checkoutEvidence(root), candidate = { head, fingerprint };
    const resource = resourceWithAgentDir(path.join(path.dirname(missionPath), "agent"));
    const args = { root, id: "assignment", invocation: "human-1", missionId: "native.mission-1", missionPath };
    const metadata = { ...deterministicScripts, inlineLoopIO: true, root, commonDir: spec.commonDir,
      association: { missionPath, missionId: args.missionId }, workflowRunId: randomUUID(),
      publishDirector: query, selected: { source: spec.source, digest: spec.digest } };
    const targetKey = query ? "invoke-human-1.l1.recover1" : "invoke-human-1.l1.review.director-synthesis";
    const originalPlan = { select: null, changes: [], reason: "中😀\"\n'; globalThis.recoveryInjected = true; //".repeat(3000) };
    const provenance = [spec.source];
    // Keep the large original separate from the bounded acceptance history.
    loopOperations.apply({ root, specId: "assignment", expectedDigest: null,
      key: "fixture-initial-acceptance", invocation: "fixture", loop: 1,
      authority: { specDigest: spec.digest, amendmentDigests: [] },
      director: { select: null, changes: [], reason: "Initialize acceptance",
        acceptance: [{ id: "final-check", command: "true", cwd: root }] } });
    const { script } = resource.resolve(args);
    const storage = new Map<string, any>(), producers = new Map<string, any>();
    let cut = false;
    const initial = await controlledWorkflow({
      script, state: { get: (key: string) => structuredClone(storage.get(key)), set: (key: string, value: any) => {
        if (cut) throw Error("Controlled cut after saving native producer identity");
        storage.set(key, structuredClone(value));
        if (value.action?.key === targetKey && value.action.runId) cut = true;
      } },
      host: async (key: string) => ({ key, kind: "command", ok: true, state: "passed", exitCode: 0,
        stdout: JSON.stringify({ version: 1, binding: spec.binding, checkout: candidate, admission: { maxCycles: 3 } }),
        stderr: "", outputPath: "/native/admission.log", durationMs: 0 }),
      status: async (ref: string) => {
        const result = [...producers.values()].find(item => item.runId === ref);
        if (!result) throw Error("Unexpected native status " + ref);
        return { key: result.key, runId: ref, ok: true, state: "complete", output: "", results: [] };
      },
      launch: async (key: string, request: any) => {
        const finding = { title: "Caller behavior", location: "src/api.ts:1", scenario: "Empty key", evidence: "Caller accepts key",
          impact: "Wrong selection", classification: "scoped-defect", requirement: "spec: preserve caller key" };
        const value = query ? request.agent === "pitako.execution-director" ? originalPlan : key === targetKey ? {
          status: "recovered", reason: "Read exact complete original plan", original: originalPlan, workerResult: null,
          originalAvailable: true, binding: "absent", comparison: "only-original", provenance,
        } : undefined : key.endsWith("independent-a-r1") ? { status: "ready", reason: "Source inspected", coverage: "Complete candidate",
          findings: [finding] } : key === targetKey ? {
          status: "ready", reason: "Current caller evidence", memo: "Whole-result analysis",
          dispositions: [{ findingId: "a-r1-1", decision: "include", classification: "scoped-defect", requirement: "spec: preserve caller key", reason: "Source inspected" }],
          screening: { verdict, reason: "Current consequence assessed", assessments: [{ findingId: "a-r1-1",
            requirement: "spec: selection respects caller input", consequence: "Wrong selection", material: verdict === "material-gaps", reason: "Current caller evidence" }] },
        } : undefined;
        const result = await childResponse(key, request, metadata, candidate, 1, value);
        producers.set(key, result);
        return query && request.agent === "pitako.execution-director" ? { ...result, structuredOutput: undefined } : result;
      },
    });
    expect((initial.value as any).reason).toContain("Essential persistence failed");
    const cursor = storage.get("pitako-execute");
    expect(cursor.action).toMatchObject({ kind: "launched", key: targetKey, runId: producers.get(targetKey)?.runId });
    expect(cursor.halt).toBeNull();
    const original = producers.get(targetKey);
    const outputFile = original.results[0].savedOutputPath;
    const statusFile = path.join(original.asyncDir, "status.json");
    const changeStatus = (change: (value: any) => void) => {
      const value = JSON.parse(readFileSync(statusFile, "utf8"));
      change(value);
      writeFileSync(statusFile, JSON.stringify(value));
    };
    if (mode === "native" || mode === "missing") rmSync(outputFile);
    if (mode === "file" || mode === "missing") changeStatus(value => { delete value.steps[0].structuredOutput; });
    if (mode === "unknown-settlement") rmSync(statusFile);
    if (mode === "pending") changeStatus(value => { value.state = "running"; });
    if (mode === "conflict") changeStatus(value => { value.steps[0].structuredOutput = { status: "different-full-value" }; });
    if (mode === "wrong-association") {
      // A different mission may find the same root and invocation, but may not
      // adopt their admission or exact producer.
      const other = missionFiles(repository());
      args.missionPath = other.missionPath;
      writeFileSync(other.statePath, JSON.stringify(Object.fromEntries(storage)));
    }
    const missionBytes = JSON.stringify(Object.fromEntries(storage));
    writeFileSync(statePath, missionBytes);
    return async () => {
      if (mode === "wrong-association") {
        expect(() => resource.resolve(args)).toThrow("Retained analysis association differs");
        expect(readFileSync(statePath, "utf8")).toBe(missionBytes);
        return;
      }
      const continuation = resource.resolve(args);
      expect(continuation.hostCommands).toHaveLength(3);
      const config = JSON.parse(continuation.script.split("const config = ")[1]!.split(";\nconst pitakoReviewLibraryMode")[0]!);
      const recovery = config.recovery?.originals.find((item: any) => item.key === targetKey);
      expect(recovery?.runId).toBe(original.runId);
      if (query && !["missing", "conflict", "pending"].includes(mode!)) {
        expect(Buffer.byteLength(JSON.stringify(recovery))).toBeGreaterThan(65536);
        expect(recovery.structuredOutput).toMatchObject({ original: originalPlan, provenance });
      }
      if (mode === "missing") expect(recovery).toMatchObject({ ok: false, error: "Complete retained analysis original unavailable." });
      if (mode === "conflict") expect(recovery).toMatchObject({ ok: false, error: "Conflicting complete retained analysis originals." });
      if (mode === "changed-after-capture") {
        const changed = { ...original.structuredOutput, original: { ...originalPlan,
          reason: originalPlan.reason + " END CHANGE beyond the CLI capture limit" } };
        writeFileSync(outputFile, JSON.stringify(changed));
        changeStatus(value => { value.steps[0].structuredOutput = changed; });
      }
      const bytes = existsSync(outputFile) ? readFileSync(outputFile, "utf8") : null;
      const before = readExecuteAdmission(root, cursor);
      const input = { ...nativeCheckpointInput(), root, missionPath, script: continuation.script,
        grants: Object.fromEntries(continuation.hostCommands.map(item => [item.key, item.command])),
        storage: [...storage], producers: [...producers.values()].map(result => ({ key: result.key, runId: result.runId, agent: result.agent })),
        candidate, metadata, query, mode, verdict, targetKey };
      const harness = async (input: any, execute: any, respond: any, io: any) => {
        const saved = new Map(input.storage), calls: string[] = [], statuses: string[] = [], previewBytes: number[] = [];
        const beyond = input.verdict === "material-gaps" ? "invoke-human-1.l2.director" : null;
        const result = await execute({
          script: input.script,
          state: { get: (key: string) => structuredClone(saved.get(key)), set: (key: string, value: any) => {
            if (input.mode === "persistence") throw Error("Controlled retained-original save failure");
            saved.set(key, structuredClone(value));
          } },
          host: async (key: string, request: any) => {
            if (request.command !== input.grants[key]) throw Error("Unexpected host grant " + key);
            const stdout = io.execFileSync("sh", ["-c", request.command], { cwd: input.root, encoding: "utf8",
              stdio: ["ignore", "pipe", "pipe"] });
            previewBytes.push(Buffer.byteLength(stdout));
            return { key, kind: "command", state: "passed", ok: true, exitCode: 0, stdout, stderr: "", durationMs: 0, outputPath: "/native/admission.log" };
          },
          status: async (ref: string) => {
            statuses.push(ref);
            const found = input.producers.find((item: any) => item.runId === ref);
            const state = ref === input.producers.find((item: any) => item.key === input.targetKey)?.runId
              ? input.mode === "pending" ? "running" : input.mode === "unknown-settlement" ? undefined : "complete" : "complete";
            return { ...found, ok: true, state, output: state ? "Run: " + ref + "\\nState: " + state : "", results: [] };
          },
          launch: async (key: string, request: any) => {
            calls.push(key);
            if (key === beyond) return { key, ok: false, stopped: true, output: "", artifactPaths: [] };
            if (input.producers.some((item: any) => item.key === key)) throw Error("Forbidden redispatch: " + key);
            return respond(key, request, input.metadata, input.candidate);
          },
        });
        return { result: result.value, calls, statuses, previewBytes, cursor: saved.get("pitako-execute"),
          injected: Object.hasOwn(globalThis, "recoveryInjected") };
      };
      await (verdict === "clear" ? nodeNative : native).nativeCheckpointCase(input, harness.toString(), ([exit, stdout, stderr]) => {
        expect(exit, stderr).toBe(0);
        const actual = JSON.parse(stdout);
        expect(actual.injected).toBe(false);
        expect(actual.previewBytes.every((size: number) => size <= 4096)).toBe(true);
        expect(actual.statuses).toContain(original.runId);
        expect(actual.calls).not.toContain(targetKey);
        const after = readExecuteAdmission(root, actual.cursor);
        expect(after.admission).toEqual(before.admission);
        if (query) {
          expect(actual.previewBytes).toHaveLength(mode === "pending" ? 0 : 1);
          expect(actual.calls.some((key: string) => /\.(?:recover\d+|director(?:\.d\d+)?)$/.test(key))).toBe(false);
          if (mode === "native" || mode === "file") {
            expect(actual.result).toMatchObject({ status: "complete", loopsConsumed: 1 });
            expect(actual.calls[0]).toBe("invoke-human-1.l1.selectionIO.r1");
            const selection = after.records.find(row => row.opKey === "operation:invoke-human-1.l1.selectionIO")!.body as any;
            expect(selection.request.apply.director).toEqual(originalPlan);
            expect(selection.request.plan.recoverySource).toMatchObject({ ref: { key: targetKey, runId: original.runId },
              binding: "absent", comparison: "only-original" });
            expect(selection.body?.recoveries ?? selection.request.recoveries).toEqual(
              [expect.objectContaining({ disposition: "recovered", provenance })]);
            expect(actual.calls.filter((key: string) => key.endsWith(".acceptance.gate"))).toHaveLength(1);
          } else if (mode === "persistence") {
            expect(actual.result.reason).toContain("Essential persistence failed");
            expect(actual.cursor).toEqual(cursor);
          } else {
            expect(actual.result.status).toBe("blocked");
            expect(actual.calls).toEqual([]);
            if (mode === "changed-after-capture") expect(actual.result.reason).toContain("originals changed between preliminary capture and native admission");
          }
        } else {
          expect(actual.calls[0]).toBe("invoke-human-1.l1.reviewOriginals.r1");
          expect(actual.calls.some((key: string) => key.includes(".review."))).toBe(false);
          expect(actual.calls.filter((key: string) => key.endsWith(".compliance"))).toHaveLength(verdict === "clear" ? 1 : 0);
          const publication = after.records.find(row => row.kind === "review-originals")!.body as any;
          expect(publication.originals).toContainEqual(expect.objectContaining({ key: targetKey, runId: original.runId,
            sha256: digest(bytes!), body: original.structuredOutput }));
          expect(actual.result).toMatchObject({ status: verdict === "clear" ? "complete" : "cancelled",
            loopsConsumed: verdict === "clear" ? 1 : 2 });
        }
        expect(readFileSync(statePath, "utf8")).toBe(missionBytes);
        if (bytes !== null) expect(readFileSync(outputFile, "utf8")).toBe(bytes);
      });
    };
  }

  test.each(["wrong B present", "project override", "invalid global"])(
    "settings admission preserves startup A relative agent dir when execute runs in B: %s",
    mode => composition.ownWorkflow(() => runSettingsAdmission(mode)));

  async function runSettingsAdmission(mode: string) {
    const startup = repository(), root = repository();
    const relative = "agent config ' & %PATH% ! 雪";
    const global = path.join(startup, relative), wrongGlobal = path.join(root, relative);
    mkdirSync(global); mkdirSync(wrongGlobal); mkdirSync(path.join(root, ".pi"));
    const globalFile = path.join(global, "settings.json"), wrongFile = path.join(wrongGlobal, "settings.json");
    const projectFile = path.join(root, ".pi/settings.json");
    const content = `---\npitako-spec: 1\nid: assignment\nstatus: complete\n---\n${SPEC_SECTIONS.map(title => `## ${title}\nAgreed ${title}.\n`).join("\n")}`;
    const snapshotDigest = digest(content);
    mkdirSync(path.join(root, ".pitako/plans"), { recursive: true });
    writeFileSync(path.join(root, ".pitako/plans/assignment.md"), content);
    writeFileSync(globalFile, '\uFEFF{"pitako":{"execute":{"maxCycles":2}}}');
    // Use the file-owned runtime to create the resource in A and inspect in B.
    const result = await nativeCheckpointCase({ ...nativeCheckpointInput(), root, startup, relative, mode,
      globalFile, wrongFile, projectFile,
      resourceModule: new URL("../extensions/plan-execute.ts", import.meta.url).href,
      inspector: new URL("../skills/execute/inspect.ts", import.meta.url).href }, String.raw`
      async (input, _, _respond, io) => {
        const { executionResource } = await import(input.resourceModule);
        process.chdir(input.startup);
        process.env.PI_CODING_AGENT_DIR = input.relative;
        const resource = executionResource("linux");
        const windows = input.mode === "wrong B present" ? executionResource("win32") : null;
        process.chdir(input.root);
        const args = { root: input.root, id: "assignment", invocation: "human-1",
          missionId: "native.mission-1", missionPath: input.startup + "/native.mission-1.json" };
        const admission = resource.resolve(args);
        const windowsGrants = windows?.resolve(args).hostCommands;
        const command = admission.hostCommands.find(grant => grant.key === "inspect-initial").command;
        const argv = [...command.matchAll(/'((?:[^']|'\\'')*)'/g)].map(match => match[1].replaceAll("'\\''", "'"));
        io.writeFileSync(input.wrongFile, '{"pitako":{"execute":{"maxCycles":99}}}');
        if (input.mode === "project override") io.writeFileSync(input.projectFile, '{"pitako":{"execute":{"maxCycles":4}}}');
        if (input.mode === "invalid global") io.writeFileSync(input.globalFile, '{"pitako":{"execute":{"maxCycles":false}}}');
        const stdout = await (await import(input.inspector)).inspect(argv.slice(2));
        return { admission, windowsGrants, command, argv, stdout };
      }`);
    expect(result?.[0], result?.[2]).toBe(0);
    const { admission, windowsGrants, command, argv, stdout } = JSON.parse(result![1]);
    expect(admission.hostCommands).toHaveLength(3);
    expect(argv[0]).toBe(process.execPath);
    expect(argv[1]).toBe(path.resolve("skills/execute/inspect.mjs"));
    expect(argv.map((value: string) => `'${value.replaceAll("'", "'\\''")}'`).join(" ")).toBe(command);
    expect(JSON.parse(argv.at(-1)).admission.agentDir).toBe(global);
    if (mode === "wrong B present") {
      expect(windowsGrants).toHaveLength(3);
      const windowsCommand = windowsGrants.find((grant: any) => grant.key === "inspect-initial").command;
      const payload = windowsCommand.match(/Buffer.from\('([A-Za-z0-9+/=]+)','base64'\)/)![1]!;
      expect(JSON.parse(Buffer.from(payload, "base64").toString("utf8"))).toEqual(argv.slice(1));
    }
    const storage = new Map<string, any>(), calls: string[] = [];
    const observed = await runWorkflowScript({ script: admission.script,
      state: { get: key => storage.get(key), set: (key, value) => { storage.set(key, value); } },
      launch: async (key, request) => { if (pitakoAgentFamily(request.agent) === "loop-io") return childResponse(key, request, { ...deterministicScripts, root, loopOperations }, checkout); calls.push(key); throw Error("Controlled stop at first director"); },
      status: async () => { throw Error("No recovery expected"); },
      host: async (key, request) => {
        if (key === "inspect-initial") expect(request.command).toBe(command);
        return { key, kind: "command", state: "passed", ok: true, exitCode: 0,
          stdout: key === "inspect-initial" ? stdout :
            key.startsWith("input-") ? JSON.stringify({ digest: snapshotDigest, content }) :
            JSON.stringify({ root, commonDir: root, selected: { source: "/complete.md", digest: snapshotDigest, chunks: 1 }, checkout }),
          stderr: "", outputPath: `/native/${key}.log`, durationMs: 0 };
      },
    });
    if (mode === "invalid global") {
      expect(observed.value).toMatchObject({ status: "blocked", phase: "admission", loopsConsumed: 0 });
      expect((observed.value as any).reason).toContain(globalFile);
      expect((observed.value as any).reason).toContain("pitako.execute.maxCycles");
      expect(calls).toEqual([]); expect(storage.size).toBe(0);
    } else {
      expect(storage.get("pitako-execute")?.budget.maxCycles).toBe(mode === "project override" ? 4 : 2);
      expect([...storage.keys()]).toEqual(["pitako-execute"]);
      expect(calls).toHaveLength(1); expect(calls[0]).toEndWith(".director");
    }
    composition.expectProcessBudget(35);
  }

  test("read-only settings admission uses global then designated project, never sibling or launch settings", () => {
    const root = repository(), global = path.join(root, "private-global"), sibling = path.join(root, "sibling");
    mkdirSync(global); mkdirSync(path.join(root, ".pi")); mkdirSync(path.join(sibling, ".pi"), { recursive: true });
    const globalFile = path.join(global, "settings.json"), projectFile = path.join(root, ".pi/settings.json");
    writeFileSync(path.join(sibling, ".pi/settings.json"), JSON.stringify({ pitako: { execute: { maxCycles: 99 } } }));
    expect(executeMaxCycles(root, global)).toBe(3);
    writeFileSync(globalFile, JSON.stringify({ pitako: { execute: { maxCycles: 2 } }, queueMode: "all" }));
    const original = readFileSync(globalFile, "utf8");
    expect(executeMaxCycles(root, global)).toBe(2);
    writeFileSync(projectFile, JSON.stringify({ unrelated: true })); expect(executeMaxCycles(root, global)).toBe(2);
    writeFileSync(projectFile, JSON.stringify({ pitako: { execute: { maxCycles: 4 } } }));
    expect(executeMaxCycles(root, global)).toBe(4); expect(readFileSync(globalFile, "utf8")).toBe(original);
    writeFileSync(globalFile, JSON.stringify({ pitako: { execute: { maxCycles: "invalid but overridden" } } }));
    expect(executeMaxCycles(root, global)).toBe(4);
    rmSync(projectFile); writeFileSync(globalFile, "{}"); expect(executeMaxCycles(root, global)).toBe(3);
  });

  test.each([0, -1, 1.5, "4", true, false, null, Number.MAX_SAFE_INTEGER + 1])("invalid effective settings %s identify actual file and exact key without fallback", value => {
    const root = repository(), global = path.join(root, "private-global"); mkdirSync(global); mkdirSync(path.join(root, ".pi"));
    for (const file of [path.join(global, "settings.json"), path.join(root, ".pi/settings.json")]) {
      writeFileSync(file, JSON.stringify({ pitako: { execute: { maxCycles: value } } }));
      expect(() => executeMaxCycles(root, global)).toThrow(file);
      expect(() => executeMaxCycles(root, global)).toThrow("pitako.execute.maxCycles");
      rmSync(file);
    }
  });

  test.each(["global", "project"])("malformed and unreadable %s settings identify source rather than default", level => {
    const root = repository(), global = path.join(root, "private-global"); mkdirSync(global); mkdirSync(path.join(root, ".pi"));
    const file = level === "global" ? path.join(global, "settings.json") : path.join(root, ".pi/settings.json");
    writeFileSync(file, "{"); expect(() => executeMaxCycles(root, global)).toThrow(file);
    expect(() => executeMaxCycles(root, global)).toThrow("pitako.execute.maxCycles");
    rmSync(file); mkdirSync(file);
    expect(() => executeMaxCycles(root, global)).toThrow(file); expect(() => executeMaxCycles(root, global)).toThrow("pitako.execute.maxCycles");
  });

  test.each([
    { mode: "global", globalValue: 2, projectValue: undefined, expected: 2 },
    { mode: "project absent-option fallback", globalValue: 2, projectValue: {}, expected: 2 },
    { mode: "project precedence", globalValue: 2, projectValue: { pitako: { execute: { maxCycles: 4 } } }, expected: 4 },
    { mode: "default absent-option fallback", globalValue: undefined, projectValue: {}, expected: 3 },
  ])("packaged BOM settings preserve $mode", ({ globalValue, projectValue, expected }) => {
    const root = repository(), global = path.join(root, "private-global");
    assignmentSpec(root);
    mkdirSync(global); mkdirSync(path.join(root, ".pi"));
    const globalFile = path.join(global, "settings.json"), projectFile = path.join(root, ".pi/settings.json");
    const expanded = resourceWithAgentDir(global).resolve({ root, id: "assignment", invocation: "human-1",
      missionId: "native.mission-1", missionPath: "/native/actual-mission.json" });
    const command = expanded.hostCommands.find(grant => grant.key === "inspect-initial")!.command;
    const inspect = () => JSON.parse(execFileSync("sh", ["-c", command], { cwd: root,
      env: { ...process.env, PI_CODING_AGENT_DIR: global }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
    const globalSettings = "\uFEFF" + JSON.stringify({ pitako: { execute: { maxCycles: globalValue } }, unrelated: "preserved" });
    const projectSettings = projectValue === undefined ? undefined : "\uFEFF" + JSON.stringify(projectValue);
    writeFileSync(globalFile, globalSettings);
    if (projectSettings !== undefined) writeFileSync(projectFile, projectSettings);
    expect(inspect().admission).toEqual({ maxCycles: expected });
    expect(readFileSync(globalFile, "utf8")).toBe(globalSettings);
    if (projectSettings !== undefined) expect(readFileSync(projectFile, "utf8")).toBe(projectSettings);
    else expect(existsSync(projectFile)).toBe(false);
  });

  test.each(["invalid", "malformed", "read-error", "BOM-invalid", "BOM-malformed", "non-leading-BOM", "double-BOM", "taskReviewer", "taskSynthesis", "review.r1", "review.r2", "review.synthesis"])(
    "packaged %s settings failure reaches admission with actual file/key and no director", async mode => {
    const root = repository(), global = path.join(root, "private-global"), file = path.join(root, ".pi/settings.json");
    assignmentSpec(root);
    mkdirSync(global); mkdirSync(path.dirname(file));
    if (mode === "read-error") mkdirSync(file);
    else {
      const invalid = JSON.stringify({ pitako: mode.startsWith("review.")
        ? { review: { [mode.slice(7)]: false } }
        : { execute: { [mode.startsWith("task") ? mode : "maxCycles"]: false } } });
      const content = mode === "malformed" ? "{" : mode === "BOM-malformed" ? "\uFEFF{" :
        mode === "BOM-invalid" ? "\uFEFF" + invalid : mode === "non-leading-BOM" ? " \uFEFF{}" :
        mode === "double-BOM" ? "\uFEFF\uFEFF{}" : invalid;
      writeFileSync(file, content);
    }
    const expanded = resourceWithAgentDir(global).resolve({ root, id: "assignment", invocation: "human-1",
      missionId: "native.mission-1", missionPath: "/native/actual-mission.json" });
    const grants = new Map(expanded.hostCommands.map(grant => [grant.key, grant.command]));
    const storage = new Map<string, unknown>(), calls: string[] = [];
    const observed = await runWorkflowScript({ script: expanded.script,
      state: { get: key => storage.get(key), set: (key, value) => { storage.set(key, value); } },
      launch: async key => { calls.push(key); throw Error("No director authorized on invalid settings"); },
      status: async () => { throw Error("No recovery expected"); },
      host: async key => {
        let stdout = "", stderr = "", ok = true;
        if (key === "inspect-initial") {
          try { stdout = execFileSync("sh", ["-c", grants.get(key)!], { cwd: root,
            env: { ...process.env, PI_CODING_AGENT_DIR: global }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); }
          catch (error) { ok = false; stderr = String((error as { stderr: unknown }).stderr); }
        } else stdout = JSON.stringify({ root, commonDir: root, selected: { source: "/complete.md", digest: "a".repeat(64), chunks: 1 }, checkout });
        return { key, kind: "command", state: ok ? "passed" : "failed", ok, exitCode: ok ? 0 : 1,
          stdout, stderr, outputPath: `/native/${key}.log`, durationMs: 0 };
      },
    });
    expect(observed.value).toMatchObject({ status: "blocked", loopsConsumed: 0, phase: "admission" });
    if (typeof observed.value !== "object" || observed.value === null ||
        !("reason" in observed.value) || typeof observed.value.reason !== "string") {
      throw Error("Expected an admission diagnostic string");
    }
    expect(observed.value.reason).toContain(file);
    expect(observed.value.reason).toContain(mode.startsWith("review.") ? `pitako.${mode}`
      : `pitako.execute.${mode.startsWith("task") ? mode : "maxCycles"}`);
    if (mode === "BOM-invalid") expect(observed.value.reason).toContain("expected a positive safe integer");
    if (["malformed", "BOM-malformed", "non-leading-BOM", "double-BOM"].includes(mode))
      expect(observed.value.reason).toContain("SyntaxError");
    expect(calls).toEqual([]); expect(storage.size).toBe(0);
  });

  test("complete inherited source is hash-validated without concatenating the selected snapshot", () => {
    const root = repository(), global = path.join(root, "private-global");
    assignmentSpec(root);
    mkdirSync(global); mkdirSync(path.join(root, ".pitako/plans"), { recursive: true });
    const source = path.join(root, ".pitako/plans/inherited.md");
    const content = `---\npitako-spec: 1\nid: inherited\nstatus: complete\n---\n${SPEC_SECTIONS.map(title => `## ${title}\nAgreed ${title}.\n`).join("\n")}${"Inherited obligations.\n".repeat(1150)}`;
    // Each source fits; their complete combined bytes deliberately do not.
    expect(Buffer.byteLength(content)).toBeLessThanOrEqual(MAX_SPEC_BYTES);
    expect(Buffer.byteLength(content) * 2).toBeGreaterThan(MAX_SPEC_BYTES);
    writeFileSync(source, content);
    const expanded = resourceWithAgentDir(global).resolve({ root, id: "assignment", invocation: "human-1",
      missionId: "native.mission-1", missionPath: "/native/actual-mission.json", sourceRefs: [{ path: source, digest: digest(content) }] });
    expect(expanded.hostCommands).toHaveLength(3);
    const command = expanded.hostCommands.find(grant => grant.key === "inspect-initial")!.command;
    const inspect = () => execFileSync("sh", ["-c", command], { cwd: root, env: { ...process.env, PI_CODING_AGENT_DIR: global },
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    expect(JSON.parse(inspect()).admission).toEqual({ maxCycles: 3 });
    writeFileSync(source, content + "\nChanged");
    expect(JSON.parse(inspect()).error).toContain("Complete spec source hash mismatch");
    rmSync(source); expect(JSON.parse(inspect()).error).toContain(source);
  });

  test.each([0, 1, 2])("new admission delivers %s human amendments through every phase and preserves recovery", async count => {
    const root = repository(), nativeRoot = repository();
    const { missionPath, statePath } = missionFiles(nativeRoot), spec = assignmentSpec(root);
    const amendments = Array.from({ length: count }, (_, index) => {
      const source = path.join(root, `.pitako/amendments/change-${index}.md`);
      mkdirSync(path.dirname(source), { recursive: true });
      const content = `# Human amendment ${index}\nComplete distinct obligation ${index}.\n`;
      writeFileSync(source, content);
      return { path: source, sha256: digest(content), provenance: `human message human-${index} at 2026-10-31T06:12:5${index}.653Z` };
    });
    const args = { root, id: "assignment", invocation: "human-1", missionId: "native.mission-1", missionPath, amendments };
    const resource = resourceWithAgentDir(path.join(nativeRoot, "agent"));
    const expanded = resource.resolve(args);
    const changedAmendments = amendments.slice(1);
    if (!count) {
      const file = path.join(root, ".pitako/amendments/new.md");
      const content = "# A well-formed but unadmitted amendment\n";
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, content);
      changedAmendments.push({ path: file, sha256: digest(content), provenance: "human new at 2026-10-31T06:12:50Z" });
    }
    const changed = resource.resolve({ ...args, amendments: changedAmendments });
    const metadata = { ...deterministicScripts, inlineLoopIO: true, inlineSealer: true, root, withTask: true, commonDir: spec.commonDir, selected: { source: spec.source, digest: spec.digest },
      association: { missionPath, missionId: args.missionId } };
    const outcome = await nativeCheckpointCase({ ...nativeCheckpointInput(), ...args, statePath,
      metadata, script: expanded.script, changedScript: changed.script, grant: expanded.hostCommands[0], amendments }, `
      async (input, runWorkflowScript, respond, io) => {
        const { readExecuteAdmission } = await import(new URL("../../extensions/execute-progress.ts", require("node:url").pathToFileURL(input.metadata.loopModule)));
        const { readExecuteIntentContext } = await import(new URL("../../extensions/execute-intent.ts", require("node:url").pathToFileURL(input.metadata.loopModule)));
        const unrelated={owner:"another workflow",payload:"é中😀".repeat(64)};
        const storage=new Map([["unrelated",unrelated]]), prompts=[];
        const saved=()=>readExecuteAdmission(input.root,storage.get("pitako-execute"));
        let interruptAdmission=input.amendments.length===2;
        let candidate;
        const options={script:input.script,
          state:{get:key=>structuredClone(storage.get(key)),set:(key,value)=>{
            storage.set(key,structuredClone(value));
            io.writeFileSync(input.statePath,JSON.stringify(Object.fromEntries(storage)));
          }},
          status:async()=>{throw Error("No unresolved operations expected");},
          host:async(key,params)=>{
            if(interruptAdmission){
              interruptAdmission=false;
              return {key,kind:"command",state:"failed",ok:false,exitCode:1,stdout:"",stderr:"Controlled admission transport loss",durationMs:0,
                outputPath:input.missionPath+".failed-host.log"};
            }
            io.writeFileSync(input.statePath,JSON.stringify(Object.fromEntries(storage)));
            const stdout=io.execFileSync("sh",["-c",params.command],{cwd:input.root,encoding:"utf8",stdio:["ignore","pipe","pipe"]});
            candidate=JSON.parse(stdout).checkout;
            return {key,kind:"command",state:"passed",ok:true,exitCode:0,stdout,stderr:"",durationMs:0,outputPath:input.missionPath+".host.log"};
          },
          launch:async(key,request)=>{
            prompts.push({agent:request.agent,key,task:request.task});
            if(request.agent==="pitako.worker") io.captureCheckpoint(readExecuteIntentContext(input.root,storage.get("pitako-execute")).intent,["owned"]);
            const result=await respond(key,request,input.metadata,candidate);
            if(key.endsWith(".director")){
              if(!request.task.includes("Return exactly {select, changes, reason}"))
                throw Error("Missing single-task selection guidance");
            }
            return result;
          }};
        const interrupted=input.amendments.length===2 ? (await runWorkflowScript(options)).value : undefined;
        const first=await runWorkflowScript(options);
        const before=saved();
        const initialLaunches=prompts.length;
        const second=await runWorkflowScript(options);
        const mismatch=await runWorkflowScript({...options,script:input.changedScript});
        let tampered,missing;
        if(input.amendments.length){
          const ref=input.amendments[0],bytes=io.readFileSync(ref.path);
          io.writeFileSync(ref.path,"# Changed human amendment\\n");
          tampered=(await runWorkflowScript(options)).value;
          io.unlinkSync(ref.path);
          missing=(await runWorkflowScript(options)).value;
          io.writeFileSync(ref.path,bytes);
        }
        const {cursor,admission}=saved();
        return {interrupted,first:first.value,second:second.value,mismatch:mismatch.value,tampered,missing,
          before:{cursor:before.cursor,admission:before.admission},after:{cursor,admission},
          initialLaunches,prompts,unrelated:storage.get("unrelated")};
      }`);
    expect(outcome?.[0], outcome?.[2]).toBe(0);
    const observed = JSON.parse(outcome![1]);
    if (count === 2) expect(observed.interrupted).toMatchObject({ status: "blocked", loopsConsumed: 0 });
    expect(observed.first.status, JSON.stringify(observed.first)).toBe("complete");
    expect(observed.second.status).toBe("complete");
    expect(observed.mismatch.status).toBe("blocked");
    expect(observed.mismatch.reason).toContain("Immutable admission amendments changed");
    expect(observed.before.admission.amendments ?? []).toEqual(amendments);
    expect(observed.after.admission).toEqual(observed.before.admission);
    expect(observed.before.cursor.version).toBe(EXECUTE_STATE_VERSION);
    expect(observed.before.admission.association.digest).toBe(digest(spec.content));
    expect(observed.after.cursor.admissionBinding).toEqual(observed.before.cursor.admissionBinding);
    expect(observed.after.cursor.associationDigest).toEqual(observed.before.cursor.associationDigest);
    expect(observed.after.admission.association.sourceRefs).toEqual([]);
    expect(observed.after.cursor.budget).toMatchObject({ maxCycles: 3, consumedLoops: 2 });
    expect(observed.prompts).toHaveLength(observed.initialLaunches);
    expect(observed.unrelated).toEqual({owner:"another workflow",payload:"é中😀".repeat(64)});
    for (const phase of ["director", "worker", "review", "compliance"]) {
      const prompts = observed.prompts.filter((entry: any) => phase === "compliance" ? entry.key.endsWith(".compliance") :
        phase === "review" ? pitakoAgentFamily(entry.agent) === "reviewer" && !entry.key.endsWith(".compliance") :
        entry.agent === `pitako.${phase === "director" ? "execution-director" : "worker"}`);
      expect(prompts.length).toBeGreaterThan(0);
      for (const prompt of prompts) for (const ref of amendments) {
        expect(prompt.task).toContain(ref.path);
        expect(prompt.task).toContain(ref.sha256);
        expect(prompt.task).toContain(ref.provenance);
        expect(prompt.task).toContain("read and hash the FULL source");
      }
    }
    if (count) {
      for (const failure of [observed.tampered, observed.missing]) {
        expect(failure).toMatchObject({ status: "blocked", loopsConsumed: 2 });
        expect(failure.reason).toContain(amendments[0]!.path);
        expect(failure.reason).toContain(`expected SHA-256 ${amendments[0]!.sha256}`);
        expect(failure.reason).toContain("observed");
        expect(failure.reason).toContain("Reconcile");
      }
      expect(observed.tampered.reason).toContain(digest("# Changed human amendment\n"));
      expect(observed.missing.reason).toContain("observed unavailable");
    }
  });

  test.each(["relative", "absolute", "physical-absolute"])("symlink alias root admits a local %s amendment through native admission", mode => {
    const root = repository(), nativeRoot = repository();
    const alias = path.join(nativeRoot, "checkout-alias");
    symlinkSync(root, alias, "dir");
    const spec = assignmentSpec(root), { missionPath } = missionFiles(nativeRoot);
    const source = path.join(root, "human.md"), content = "# Human amendment\nComplete local obligation.\n";
    writeFileSync(source, content);
    const ref = { path: mode === "relative" ? "human.md" : mode === "absolute" ? path.join(alias, "human.md") : source,
      sha256: digest(content), provenance: "human h1 at 2026-10-31T06:12:50Z" };
    const expanded = resourceWithAgentDir(path.join(nativeRoot, "agent")).resolve({ root: alias,
      id: "assignment", invocation: "human-1", missionId: "native.mission-1", missionPath, amendments: [ref] });
    const config = JSON.parse(expanded.script.split("const config = ")[1]!.split(";\nconst pitakoReviewLibraryMode")[0]!);
    expect(config.root).toBe(root);
    expect(config.amendments).toEqual([{ ...ref, path: source }]);
    expect(expanded.hostCommands).toHaveLength(3);
    const admission = () => JSON.parse(execFileSync("sh", ["-c", expanded.hostCommands[0]!.command],
      { cwd: alias, encoding: "utf8" }));
    expect(admission()).toMatchObject({ version: 1, binding: spec.binding, admission: { maxCycles: 3 },
      checkout: { head: expect.any(String), fingerprint: expect.any(String) } });
    writeFileSync(source, "# Changed amendment\n");
    expect(admission()).toMatchObject({ error: expect.stringContaining(`expected SHA-256 ${ref.sha256}, observed ${digest("# Changed amendment\n")}`),
      next: expect.stringContaining("Reconcile") });
  });

  test.each(["changed", "missing"])("new amendment %s blocks native admission before a director", async mode => {
    const root = repository(), nativeRoot = repository();
    const { missionPath } = missionFiles(nativeRoot); assignmentSpec(root);
    const source = path.join(root, ".pitako/amendments/change.md"), original = "# Complete human amendment\n";
    mkdirSync(path.dirname(source)); writeFileSync(source, original);
    const expanded = resourceWithAgentDir(path.join(nativeRoot, "agent")).resolve({ root, id: "assignment",
      invocation: "human-1", missionId: "native.mission-1", missionPath,
      amendments: [{ path: source, sha256: digest(original), provenance: "human message h1 at 2026-10-31T06:12:50Z" }] });
    if (mode === "changed") writeFileSync(source, "# Changed\n"); else rmSync(source);
    const storage = new Map<string, any>(), calls: string[] = [];
    const result = await runWorkflowScript({ script: expanded.script,
      state: { get: key => storage.get(key), set: (key, value) => { storage.set(key, structuredClone(value)); } },
      status: async () => { throw Error("No native child should exist before admission"); },
      host: async (key, params) => ({ key, kind: "command", state: "passed", ok: true, exitCode: 0,
        stdout: execFileSync("sh", ["-c", params.command], { cwd: root, encoding: "utf8" }), stderr: "", durationMs: 0,
        outputPath: missionPath + ".host.log" }),
      launch: async key => { calls.push(key); throw Error("Director must not start"); },
    });
    expect(result.value).toMatchObject({ status: "blocked", loopsConsumed: 0 });
    const reason = (result.value as any).reason;
    expect(reason).toContain(source); expect(reason).toContain(`expected SHA-256 ${digest(original)}`);
    expect(reason).toContain(`observed ${mode === "missing" ? "unavailable" : digest("# Changed\n")}`);
    expect(reason).toContain("Reconcile");
    expect(calls).toEqual([]);
    expect(storage.has("pitako-execute")).toBe(false);
  });

  // Rejects instructions that exist only in an orphan document or never identify
  // the native operation/successor. This proves delivery, not model obedience.
  test("manifest-discovered execute consumer receives native root resume and exact successor instructions", () => {
    const root = repository(), agentDir = path.join(root, "private-agent"); mkdirSync(agentDir);
    const manifest = JSON.parse(read("package.json"));
    const { skills } = loadSkills({ cwd: root, agentDir, includeDefaults: false,
      skillPaths: manifest.pi.skills.map((entry: string) => path.resolve(entry)) });
    const execute = skills.find(skill => skill.name === "execute")!;
    expect(execute).toBeDefined();
    expect(formatSkillsForPrompt(skills)).toContain(execute.filePath);
    const { templates } = loadPromptTemplates({ cwd: root, agentDir, includeDefaults: false,
      promptPaths: manifest.pi.prompts.map((entry: string) => path.resolve(entry)) });
    const expanded = expandPromptTemplate("/execute assignment", templates);
    expect(expanded).toContain("packaged execute skill");
    expect(expanded).toContain("assignment");
    const body = readFileSync(execute.filePath, "utf8");
    for (const text of [expanded, body]) {
      expect(text).toMatch(/action:\s*"resume"/);
      expect(text).toContain("<exact-root-run-id>");
      expect(text).toContain("EXACT successor");
      expect(text).toContain("consumed slots");
    }
    for (const text of [expanded, body]) {
      for (const instruction of ["checkpoint-first", "best-effort pertinent-writer", "last confirmed",
        "historical", "human-delivery provenance", "read/hash the FULL", "consumed",
        "selective restoration"])
        expect(text).toContain(instruction);
      expect(text).not.toContain("must first reconcile the\nexact native producer and prefer its result/continuation");
    }
    expect(body).toContain("consumer of this skill");
    expect(body).toContain("not the\nrunning script itself");
    expect(expanded).toContain("Do not treat an agent suggestion or historical memo as current human input");
    expect(body).toContain("missing sufficient reference");
  });

  test("execute foreground binds actual mission references without retired supervision or marker-trust admission", () => {
    const skill = read("skills/execute/SKILL.md"), prompt = read("prompts/execute.md");
    const readme = read("README.md").replace(/\s+/g, " ");
    expect(readme).toContain("new invocation on the same worktree and backlog");
    expect(readme).toContain("only verifies the saved halt; it does not advance or admit more children");
    expect(readme).toContain("Technical crash recovery is separate and remains subject to native policy");
    expect(readme).toContain("Native Stop, permissions/activity and capacity remain barriers");
    expect(readme).toContain("recovery does not renew slots or blindly redispatch an unresolved writer");
    expect(readme).toContain("No generic `--unblock`, forced hash replacement or terminal-root resume is offered");
    for (const text of [skill, prompt]) {
      expect(text).toContain("missionPath");
      expect(text).not.toContain("effective-profile preflight");
    }
    expect(skill.replace(/\s+/g, " ")).toContain("`Mission record path (args.missionPath): <path>`");
    expect(skill.replace(/\s+/g, " ")).toContain("the `State:` line is NOT the mission path");
    expect(skill.replace(/\s+/g, " ")).toContain("all mission management and run reconciliation calls");
    expect(skill).toContain("never derive a storage path");
    expect(skill).toContain("without polling or new");
    expect(prompt).toContain("resolution");
    const guidance = skill.replace(/\s+/g, " ");
    expect(guidance).toContain("REVIEWER_TIMEOUT_MS = 14400000");
    expect(guidance).toContain("`timeouts: {}` resets all to defaults");
    expect(guidance).toContain("a running child or replay of an existing one");
    expect(guidance).toContain("strictly greater than `launchedMs`");
    expect(guidance).toContain("Except for the explicit `budget-exhausted` top-level relaunch or an eligible `timeout` halt under the coordinator contract above");
    expect(guidance).not.toContain("Except for the explicit `budget-exhausted` top-level relaunch above, a retained native launch");
    expect(guidance).toContain("For unmutated final acceptance where every blocking failure is a timeout, halt `timeout` with status `partial`");
    expect(guidance).toContain("the same invocation with `gateFloorMs` strictly greater than `launchedMs`");
    expect(guidance).toContain("including any `error`, halt `blocked`/`environment` with log references, not a new task");
    expect(guidance).not.toContain("Timeout/error on a blocking command halts blocked/environment");
    expect(guidance).toContain("No blind retries, deadline inflation outside the coordinator timeout contract, arbitrary attempt quotas or weakened verification");
    expect(guidance).toContain("at most three generations, including the initial one");
    expect(guidance).toContain("Missing or changed originals are integrity failures");
    expect(guidance).toContain("same worktree and backlog");
    expect(guidance).not.toContain("Admitted prepare/selection views remain digest-only");
    expect(readme).toContain("operational arguments cannot clear a terminal halt");
  });

  test.each(["missing", "wrong", "compatible", "prompt-override", "provider-override"])("optional public get diagnoses the cwd profile and effective override body: %s", mode => {
    const root = repository(), prior = process.env.PI_CODING_AGENT_DIR;
    const agentDir = path.join(root, "agents"), configDir = path.join(root, ".pi");
    mkdirSync(agentDir); mkdirSync(configDir);
    process.env.PI_CODING_AGENT_DIR = path.join(root, "private-agent-config");
    const marker = "<!-- pitako-execute-contract: execution-inspector/1 -->";
    const source = read("agents/execution-inspector.md")
      .replace("extensions:\n", "extensions:\n  - ../extensions/file-sha256.ts\n")
      .replace(marker, mode === "missing" ? "" : mode === "wrong" ? "<!-- pitako-execute-contract: execution-inspector/0 -->" : marker);
    const sourcePath = path.join(agentDir, "execution-inspector.md");
    writeFileSync(sourcePath, source);
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "custom-checkout", pi: { subagents: { agents: ["./agents"] } } }));
    const override = { "pitako.execution-inspector": { systemPrompt: "Configured older policy: missing proof means blocked." } };
    if (mode.endsWith("override")) writeFileSync(path.join(configDir, "settings.json"), JSON.stringify({
      subagents: mode === "provider-override" ? { agentOverridesByProvider: { controlled: override } } : { agentOverrides: override },
    }));
    try {
      // Controlled PUBLIC management action; native profile loading/formatting only,
      // no provider, extension startup, child launch or invented get-JSON response.
      const response = handleManagementAction("get", { agent: "pitako.execution-inspector", agentScope: "both" }, {
        cwd: root, model: { provider: "controlled" } as never, modelRegistry: {} as never,
        discoverAgentsAll: (cwd, provider) => {
          expect(cwd).toBe(root);
          return discoverAgentsAll(cwd, provider, { globalNpmRoot: null });
        },
      });
      expect(response.isError).toBe(false);
      const detail = response.content.filter(item => item.type === "text").map(item => item.text).join("\n");
      expect(detail).toContain(`Path: ${sourcePath}`);
      expect(detail).toContain("Agent: pitako.execution-inspector (package)");
      expect(detail).toContain("Tools: read, grep, find, ls, bash, git_worktree_list");
      expect(detail).toContain(`Extensions: ${path.join(root, "extensions/file-sha256.ts")}`);
      const body = detail.split("\nSystem Prompt:\n")[1]!;
      expect(body).toBeDefined();
      expect(body.split("\n").includes(marker)).toBe(mode === "compatible");
      if (mode.endsWith("override")) {
        expect(readFileSync(sourcePath, "utf8")).toContain(marker);
        expect(body).toBe("Configured older policy: missing proof means blocked.");
      }
      // Public get is optional diagnosis, not a runtime admission certificate.
      // This checks the effective observation, NOT simulated model compliance.
    } finally {
      if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior;
    }
  });

  test("native profile loader preserves ordinary deadlines and read-only planning roles", () => {
    const root = repository(), prior = process.env.PI_CODING_AGENT_DIR;
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "pitako", pi: { subagents: { agents: [path.resolve("agents")] } } }));
    process.env.PI_CODING_AGENT_DIR = path.join(root, "private-agent-config");
    try {
      const loaded = discoverAgents(root, "project", undefined, { globalNpmRoot: null });
      const director = loaded.agents.find(agent => agent.name === "pitako.execution-director");
      expect(director?.defaultTimeoutMs).toBe(7200000);
      expect(director?.filePath).toBe(path.resolve("agents/execution-director.md"));
      const worker = loaded.agents.find(agent => agent.name === "pitako.worker");
      expect(worker?.defaultTimeoutMs).toBe(14400000);
      expect(worker?.filePath).toBe(path.resolve("agents/worker.md"));
      for (const role of ["worker", "execution-director"]) {
        const agent = loaded.agents.find(agent => agent.name === `pitako.${role}`)!;
        expect(agent.skills).toContain("verify-behavior");
        const skill = agent.skillPath?.map(entry => path.resolve(path.dirname(agent.filePath), entry))
          .find(entry => entry === path.resolve("skills/practical/verify-behavior"));
        expect(skill).toBeDefined();
        expect(readFileSync(path.join(skill!, "SKILL.md"), "utf8")).toContain("Triage a failing check");
        expect(agent.systemPrompt).toContain("verify-behavior");
      }
      for (const role of ["execution-inspector", "reviewer"]) {
        const agent = loaded.agents.find(agent => agent.name === `pitako.${role}`);
        expect(agent).toBeDefined(); expect(agent?.defaultTimeoutMs).toBeUndefined();
      }
    } finally {
      if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior;
    }
  });

  test("documented mission creation, inspection and launch reuse the designated store from a nested foreground cwd", () => {
    const root = repository(), foreground = path.join(root, "src"); mkdirSync(foreground);
    assignmentSpec(root);
    const resource = resourceWithAgentDir(path.join(root, "private-agent"));
    const missionId = "explicit.native-id", stores = new Map<string, Set<string>>();
    const calls: { args?: { missionPath?: string; timeouts?: { reviewerMs?: number; workerMs?: number; gateFloorMs?: number } }; action?: string; id?: string; agent?: string; agentScope?: string; workflow?: string; cwd?: string; options?: { missionId?: string } }[] = [];
    // Controlled native boundary: stores are keyed by request cwd, not its enclosing Git root.
    const subagent = (input: typeof calls[number]) => {
      calls.push(input);
      const cwd = path.resolve(foreground, input.cwd ?? ".");
      expect(cwd).toBe(root);
      if (input.action === "get") {
        expect(stores.size).toBe(0); expect(input.agentScope).toBe("both");
        return;
      }
      if (input.action === "resume") {
        expect(input.id).toBe("<exact-root-run-id>");
        expect(stores.get(cwd)?.has(missionId)).toBe(true);
        return;
      }
      if (input.action === "mission.create") stores.set(cwd, new Set([missionId]));
      else expect(stores.get(cwd)?.has(input.options?.missionId ?? "")).toBe(true);
      if (input.workflow === "pitako.execute") {
        // Resolve the actual documented launch; invalid operational arguments must
        // fail at the product entry point, not merely parse as JavaScript.
        const expanded = resource.resolve({ ...input.args });
        const config = JSON.parse(expanded.script.split("const config = ")[1]!.split(";\nconst pitakoReviewLibraryMode")[0]!);
        expect(config.timeouts).toEqual(input.args?.timeouts);
        expect(expanded.hostCommands.every(grant => !grant.command.includes("reviewerMs"))).toBe(true);
      }
      return { details: { missionId, missionPath: "/native/actual-mission.json" } };
    };
    const blocks = [...read("skills/execute/SKILL.md").matchAll(/```js\n([\s\S]*?)```/g)];
    for (const [, block] of blocks) {
      const script = block!.replaceAll("<designated-absolute-root>", root).replaceAll("<same-root>", root)
        .replaceAll("<explicit-native-mission-id>", missionId).replaceAll("<actual-returned-mission-path>", "/native/actual-mission.json")
        .replaceAll("<spec-id>", "assignment").replaceAll("<stable-invocation-id>", "human-1");
      new Function("subagent", script)(subagent);
    }
    expect(calls.map(call => call.action ?? call.workflow)).toEqual(["mission.create", "mission.show", "pitako.execute", "pitako.execute", "resume"]);
    expect(calls.find(call => call.workflow === "pitako.execute")?.args?.missionPath).toBe("/native/actual-mission.json");
    expect(calls.filter(call => call.workflow === "pitako.execute").map(call => call.args?.timeouts))
      .toEqual([undefined, { reviewerMs: 21600000, workerMs: 21600000, gateFloorMs: 3600000 }]);
    expect(read("skills/execute/SKILL.md").replace(/\s+/g, " ")).toContain("all mission management and run reconciliation calls");
  });

  test("Windows host commands transport exact arguments without cmd expansion or POSIX quoting", () => {
    const main = repository(), root = path.join(main, 'quoted\'" & %PATH% !expansion!');
    linkedWorktrees(main, [root]);
    const source = path.join(root, ".pitako/plans/assignment.md");
    mkdirSync(path.dirname(source), { recursive: true });
    const content = `---\npitako-spec: 1\nid: assignment\nstatus: complete\n---\n${SPEC_SECTIONS.map(title => `## ${title}\nAgreed ${title}.`).join("\n")}`;
    writeFileSync(source, content);
    const agentDir = path.join(main, "private-agent"); mkdirSync(agentDir);
    const prior = process.env.PI_CODING_AGENT_DIR;
    let resource;
    try { process.env.PI_CODING_AGENT_DIR = agentDir; resource = executionResource("win32"); }
    finally { if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior; }
    const expanded = resource.resolve({ root, id: "assignment", invocation: "human-1", missionId: "native.mission-1", missionPath: "/native/actual-mission.json", source });
    expect(expanded.hostCommands).toHaveLength(3);
    const grant = expanded.hostCommands[0]!;
    expect(grant.command.startsWith(`"${process.execPath}" -e "`)).toBe(true);
    const match = grant.command.match(/^"[^"]+" -e "([^"]+)"$/);
    expect(match).not.toBeNull();
    const payload = match![1]!.match(/Buffer.from\('([A-Za-z0-9+/=]+)','base64'\)/)![1]!;
    expect(JSON.parse(Buffer.from(payload, "base64").toString("utf8"))).toEqual([
      path.resolve("skills/execute/inspect.mjs"), root, "assignment", source, "admission",
      JSON.stringify({ missionId: "native.mission-1", missionPath: "/native/actual-mission.json", invocation: "human-1", sourceRefs: [],
        amendments: [], admission: { sourceRefs: [], agentDir } }),
    ]);
    expect(match![1]).not.toMatch(/[%!$`]/);
    const result = JSON.parse(execFileSync("node", ["-e", match![1]!], { encoding: "utf8" }));
    const config = JSON.parse(expanded.script.split("const config = ")[1]!.split(";\nconst pitakoReviewLibraryMode")[0]!);
    expect(result.binding).toBe(config.preliminary.binding);
    expect(result.admission).toEqual({ maxCycles: 3 });
    expect(result.checkout).toMatchObject({ head: expect.any(String), fingerprint: expect.any(String) });
  });

  test("POSIX host grants invoke the packaged Node entry without interpreting root metacharacters", () => {
    const main = repository(), root = path.join(main, "sibling ' & %PATH% !");
    linkedWorktrees(main, [root]);
    const spec = assignmentSpec(root);
    const expanded = resourceWithAgentDir(path.join(main, "private-agent")).resolve({ root, id: "assignment", invocation: "human-1", missionId: "native.mission-1", missionPath: "/native/actual-mission.json" });
    const grant = expanded.hostCommands.find(item => item.key === "inspect-initial")!;
    const result = JSON.parse(execFileSync("sh", ["-c", grant.command], { cwd: root, encoding: "utf8" }));
    expect(result.binding, JSON.stringify(result)).toBe(spec.binding); expect(result.admission).toEqual({ maxCycles: 3 });
    for (const name of ["plan", "execute"]) {
      const skill = read(`skills/${name}/SKILL.md`);
      expect(skill).toContain("inspect.mjs"); expect(skill.replace(/\s+/g, " ")).toContain("Node >=22.19.0");
      expect(skill).toContain("never shell-interpolated paths");
    }
  });

  test("preliminary capture preserves session-scoped registration lifecycle and exact native admission grant", () => {
    const root = repository();
    mkdirSync(path.join(root, ".pitako/plans"), { recursive: true });
    writeFileSync(path.join(root, ".pitako/plans/assignment.md"), `---\npitako-spec: 1\nid: assignment\nstatus: complete\n---\n${SPEC_SECTIONS.map(title => `## ${title}\nAgreed ${title}.`).join("\n")}\n`);
    const hooks = new Map<string, (event: unknown, context: unknown) => void>();
    planExecute({ on: (name: string, hook: (event: unknown, context: unknown) => void) => { hooks.set(name, hook); } } as unknown as ExtensionAPI);
    const first = randomUUID(), second = randomUUID();
    const ctx = (id: string) => ({ cwd: root, sessionManager: { getSessionId: () => id } });
    disposers.push(() => hooks.get("session_shutdown")!({}, ctx(second)));
    hooks.get("session_start")!({}, ctx(first));
    const args = { root, id: "assignment", invocation: "human-1", missionId: "native.mission-1", missionPath: "/native/actual-mission.json" };
    const resolved = resolveWorkflowResource("pitako.execute", args, first); expect(resolved.ok).toBe(true);
    expect(resolveWorkflowResource(" pitako.execute ", args, first).ok).toBe(true);
    expect(resolveWorkflowResource("pitako.execute", args, second).ok).toBe(false);
    const expanded = executionResource().resolve(args);
    expect(expanded.hostCommands).toHaveLength(3);
    expect(expanded.hostCommands).toEqual(["inspect-initial", "inspect-initial.r1", "inspect-initial.r2"]
      .map(key => ({ ...expanded.hostCommands[0], key })));
    for (const grant of expanded.hostCommands) { expect(grant.command).toContain(process.platform === "win32" ? `"${process.execPath}" -e "` : "skills/execute/inspect.mjs"); expect(grant.command).not.toMatch(/\b(?:commit|install|push)\b/); }
    expect(validateWorkflowScript(expanded.script)).toEqual({ ok: true, errors: [] });
    expect(() => executionResource().resolve({ ...args, invocation: "../escape" })).toThrow();
    expect(() => executionResource().resolve({ ...args, approval: true })).toThrow("Unknown");
    for (const unblock of [true, false, "true", 1, {}, [], null])
      expect(() => executionResource().resolve({ ...args, unblock })).toThrow("Unsupported execution argument: unblock.");
    for (const resolution of [null, {}, { loop: 1 }, { loop: 1, text: " " }, { loop: -1, text: "Continue" }, { loop: 1, text: "Continue", approval: true }])
      expect(() => executionResource().resolve({ ...args, resolution })).toThrow("Unsupported execution argument: resolution.");
    for (const missionPath of [undefined, "", "relative/guessed", false, {}])
      expect(() => executionResource().resolve({ ...args, missionPath })).toThrow("missionPath");
    for (const missionId of [undefined, "", " ", false, {}, "../escape", "native..mission", "native/mission", "x".repeat(129)])
      expect(() => executionResource().resolve({ ...args, missionId })).toThrow("missionId");
    expect(expanded.script).toContain('"missionId":"native.mission-1"');
    // Preliminary physical discovery is independently checked at native admission.
    const outside = mkdtempSync(path.join(tmpdir(), "pitako-admission-outside-")); roots.push(outside);
    composition.fake.outside(outside);
    expect(() => executionResource().resolve({ ...args, root: outside })).toThrow("explicitly prepare admission");
    hooks.get("session_start")!({}, ctx(second));
    expect(resolveWorkflowResource("pitako.execute", args, first).ok).toBe(false);
    expect(resolveWorkflowResource("pitako.execute", args, second).ok).toBe(true);
    hooks.get("session_shutdown")!({}, ctx(second)); hooks.get("session_shutdown")!({}, ctx(second));
    expect(resolveWorkflowResource("pitako.execute", args, second).ok).toBe(false);
  });

  test("preliminary capture keeps setup-preloaded complete sources and rejects unavailable discovery inputs", () => {
    const resource = executionResource();
    const missing = path.join(tmpdir(), `pitako-not-created-${randomUUID()}`);
    const root = repository();
    mkdirSync(path.join(root, ".pitako/plans"), { recursive: true });
    writeFileSync(path.join(root, ".pitako/plans/assignment.md"), `---\npitako-spec: 1\nid: assignment\nstatus: complete\n---\n${SPEC_SECTIONS.map(title => `## ${title}\nAgreed ${title}.`).join("\n")}\n`);
    const args = { root, id: "assignment", invocation: "human-1",
      missionId: "native.mission-1", missionPath: "/native/actual-mission.json" };
    const expanded = resource.resolve(args);
    expect(expanded.script).toContain(`const pitakoReviewLibraryMode = true;\n${read("skills/review/workflow.js")}\n${read("skills/execute/workflow.js")}`);
    expect(resource.resolve(Object.freeze(args))).toEqual(expanded);
    expect(() => resource.resolve({ ...args, root: missing })).toThrow("explicitly prepare admission");
    expect(existsSync(missing)).toBe(false);
    expect(expanded.hostCommands).toHaveLength(3);
  });

  test("foreground subdirectory is not treated as launch cwd; the public launch must match the designated root", () => {
    const root = repository(), nested = path.join(root, "src"); mkdirSync(nested);
    composition.fake.fakeRepo(root, { nested: ["src"] });
    assignmentSpec(root);
    const hooks = new Map<string, (event: unknown, context: unknown) => unknown>();
    planExecute({ on: (name: string, hook: (event: unknown, context: unknown) => unknown) => { hooks.set(name, hook); } } as unknown as ExtensionAPI);
    const sessionId = randomUUID(), ctx = { cwd: nested, sessionManager: { getSessionId: () => sessionId } };
    hooks.get("session_start")!({}, ctx);
    disposers.push(() => hooks.get("session_shutdown")!({}, ctx));
    const args = { root, id: "assignment", invocation: "human-1", missionId: "native.mission-1", missionPath: missionFiles(repository()).missionPath };
    const input = { workflow: "pitako.execute", args, options: { missionId: args.missionId } };
    const call = (cwd?: string, designatedRoot = root) => hooks.get("tool_call")!({ toolName: "subagent", input: { ...input, cwd, args: { ...args, root: designatedRoot } } }, ctx);
    expect(resolveWorkflowResource("pitako.execute", args, sessionId).ok).toBe(true);
    expect(call(root)).toBeUndefined(); expect(call("..")).toBeUndefined();
    expect(call()).toMatchObject({ block: true }); expect(call(nested)).toMatchObject({ block: true });
    const sibling = path.join(root, "..", `${path.basename(root)}-sibling`); roots.push(sibling);
    linkedWorktrees(root, [sibling]);
    expect(call(sibling)).toMatchObject({ block: true });
    expect(call(sibling, sibling)).toBeUndefined();
    expect(call(nested, nested)).toMatchObject({ block: true });
  });

  // Each fixture path exceeds macOS's 1024-byte PATH_MAX, so these cases run only where paths may be longer.
  for (const mode of ["siblings", "long-path"]) describe.skipIf(process.platform === "darwin")(`inspector preview ${mode}`, () => {
    let runPreview: () => Promise<void>;
    // Git worktrees and the native inspector's compilation cache belong to the fixture.
    beforeAll(() => { runPreview = preparePreview(mode); });
    test(`inspector metadata crosses a controlled 4096-byte native preview: ${mode}`, () => {
      const operation = runPreview();
      // Observe rejection immediately and await either outcome before removing roots.
      workflowSettlements.push(operation.then(() => {}, () => {}));
      return operation;
    });
  });

  function preparePreview(mode: string) {
    const main = repository();
    const parent = path.join(main, ...(mode === "long-path" ? Array.from({ length: 12 }, (_, index) => `${index}-` + '中é"\\'.repeat(22)) : ["siblings"]));
    mkdirSync(parent, { recursive: true });
    const root = path.join(parent, "designated");
    const members = [root];
    linkedWorktrees(main, members);
    const content = `---\npitako-spec: 1\nid: assignment\nstatus: complete\n---\n${SPEC_SECTIONS.map(title => `## ${title}\nAgreed ${title}.`).join("\n")}\n`;
    const locations: string[] = [];
    // Cross the preview byte limit with longer paths, not more Git worktrees.
    for (let index = 0; index < (mode === "siblings" ? 3 : 1); index++) {
      const sibling = mode === "long-path" ? root : path.join(parent, `sibling-${index}`,
        ...Array.from({ length: 8 }, (_, part) => `segment-${part}-` + 'é中"\\'.repeat(20)));
      if (sibling !== root) { members.push(sibling); linkedWorktrees(main, members); }
      const target = path.join(sibling, ".pitako/plans/assignment.md");
      mkdirSync(path.dirname(target), { recursive: true }); writeFileSync(target, content); locations.push(target);
    }
    const selected = locations.at(-1)!;
    const env = { ...process.env, PI_CODING_AGENT_DIR: path.join(root, "private-agent-settings"),
      NODE_COMPILE_CACHE: path.join(main, "inspector-compile-cache") };
    const rawDiscovery = JSON.parse(execFileSync("node", [path.resolve("skills/execute/inspect.mjs"), root, "assignment", ""], { encoding: "utf8", env }));
    const cache = new Map<string, string>();
    const { missionPath } = missionFiles(main);
    async function execute(source?: string) {
      const expanded = resourceWithAgentDir(path.join(root, "private-agent-settings")).resolve({ root, id: "assignment", invocation: "human-1", missionId: "native.mission-1", missionPath, ...(source ? { source } : {}) });
      const grants = new Map(expanded.hostCommands.map(grant => [grant.key, grant.command]));
      const storage = new Map<string, unknown>(), launched: string[] = [], envelopes: string[] = [];
      const result = await runWorkflowScript({ script: expanded.script,
        state: { get: key => storage.get(key), set: (key, value) => { storage.set(key, structuredClone(value)); } },
        launch: async (key, request) => {
          launched.push(key); expect(request.cwd).toBe(root);
          if (key.endsWith(".director")) expect(request.task).toContain(JSON.stringify(selected));
          // Preview transport keeps the real inspector; persistence uses the existing in-process boundary.
          return childResponse(key, request, { ...deterministicScripts, root, loopOperations,
            association: { missionPath, missionId: "native.mission-1" }, workflowRunId: randomUUID(),
            boardPath: path.join(main, "board.db"), commonDir: rawDiscovery.commonDir,
            selected: { source: selected, digest: digest(content) } }, checkout);

        },
        status: async () => { throw new Error("Unexpected status"); },
        host: async (key, params) => {
          expect(params.command).toBe(grants.get(key)!);
          let stdout = cache.get(params.command);
          if (stdout === undefined) {
            stdout = execFileSync("sh", ["-c", params.command], { cwd: root,
              env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
            cache.set(params.command, stdout);
          }
          if (key.startsWith("inspect-")) stdout = JSON.stringify({ ...JSON.parse(stdout), checkout }) + "\n";
          envelopes.push(stdout);
          const preview = Buffer.byteLength(stdout) <= 4096 ? stdout : Buffer.from(stdout).subarray(0, 4093).toString("utf8") + "...";
          return { key, kind: "command", state: "passed", ok: true, exitCode: 0, stdout: preview, stderr: "", outputPath: `/native/${key}.log`, durationMs: 0 };
        },
      });
      for (const envelope of envelopes) expect(Buffer.byteLength(envelope)).toBeLessThanOrEqual(4096);
      return { value: result.value, storage, launched, envelopes };
    }
    return async () => {
      expect(Buffer.byteLength(JSON.stringify(rawDiscovery))).toBeGreaterThan(4096);
      expect(rawDiscovery.candidates.map((item: { source: string }) => item.source).sort()).toEqual(mode === "siblings" ? [...locations].sort() : []);
      if (mode === "long-path") {
        // This path exceeds SQLite's filename limit. Test the real admission
        // preview independently of opening a store at that impractical path.
        const resource = resourceWithAgentDir(path.join(root, "private-agent-settings"));
        const { hostCommands } = resource.resolve({ root, source: selected, id: "assignment",
          invocation: "human-1", missionId: "native.mission-1", missionPath });
        const stdout = execFileSync("sh", ["-c", hostCommands.find(grant => grant.key === "inspect-initial")!.command],
          { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        expect(Buffer.byteLength(stdout)).toBeLessThanOrEqual(4096);
        const { head, fingerprint } = checkoutEvidence(root);
        expect(JSON.parse(stdout)).toMatchObject({ version: 1, checkout: { head, fingerprint },
          binding: preliminarySpec(root, "assignment", selected).binding });
        return;
      }
      if (mode === "siblings") {
        let error = "";
        try { await execute(); } catch (cause) { error = String(cause); }
        expect(error).toContain("Ambiguous spec-plan");
        expect(error).toContain("explicitly prepare admission");
        for (const source of locations) expect(error).toContain(source);
      }
      const chosen = await execute(selected);
      expect(chosen.value).toMatchObject({ status: "complete" });
      const { cursor, admission } = readExecuteAdmission(root, chosen.storage.get("pitako-execute"));
      expect(cursor.version).toBe(EXECUTE_STATE_VERSION);
      expect(admission.association).toMatchObject({ source: selected, digest: digest(content), root, commonDir: path.join(main, ".git") });
      expect([...chosen.storage.keys()]).toEqual(["pitako-execute"]);
      expect(chosen.envelopes).toHaveLength(1);
      expect(JSON.parse(chosen.envelopes[0]!).binding).toBe(preliminarySpec(root, "assignment", selected).binding);
    };
  }

  test.each(["escaped", "multibyte"])("maximum-size escaped specs close three cycles with one initial host call: %s", async kind => {
    const root = repository();
    const { missionPath, statePath } = missionFiles(repository());
    const prefix = `---\npitako-spec: 1\nid: assignment\nstatus: complete\n---\n${SPEC_SECTIONS.map(title => `## ${title}\nAgreed ${title}.`).join("\n")}\n`;
    const filler = kind === "escaped" ? '"\\' : "é中😀\n";
    const remaining = MAX_SPEC_BYTES - Buffer.byteLength(prefix), size = Buffer.byteLength(filler);
    const content = prefix + filler.repeat(Math.floor(remaining / size)) + "x".repeat(remaining % size);
    validateSpec(content, "assignment"); expect(Buffer.byteLength(content)).toBe(MAX_SPEC_BYTES);
    const source = path.join(root, ".pitako/plans/assignment.md");
    mkdirSync(path.dirname(source), { recursive: true }); writeFileSync(source, content);
    const preliminary = preliminarySpec(root, "assignment");
    const selected = { source, digest: digest(content) };
    const { head, fingerprint } = checkoutEvidence(root), actualCheckout = { head, fingerprint };
    const metadata = { ...deterministicScripts, inlineLoopIO: true, root, commonDir: preliminary.commonDir, selected,
      association: { missionPath, missionId: "native.mission-1" }, workflowRunId: randomUUID() };
    const expanded = executionResource().resolve({ root, id: "assignment", invocation: "human-1", missionId: "native.mission-1", missionPath });
    expect(expanded.hostCommands).toHaveLength(3);
    const grants = new Map(expanded.hostCommands.map(grant => [grant.key, grant.command]));
    const storage = new Map<string, any>(), hostKeys: string[] = [];
    const result = await runWorkflowScript({ script: expanded.script,
      state: { get: key => storage.get(key), set: (key, value) => {
        storage.set(key, structuredClone(value));
        writeFileSync(statePath, JSON.stringify(Object.fromEntries(storage)));
      } },
      launch: async (key, request) => {
        if (key.endsWith(".director")) expect(request.task).toContain(JSON.stringify(selected.source));
        if (!request.resume && request.agent !== "pitako.checkout-observer" && request.agent !== "pitako.execution-ledger" && pitakoAgentFamily(request.agent) !== "loop-io" && request.agent !== "pitako.request-observer" && request.agent !== "pitako.checkpoint-sealer" && request.agent !== "pitako.originals-verifier") expect(request.task).toContain(content);
        if (request.agent === "pitako.worker") captureCheckpoint(readExecuteIntentContext(root, storage.get("pitako-execute")).intent, ["owned"]);
        const response = await childResponse(key, request, { ...metadata, loopOperations }, actualCheckout, 3);
        if (key.endsWith(".compliance")) response.structuredOutput.requirements.slice(1).forEach((entry: any) => { entry.status = "fulfilled"; });
        return response;

      },
      status: async () => { throw new Error("Unexpected status"); },
      host: async (key, params) => {
        expect(params.command).toBe(grants.get(key)!); hostKeys.push(key);
        const stdout = JSON.stringify({ version: 1, binding: preliminary.binding, checkout: actualCheckout, admission: { maxCycles: 3 } }) + "\n";
        expect(Buffer.byteLength(stdout)).toBeLessThanOrEqual(4096);
        return { key, kind: "command", state: "passed", ok: true, exitCode: 0, stdout, stderr: "", outputPath: `/native/${key}.log`, durationMs: 0 };
      },
    });
    expect(result.value).toMatchObject({ status: "complete", loopsConsumed: 3 });
    expect(hostKeys).toEqual(["inspect-initial"]);
    const { cursor, admission, records } = readExecuteAdmission(root, storage.get("pitako-execute"));
    expect(admission.association).toMatchObject({ source: selected.source, digest: selected.digest });
    expect(cursor.budget.consumedLoops).toBe(3);
    expect(records.some(record => record.kind === "ledger")).toBe(true);
  });

  test.each(["fresh", "reentry"])("final phase without a task reuses its committed selection on reentry: %s", async mode => {
    const root = repository(), spec = assignmentSpec(root);
    const { missionPath, statePath } = missionFiles(repository());
    const { head, fingerprint } = checkoutEvidence(root), candidate = { head, fingerprint };
    const metadata = { ...deterministicScripts, inlineLoopIO: true, root, commonDir: spec.commonDir,
      selected: { source: spec.source, digest: spec.digest },
      association: { missionPath, missionId: "native.mission-1" }, workflowRunId: randomUUID() };
    const expanded = executionResource().resolve({ root, id: "assignment", invocation: "human-1",
      missionId: "native.mission-1", missionPath });
    const storage = new Map<string, any>(), calls: string[] = [], statuses: string[] = [];
    let cut = mode === "reentry";
    const selection = "invoke-human-1.l1.selectionIO";
    const options = { script: expanded.script,
      state: { get: (key: string) => structuredClone(storage.get(key)), set: (key: string, value: any) => {
        storage.set(key, structuredClone(value));
        writeFileSync(statePath, JSON.stringify(Object.fromEntries(storage)));
        if (cut && value.loop?.phase === "implementation" && value.action?.op === "selection" && !value.loop.attempt) {
          cut = false; throw Error("Controlled post-selection persistence interruption");
        }
      } },
      launch: async (key: string, request: any) => {
        calls.push(key);
        return childResponse(key, request, { ...metadata, loopOperations }, candidate);
      },
      status: async (key: string) => {
        statuses.push(key);
        if (mode === "fresh" || key !== selection) throw Error("No model producer lookup is needed for committed selection");
        return { key, agent: "pitako.loop-io", ok: true, output: `Run: ${key}\nState: complete`, artifactPaths: [], results: [] };
      },
      host: async (key: string) => ({ key, kind: "command" as const, state: "passed" as const, ok: true, exitCode: 0,
        stdout: JSON.stringify({ version: 1, binding: spec.binding, checkout: candidate, admission: { maxCycles: 3 } }),
        stderr: "", outputPath: `/native/${key}.log`, durationMs: 0 }),
    };
    const first = await runWorkflowScript(options);
    const result = mode === "reentry" ? await runWorkflowScript({ ...options,
      script: executionResource().resolve({ root, id: "assignment", invocation: "human-1",
        missionId: "native.mission-1", missionPath }).script }) : first;
    if (mode === "reentry") expect(first.value).toMatchObject({ status: "partial", loopsConsumed: 1 });
    expect(result.value).toMatchObject({ status: "complete", loopsConsumed: 1 });
    expect(calls.filter(key => key.endsWith(".director"))).toHaveLength(1);
    expect(calls.filter(key => key.endsWith(".acceptance.gate"))).toHaveLength(1);
    expect(calls.some(key => key.includes(".t1."))).toBe(false);
    expect(statuses).toEqual(mode === "fresh" ? [] : [selection]);
    expect(calls.filter(key => key.startsWith(selection))).toEqual(mode === "fresh" ? [selection] : [selection, `${selection}.committed.r1`]);
  });

  test.each(["canonical", "descriptive", "id-only", "unknown", "uncaptured", "missing", "failed", "not-run", "stale", "missing-identity", "invalid-identity",
    "malformed-later", "duplicate", "producer-conflict", "binding-conflict", "invalid-dependency", "invalid-dependency-lost", "invalid-dependency-unresolved"])(
    "registered normal route admits only workflow-owned gate evidence (%s)", async mode => {
      const root = repository(), spec = assignmentSpec(root);
      const { missionPath, statePath } = missionFiles(repository());
      writeFileSync(path.join(root, "owned"), "Existing uncommitted WIP");
      const { head, fingerprint } = checkoutEvidence(root), checkout = { head, fingerprint };
      const metadata = { ...deterministicScripts, inlineLoopIO: true, root, withTask: true, commonDir: path.join(root, ".git"),
        selected: { source: spec.source, digest: spec.digest },
        association: { missionPath, missionId: "native.mission-1" }, workflowRunId: randomUUID(),
        gateReceipt(input: any, receipt: any) {
          if (input.task.id !== "change") return receipt;
          if (mode === "missing") receipt.gates = [];
          if (mode === "failed" && workers === 1) { receipt.gates[0].status = "fail"; receipt.gates[0].exit = 1; }
          if (mode === "not-run" && workers === 1) { receipt.gates[0].status = "timeout"; receipt.gates[0].exit = null; }
          if (mode === "stale") receipt.after = { ...checkout, fingerprint: "d".repeat(64) };
          if (mode === "missing-identity") receipt.before = null;
          if (mode === "invalid-identity") receipt.after = { head: "not-captured", fingerprint: "restored" };
          if (mode === "duplicate") receipt.gates.push(structuredClone(receipt.gates[0]));
          if (mode === "malformed-later") receipt.gates.push({ id: "diagnostic", status: "invalid" });
          return receipt;
        } };
      const resolved = executionResource().resolve({ root, id: "assignment", invocation: "human-1",
        missionId: "native.mission-1", missionPath });
      const storage = new Map<string, any>(), calls: string[] = [], originals: any[] = [];
      const invalidDependency = mode.startsWith("invalid-dependency");
      const malformed = ["missing", "missing-identity", "invalid-identity", "malformed-later", "duplicate"].includes(mode);
      const resumes = ["failed", "not-run"].includes(mode);
      let workers = 0;
      const observed = await runWorkflowScript({ script: resolved.script,
        state: { get: key => structuredClone(storage.get(key)), set: (key, value: any) => {
          storage.set(key, structuredClone(value));
          writeFileSync(statePath, JSON.stringify(Object.fromEntries(storage)));
        } },
        launch: async (key, request) => {
          calls.push(key);
          const response = await childResponse(key, request, { ...metadata, loopOperations }, checkout, 1,
            request.agent === "pitako.worker" ? { status: "complete", work: "Scoped behavior implemented", remaining: [],
              knowledge: mode === "unknown" || mode === "uncaptured" ? { findings: [null], handoff: 42 }
                : { findings: [], handoff: "Current scoped source implements the required behavior." },
            } : undefined);
          if (request.agent === "pitako.execution-director" && resumes)
            for (const change of response.structuredOutput.changes)
              if (change.kind === "add" && change.task.id === "change")
                change.task.gates[0].command = "test -f .pi/test-repaired";
          if (request.agent === "pitako.execution-director" && invalidDependency) {
            response.structuredOutput.select = "change";
            const change = response.structuredOutput.changes[0];
            change.task.dependsOn = ["prerequisite"];
            response.structuredOutput.changes.push({ kind: "add", reason: "Required prerequisite",
              task: { ...structuredClone(change.task), id: "prerequisite", dependsOn: [] } });
          }
          if (request.agent === "pitako.worker") {
            workers++;
            if (resumes && workers === 2) writeFileSync(path.join(root, ".pi/test-repaired"), "");
            const task = JSON.parse(String(request.task).split("COMPLETE SELECTED TASK:\n")[1]!.split("\nTASK CONTINUATION")[0]!);
            expect(task.id).toBe("change");
            captureCheckpoint(readExecuteIntentContext(root, storage.get("pitako-execute")).intent, ["owned"]);
            expect((request.outputSchema as any).properties).not.toHaveProperty("checks");
            expect((request.outputSchema as any).properties).not.toHaveProperty("checkpointReceipt");
            // Historical or malformed worker check echoes have no gate authority.
            response.structuredOutput.checks = [{ id: mode, result: "passed", before: null, after: { head: "invalid" } }];
            if (mode === "producer-conflict") response.agent = "pitako.reviewer";
            if (mode === "binding-conflict") response.output = JSON.stringify({ ...response.structuredOutput, work: "Conflicting binding" });
            originals.push({ response, original: structuredClone(response) });
          }
          return response;
        },
        status: async key => ({ key, ok: true, output: "State: complete", artifactPaths: [], results: [] }),
        host: async key => ({ key, kind: "command", state: "passed", ok: true, exitCode: 0,
          stdout: JSON.stringify({ version: 1, binding: spec.binding, checkout, admission: { maxCycles: 3 } }),
          stderr: "", outputPath: `/native/${key}.log`, durationMs: 0 }),
      });
      const valid = ["canonical", "descriptive", "id-only", "unknown", "uncaptured"].includes(mode) || resumes;
      expect(observed.value).toMatchObject({ status: valid ? "complete" : invalidDependency ? "partial" : "blocked",
        loopsConsumed: valid ? 2 : invalidDependency ? 3 : 1 });
      const { records } = readExecuteAdmission(root, storage.get("pitako-execute"));
      const history = records.filter(record => record.kind === "ledger").flatMap(record => (record.body as any).entries);
      const archived = history.filter(entry => entry.kind === "loop").map(entry => entry.body);
      const seals = history.filter(entry => entry.kind === "unit").map(entry => entry.body.checkpoint.kind);
      expect(workers).toBe(invalidDependency ? 0 : resumes ? 2 : 1);
      expect(calls.filter(key => key.endsWith(".director"))).toHaveLength(valid ? 2 : invalidDependency ? 3 : 1);
      if (valid) {
        expect(seals).toEqual(resumes ? ["pause", "unit"] : ["unit"]);
        const backlog = JSON.parse(readFileSync(path.join(root, ".pitako/backlog/assignment.json"), "utf8"));
        expect(backlog.tasks.find((task: any) => task.id === "change").status).toBe("done");
        expect(archived.at(-1)?.kind).toBe("final");
      }
      if (malformed) { expect(seals).toEqual([]); expect((observed.value as any).reason)
        .toBe("Gate lacks a valid terminal receipt; inspect invoke-human-1.l1.t1.a1.gate.r2: invalid gate stdout"); }
      if (invalidDependency) {
        expect(calls.filter(key => /\.director\.d1$/.test(key))).toHaveLength(3);
        expect(calls.filter(key => /\.selectionIO\.d1$/.test(key))).toHaveLength(3);
        expect(archived).toHaveLength(3);
        for (const entry of archived) expect(entry.plan).toMatchObject({ stage: "rejected",
          rejection: { diagnostic: expect.stringContaining("dependencies") } });
        expect(calls.some(key => key.includes("recover"))).toBe(false);
      }
      if (mode === "invalid-dependency-lost" || mode === "invalid-dependency-unresolved") {
        const before = structuredClone(storage.get("pitako-execute")), count = calls.length, statuses: string[] = [];
        expect(before.action.kind).toBe("terminal");
        const replayResource = executionResource().resolve({
          root, id: "assignment", invocation: "human-1", missionId: "native.mission-1", missionPath,
        });
        const replay = await runWorkflowScript({ script: replayResource.script,
          state: { get: key => structuredClone(storage.get(key)), set: (key, value) => {
            storage.set(key, structuredClone(value));
            writeFileSync(statePath, JSON.stringify(Object.fromEntries(storage)));
          } },
          status: async key => { statuses.push(key); return { key, ok: true, output: "", artifactPaths: [], results: [] }; },
          launch: async (key, request) => {
            calls.push(key);
            if (request.agent !== "pitako.execution-inspector") return await childResponse(key, request, { ...metadata, loopOperations }, checkout);
            return { key, ok: true, output: "", runId: `native-${key}`, agent: request.agent, structuredOutput: {
              status: mode.endsWith("lost") ? "lost" : "unresolved", reason: "Original unavailable", original: null,
              workerResult: null, originalAvailable: false, binding: "unavailable", comparison: "neither", provenance: ["/native/original"] } };
          },
          host: async (key, params) => ({ key, kind: "command", state: "passed", ok: true, exitCode: 0,
            stdout: execFileSync("sh", ["-c", params.command], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
            stderr: "", outputPath: `/native/${key}.log`, durationMs: 0 }),
        });
        expect(replay.value).toMatchObject({ status: "partial", loopsConsumed: 3 });
        expect(storage.get("pitako-execute")).toEqual(before);
        expect(calls).toHaveLength(count); expect(statuses).toEqual([]);
      }
      if (mode === "stale") { expect(seals).toEqual([]); expect((observed.value as any).reason)
        .toBe("Gate lacks a valid terminal receipt; inspect invoke-human-1.l1.t1.a1.gate.r2: invalid gate stdout"); }
      if (mode === "producer-conflict") expect((observed.value as any).reason).toContain("Worker producer/run identity conflicts with frozen attempt");
      if (mode === "binding-conflict") expect((observed.value as any).reason).toContain("binding");
      expect(calls.some(key => key.includes(".review."))).toBe(valid);
      for (const { response, original } of originals) expect(response).toEqual(original);
    });

  test("registered amendment context reaches verify-behavior workers and whole-spec review/compliance assembly", async () => {
    const root = repository(), spec = assignmentSpec(root);
    const { missionPath, statePath } = missionFiles(repository());
    const metadata = { ...deterministicScripts, inlineLoopIO: true, root, withTask: true, commonDir: path.join(root, ".git"), candidates: [],
      association: { missionPath, missionId: "native.mission-1" }, workflowRunId: randomUUID(),
      selected: { source: `${root}/.pitako/plans/assignment.md`, digest: digest(spec.content), chunks: 1 } };
    const amendmentPath = path.join(root, "human-amendment.md");
    const amendmentBody = "Complete current human amendment A1: checkpoint-first recovery.";
    writeFileSync(amendmentPath, amendmentBody);
    const { head, fingerprint } = checkoutEvidence(root), candidate = { head, fingerprint };
    const expanded = executionResource().resolve({ root, id: "assignment", invocation: "human-1", missionId: "native.mission-1", missionPath, amendments: [{ path: amendmentPath, sha256: digest(amendmentBody), provenance: "Current human delivered A1 before plan publication" }] });
    const review = read("skills/review/workflow.js"), execute = read("skills/execute/workflow.js");
    expect(expanded.script.endsWith(`const pitakoReviewLibraryMode = true;\n${review}\n${execute}`)).toBe(true);
    const storage = new Map<string, any>(), calls: any[] = [], inspections: string[] = [];
    const result = await runWorkflowScript({ script: expanded.script,
      state: { get: key => storage.get(key), set: (key, value) => {
        storage.set(key, structuredClone(value));
        writeFileSync(statePath, JSON.stringify(Object.fromEntries(storage)));
      } },
      launch: async (key, request) => {
        calls.push({ key, ...request });
        expect(request.cwd).toBe(root); expect(request.outputSchema).toBeDefined();
        if (request.agent === "pitako.worker") captureCheckpoint(readExecuteIntentContext(root, storage.get("pitako-execute")).intent, ["owned"]);
        const response = await childResponse(key, request, { ...metadata, loopOperations }, candidate);
        if (!request.resume && request.agent !== "pitako.checkout-observer" && request.agent !== "pitako.execution-ledger" && pitakoAgentFamily(request.agent) !== "loop-io" && request.agent !== "pitako.request-observer" && request.agent !== "pitako.checkpoint-sealer" && request.agent !== "pitako.originals-verifier") {
          expect(request.task, key).toContain(amendmentPath);
          expect(request.task, key).toContain(digest(amendmentBody));
          expect(request.task, key).toContain("Current human delivered A1 before plan publication");
        }
        return response;
      },
      status: async () => { throw new Error("Unexpected routine recovery"); },
      host: async (key) => {
        inspections.push(key);
        return { key, kind: "command", state: "passed", ok: true, exitCode: 0,
          stdout: JSON.stringify({ version: 1, binding: spec.binding, checkout: candidate, admission: { maxCycles: 3 } }),
          stderr: "", outputPath: `/native/${key}.log`, durationMs: 0 };
      },
    });
    expect(result.value).toMatchObject({ status: "complete", loopsConsumed: 2, actionRequired: "none" });
    expect(calls.filter(call => call.agent !== "pitako.execution-ledger" && pitakoAgentFamily(call.agent) !== "loop-io" && call.agent !== "pitako.request-observer" && call.agent !== "pitako.checkpoint-sealer" && call.agent !== "pitako.originals-verifier").map(call => call.key)).toEqual(["invoke-human-1.l1.director", "invoke-human-1.l1.t1.a1",
      "invoke-human-1.l1.t1.a1.task-reviewer", "invoke-human-1.l1.t1.a1.task-synthesis", "invoke-human-1.l2.director",
      "invoke-human-1.l2.review.director-prepare", "invoke-human-1.l2.review.independent-evidence-contract-r1", "invoke-human-1.l2.review.independent-evidence-contract-r2",
      "invoke-human-1.l2.review.independent-a-r1", "invoke-human-1.l2.review.independent-a-r2",
      "invoke-human-1.l2.review.director-synthesis", "invoke-human-1.l2.compliance", "invoke-human-1.l2.checkout"]);
    expect(inspections).toEqual(["inspect-initial"]);
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "pitako", pi: { subagents: { agents: [path.resolve("agents")] } } }));
    const prior = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = path.join(root, "private-agent-config");
    let loaded;
    try { loaded = discoverAgents(root, "project", undefined, { globalNpmRoot: null }); }
    finally {
      if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior;
    }
    const bodies = new Map(loaded.agents.map(agent => {
      const { resolved, missing } = resolveSkills(agent.skills ?? [], root, agent.skillPath, path.dirname(agent.filePath));
      expect(missing).toEqual([]);
      if (["pitako.worker", "pitako.reviewer"].includes(agent.name)) {
        expect(resolved.find((skill: any) => skill.name === "verify-behavior")?.path)
          .toBe(path.resolve("skills/practical/verify-behavior/SKILL.md"));
      }
      return [agent.name.replace("pitako.", ""), buildEffectiveSystemPrompt({ agent, resolvedSkills: resolved, cwd: root })];
    }));
    const priorContexts = new Map<string, string>();
    for (const call of calls.filter(call => call.agent !== "pitako.checkout-observer" && call.agent !== "pitako.execution-ledger" && pitakoAgentFamily(call.agent) !== "loop-io" && call.agent !== "pitako.request-observer" && call.agent !== "pitako.checkpoint-sealer" && call.agent !== "pitako.originals-verifier")) {
      const role = (call.agent ?? "pitako.reviewer").replace("pitako.", "");
      const assembled = [read("AGENTS.md"), bodies.get(role),
        call.resume ? priorContexts.get(call.resume) : "", call.task].join("\n");
      priorContexts.set(`native-${call.key}`, assembled);
      for (const obsolete of ["sole delegating cycle director", "create all known stages pending", "Prepare an implementation TODO", "reports actual spec/check/review evidence and its current-checkout association", "Only the execution director delegates"])
        expect(assembled).not.toContain(obsolete);
      expect(assembled).toContain(spec.content);
      if (role === "worker" || role === "reviewer") {
        // Rejects delivery only to workers, orphan announcements, or an altered
        // frozen association. Controlled child verdicts do not prove obedience.
        expect(assembled).toContain(amendmentPath);
        expect(assembled).toContain(digest(amendmentBody));
        expect(assembled).toContain("Current human delivered A1 before plan publication");
        for (const instruction of ["read and hash the FULL source", "human-delivery provenance",
          "unchanged base sources", "missing/changed amendment", "not permission to replace frozen",
          "new checkpoint observations do not fulfill a missing historical contrast"])
          expect(assembled).toContain(instruction);
        expect(assembled).toContain(amendmentPath);
        expect(assembled).toContain(digest(amendmentBody));
        expect(assembled).toContain("load and apply verify-behavior");
        expect(assembled).toContain(`<location>${path.resolve("skills/practical/verify-behavior/SKILL.md")}</location>`);
        // Native assembly advertises a readable skill, not an injected body or model obedience.
        expect(assembled).not.toContain("## Verify the assignment before the solution");
        expect(assembled).toContain("Distinguish correctness from sufficiency");
      }
      if (call.key.endsWith(".compliance")) {
        for (const guidance of ["Before examining the solution", "not the diff, task plan",
          "current evidence and limits", "Unresolved material gaps prevent fulfillment",
          "minor uncertainty", "not test counts"])
          expect(call.task).toContain(guidance);
        expect(assembled).toContain("inventory of ALL obligations from the COMPLETE selected specs");
        expect(assembled).toMatch(/actual acceptance criteria AND obligations in expected\s+behavior, constraints, verification and other sections/);
        expect(assembled).not.toContain("EACH of the 17 acceptance criteria");
      }
    }
    const { admission, records } = readExecuteAdmission(root, storage.get("pitako-execute"));
    expect(admission.association.sourceRefs).toEqual([]);
    expect(admission.association.maxCycles).toBe(3);
    expect(admission.association.digest).toBe(digest(spec.content));
    expect(records.filter(row => row.kind === "operation" && (row.body as any).operation === "selection")
      .map(row => (row.body as any).request.plan.ref.key)).toEqual(["invoke-human-1.l1.director", "invoke-human-1.l2.director"]);
    expect(readFileSync(amendmentPath, "utf8")).toBe(amendmentBody);
    expect(calls.find(call => call.agent === "pitako.execution-director").task).toContain("then END");
    expect(calls.find(call => call.agent === "pitako.worker")).toMatchObject({ reads: false, progress: false, timeoutMs: 14400000, acceptance: { level: "none" } });
    for (const instructions of [profileNote("coding"), read("skills/pitako-coding/SKILL.md"), read("prompts/execute.md"), read("skills/execute/SKILL.md")])
      expect(instructions).not.toContain("Only the execution director delegates");
    for (const role of ["worker", "execution-inspector"]) {
      const body = bodies.get(role)!;
      expect(body).toContain("checkpoint-first");
      expect(body).toContain("best-effort");
      expect(body).toContain("historical");
      expect(body).toContain("human-delivery provenance");
      expect(body).not.toContain("Restoration needs\ncurrent settled-producer observations");
    }
    expect(bodies.get("execution-inspector")).not.toContain("Prepare\nan implementation TODO");
  });

  test.each(["published", "optional-failure", "missing-publication", "failed-publication", "partial-failed", "incomplete", "wrong-producer", "missing-run", "failed-missing-run", "failed-native-producer", "native-producer-mismatch", "native-key-mismatch", "native-run-mismatch", "no-original", "output-only", "blocked", "inaccessible", "capacity", "terminal-success", "running", "nested-running", "running-failed", "detached-failed", "recovery-failed", "acceptance-recovery-failed", "contradictory-state", "contradictory-outcome", "contradictory-stop", "contradictory-interrupted", "contradictory-timeout", "contradictory-exit", "contradictory-budget", "contradictory-permission", "stopped", "permission-capacity", "published-contradictory-state", "published-contradictory-outcome", "published-contradictory-stop", "published-contradictory-interrupted", "published-contradictory-timeout", "published-contradictory-exit", "published-contradictory-budget", "published-contradictory-permission"])("initial planning handoff keeps exact originals separate: %s", async mode => {
    const root = mkdtempSync(path.join(tmpdir(), "pitako-plan-context-")); roots.push(root);
    const calls: Record<string, any>[] = [], originals = new Map<string, any>(), storage = new Map<string, any>();
    const brief = "Assignment with active human decisions, provenance and version-specific sources";
    const contextExample = read("skills/plan/SKILL.md").match(/args: (\{ brief, workDescription: [^`]+\})/)![1]!;
    const contextArgs = new Function("brief", `return (${contextExample});`)(brief);
    contextArgs.workDescription = contextArgs.workDescription.replace("<concrete single-line work>", "Stream parser limits " + "with complete bounded memory evidence ".repeat(12));
    contextArgs.consultation = contextArgs.consultation.replace("<stable-id>", "parser-plan");
    const missionPath = path.join(root, "state.json");
    // Model the external whole-file UTF-8 boundary, including unrelated keys.
    const priorState = { unrelated: ["capacity", "permission-capacity"].includes(mode) ? "é".repeat(127 * 1024) : "retained history" };
    const priorBytes = JSON.stringify(priorState, null, 2);
    expect(Buffer.byteLength(priorBytes)).toBeLessThan(256 * 1024);
    writeFileSync(missionPath, priorBytes);
    let writes = 0, providersSettled = 0;
    const work = runWorkflowScript({ script: read("skills/plan/context.js"), args: contextArgs,
      state: { get: key => storage.get(key), set: async (key, value) => {
        writes++;
        throw Error(`Planning must not persist mission state: ${key}`);
      } },
      launch: async (key, request) => {
        calls.push(request);
        if (typeof request.agent !== "string" || typeof request.task !== "string") throw Error("Expected named provider and task");
        const association = Object.fromEntries(Object.entries((request.outputSchema as any).properties.association.properties).map(([key, value]: [string, any]) => [key, value.const]));
        const original = { association, delivery: "complete", status: mode === "blocked" ? "blocked" : "ready",
          report: `FULL-ORIGINAL-${key}: extensive evidence, counterarguments and coverage not for inline delivery.`,
          briefing: { facts: ["Parser buffers whole input"], reasons: ["Memory grows with input"], contradictions: ["A faster path retains more memory"],
            limits: ["Host memory unmeasured"], questions: ["Independent human question: prefer bounded memory?", "Dependent question: verify host limit before sizing"],
            sources: ["src/parser.ts:10; library 1.2"], essentialReasons: ["Sizing requires exact measurements in this original, then host evidence"] } };
        if (["capacity", "permission-capacity"].includes(mode)) original.report += "é".repeat(2048);
        if (mode === "partial-failed") { original.status = "blocked"; original.briefing.facts = []; }
        if (["blocked", "missing-publication", "native-run-mismatch", "wrong-producer", "published-contradictory-stop"].includes(mode))
          original.briefing.facts = [];
        if (mode === "incomplete") delete (original as any).delivery;
        if (mode === "wrong-producer") original.association.producer = "pitako.other";
        originals.set(key, original);
        const savedOutputPath = path.join(root, `${key}.json`);
        writeFileSync(savedOutputPath, JSON.stringify(original));
        if (mode === "inaccessible") rmSync(savedOutputPath);
        providersSettled++;
        const receiptMode = mode.replace(/^published-/, "");
        const receipts: Record<string, any> = {
          "terminal-success": { state: "completed" },
          running: { state: "running" },
          "running-failed": { ok: false, state: "running", terminalOutcome: { state: "partial", reason: "timeout" } },
          "detached-failed": { ok: false, detached: true },
          "recovery-failed": { ok: false, recovery: { reason: "acceptance-metadata-rejected" } },
          "acceptance-recovery-failed": { ok: false, acceptance: { recovery: { reason: "pending" } } },
          "contradictory-state": { state: "failed" },
          "contradictory-outcome": { terminalOutcome: { state: "partial", reason: "budget_exhausted" } },
          "contradictory-stop": { stopped: true },
          "contradictory-interrupted": { interrupted: true },
          "contradictory-budget": { toolBudgetBlocked: true },
          "contradictory-permission": { error: "Blocked by pi-subagents permission rule: controlled refusal" },
          stopped: { ok: false, state: "stopped", stopped: true, error: "Controlled user Stop" },
          "permission-capacity": { ok: false, state: "failed", error: "Blocked by pi-subagents permission rule: controlled refusal" },
        };
        const nonpublishedReceipt = mode.endsWith("-failed") || mode.startsWith("contradictory-") || mode === "permission-capacity";
        return { key, ok: !["failed-publication", "partial-failed", "capacity", "failed-missing-run", "failed-native-producer", "no-original", "output-only"].includes(mode), output: mode === "output-only" ? JSON.stringify(original) : "NOT A FULL ORIGINAL", ...(["missing-run", "failed-missing-run"].includes(mode) ? {} : { runId: `run-${key}` }), artifactPaths: [],
          ...(["no-original", "output-only"].includes(mode) ? {} : { structuredOutput: original }), outputReference: savedOutputPath,
          ...(receipts[receiptMode] ?? {}),
          ...(["failed-publication", "partial-failed"].includes(mode) ? {
            error: `Mandatory output save failed\n\nOutput:\n${JSON.stringify(original, null, 2)}`,
          } : {}),
          ...(nonpublishedReceipt ? { outputSaveError: "Required save denied" } : {}),
          ...(mode === "optional-failure" ? { metadataSaveError: "Optional trace unavailable" } : {}),
          ...(["failed-publication", "partial-failed", "capacity", "failed-missing-run", "failed-native-producer", "no-original", "output-only"].includes(mode) ? { outputSaveError: "Required save denied" } : {}),
          results: [{ index: 0, agent: ["native-producer-mismatch", "failed-native-producer"].includes(mode) ? "pitako.other" : request.agent,
            ...(mode === "native-key-mismatch" ? { workflowKey: "other-key" } : {}),
            ...(mode === "native-run-mismatch" ? { runId: "other-run" } : {}), task: request.task, exitCode: receiptMode === "contradictory-exit" ? 1 : 0,
            ...(mode === "nested-running" ? { state: "running" } : {}),
            ...(receiptMode === "contradictory-timeout" ? { timedOut: true } : {}),
            ...(mode === "partial-failed" ? { state: "failed", terminalOutcome: { state: "partial", reason: "timeout" } } : {}),
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 }, structuredOutputPath: path.join(root, "optional.json"),
            ...(["missing-publication", "failed-publication", "partial-failed", "capacity", "failed-missing-run", "failed-native-producer", "no-original", "output-only"].includes(mode) ? {} : { savedOutputPath, outputReference: { path: savedOutputPath, bytes: Buffer.byteLength(JSON.stringify(original)), lines: 1, message: "Saved" } }) }] };
      },
      status: async () => { throw new Error("Status preview is not an original"); },
    });
    const outcome = await work;
    expect(writes).toBe(0);
    expect(storage.size).toBe(0);
    expect(readFileSync(missionPath, "utf8")).toBe(priorBytes);
    expect(providersSettled).toBe(2);
    const value = structuredClone(outcome.value) as any;
    const ready = ["published", "optional-failure", "inaccessible", "terminal-success"].includes(mode);
    expect(value.status).toBe(ready ? "ready" : "blocked");
    expect(calls.map(call => call.agent)).toEqual(["pitako.scout", "pitako.researcher"]);
    expect(calls.every(call => call.context === "fresh" && call.outputMode === "file-only" && typeof call.output === "string")).toBe(true);
    for (const [index, call] of calls.entries()) {
      expect(call.label).toBe(`Initial ${index ? "researcher" : "scout"} evidence: ${contextArgs.workDescription.trim()}`);
      expect(call.outputSchema.properties.association.properties.key.const).toBe(`initial-${index ? "researcher" : "scout"}`);
      expect(call.phase).toBe("initial-context"); expect(call.task.split("\n")[0]).toBe(call.label);
      expect(call.task).toContain(brief); expect(call.task).toContain("Human preferences belong to the foreground user");
      expect(call.task).toContain("Only the real human in foreground");
      const evidence = value.evidence[index], reference = value.originals[index];
      expect(reference).toMatchObject({ query: "parser-plan", revision: 1, producer: call.agent, key: `initial-${index ? "researcher" : "scout"}`, attempt: 1, access: "unobserved" });
      expect(JSON.stringify(value)).not.toContain("FULL-ORIGINAL-");
      if (ready || mode === "blocked") expect(evidence.briefing).toEqual(originals.get(reference.key).briefing);
      else expect(evidence.briefing).toBeNull();
      if (reference.published) {
        const exact = reference.results[0].savedOutputPath;
        expect(reference.results[0].outputReference).toEqual({ path: exact,
          bytes: Buffer.byteLength(JSON.stringify(originals.get(reference.key))), lines: 1, message: "Saved" });
        if (mode === "inaccessible") {
          expect(() => readFileSync(exact)).toThrow();
          expect(reference.access).toBe("unobserved");
          expect(value.guidance).toContain("block dependent conclusions if inaccessible");
          expect(evidence.briefing.questions[0]).toContain("Independent human question");
        } else expect(JSON.parse(readFileSync(exact, "utf8"))).toEqual(originals.get(reference.key));
      }
      if (["missing-publication", "failed-publication", "partial-failed"].includes(mode)) {
        expect(reference.sufficient).toBe(false);
        expect(reference.published).toBe(false);
        if (["failed-publication", "partial-failed"].includes(mode)) {
          expect(reference.diagnostic).toContain("publication failed");
          expect(reference.succeeded).toBe(false);
        }
      }
      expect(reference.failedOriginal).toBeUndefined();
      if (!ready) expect(reference.sufficient).toBe(false);
      if (["running", "nested-running", "running-failed", "detached-failed", "recovery-failed", "acceptance-recovery-failed"].includes(mode)) {
        expect(reference.terminal).toBe(false);
        expect(reference.succeeded).toBe(false);
      }
      if (mode.includes("contradictory-")) {
        expect(reference.succeeded).toBe(false);
      }
      if (mode === "partial-failed") {
        expect(reference.terminal).toBe(true);
        expect(reference.succeeded).toBe(false);
        expect(evidence.briefing).toBeNull();
      }
    }
    const skill = read("skills/plan/SKILL.md");
    for (const contract of ["ACTUAL\nHUMAN", "then wait", "ONLY", "Never implements product code", "approved: true", "ENTIRE currently unblocked frontier"])
      expect(skill).toContain(contract);
    expect(validateWorkflowScript(read("skills/plan/context.js")).ok).toBe(true);
  });

  test("initial context rejects a missing concrete caller work description before dispatch", async () => {
    let launches = 0;
    await expect(runWorkflowScript({ script: read("skills/plan/context.js"), args: { brief: "Administrative rules first" },
      launch: async () => { launches++; throw Error("Unexpected launch"); }, status: async () => { throw Error("Unexpected status"); },
    })).rejects.toThrow("workDescription");
    expect(launches).toBe(0);
  });

  describe("initial plan context validation correction", () => {
    const args = { brief: "Find the cause of high parser memory use.", workDescription: "Parser memory use" };
    const noHost = async () => { throw Error("Plan context must not use host commands or status previews"); };
    const noState = { get: () => undefined, set: () => { throw Error("Plan context must not write mission state"); } };
    const associations = (request: Record<string, unknown>) => Object.fromEntries(Object.entries(
      (request.outputSchema as {properties: {association: {properties: Record<string, {const: unknown}>}}}).properties.association.properties
    ).map(([field, schema]) => [field, schema.const]));
    function readyBriefing(key: string, request: Record<string, unknown>, savedOutputPath = `/native/${key}.json`) {
      const association = associations(request), agent = String(association.producer), runId = `native-${key}`;
      return { key, agent, runId, ok: true, output: "", artifactPaths: [], results: [{ agent, runId, workflowKey: key, exitCode: 0, savedOutputPath }],
        structuredOutput: { association, delivery: "complete", status: "ready", report: "Full provider evidence",
          briefing: { facts: ["Parser buffers whole input"], reasons: ["Memory grows with input"], contradictions: [],
            limits: [], questions: [], sources: ["src/parser.ts:10"], essentialReasons: [] } } };
    }

    test.each(structuredOutputReceiptCases)("plan-context Q41 receipt: $name is $expected", async ({ receipt, expected }) => {
      const {key} = structuredOutputLane;
      const calls: string[] = [];
      const {value} = await runWorkflowScript({
        script: read("skills/plan/context.js"), args, state: noState, host: noHost, status: noHost,
        resolveResume: id => ({ runId: String(id), runIds: [String(id)] }),
        launch: async (lane, request) => {
          calls.push(lane);
          return (lane === key ? { artifactPaths: [], ...receipt } : readyBriefing(lane, request)) as unknown as WorkflowScriptChildResult;
        },
      });
      expect(calls.slice(0, 2).sort()).toEqual(["initial-researcher", key]);
      expect(calls.slice(2)).toEqual(expected === "correct" ? [`${key}-c1`] : []);
      expect(value).toMatchObject({ status: expected === "correct" ? "ready" : "blocked" });
    });

    test.each([
      { provider: "scout", outcome: "blank-briefing-corrected" },
      { provider: "scout", outcome: "empty-briefing-corrected" },
      { provider: "researcher", outcome: "empty-briefing-repeated" },
      { provider: "researcher", outcome: "awaited-validation-diagnostic" },
      { provider: "scout", outcome: "sibling-stop" },
      { provider: "scout", outcome: "unconfirmed-resume" },
    ])("plan context keeps correction in one invocation without state: $provider / $outcome", async ({ provider, outcome }) => {
      const root = mkdtempSync(path.join(tmpdir(), "pitako-plan-correction-"));
      roots.push(root);
      const missionPath = path.join(root, "state.json"), prior = '{"unrelated":"retained state"}\n';
      writeFileSync(missionPath, prior);
      const key = `initial-${provider}`, agent = `pitako.${provider}`, correctionKey = `${key}-c1`;
      const semantic = outcome.startsWith("empty-briefing");
      const missingFields = provider === "scout" ? ["facts", "sources"] as const : ["reasons"] as const;
      let first = intercomStructuredOutputRejection(key, agent, `Structured output validation failed: ${"é😀".repeat(256)}`);
      const second = structuredOutputRejection(correctionKey, agent);
      const calls = new Map<string, Record<string, unknown>>(), resolved: unknown[] = [];
      const nativeFiles: string[] = [];
      let stateWrites = 0;
      const {value} = await runWorkflowScript({
        script: read("skills/plan/context.js"), args, processCwd: root, host: noHost, status: noHost,
        state: { ...noState, set: () => { stateWrites++; throw Error("Unexpected state write"); } },
        resolveResume: id => {
          resolved.push(id);
          return { runId: String(id), runIds: [String(id)] };
        },
        launch: async (lane, request) => {
          expect(calls.has(lane)).toBe(false);
          calls.set(lane, request);
          if (lane === key && !semantic) {
            if (outcome === "blank-briefing-corrected") {
              const valid = readyBriefing(lane, request).structuredOutput;
              const schema = request.outputSchema as Record<string, unknown>;
              const blank = " \t\n\u00a0";
              const validation = await validateStructuredOutputValue(schema, { ...valid, report: blank,
                briefing: { ...valid.briefing, facts: [blank] } });
              expect(validation.status).toBe("invalid");
              if (validation.status !== "invalid") throw Error("The native validator accepted a blank briefing");
              expect(validation.message).toContain("report:");
              expect(validation.message).toContain("briefing.facts.0:");
              first = intercomStructuredOutputRejection(key, agent, `Structured output validation failed: ${validation.message}`);
            }
            return { artifactPaths: [], ...first } as unknown as WorkflowScriptChildResult;
          }
          if (lane === correctionKey && ["awaited-validation-diagnostic", "unconfirmed-resume"].includes(outcome)) {
            const { error, structuredOutputPath, structuredOutputSchemaPath } = second.results[0]!;
            // Both an imported result and a status-only fallback can carry this diagnostic without the Q41 marker.
            return { key: lane, ok: false, error, output: "", artifactPaths: [], asyncDir: path.join(root, second.runId),
              runId: second.runId, agent, results: [{ agent, exitCode: 1,
                ...(outcome === "awaited-validation-diagnostic" ? { error, structuredOutputPath, structuredOutputSchemaPath } : {}) }] } as unknown as WorkflowScriptChildResult;
          }
          if (lane === "initial-researcher" && outcome === "sibling-stop")
            return { key: lane, ok: false, stopped: true, output: "", artifactPaths: [] };
          if (lane === "initial-researcher" && outcome === "unconfirmed-resume")
            return { artifactPaths: [], ...structuredOutputRejection(lane, "pitako.researcher") } as unknown as WorkflowScriptChildResult;
          const file = `${lane}.json`, reply = readyBriefing(lane, request, path.join(root, file));
          if (lane === key && semantic)
            for (const field of missingFields) reply.structuredOutput.briefing[field] = [];
          if (lane === correctionKey && outcome === "empty-briefing-repeated")
            reply.structuredOutput.briefing.sources = [];
          if (lane === correctionKey || lane === key && semantic)
            expect(await validateStructuredOutputValue(request.outputSchema as Record<string, unknown>, reply.structuredOutput)).toEqual({ status: "valid" });
          nativeFiles.push(file);
          writeFileSync(reply.results[0]!.savedOutputPath, JSON.stringify(reply.structuredOutput));
          return reply as unknown as WorkflowScriptChildResult;
        },
      });
      expect(stateWrites).toBe(0);
      expect(readFileSync(missionPath, "utf8")).toBe(prior);
      expect(readdirSync(root).sort()).toEqual(["state.json", ...nativeFiles].sort());
      const observed = value as any;
      const activeKey = outcome === "sibling-stop" ? key : correctionKey;
      expect(observed.status).toBe(outcome.endsWith("-corrected") ? "ready" : "blocked");
      expect([...calls.keys()].sort()).toEqual(["initial-researcher", "initial-scout", ...(activeKey === key ? [] : [activeKey])].sort());
      expect(resolved).toEqual(activeKey === key ? [] : [first.runId]);
      expect(calls.get(key)).toMatchObject({ agent, outputMode: "file-only" });
      expect(calls.get(key)).not.toHaveProperty("async");
      let correctionDetail: string;
      const rule = semantic ? "briefing-required" : "structured-output";
      if (semantic) {
        const savedOutputPath = path.join(root, `${key}.json`);
        correctionDetail = `Ready briefing requires nonempty fields: ${missingFields.join(", ")}.`;
        expect(observed.rejections).toBeUndefined();
        expect(observed.rejectedOriginals).toMatchObject([{ key, runId: first.runId, published: true,
          sufficient: false, results: [{ savedOutputPath }], digest: canonicalDigest(JSON.parse(readFileSync(savedOutputPath, "utf8"))) }]);
      } else {
        const error = first.results[0]!.error;
        const rejection = observed.rejections.find((item: any) => item.key === key);
        expect(rejection).toEqual({ key, agent, runId: first.runId, rule, excerpt: expect.any(String),
          sha256: createHash("sha256").update(error).digest("hex") });
        expect(error.startsWith(rejection.excerpt)).toBe(true);
        expect(Buffer.byteLength(rejection.excerpt)).toBeLessThanOrEqual(512);
        correctionDetail = rejection.excerpt;
      }
      const active = observed.evidence.find((item: any) => item.provider === provider);
      expect(active.originalId).toBe(activeKey);
      if (activeKey !== key) {
        const request = calls.get(correctionKey)!;
        expect(request).toMatchObject({ resume: first.runId, output: `plan/${correctionKey}.json`, outputMode: "file-only" });
        expect(request.agent).toBeUndefined();
        expect(request.task).toContain(`[["${rule}","${key}"]]`);
        expect(request.task).toContain(correctionDetail);
        expect(associations(request)).toMatchObject({ key: correctionKey, attempt: 2, producer: agent });
      }
      if (outcome.endsWith("-corrected")) {
        expect(active).toMatchObject({ status: "ready", diagnostic: null, briefing: { facts: ["Parser buffers whole input"] } });
        expect(observed.originals.find((item: any) => item.id === correctionKey)).toMatchObject({
          published: true, results: [{ savedOutputPath: path.join(root, `${correctionKey}.json`) }],
        });
      } else if (outcome === "empty-briefing-repeated") {
        const savedOutputPath = path.join(root, `${correctionKey}.json`);
        expect(active).toMatchObject({ status: "blocked", briefing: null,
          diagnostic: `Invalid initial-context briefing: [["briefing-required","${correctionKey}"]]. Ready briefing requires nonempty fields: sources.` });
        expect(observed.originals.find((item: any) => item.id === correctionKey)).toMatchObject({
          published: true, results: [{ savedOutputPath }], digest: canonicalDigest(JSON.parse(readFileSync(savedOutputPath, "utf8"))),
        });
      } else {
        expect(active).toMatchObject({ status: "blocked", briefing: null });
        if (outcome === "awaited-validation-diagnostic") {
          expect(active.diagnostic).toBe(`Correction did not yield a confirmed original. Reported native validation diagnostic (unverified): [["structured-output","${correctionKey}"]]. ${second.results[0]!.error}`);
          expect(observed.originals.find((item: any) => item.id === correctionKey)).toMatchObject({ published: false });
          expect(JSON.stringify(observed)).not.toContain(second.results[0]!.structuredOutputPath);
        } else if (outcome === "unconfirmed-resume") {
          expect(active.diagnostic).not.toContain("structured-output");
        }
        expect(observed.rejections.some((item: any) => item.key === correctionKey)).toBe(false);
      }
    });
  });

  test("worker preserves upstream implementation core, explicit providers, Ponytail FULL and no delegation; all packaged children stay nondelegating", () => {
    const { frontmatter: worker, body } = parseFrontmatter(read("agents/worker.md"));
    const upstream = parseFrontmatter(read("node_modules/pi-subagents/agents/worker.md"));
    expect(`${worker.package}.${worker.name}`).toBe("pitako.worker");
    for (const field of ["acceptanceRole", "defaultContext", "inheritProjectContext", "systemPromptMode", "defaultReads", "defaultProgress"]) expect(worker[field]).toEqual(upstream.frontmatter[field]);
    const tools = String(worker.tools).split(/,\s*/);
    for (const tool of ["read", "grep", "find", "ls", "bash", "edit", "write", "contact_supervisor", "apply_patch", "codegraph_explore", "codegraph_files", "lsp_symbols", "lsp_rename", "ast_search", "ast_rewrite"]) expect(tools).toContain(tool);
    expect(tools).not.toContain("subagent"); expect(worker.allowNestedSubagents).toBeUndefined(); expect(worker.model).toBeUndefined();
    expect(String(worker.skills).split(/,\s*/)).toEqual(["ponytail", "verify-behavior", "rust-best-practices", "rust-review", "rust-port"]);
    expect(worker.skillPath).toEqual([
      "../node_modules/@dietrichgebert/ponytail/skills/ponytail",
      "../skills/practical/verify-behavior",
      "../skills/language/rust-best-practices",
      "../skills/language/rust-review",
      "../skills/language/rust-port",
    ]);
    expect(worker.extensions).toBeNull();
    expect(worker.subagentOnlyExtensions).toEqual(["../extensions/dev-tools/index.ts", "../extensions/file-sha256.ts", "../extensions/pitako-store-tool.ts", "../extensions/checkpoint-create.ts", "../extensions/todo.ts", "../node_modules/@vndv/pi-codegraph/extensions/codegraph.ts", "../node_modules/pi-lsp-client/src/index.ts", "../node_modules/@nicknisi/pi-ast-grep/index.ts", "../node_modules/pi-codex-tools/index.ts"]);
    for (const provider of worker.subagentOnlyExtensions as string[]) expect(existsSync(path.resolve("agents", provider))).toBe(true);
    for (const contract of ["single writer thread", "pause and escalate", "Ponytail in FULL mode", "schema/reporting", "edit/write",
      "never call unit/pause"])
      expect(body).toContain(contract);
    for (const removed of ['checkpoint_create({kind:"unit"})', 'checkpoint_create({kind:"pause"})']) expect(body).not.toContain(removed);
    for (const role of ["architect", "execution-director", "reviewer"]) {
      const profile = parseFrontmatter(read(`agents/${role}.md`));
      expect(profile.frontmatter.skills).toContain("ponytail");
      expect(profile.body).toContain("FULL");
      if (role === "reviewer") expect(profile.frontmatter.skills).toContain("ponytail-review");
    }
    const director = parseFrontmatter(read("agents/execution-director.md"));
    for (const tool of ["subagent", "bg_wait", "todo", "contact_supervisor", "subagent_supervisor"]) expect(String(director.frontmatter.tools).split(/,\s*/)).not.toContain(tool);
    expect(String(director.frontmatter.tools)).not.toMatch(/\b(?:bash|edit|write|apply_patch)\b/);
    expect(director.frontmatter.extensions).toBeNull();
    expect(director.frontmatter.subagentOnlyExtensions).toEqual(["../extensions/dev-tools/index.ts", "../extensions/file-sha256.ts", "../extensions/pitako-store-tool.ts"]);
    for (const role of ["architect", "reviewer", "scout", "researcher", "evidence-auditor", "execution-inspector"]) {
      const profile = parseFrontmatter(read(`agents/${role}.md`)).frontmatter;
      expect(profile.acceptanceRole).toBe("read-only"); expect(profile.allowNestedSubagents).toBeUndefined();
      expect(profile.tools).not.toContain("subagent");
    }
  });

  test("director required-tool plan has no fanout or private TODO provider", () => {
    const { frontmatter, body } = parseFrontmatter(read("agents/execution-director.md"));
    const plan = resolvePiLaunchToolPlan({ tools: String(frontmatter.tools).split(/,\s*/), extensions: [],
      subagentOnlyExtensions: (frontmatter.subagentOnlyExtensions as string[]).map(provider => path.resolve("agents", provider)) });
    expect(plan.fanoutAuthorized).toBe(false);
    expect(plan.requiredChildTools).not.toContain("todo"); expect(plan.requiredChildTools).not.toContain("subagent");
    expect(body).toContain("then END"); expect(body).toContain("needs-decision");
    expect(body).toContain("{select, changes, reason}");
    expect(body).toContain("add | split | obsolete | update");
  });

  test("grilling retains exact pinned primary bytes, MIT notice, source mapping and package discovery", () => {
    const provenance = JSON.parse(read("docs/provenance.json")).grilling;
    expect(provenance.revision).toBe("5beb35b040e3de97e54fa9e386d7e42d15c295c2"); expect(provenance.localModifications).toEqual([]);
    for (const destination of Object.values(provenance.sourceMapping) as string[]) expect(createHash("sha256").update(readFileSync(destination)).digest("hex")).toBe(provenance.sha256[destination]);
    expect(read("docs/licenses/mattpocock-skills-LICENSE")).toContain("Copyright (c) 2026 Matt Pocock");
    const manifest = JSON.parse(read("package.json"));
    for (const name of ["plan", "execute", "grilling"]) { expect(manifest.pi.skills).toContain(`./skills/${name}`); expect(DEFAULT_SKILL_NAMES as readonly string[]).toContain(name); }
    for (const directory of ["skills", "extensions", "agents", "prompts"]) expect(manifest.files).toContain(directory);
    for (const name of ["plan", "execute"]) expect(read(`prompts/${name}.md`)).toContain(`packaged ${name} skill`);
    expect(read("THIRD_PARTY.md")).toContain(provenance.revision);
  });
});

test("advertised execute tool entry requires explicit native binding without claiming RPC confinement", () => {
  let guard: ((event: unknown, context?: unknown) => unknown) | undefined;
  planExecute({ on: (name: string, handler: (event: unknown) => unknown) => { if (name === "tool_call") guard = handler; } } as unknown as ExtensionAPI);
  const root = repository();
  const call = (options?: unknown, args?: unknown, workflow: unknown = "pitako.execute", toolName = "subagent") => guard!({ toolName, input: { workflow, args, options } }, { cwd: root });
  const missionId = "explicit.native-id", missionPath = path.join(root, `${missionId}.json`), args = { missionId, missionPath, root };
  writeFileSync(missionPath, JSON.stringify({ id: missionId }));
  for (const options of [undefined, {}, { mission: false }, { mission: true }, { mission: [] }, { mission: {} }, { missionId: "" }, { missionId: false }]) expect(call(options, args)).toMatchObject({ block: true });
  for (const missingOrInvalid of [undefined, {}, null, [], { missionId: "" }, { missionId: false }, { missionId: "different-id" }, { missionId: "../escape" }])
    expect(call({ missionId }, missingOrInvalid)).toMatchObject({ block: true });
  for (const mission of [{ title: "Explicit creation" }, { summary: "Explicit creation" }, false]) {
    expect(call({ mission }, args)).toMatchObject({ block: true });
    expect(call({ missionId, mission }, args)).toMatchObject({ block: true });
  }
  expect(call({ missionId }, args)).toBeUndefined();
  // Native validates options.missionId; Pitako validates only its own record pointer. Not approval or confinement.
  for (const missionPath of [undefined, "relative.json", "/native/actual-mission.json", path.join(root, "missing.json")])
    expect(call({ missionId }, { ...args, missionPath })).toMatchObject({ block: true, reason: expect.stringContaining("missionPath") });
  expect(call({ missionId }, { ...args, missionId: "different-id" }, " pitako.execute ")).toMatchObject({ block: true });
  expect(call({ missionId }, args, " pitako.execute ")).toBeUndefined();
  expect(call(undefined, undefined, "review")).toBeUndefined(); expect(call(undefined, undefined, true)).toBeUndefined(); expect(call(undefined, undefined, "./workflow.js")).toBeUndefined(); expect(call(undefined, undefined, "pitako.execute", "read")).toBeUndefined();
});

test("model-visible mission output yields the record path the launch hook admits; the State path is rejected before launch", () => {
  const handlers = new Map<string, (event: any, context?: unknown) => any>();
  planExecute({ on: (name: string, handler: (event: any) => unknown) => { handlers.set(name, handler); } } as unknown as ExtensionAPI);
  const root = repository(), agentDir = path.join(root, "agent");
  // Controlled native boundary: real pi-subagents mission actions against a private store.
  const native = (action: string, params: object) => {
    const result = handleMissionAction(action as Parameters<typeof handleMissionAction>[0], params, { cwd: root, agentDir });
    const input = { action, cwd: root, options: params };
    const patched = handlers.get("tool_result")!({ toolName: "subagent", input, ...result, isError: false });
    return { details: result.details, text: (patched?.content ?? result.content).map((part: { text: string }) => part.text).join("\n") };
  };
  const created = native("mission.create", { mission: { title: "Execute" } });
  const missionId = created.details.missionId as string;
  const shown = native("mission.show", { missionId });
  const launch = (missionPath: string) => handlers.get("tool_call")!({ toolName: "subagent", input: {
    workflow: "pitako.execute", cwd: root, args: { id: "assignment", root, invocation: "human-1", missionId, missionPath }, options: { missionId } } }, { cwd: root });
  for (const { text, details } of [created, shown]) {
    const visible = /^Mission record path \(args\.missionPath\): (.+)$/m.exec(text)?.[1];
    expect(visible).toBe(details.missionPath);
    expect(text.split(details.missionPath).length).toBe(2);
    expect(launch(visible!)).toBeUndefined();
  }
  const state = /^State: (.+)$/m.exec(shown.text)?.[1];
  expect(state).toBeDefined();
  expect(launch(state!)).toMatchObject({ block: true, reason: expect.stringContaining(`${missionId}.json`) });
  // Errors and unrelated subagent results are not rewritten.
  expect(handlers.get("tool_result")!({ toolName: "subagent", input: { action: "mission.show" }, content: [], details: created.details, isError: true })).toBeUndefined();
  expect(handlers.get("tool_result")!({ toolName: "subagent", input: { workflow: "review" }, content: [], details: created.details, isError: false })).toBeUndefined();
});

describe("packaged workflow caller examples", () => {
  test.each([false, true])("architecture examples admit complete decisions and explicit continuation (planning=%s)", async planning => {
    const root = repository();
    const [creationBlock, ...blocks] = [...read("skills/architecture/SKILL.md").matchAll(/```js\n([\s\S]*?)```/g)].map(match => match[1]!);
    const calls: any[] = [], storage = new Map<string, any>();
    const { appendLedger } = await import(path.resolve("skills/architecture/ledger.mjs"));
    const capture = (input: any) => { calls.push(input); };
    new Function("subagent", creationBlock!)(capture);
    expect(calls.pop()).toMatchObject({ action: "mission.create", options: { mission: { title: expect.stringContaining("parser") } } });
    const { missionPath } = missionFiles(root);
    new Function("subagent", blocks[0]!)(capture);
    const initial = calls.pop();
    expect(initial).toMatchObject({ workflow: "pitako.architecture", options: { missionId: initial.args.missionId } });
    expect(initial.async).toBe(true);
    expect(initial.args.brief).toBeUndefined();
    initial.args.planning = planning;
    const cursor = () => storage.get("pitako-architecture");
    const scope = `arch:${initial.args.consultation}`, store = new PitakoStore(root);
    const records = () => {
      const { count, head, identity } = cursor().ledger;
      const saved = store.readRecords(scope, { seq: count, hash: head });
      expect(saved.identity).toEqual(identity);
      return saved.records;
    };
    const launches: any[] = [];
    const deterministicKeys: string[] = [];
    const publications = new Map<string, { digest: string; runId: string }>();
    let sequence = 0;
    const run = (args: any) => composition.ownWorkflow(async () => {
      // The named resource inlines args and the mission binding; raw script paths refuse.
      const resolved = analysisResource("pitako.architecture", root, root).resolve({ ...args, missionId: "native.mission-1", missionPath });
      const result = await runWorkflowScript({ script: resolved.script,
        state: { get: key => storage.get(key), set: (key, value) => { storage.set(key, structuredClone(value)); } },
        launch: async (key, request) => {
          if (request.agent === "pitako.architecture-ledger" || request.agent === "pitako.originals-verifier") {
            deterministicKeys.push(key);
            const operation = request.agent === "pitako.architecture-ledger" ? appendLedger : verifyGate;
            return { key, ok: true, agent: request.agent, runId: `runtime-${++sequence}`,
              output: JSON.stringify(operation(JSON.parse(String(request.task)), root)), artifactPaths: [],
              results: [{ index: 0, agent: request.agent, task: String(request.task), exitCode: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 } }] };
          }
          launches.push(request);
          if (typeof request.task !== "string" || typeof request.label !== "string") throw Error("Expected architecture task and label");
          if (request.agent !== undefined && typeof request.agent !== "string") throw Error("Expected named architecture agent");
          for (const field of ["association", "delivery", "access"])
            expect(request.outputSchema).not.toHaveProperty("properties." + field);
          const references = request.task.match(/VERIFIED ESSENTIAL ORIGINALS \(references; receipt [^)]*\): (.*)\n/);
          const entries = references ? JSON.parse(references[1]!) : [];
          if (request.phase === "architecture-prepare" && cursor().rounds > 0) {
            expect(entries).toContainEqual(expect.objectContaining({ id: "context-callerEvidence", store: expect.any(Object) }));
            if (!args.replacement)
              expect(entries).toContainEqual(expect.objectContaining({ id: `${args.consultation}.v1.r1-memory.a1`, store: expect.any(Object) }));
          }
          for (const entry of entries) {
            if (!entry.store) {
              expect(Object.keys(entry).sort()).toEqual(["digest", "id", "path"]);
              const [, revision, originalKey, attempt] = entry.id.split(".");
              const publication = publications.get(entry.path);
              expect(publication?.digest).toBe(entry.digest);
              expect(Number(revision.slice(1))).toBe(cursor().currentDecision.revision);
              expect(cursor().cursor.dispatches).toContainEqual(expect.objectContaining({ key: originalKey, attempt: Number(attempt.slice(1)),
                runId: publication?.runId, terminal: "succeeded", digest: entry.digest }));
              continue;
            }
            expect(Object.keys(entry).sort()).toEqual(["digest", "id", "store"]);
            expect(entry.store).toEqual({ scope, storeId: cursor().ledger.identity.storeId, seq: expect.any(Number) });
            const row = records().find(row => row.seq === entry.store.seq);
            expect(row?.digest).toBe(entry.digest);
            if (entry.id === "context-callerEvidence") {
              expect(row?.kind).toBe("context");
              expect(cursor().cursor.control.context.callerEvidence).toEqual({ seq: entry.store.seq, digest: entry.digest });
            } else {
              expect(row?.kind).toBe("round");
              const archived = row!.body as { body: { originals: any[] }; originals: Record<string, unknown> };
              const original = archived.body.originals.find(item => item.id === entry.id);
              expect(original).toMatchObject({ revision: Number(entry.id.split(".v")[1].split(".")[0]),
                runId: expect.stringMatching(/^example-/), delivery: "complete" });
              expect(original).not.toHaveProperty("value");
              expect(canonicalDigest(archived.originals[entry.id])).toBe(original.digest);
            }
          }
          const first = request.phase === "architecture-prepare" && cursor().rounds === 0;
          const value = { ...(request.phase === "architecture-doubts"
            ? { doubts: [], humanContext: "No pending human frontier" }
            : request.phase === "architecture-perspective" ? { status: "ready", report: "Full independent reasons and contrary narrative" }
            : { action: first ? "discuss" : "finish", perspectives: first ? [
              { id: "memory", label: "Memory bounds", focus: "Compare whole alternatives for bounds" },
              { id: "latency", label: "Latency tradeoff", focus: "Compare whole alternatives for latency" }] : [],
              packet: first ? "Complete decision under distinct perspectives" : "", memo: first ? "" : "Choose streaming; latency remains uncertain." }) };
          const savedOutputPath = path.join(root, `${++sequence}.json`);
          const runId = `example-${sequence}`;
          writeFileSync(savedOutputPath, JSON.stringify(value));
          publications.set(savedOutputPath, { digest: canonicalDigest(value), runId });
          expect(request.outputMode).toBe("file-only"); expect(request.output).toBeTruthy();
          expect(request.task.split("\n")[0]).toBe(request.label);
          expect(request.label).toContain(args.workDescription); expect(request.phase).toBeTruthy();
          return { key, ok: true, output: "", artifactPaths: [], runId, structuredOutput: value, outputReference: savedOutputPath,
            results: [{ index: 0, agent: request.agent ?? "pitako.architect", task: request.task, exitCode: 0, savedOutputPath,
              usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
              outputReference: { path: savedOutputPath, bytes: Buffer.byteLength(JSON.stringify(value)), lines: 1, message: "Saved" } }] };
        },
        status: async () => { throw Error("Status preview is not an original"); },
      });
      return structuredClone(result.value) as any;
    });
    const first = await run(initial.args);
    expect(first.status, first.error).toBe("completed"); expect(first.rounds).toBe(1);
    expect(first.continuation).toEqual({ version: 4, consultation: initial.args.consultation });
    expect(cursor().cursor.dispatches).toEqual([]);
    new Function("subagent", "previousResult", blocks[1]!)(capture, first);
    const resume = calls.pop(); resume.args.planning = planning;
    expect(resume.options.missionId).toBeTruthy();
    const second = await run(resume.args);
    expect(second.status, second.error).toBe("completed"); expect(second.rounds).toBe(1);
    const retained = cursor();
    expect(retained.currentDecision.revision).toBe(1); expect(retained.maxRounds).toBe(10);
    const completeSnapshot = { ...initial.args.currentDecision, brief: "Complete revised memory decision, not a partial patch" };
    // The caller tracks confirmed revision; planning returns only its bounded reference.
    const replacement = new Function("confirmedRevision", "completeSnapshot", `${blocks[2]}\nreturn replacement;`)(retained.currentDecision.revision, completeSnapshot);
    const replaced = await run({ ...resume.args, continuation: second.continuation, evidence: undefined, replacement });
    expect(replaced.status, replaced.error).toBe("completed");
    const updated = cursor();
    const decisions = [initial.args.currentDecision, completeSnapshot].map((snapshot, index) => ({ revision: index + 1, snapshot }));
    expect(updated.currentDecision).toEqual({ revision: 2, digest: canonicalDigest(decisions[1]) });
    const saved = records();
    expect(saved.find(row => row.kind === "admission")?.body).toMatchObject({ body: { currentDecision: decisions[0] } });
    expect(saved.find(row => row.kind === "decision")?.body).toMatchObject({ body: { currentDecision: decisions[1] } });
    expect(saved.find(row => row.kind === "context")?.body).toMatchObject({ body: { callerEvidence: resume.args.evidence } });
    expect([...storage.keys()]).toEqual(["pitako-architecture"]);
    expect(Buffer.byteLength(JSON.stringify(Object.fromEntries(storage), null, 2))).toBeLessThanOrEqual(16384);
    expect(updated.rounds).toBe(1); expect(updated.maxRounds).toBe(10);
    expect(launches.map(call => call.phase)).toEqual([
      "architecture-prepare", "architecture-perspective", "architecture-perspective",
      ...(planning ? ["architecture-doubts"] : []), "architecture-evaluate",
      "architecture-prepare", "architecture-prepare",
    ]);
    expect(launches.slice(-2).every(call => call.resume && !call.agent)).toBe(true);
    const before = launches.length;
    const runtimeBefore = deterministicKeys.length;
    await expect(run({ ...resume.args, continuation: replaced.continuation, replacement })).rejects.toThrow("expected revision");
    expect(launches).toHaveLength(before);
    // The packaged retry shape names confirmed revision and real human provenance;
    // it must not permit retrying a completed consultation without a missing fact.
    const factualRetry = new Function("confirmedRevision", `${blocks[3]}\nreturn factualRetry;`)(2);
    await expect(run({ ...resume.args, continuation: replaced.continuation, factualRetry })).rejects.toThrow("Invalid factual retry");
    expect(launches).toHaveLength(before);
    expect(deterministicKeys.slice(runtimeBefore)).toEqual(Array(2).fill(`ledger-observe-${updated.ledger.count}`));
    expect(cursor()).toEqual(updated);
  });

  test("review launch example reaches the real controller with concrete title and complete target", async () => {
    const calls: any[] = [];
    for (const [, block] of read("skills/review/SKILL.md").matchAll(/```js\n([\s\S]*?)```/g))
      new Function("subagent", block!)((value: any) => { calls.push(value); });
    const [creation, input] = calls;
    expect(creation).toMatchObject({ action: "mission.create", options: { mission: { title: expect.stringContaining("parser") } } });
    expect(input).toMatchObject({ workflow: "pitako.review", async: true, options: { missionId: input.args.missionId } });
    const launches: any[] = [];
    const store = repository();
    const { missionPath, statePath } = missionFiles(store);
    writeFileSync(missionPath, JSON.stringify({...JSON.parse(readFileSync(missionPath, "utf8")), runs: [], workflowChildren: []}));
    writeFileSync(statePath, "{}");
    // The named resource inlines args and the mission binding; the raw path alone refuses.
    const resolved = analysisResource("pitako.review", store, store).resolve({ ...input.args, missionId: "native.mission-1", missionPath });
    const result = await runWorkflowScript({ script: resolved.script,
      state: { get: key => JSON.parse(readFileSync(statePath, "utf8"))[key],
        set: (key, value) => writeFileSync(statePath, JSON.stringify({...JSON.parse(readFileSync(statePath, "utf8")), [key]: value})) },
      launch: async (key, request) => {
        launches.push(request);
        if (request.agent === "pitako.review-store" && typeof request.task === "string")
          return {key, ok: true, output: JSON.stringify(await saveReview(JSON.parse(request.task), store)), artifactPaths: []};
        return { key, ok: false, output: "", artifactPaths: [], error: "Controlled terminal failure, no original delivered" };
      },
      status: async () => { throw Error("Status preview is not an original"); } });
    expect((result.value as any).status).toBe("blocked");
    expect(launches.map(request => request.agent)).toEqual(["pitako.review-director", "pitako.review-store"]);
    expect(launches[0].task.split("\n")[0]).toBe(launches[0].label);
    expect(launches[0].label).toContain(input.args.workDescription);
    expect(launches[0].task).toContain(input.args.brief);
    expect(launches[0].task).toContain(input.args.target.material);
    expect(launches[0].outputMode).toBe("file-only");
    for (const file of ["skills/plan/SKILL.md", "skills/pre-pr/SKILL.md", "skills/execute/SKILL.md"])
      expect(read(file)).toContain("workDescription");
    const plan = read("skills/plan/SKILL.md").replace(/\s+/g, " ");
    expect(plan).toContain("args: { currentDecision, workDescription:");
    expect(plan).toContain("exact returned version-4 `continuation`");
    for (const instruction of [
      "On `needs-human`", "`status.json` at `workflow.value`", "ENTIRE frontier in one round",
      "actual per-ID human provenance", "`humanAnswers: { consultation, revision, round, answers }`",
      "at most one in-flight run per consultation", "Answers are decision context only",
      "`frontier.original: {path, digest}`", "each prerequisite fact's `original: {path, digest}`",
      "read `memo: {path, digest}` in full", "only authorized probes outside the repository",
    ]) expect(plan).toContain(instruction);
    expect(plan).toContain("Ask the ACTUAL HUMAN to confirm it, then wait");
    const prepr = read("skills/pre-pr/SKILL.md");
    expect(prepr).toContain("Readiness is an assessment, not authorization");
    expect(prepr).toContain("closure review through the same workflow");
  });
});

describe("compact admission and preliminary capture", () => {
  const spec = (id = "assignment") => `---\npitako-spec: 1\nid: ${id}\nstatus: complete\n---\n${SPEC_SECTIONS.map(title => `## ${title}\nAgreed ${title}.`).join("\n")}\n`;
  function inputs() {
    const root = repository(), store = mkdtempSync(path.join(tmpdir(), "pitako-admission-settings-")); roots.push(store);
    const source = path.join(root, ".pitako/plans/assignment.md"); mkdirSync(path.dirname(source), { recursive: true });
    const prefix = spec() + "中😀\n'; globalThis.injected = true; //\n";
    const content = prefix + '"'.repeat(MAX_SPEC_BYTES - Buffer.byteLength(prefix)); writeFileSync(source, content);
    const { missionPath } = missionFiles(store);
    const args = { root, id: "assignment", invocation: "human-1", missionId: "native.mission-1", missionPath };
    const resource = resourceWithAgentDir(store);
    return { root, store, source, content, args, resource };
  }
  const inspect = (expanded: ReturnType<ReturnType<typeof executionResource>["resolve"]>, root: string) => {
    const stdout = execFileSync("sh", ["-c", expanded.hostCommands[0]!.command], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    expect(Buffer.byteLength(stdout)).toBeLessThanOrEqual(4096);
    return JSON.parse(stdout);
  };
  test("one compact native host admission independently binds full maximum escaped preliminary data", () => {
    const { root, store, source, content, args, resource } = inputs();
    // Neither invalid settings nor missing source-ref bytes are read by resolve.
    writeFileSync(path.join(store, "settings.json"), "invalid JSON");
    const expanded = resource.resolve(args);
    expect(expanded.hostCommands).toHaveLength(3);
    expect(expanded.hostCommands[0]!.key).toBe("inspect-initial");
    expect(expanded.script).not.toContain("function capturePacket");
    const config = JSON.parse(expanded.script.split("const config = ")[1]!.split(";\nconst pitakoReviewLibraryMode")[0]!);
    expect(config.preliminary.content).toBe(content);
    expect(config.chunks).toBeUndefined();
    expect(config.originalProblem).toBeNull();
    // A v2 anchor reaches the root from the same captured bytes it binds.
    writeFileSync(source, spec().replace("pitako-spec: 1", "pitako-spec: 2").replace("## Acceptance criteria\nAgreed Acceptance criteria.",
      "## Acceptance criteria\n1. Fixed. [origin: human msg-1]\n2. Extra. [origin: repo note]") + "## Original problem\nSymptom.\nVerified by: #2, #1\n");
    const anchored = JSON.parse(resource.resolve(args).script.split("const config = ")[1]!.split(";\nconst pitakoReviewLibraryMode")[0]!);
    expect(anchored.originalProblem).toEqual({ criteria: [2, 1] });
    writeFileSync(source, content);
    expect(Buffer.byteLength(JSON.stringify(config.preliminary))).toBeGreaterThan(65536);
    expect(inspect(expanded, root).error).toContain("settings.json");
    writeFileSync(path.join(store, "settings.json"), JSON.stringify({ pitako: { execute: { maxCycles: 4 } } }));
    mkdirSync(path.join(root, ".pi"), { recursive: true });
    writeFileSync(path.join(root, ".pi/settings.json"), JSON.stringify({ pitako: { execute: { maxCycles: 10 } } }));
    const receipt = inspect(expanded, root);
    const { head, fingerprint } = checkoutEvidence(root);
    expect(receipt).toEqual({ version: 1, binding: config.preliminary.binding, admission: { maxCycles: 10 }, checkout: { head, fingerprint } });
    expect(receipt.content).toBeUndefined(); expect(receipt.source).toBeUndefined();
    writeFileSync(path.join(store, "settings.json"), JSON.stringify({ pitako: { execute: {
      taskReviewer: "custom/global-reviewer:low", taskSynthesis: "custom/global-synthesis",
    } } }));
    writeFileSync(path.join(root, ".pi/settings.json"), JSON.stringify({ pitako: { execute: {
      taskReviewer: "custom/project-reviewer:high",
    } } }));
    expect(inspect(expanded, root).admission).toEqual({ maxCycles: 3,
      taskReviewer: "custom/project-reviewer:high", taskSynthesis: "custom/global-synthesis" });
    writeFileSync(path.join(store, "settings.json"), JSON.stringify({ pitako: { review: {
      r1: "custom/global-first:low", r2: "custom/global-second", synthesis: "custom/global-director",
    } } }));
    writeFileSync(path.join(root, ".pi/settings.json"), JSON.stringify({ pitako: { review: {
      r1: "custom/project-first:high",
    } } }));
    expect(inspect(expanded, root).admission).toEqual({ maxCycles: 3, reviewModels: {
      r1: { key: "pitako.review.r1", model: "custom/project-first:high" },
      r2: { key: "pitako.review.r2", model: "custom/global-second" },
      synthesis: { key: "pitako.review.synthesis", model: "custom/global-director" },
    } });
    writeFileSync(source, content.slice(0, -1) + "x");
    expect(inspect(expanded, root).binding).not.toBe(config.preliminary.binding);
  });
  test("preliminary capture retains native expanded-script permit and inert executable-looking data", () => {
    const { root, args, content } = inputs();
    const hooks = new Map<string, (event: unknown, context: unknown) => void>();
    planExecute({ on: (name: string, hook: (event: unknown, context: unknown) => void) => hooks.set(name, hook) } as unknown as ExtensionAPI);
    const sessionId = randomUUID(), ctx = { cwd: root, sessionManager: { getSessionId: () => sessionId } };
    hooks.get("session_start")!({}, ctx);
    disposers.push(() => hooks.get("session_shutdown")!({}, ctx));
    const resolved = resolveWorkflowResource("pitako.execute", args, sessionId);
    if (!resolved.ok) throw Error(resolved.error);
    expect(validateWorkflowScript(resolved.resource.script)).toEqual({ ok: true, errors: [] });
    expect(resolved.resource.script).toContain(`const pitakoReviewLibraryMode = true;\n${read("skills/review/workflow.js")}\n${read("skills/execute/workflow.js")}`);
    const permit = consumeWorkflowResourcePermit(resolved.resource.permit, resolved.resource.script);
    if (typeof permit === "string") throw Error(permit);
    expect(permit.authority.host).toHaveLength(3);
    const config = JSON.parse(resolved.resource.script.split("const config = ")[1]!.split(";\nconst pitakoReviewLibraryMode")[0]!);
    expect(config.preliminary.content).toBe(content);
  });
  test("native admission ignores unrelated mission state without modifying it", () => {
    const { root, store, args, resource } = inputs();
    const expanded = resource.resolve(args), { statePath } = missionFiles(store);
    const bytes = JSON.stringify({ "unrelated-state": { preserved: "unchanged" } });
    writeFileSync(statePath, bytes);
    const observed = inspect(expanded, root);
    expect(observed.error).toBeUndefined();
    expect(observed.admission.maxCycles).toBeGreaterThan(0);
    expect(readFileSync(statePath, "utf8")).toBe(bytes);
  });
  test("native replay does not read changed review model settings", async () => {
    const { root, store, args, resource } = inputs();
    const expanded = resource.resolve(args);
    const initial = inspect(expanded, root), selected = preliminarySpec(root, "assignment");
    const { statePath } = missionFiles(store);
    const state = new Map<string, unknown>(), calls: string[] = [];
    const operation = controlledWorkflow({ script: expanded.script,
      state: { get: (key: string) => state.get(key), set: (key: string, value: unknown) => {
        state.set(key, structuredClone(value));
        writeFileSync(statePath, JSON.stringify(Object.fromEntries(state)));
      } },
      host: async () => ({ ok: true, stdout: JSON.stringify(initial) }),
      status: async () => { throw Error("No prior native producer expected"); },
      launch: async (key: string, request: any) => {
        calls.push(key);
        if (pitakoAgentFamily(request.agent) === "loop-io")
          return childResponse(key, request, { ...deterministicScripts, root, commonDir: selected.commonDir,
            selected: { source: selected.source, digest: selected.digest } }, initial.checkout);
        return { key, ok: false, stopped: true, artifactPaths: [] };
      },
    });
    workflowSettlements.push(operation.then(() => {}, () => {}));
    expect((await operation).value).toMatchObject({ status: "cancelled", loopsConsumed: 1 });
    expect(calls).toEqual(["invoke-human-1.l1.advance", "invoke-human-1.l1.director"]);
    expect([...state.keys()]).toEqual(["pitako-execute"]);
    const before = readFileSync(statePath, "utf8");
    writeFileSync(path.join(store, "settings.json"), "{invalid JSON");
    mkdirSync(path.join(root, ".pi"), { recursive: true });
    writeFileSync(path.join(root, ".pi/settings.json"), JSON.stringify({ pitako: {
      execute: { taskReviewer: false }, review: { r1: false, r2: false, synthesis: false },
    } }));
    const replay = inspect(expanded, root);
    expect(replay.error).toBeUndefined();
    expect(replay.binding).toBe(initial.binding);
    expect(replay).not.toHaveProperty("admission");
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });
  test("native admission rediscovers changed local-first selection and physical root", () => {
    const { root, args, resource, source } = inputs();
    const sibling = path.join(root, "../", path.basename(root) + "-sibling"); roots.push(sibling);
    linkedWorktrees(root, [sibling]);
    const target = path.join(sibling, ".pitako/plans/assignment.md"); mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, spec());
    rmSync(source);
    const expanded = resource.resolve(args);
    const before = inspect(expanded, root);
    writeFileSync(source, spec());
    expect(inspect(expanded, root).binding).not.toBe(before.binding);
    const rootBinding = preliminarySpec(root, "assignment").binding;
    expect(preliminarySpec(sibling, "assignment").binding).not.toBe(rootBinding);
    const explicit = resource.resolve({ ...args, source });
    expect(inspect(explicit, root).binding).toBe(rootBinding);
  });
  test("validates every complete source hash beyond a prefix and does not read refs in resolve", () => {
    const { root, store, args, resource } = inputs();
    const ref = path.join(store, "context.md"), content = spec("context") + "x".repeat(24000);
    const sourceRefs = [{ path: ref, digest: digest(content) }];
    const expanded = resource.resolve({ ...args, sourceRefs });
    expect(inspect(expanded, root).error).toContain("ENOENT");
    writeFileSync(ref, content);
    expect(inspect(expanded, root).admission.maxCycles).toBe(3);
    writeFileSync(ref, content.slice(0, -1) + "y");
    const failed = inspect(expanded, root);
    expect(failed.error).toContain("Complete spec source hash mismatch");
    expect(failed.error).toContain(sourceRefs[0]!.digest);
    expect(failed.next).toContain("restore reliable exact originals");
  });
});


describe("deterministic observer", () => {
  test("deterministic observer registers a fixed external CLI through public events and owns session disposal", async () => {
    const hooks = new Map<string, (...args: any[]) => any>();
    const requests: any[] = []; let disposed = 0;
    const pi = { on: (name: string, hook: (...args: any[]) => any) => hooks.set(name, hook), registerTool() {},
      events: { emit: (name: string, request: any) => {
        expect(name).toBe("pi-subagents:runtime-agent-register:v1"); requests.push(request);
        const registration = registerAgent({ pi: pi as unknown as ExtensionAPI, name: request.name, definition: request.definition });
        request.result = { ok: true, registration: { dispose() { disposed++; registration.dispose(); } } };
      } } };
    const otherHooks = new Map<string, (...args: any[]) => any>(); let otherDisposed = 0;
    const other = { on: (name: string, hook: (...args: any[]) => any) => otherHooks.set(name, hook),
      events: { emit: (_name: string, request: any) => { request.result = { ok: true, registration: { dispose() { otherDisposed++; } } }; } } };
    registerPlanExecute(pi as unknown as ExtensionAPI); registerPlanExecute(other as unknown as ExtensionAPI);
    const first = { sessionManager: { getSessionId: () => randomUUID() } };
    try {
      hooks.get("session_start")!({}, first); otherHooks.get("session_start")!({}, first);
      const loops = PITAKO_LOOP_OPERATIONS.length;
      expect(requests.slice(0, loops).map(request => request.name)).toEqual(PITAKO_LOOP_OPERATIONS.map(pitakoLoopAgent));
      for (const request of requests.slice(0, loops)) {
        expect(request.definition.runner).toEqual({ type: "external-cli", command: process.execPath,
          args: [path.resolve("skills/execute/loop-io.mjs")], promptDelivery: "stdin" });
        expect(request.definition).toMatchObject({ tools: [], allowNestedSubagents: false, defaultContext: "fresh",
          inheritProjectContext: false, inheritGlobalContext: false, inheritSkills: false, defaultAsync: false });
      }
      const definition = requests[loops + 0].definition;
      expect(requests[loops + 0].name).toBe("pitako.checkout-observer");
      expect(definition.runner).toEqual({ type: "external-cli", command: process.execPath,
        args: [path.resolve("skills/execute/observe.mjs")], promptDelivery: "stdin" });
      expect(path.isAbsolute(definition.runner.command)).toBe(true);
      expect(definition).toMatchObject({ tools: [], allowNestedSubagents: false, defaultContext: "fresh",
        inheritProjectContext: false, inheritGlobalContext: false, inheritSkills: false, defaultAsync: false });
      expect(definition.model).toBeUndefined(); expect(definition.extensions).toBeUndefined();
      const ledger = requests[loops + 1];
      expect(ledger.name).toBe("pitako.execution-ledger");
      expect(ledger.definition.runner).toEqual({ type: "external-cli", command: process.execPath,
        args: [path.resolve("skills/execute/ledger.mjs")], promptDelivery: "stdin" });
      expect(ledger.definition).toMatchObject({ tools: [], allowNestedSubagents: false, defaultContext: "fresh",
        inheritProjectContext: false, inheritGlobalContext: false, inheritSkills: false, defaultAsync: false });
      expect(ledger.definition.model).toBeUndefined(); expect(ledger.definition.outputSchema).toBeUndefined();
      expect(requests[loops + 2].name).toBe("pitako.architecture-ledger");
      expect(requests[loops + 2].definition.runner).toEqual({ type: "external-cli", command: process.execPath,
        args: [path.resolve("skills/architecture/ledger.mjs")], promptDelivery: "stdin" });
      expect(requests[loops + 3].name).toBe("pitako.review-store");
      expect(requests[loops + 3].definition.runner).toEqual({ type: "external-cli", command: process.execPath,
        args: [path.resolve("skills/review/store-io.mjs")], promptDelivery: "stdin" });
      expect(requests[loops + 4].name).toBe("pitako.request-observer");
      expect(requests[loops + 4].definition.runner).toEqual({ type: "external-cli", command: process.execPath,
        args: [path.resolve("skills/execute/observe.mjs"), "--requests"], promptDelivery: "stdin" });
      // Reproduce the native async launch: inferred acceptance is appended to the task, then framed.
      for (const { definition: agent } of requests) {
        const request = { expected: { invocation: "exec-1", count: 0, head: null }, record: { kind: "unit", loop: 1, body: { fix: "Implement" } } };
        const task = JSON.stringify(request);
        const acceptance = resolveEffectiveAcceptance({ acceptanceRole: agent.acceptanceRole, agentName: "deterministic", task, mode: "single", async: true });
        const prompt = formatAcceptancePrompt(acceptance);
        expect(prompt).toBe("");
        const { readRequest } = await import(path.resolve("skills/execute/ledger.mjs"));
        expect(readRequest(buildExternalCliPrompt(agent.systemPrompt, prompt ? `${task}\n${prompt}` : task))).toEqual(request);
      }
      expect(() => registerAgent({ pi: pi as unknown as ExtensionAPI, name: requests[loops + 0].name, definition })).toThrow();
      expect(disposed).toBe(0);
      expect(requests.map(request => request.name)).toEqual([...PITAKO_LOOP_OPERATIONS.map(pitakoLoopAgent), "pitako.checkout-observer", "pitako.execution-ledger", "pitako.architecture-ledger",
        "pitako.review-store", "pitako.request-observer", "pitako.checkpoint-sealer", "pitako.originals-verifier"]);
      expect(requests[loops + 6].definition.runner).toEqual({ type: "external-cli", command: process.execPath,
        args: [path.resolve("extensions/access-receipts.mjs"), "--verify-stdin"], promptDelivery: "stdin" });
      hooks.get("session_start")!({}, first);
      expect(disposed).toBe(loops + 7); expect(otherDisposed).toBe(0);
      hooks.get("session_shutdown")!(); hooks.get("session_shutdown")!();
      expect(disposed).toBe(2 * (loops + 7)); expect(otherDisposed).toBe(0);
    } finally { hooks.get("session_shutdown")!(); otherHooks.get("session_shutdown")!(); }
    expect(otherDisposed).toBe(PITAKO_LOOP_OPERATIONS.length + 7);
  });

  test("deterministic agents report conflicts and native rejection without fallback or replacement", () => {
    for (const rejectedAgent of [1, 2, 3]) for (const failure of ["conflicting deterministic agent", "native registration rejected", null]) {
      const hooks = new Map<string, (...args: any[]) => any>(); let calls = 0;
      registerPlanExecute({ on: (name: string, hook: (...args: any[]) => any) => hooks.set(name, hook),
        events: { emit: (_name: string, request: any) => {
          calls++;
          if (calls < rejectedAgent) request.result = { ok: true, registration: { dispose() {} } };
          else if (failure) request.result = { ok: false, error: new Error(failure) };
        } } } as unknown as ExtensionAPI);
      const session = randomUUID();
      expect(() => hooks.get("session_start")!({}, { sessionManager: { getSessionId: () => session } })).toThrow(failure ?? "not installed");
      expect(calls).toBe(rejectedAgent);
      expect(resolveWorkflowResource("pitako.execute", {}, session).ok).toBe(false);
      hooks.get("session_shutdown")!();
    }
  });

  function runCheckoutObserver(root: string, input: unknown) {
    const child = Bun.spawn(["node", path.resolve("skills/execute/observe.mjs")],
      { cwd: root, env: { ...process.env, NODE_COMPILE_CACHE: path.join(root, ".pi", "compile-cache") },
        stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    // Deliver the request exactly as the registered external-cli runner frames stdin.
    child.stdin.write(buildExternalCliPrompt("Fixed actual-cwd observer", typeof input === "string" ? input : JSON.stringify(input))); child.stdin.end();
    return checkpointLifecycle(child, ([exit, stdout]) => {
      expect(exit).toBe(0); expect(Buffer.byteLength(stdout)).toBeLessThan(65536);
      return JSON.parse(stdout);
    }).result;
  }
  const initialObservation = { expected: { invocation: "observer-test", count: 0, head: null },
    body: { spec: { content: "immutable spec", digest: digest("immutable spec") },
      record: { kind: "loop", loop: 1, body: { review: "clear" } } } };

  test("deterministic observer publishes no store for malformed or redirected requests", async () => {
    const root = repository({ paths: ["wip"] }), request = initialObservation;
    for (const input of ["process.chdir('/');", { ...request, root: "/" },
      { ...request, expected: { ...request.expected, root: "/" } },
      { ...request, body: { ...request.body, command: "false" } }]) {
      expect(await runCheckoutObserver(root, input)).toMatchObject({ ok: false });
      expect(existsSync(path.join(root, ".pi/pitako/pitako.db"))).toBe(false);
    }
  });

  test("deterministic observer binds cwd, publishes last, accepts identical retries and rejects changed observations", () => composition.ownWorkflow(async () => {
    const root = repository({ paths: ["wip"] });
    const run = () => runCheckoutObserver(root, initialObservation);
    const initial = await run();
    expect(initial.ok, JSON.stringify(initial)).toBe(true);
    expect(initial).toMatchObject({ version: 1, ok: true, root, commonDir: path.join(root, ".git"),
      checkout: { head: checkoutEvidence(root).head, fingerprint: checkoutEvidence(root).fingerprint }, ledger: { count: 2, head: initial.ledger.head } });
    expect(await run()).toEqual(initial); // Crash after COMMIT, before the root admits stdout.
    writeFileSync(path.join(root, "wip"), "fresh WIP");
    expect(await run()).toMatchObject({ ok: false, error: "ledger-integrity", reason: "Ledger publication conflict: replay-differs" });
  }));

  test("deterministic observer publishes dirty and committed checkout observations", () => composition.ownWorkflow(async () => {
    const root = repository({ paths: ["wip"] });
    const initial = await runCheckoutObserver(root, initialObservation);
    expect(initial.ok, JSON.stringify(initial)).toBe(true);
    writeFileSync(path.join(root, "wip"), "fresh WIP");
    const dirty = await runCheckoutObserver(root, { expected: { invocation: "observer-test", ...initial.ledger },
      body: { record: { kind: "loop", loop: 2, body: { review: "gaps" } } } });
    expect(dirty.ok, JSON.stringify(dirty)).toBe(true);
    expect(dirty.checkout.fingerprint).not.toBe(initial.checkout.fingerprint);
    expect(dirty.checkout.head).toBe(initial.checkout.head);
    composition.fake.set(root, ["rev-parse", "HEAD", "--abbrev-ref", "HEAD"], {
      stdout: `${"2".repeat(40)}\nmain\n`, stderr: "", status: 0,
    });
    const committed = await runCheckoutObserver(root, { expected: { invocation: "observer-test", ...dirty.ledger },
      body: { record: { kind: "loop", loop: 3, body: {} } } });
    expect(committed.checkout.head).not.toBe(initial.checkout.head);
    expect(committed.checkout).toEqual({ head: checkoutEvidence(root).head, fingerprint: checkoutEvidence(root).fingerprint });
  }));

  test("deterministic observer returns complete bounded failure for invalid checkout and oversized output", async () => {
    const root = repository(), nested = path.join(root, "nested"); mkdirSync(nested);
    const invalid = mkdtempSync(path.join(tmpdir(), "pitako-observer-invalid-")); roots.push(invalid);
    composition.fake.fakeRepo(root, { nested: ["nested"] });
    composition.fake.outside(invalid);
    for (const cwd of [nested, invalid]) {
      const child = Bun.spawn(["node", path.resolve("skills/execute/observe.mjs")], { cwd, env: { ...process.env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      child.stdin.write("ignore"); child.stdin.end();
      await checkpointLifecycle(child, ([exit, stdout]) => {
        expect(exit).toBe(0); expect(Buffer.byteLength(stdout)).toBeLessThan(65536);
        expect(JSON.parse(stdout)).toMatchObject({ version: 1, ok: false, reason: expect.any(String), nextStep: expect.any(String) });
      }).result;
    }
    // Exercise the actual producer formatter with a payload whose escaped form exceeds capture.
    const loader = new URL("../skills/execute/loader.mjs", import.meta.url).href;
    const producer = new URL("../skills/execute/observe.ts", import.meta.url).href;
    for (const ok of [true, false]) {
      const script = `import ${JSON.stringify(loader)}; const {observationOutput}=await import(${JSON.stringify(producer)}); process.stdout.write(observationOutput({version:1,ok:${ok},reason:'"\\\\😀'.repeat(20000)}));`;
      const child = Bun.spawn(["node", "--input-type=module", "-e", script], { cwd: root, env: { ...process.env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      child.stdin.end();
      await checkpointLifecycle(child, ([exit, stdout]) => {
        expect(exit).toBe(0); expect(Buffer.byteLength(stdout)).toBeLessThan(65536);
        expect(JSON.parse(stdout)).toMatchObject({ version: 1, ok: false, reason: "Checkout observation exceeds the stdout boundary." });
      }).result;
    }
  });
});

describe("plan/execute packaged composition", () => {
  // Registered discovery + launch hook + native script runner, not manually
  // pasted workflow bytes. The Node replay uses the same controlled boundaries.

});
