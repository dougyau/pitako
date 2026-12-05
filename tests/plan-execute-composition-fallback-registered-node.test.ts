import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type { TSchema } from "typebox";
import { resolveWorkflowResource } from "../node_modules/pi-subagents/src/workflows/workflow-resources.js";
import { consumeWorkflowResourcePermit } from "../node_modules/pi-subagents/src/shared/workflow-child-permit.js";
import { runWorkflowScript } from "../node_modules/pi-subagents/src/workflows/scripted-workflow.js";
import { executionResource } from "../extensions/plan-execute.ts";
import { EXECUTE_STATE_VERSION } from "../extensions/execute-state.ts";
import { digest, preliminarySpec, SPEC_SECTIONS, checkoutEvidence, MAX_SPEC_BYTES } from "../extensions/spec-plans.ts";
import { planExecute, checkout, missionFiles, childResponse, registeredCheckpoint, realCheckoutCompositionFixture, nativeCheckpointFixture, assignmentSpec, resourceWithAgentDir } from "./fixtures/plan-execute-composition.ts";
import { prepare, apply, readBacklog } from "../skills/execute/loop.ts";
import { captureCheckpoint, restoreCheckpoint } from "../extensions/execute-checkpoint.ts";
import { readExecuteIntentContext } from "../extensions/execute-intent.ts";
import { pitakoAgentFamily } from "../skills/agent-names.mjs";
import { resolveIntentSelection } from "../skills/execute/ledger.mjs";
import { gitFakeBootstrap } from "./fixtures/git-fake-env.ts";

// The packaged cases and public-root cases warm different runtimes.
const composition = realCheckoutCompositionFixture({ warmRuntime: false });
const { execFileSync } = composition;
const deterministicScripts = composition.scripts;
const { disposers, workflowSettlements, repository } = composition;
const native = composition.runtime;
const nodeReplay = nativeCheckpointFixture(composition);
beforeAll(() => nodeReplay.startNativeCheckpoint({ sdk: false, executable: "node" }));
const { nativeCheckpointCase } = native;

describe("plan/execute packaged composition", () => {
  beforeAll(() => native.startNativeCheckpoint());
  // Wrong implementations rejected: prompt-only rollback, ignoring current writer
  // barriers, discarding a prior source on dispatch cuts, or restoring a foreign unit.
  test.each(["restored", "missing", "incomplete", "foreign", "conflict", "stop", "permission", "active", "unsettled", "unknown", "unavailable", "inconclusive", "current-stop", "observer-permission", "observer-capacity", "intention-cut", "result-cut", "missing-receipt", "stale-producer", "dispatch-intention-cut", "successor-capture-cut", "corrupt-successor", "retained-stop", "retained-permission", "retained-unknown"].map(mode => [mode.startsWith("retained-") ? "retained barrier replay" : "checkpoint fallback actually restores the pending unit", mode]))(
    "bound admission recovery %s: %s", async (_label, mode) => {
      const root = repository(), nativeRoot = repository(), sessionId = randomUUID();
      const { missionPath, statePath } = missionFiles(nativeRoot);
      const content = `---\npitako-spec: 1\nid: assignment\nstatus: complete\n---\n${SPEC_SECTIONS.map(title => `## ${title}\nAgreed ${title}.\n`).join("\n")}`;
      mkdirSync(path.join(root, ".pitako/plans"), { recursive: true });
      writeFileSync(path.join(root, ".pitako/plans/assignment.md"), content);
      mkdirSync(path.join(root, ".pi"), { recursive: true });
      writeFileSync(path.join(root, ".pi/settings.json"), '{"pitako":{"execute":{"maxCycles":1}}}');
      writeFileSync(path.join(root, "owned"), "prior owned WIP");
      writeFileSync(path.join(root, "earlier"), "earlier independent WIP");
      const hooks = new Map<string, any>();
      planExecute({ on: (name: string, hook: any) => hooks.set(name, hook) } as unknown as ExtensionAPI);
      const ctx = { cwd: root, sessionManager: { getSessionId: () => sessionId } };
      const priorAgentDir = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = path.join(nativeRoot, "private-agent");
      try { hooks.get("session_start")({}, ctx); }
      finally { if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = priorAgentDir; }
      disposers.push(() => hooks.get("session_shutdown")({}, ctx));
      const args = { root, id: "assignment", invocation: "human-1", missionId: "native.mission-1", missionPath };
      expect(hooks.get("tool_call")({ toolName: "subagent", input: { workflow: "pitako.execute", cwd: root, args, options: { missionId: args.missionId } } }, ctx)).toBeUndefined();
      const resource = resolveWorkflowResource("pitako.execute", args, sessionId);
      if (!resource.ok) throw Error(resource.error);
      const permit = consumeWorkflowResourcePermit(resource.resource.permit, resource.resource.script);
      if (typeof permit === "string") throw Error(permit);
      const metadata = { ...deterministicScripts, inlineLoopIO: true, inlineSealer: true, root, commonDir: path.join(root, ".git"), selected: { source: path.join(root, ".pitako/plans/assignment.md"), digest: digest(content) } };
      const script = resource.resource.script;
      const input = { mode, root, nativeRoot, missionPath, statePath, metadata, script, args, inspectionExecutable: process.execPath,
        loopLoader: new URL("../skills/execute/loader.mjs", import.meta.url).href,
        resourceModule: new URL("../extensions/plan-execute.ts", import.meta.url).href,
        intentModule: new URL("../extensions/execute-intent.ts", import.meta.url).href,
        progressModule: new URL("../extensions/execute-progress.ts", import.meta.url).href,
        toolModule: path.resolve("extensions/checkpoint-create.ts"),
        loaderModule: new URL("../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js", import.meta.url).href,
        grants: permit.authority.host, checkpointModule: new URL("../extensions/execute-checkpoint.ts", import.meta.url).href, evidenceModule: new URL("../extensions/spec-plans.ts", import.meta.url).href };
      const harness = async (input: any, run: typeof runWorkflowScript, response: typeof childResponse, io: any, loadCheckpoint: typeof registeredCheckpoint) => {
        if (!process.versions.bun) await import(input.loopLoader);
        const { readExecuteIntentContext } = await import(input.intentModule);
        const { readExecuteAdmission } = await import(input.progressModule);
        const { resolveRestoreIntents } = await import(new URL("../skills/execute/ledger.mjs", input.intentModule).href);
        const { pitakoAgentFamily } = await import(new URL("../skills/agent-names.mjs", input.intentModule).href);
        const { PitakoStore } = await import(new URL("./pitako-store.ts", input.intentModule).href);
        const { openSqliteSync } = await import(new URL("./board/sqlite.ts", input.intentModule).href);
        const storeFile = new PitakoStore(input.root).file;
        let walReader: ReturnType<typeof openSqliteSync> | undefined;
        const directors = new Map<string, any>();
        const legacyResponse = response;
        response = ((key: string, request: any, metadata: any, checkout: any) => {
          return legacyResponse(key, request, metadata, checkout, 1, request.agent === "pitako.worker"
            ? { status: "complete", work: "Restored and completed owned unit", remaining: [], knowledge: { findings: [], handoff: "Owned unit is complete" } } : undefined);
        }) as typeof response;
        const storage = new Map<string, any>(), calls: string[] = [], observations: any[] = [], witnesses: any[] = [];
        const originals = new Map<string, any>();
        let interrupted: any, cut = false, restores = 0, beforeRestore = "", originalManifest = "";
        const retainedMode = input.mode.startsWith("retained-");
        const statusCalls: string[] = [];
        const restoreAuthorities: any[] = [], archives: any[] = [];
        const saved = () => storage.get("pitako-execute");
        const file = (name: string) => input.root + "/" + name;
        const candidate = () => { const { head, fingerprint } = io.checkoutEvidence(input.root); return { head, fingerprint }; };
        // Load owned functions once in this private process. Repeated loader
        // processes add no boundary coverage; registered host inspections stay real.
        const helper = (operation: string, request: any) => JSON.stringify(
          operation === "restore" ? io.restoreCheckpoint(request.intent, request.authority) :
          io.applyCheckpoint(request.intent, request.changes) ?? null);
        const options = { script: input.script,
          state: { get: (key: string) => structuredClone(storage.get(key)), set: (key: string, value: any) => {
            storage.set(key, structuredClone(value));
            io.writeFileSync(input.statePath, JSON.stringify(Object.fromEntries(storage)));
            const attempt = value.loop?.attempt;
            if (!cut && attempt?.number === 2 &&
                (input.mode === "dispatch-intention-cut" && attempt.stage === "launched" &&
                    !(value.action.role === "worker" && value.action.runId) ||
                  input.mode === "result-cut" && attempt.stage === "result")) {
              cut = true; throw Error("Controlled post-save fallback cut");
            }
          } },
          host: async (key: string, request: any) => {
            let stdout;
            if (key === "fixture-closing") stdout = JSON.stringify({ ...input.metadata, checkout: candidate() });
            // The admission cases cover shell transport. Here round-trip the
            // granted command, using the inspector already loaded in this process.
            else {
              const argv = [...request.command.matchAll(/'((?:[^']|'\\'')*)'/g)].map(match => match[1].replaceAll("'\\''", "'"));
              const entry = new URL("./inspect.mjs", input.loopLoader);
              if (argv[0] !== input.inspectionExecutable || argv[1] !== require("node:url").fileURLToPath(entry) ||
                  argv.map(value => `'${value.replaceAll("'", "'\\''")}'`).join(" ") !== request.command)
                throw Error("Unexpected inspection command: " + request.command);
              stdout = await (await import(new URL("./inspect.ts", input.loopLoader).href)).inspect(argv.slice(2));
            }
            const value = JSON.parse(stdout); if (value.checkpoint) observations.push(value.checkpoint);
            if (value.checkpointObservation) witnesses.push(value.checkpointObservation);
            return { key, kind: "command", state: "passed", ok: true, exitCode: 0, stdout: JSON.stringify(value), stderr: "", durationMs: 0, outputPath: input.nativeRoot + "/" + key + ".log" };
          },
          status: async (ref: string) => {
            statusCalls.push(ref);
            if (retainedMode && ref.includes(".t1.a2")) return undefined;
            if (interrupted && [interrupted.key, interrupted.runId].includes(ref)) {
              if (input.mode === "unavailable") throw Error("Public writer observer unavailable");
              if (retainedMode) {
                if (input.mode.startsWith("retained-stop-observer-permission")) throw Error("Blocked by pi-subagents permission rule: status denied during reconciliation.");
                // Management no longer repeating the saved Stop/denial cannot discharge it.
                return undefined;
              }
              if (input.mode === "current-stop") return { ...structuredClone(interrupted), ok: true, state: "stopped", stopped: true };
              if (input.mode === "observer-permission") throw Error("Blocked by pi-subagents permission rule: 'status' is denied.");
              if (input.mode === "observer-capacity") throw Error("Active async run capacity exhausted: 1/1 used.");
              if (input.mode === "unknown") return undefined;
              if (input.mode === "inconclusive") return { ok: false, runId: interrupted.runId, output: "Status inconclusive" };
              return input.mode === "stale-producer" && cut ? { ...structuredClone(interrupted), ok: true, state: "running" } : { ...structuredClone(interrupted), ok: true };
            }
            if (input.mode === "dispatch-intention-cut" && ref.includes(".t1.a2")) return undefined;
            if (ref.includes(".recover1")) {
              const entry = observations.find(entry => entry.key === "invoke-human-1.l1.recover1");
              return input.mode === "query-pending" ? { ...entry, structuredOutput: undefined, state: "running" } : structuredClone(entry);
            }
            if (ref.endsWith(".director")) return director(ref);
            if (originals.has(ref)) return structuredClone(originals.get(ref));
            if (ref.includes(".t2.a1")) return response("invoke-human-1.l1.t2.a1", { agent: "pitako.worker" }, input.metadata, candidate());
            throw Error("No exact controlled producer " + ref);
          },
          launch: async (key: string, request: any) => {
            calls.push(key);
            if (pitakoAgentFamily(request.agent) === "loop-io") {
              const { operation } = JSON.parse(request.task);
              if (!cut && ["intention-cut", "stale-producer"].includes(input.mode) &&
                  key.endsWith(".a2.baseline")) {
                cut = true;
                return { key, agent: request.agent, ok: false, results: [{ exitCode: 1 }],
                  output: JSON.stringify({ error: "loop-io", reason: "Controlled integrity failure before successor baseline COMMIT" }) };
              }
              const result = await response(key, request, input.metadata, operation === "gate" ? candidate() : undefined);
              // Keep the private WAL open across independently committed operations.
              if (!walReader && io.existsSync(storeFile)) walReader = openSqliteSync(storeFile, { readOnly: true });
              return result;
            }
            if (request.resume && key.includes(".t1.")) throw Error("Non-resumable producer must not be resumed");
            if (key.endsWith(".director")) return director(key);
            if (request.agent === "pitako.execution-inspector") throw Error("Checkpoint recovery must not require an inspector chain");
            // Only final checks/compliance consume the candidate; restored unit
            // results get their actual post-write identity below.
            const needsCandidate = request.agent === "pitako.checkout-observer" || key.endsWith(".compliance") || request.agent === "pitako.worker" && key.includes(".t2.");
            const result = await response(key, request, input.metadata, needsCandidate ? candidate() : undefined);
            if (pitakoAgentFamily(result.agent) === "reviewer") {
              originals.set(key, result);
              originals.set(result.runId, result);
            }
            if (request.agent === "pitako.worker" && key.endsWith(".t1.a1")) {
              const { intent } = readExecuteIntentContext(input.root, saved());
              if (input.mode !== "missing") {
                const checkpoint = await loadCheckpoint(request, input.root, io.loadExtensions, input.toolModule, key).catch((error: unknown) => { console.error(error); throw error; });
                const capture = await checkpoint("pre", ["owned"]);
                originalManifest = capture.manifestRef;
                if (input.mode === "incomplete") io.writeFileSync(originalManifest, "{");
                else if (input.mode === "foreign") {
                  const envelope = JSON.parse(io.readFileSync(originalManifest, "utf8"));
                  const value = JSON.parse(envelope.data); value.intent.taskId = "other";
                  const data = JSON.stringify(value); io.writeFileSync(originalManifest, JSON.stringify({ data, sha256: io.hash(data) }));
                } else helper("apply", { intent, changes: [{ path: "owned", image: { bytes: Buffer.from("partial pending work").toString("base64"), mode: 420 } }] });
              }
              if (input.mode === "conflict") io.writeFileSync(file("owned"), "foreign edit");
              interrupted = { ...result, ok: false, interrupted: true, structuredOutput: undefined,
                processTerminal: { version: 1, runId: result.runId, runnerProcessInstanceId: "writer-1", state: "observed", observedAt: 1,
                  resumeDisposition: "unavailable", instances: [{ kind: "pi-writer", processInstanceId: "writer-1", attempt: 1,
                    closeObservedAt: 1, exitCode: 1, signal: null, processTree: { state: input.mode === "unsettled" ? "unknown" : "observed", mechanism: "posix-process-group", pgid: 123, verifiedAt: 1 } }],
                  canonicalSession: { canonicalSessionId: "original", leaseDisposition: "released", freeAtObservation: true } } };
              if (input.mode === "stop" || input.mode.startsWith("retained-stop")) Object.assign(interrupted, { stopped: true });
              if (["unknown", "unavailable", "inconclusive"].includes(input.mode)) delete interrupted.processTerminal;
              if (input.mode === "permission" || input.mode.startsWith("retained-permission")) Object.assign(interrupted, { error: "Blocked by pi-subagents permission rule: 'run' is denied." });
              if (input.mode === "active") Object.assign(interrupted, { state: "running" });
              if (retainedMode && (interrupted.stopped || interrupted.error)) {
                const parent = "controlled-workflow";
                const statusFile = interrupted.asyncDir + "/status.json";
                const status = JSON.parse(io.readFileSync(statusFile, "utf8"));
                io.writeFileSync(statusFile, JSON.stringify({ ...status, parentWorkflowRunId: parent }));
                const workflowDir = interrupted.asyncDir + "/../" + parent;
                require("node:fs").mkdirSync(workflowDir, { recursive: true });
                io.writeFileSync(workflowDir + "/workflow-children.jsonl", JSON.stringify({
                  type: "settle", key, result: interrupted,
                }) + "\n");
              }
              return structuredClone(interrupted);
            }
            if (request.agent === "pitako.worker" && /\.t1\.a[23]$/.test(key)) {
              const { attempt, intent, records } = readExecuteIntentContext(input.root, saved());
              const restore = JSON.parse(request.task.split("CHECKPOINT FALLBACK (same pending task, not a metadata repair):\n")[1].split("\n")[0]);
              if (["retained-stop-new-stop", "retained-stop-new-permission"].includes(input.mode))
                return { ...result, ok: false, structuredOutput: undefined,
                  ...(input.mode.endsWith("new-stop") ? { stopped: true } : { error: "Blocked by pi-subagents permission rule: replacement denied." }) };
              const sources = restore.sourceKeys.map((key: string) => {
                const source = records.find((row: any) => row.kind === "intent" && row.body.key === key);
                if (!source) throw Error("Missing committed fallback source " + key);
                return source.body;
              });
              const exact = resolveRestoreIntents(restore.checkpoint);
              require("node:assert/strict").deepEqual(exact, sources);
              beforeRestore = io.readFileSync(file("owned"), "utf8");
              restoreAuthorities.push(structuredClone(restore.authority));
              let restored: any;
              try { restored = JSON.parse(helper("restore", { intent: exact, authority: restore.authority })); }
              catch (error) { return { ...result, ok: true, structuredOutput: { ...result.structuredOutput, taskId: "unit", attempt: attempt.number,
                status: "blocked", diagnosis: "Checkpoint restore not performed: " + String(error), candidate: candidate(),
                remaining: ["Resolve restoration"], checks: [{ id: "unit-check", command: "bun test affected", cwd: input.root,
                  output: String(error), logPaths: [], result: "not-run", before: candidate(), after: candidate() }],
                git: { wip: "Foreign bytes retained" } } }; }
              restores++;
              if (io.readFileSync(file("owned"), "utf8") !== "prior owned WIP") throw Error("Earlier WIP not restored");
              // Replay helper before later work is idempotent, and retains original partial bytes.
              helper("restore", { intent: sources, authority: restore.authority });
              const checkpoint = await loadCheckpoint(request, input.root, io.loadExtensions, input.toolModule, key).catch((error: unknown) => { console.error(error); throw error; });
              await checkpoint("pre", ["owned"]);
              if (key.endsWith(".t1.a2") && ["successor-capture-cut", "corrupt-successor"].includes(input.mode)) {
                helper("apply", { intent, changes: [{ path: "owned", image: { bytes: Buffer.from("partial successor work").toString("base64"), mode: 420 } }] });
                if (input.mode === "corrupt-successor") io.writeFileSync(file(".pi/subagents/checkpoints/" + intent.key + "/manifest.json"), "{");
                return { ...result, ok: false, interrupted: true, structuredOutput: undefined };
              }
              helper("apply", { intent, changes: [{ path: "owned", image: { bytes: Buffer.from("finished task").toString("base64"), mode: 420 } }] });
              const current = candidate();
              Object.assign(result.structuredOutput, { git: { wip: "Earlier WIP preserved" } });
              if (input.mode === "missing-receipt") io.unlinkSync(restored.partialRef.replace("restore.json", "restored.json"));
              result.structuredOutput.checks = [{ id: "unit-check", command: "bun test affected", cwd: input.root,
                output: "Controlled current check", logPaths: [], result: "passed", before: current, after: current }];
            }
            return result;
          },
        };
        function director(key: string) {
          key = key.replace(/^native-/, "");
          if (directors.has(key)) return structuredClone(directors.get(key));
          const task = { id: "unit", title: "unit", goal: "Recover owned unit", expectedResult: "Owned unit completed without losing earlier WIP",
            status: "pending", origin: { kind: "spec", ref: input.metadata.selected.source }, specRefs: [input.metadata.selected.source],
            dependsOn: [], gates: [{ id: "unit-check", command: "test \"$(cat owned)\" = \"finished task\"", cwd: input.root, timeoutMs: 30000 }],
            metric: null, parent: null, remaining: "", progress: { nonImproving: 0, last5: [] }, history: [] };
          const exists = io.existsSync(file(".pitako/backlog/assignment.json"));
          const result = legacyResponse(key, { agent: "pitako.execution-director" }, input.metadata, undefined, 1,
            { select: exists ? null : "unit", changes: exists ? [] : [{ kind: "add", task, reason: "Spec requires owned unit" }],
              reason: "Select the pending recovery unit", ...(!exists ? { acceptance: [{ id: "full", command: "true", cwd: input.root }] } : {}) });
          directors.set(key, structuredClone(result));
          return result;
        }
        const reenter = async () => {
          const { executionResource } = await import(input.resourceModule);
          const prior = process.env.PI_CODING_AGENT_DIR;
          process.env.PI_CODING_AGENT_DIR = input.nativeRoot + "/private-agent";
          try {
            return await run({ ...options, script: executionResource("linux").resolve(input.args).script } as any);
          } finally {
            if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
            else process.env.PI_CODING_AGENT_DIR = prior;
          }
        };
        try {
          const first = await run(options as any);
          const firstRetained = structuredClone(saved());
          // Native keys cannot be reobserved inside one script. A disappeared
          // restoration successor retains its operation until supported reentry.
          if (["successor-capture-cut", "corrupt-successor"].includes(input.mode) && (first.value as { status: string }).status !== "partial")
            throw Error("Lost restoration did not yield a bounded technical suspension");
          const second = cut || retainedMode || ["successor-capture-cut", "corrupt-successor"].includes(input.mode) ? await reenter() : null;
          const secondRetained = structuredClone(saved());
          const third = retainedMode && (cut || input.mode.includes("-new-") || input.mode.startsWith("retained-stop-observer-permission")) ? await reenter() : null;
          const retained = saved();
          const admission = retained && readExecuteAdmission(input.root, retained);
          if (admission) archives.push(...admission.records.filter((row: any) => row.kind === "ledger").flatMap((row: any) => row.body.entries));
          const backlogPath = file(".pitako/backlog/assignment.json");
          const backlog = io.existsSync(backlogPath) ? JSON.parse(io.readFileSync(backlogPath, "utf8")) : null;
          return { archives, backlog, first: first.value, second: second?.value, third: third?.value, firstRetained, secondRetained, statusCalls, calls, restores, beforeRestore, observations, restoreAuthorities,
            witnesses, retained, owned: io.readFileSync(file("owned"), "utf8"), earlier: io.readFileSync(file("earlier"), "utf8"), originalManifest };
        } finally {
          walReader?.close();
        }
      };
      const observation = await nativeCheckpointCase(input, harness.toString());
      if (!observation) return;
      const [exit, output, errors] = observation;
      {
        expect(exit, errors).toBe(0); expect(errors).not.toContain("unawaited runs.run launch(es)");
        const actual = JSON.parse(output);
        const success = ["restored", "unsettled", "unknown", "unavailable", "inconclusive", "later-stop-input", "intention-cut", "result-cut", "dispatch-intention-cut", "successor-capture-cut", "retained-stop-input", "retained-stop-input-applied-cut", "retained-unknown"].includes(mode);
        expect(actual.third ?? actual.second ?? actual.first).toMatchObject({ status: success ? "partial" : mode === "observer-capacity" ? "partial" : ["stop", "current-stop", "retained-stop", "retained-stop-new-stop"].includes(mode) ? "cancelled" : "blocked", loopsConsumed: 1 });
        expect(actual.earlier).toBe("earlier independent WIP");
        if (mode.startsWith("retained-") && mode !== "retained-unknown" || ["intention-cut", "dispatch-intention-cut", "successor-capture-cut"].includes(mode)) {
          expect(actual.witnesses.length).toBeGreaterThan(0);
          expect(actual.witnesses[0]).toMatchObject({ key: expect.stringContaining("invoke-human-1.l1.t1.a"), taskId: "unit", loop: 1, cursor: 0 });
          expect(actual.witnesses[0].evidence).toMatch(/^[a-f0-9]{64}$/);
        }
        expect(actual.calls.filter((key: string) => key.endsWith(".t1.a1"))).toHaveLength(1);
        expect(actual.calls.filter((key: string) => key.endsWith(".t1.a2"))).toHaveLength(success || ["missing", "incomplete", "foreign", "conflict", "missing-receipt", "corrupt-successor", "retained-stop-new-stop", "retained-stop-new-permission"].includes(mode) ? 1 : 0);
        expect(actual.calls.filter((key: string) => key.endsWith(".t1.a3"))).toHaveLength(mode === "successor-capture-cut" ? 1 : 0);
        if (["intention-cut", "stale-producer"].includes(mode)) {
          expect(actual.firstRetained.action).toMatchObject({ kind: "launched", role: "worker",
            key: "invoke-human-1.l1.t1.a1" });
          expect(actual.firstRetained.loop.attempt).toMatchObject({ number: 1, stage: "launched",
            intent: { seq: expect.any(Number), digest: expect.stringMatching(/^[a-f0-9]{64}$/) } });
        }
        if (mode === "dispatch-intention-cut") {
          // A committed baseline but no dispatch keeps attempt 2; it is not a lost writer.
          expect(actual.firstRetained.action).toMatchObject({kind:"pending",op:"baseline",opKey:"invoke-human-1.l1.t1.a2.baseline"});
          expect(actual.firstRetained.loop.attempt.intent).toMatchObject({seq:expect.any(Number),digest:expect.stringMatching(/^[a-f0-9]{64}$/)});
          expect(actual.calls.filter((key: string) => key.endsWith(".a2.baseline-replay.r1"))).toHaveLength(1);
        }
        expect(actual.restores).toBe(mode === "successor-capture-cut" ? 2 : success || ["missing-receipt", "corrupt-successor"].includes(mode) ? 1 : 0);
        expect(actual.calls.filter((key: string) => key.includes(".recover") || key.endsWith(".resume"))).toHaveLength(0);
        expect(actual.retained.budget.maxCycles).toBe(1);
        for (const authority of actual.restoreAuthorities) {
          expect(authority.activeWriter).toBeNull();
          expect(authority).not.toHaveProperty("settled");
          expect(authority).not.toHaveProperty("continuationUnavailable");
        }
        if (["missing", "incomplete", "foreign"].includes(mode)) {
          expect(actual.owned).toBe("prior owned WIP");
          if (actual.originalManifest) expect(existsSync(actual.originalManifest.replace("manifest.json", "restore.json"))).toBe(false);
        }
        if (success) {
          expect(actual.owned).toBe("finished task");
          expect(actual.beforeRestore).toBe(mode === "successor-capture-cut" ? "partial successor work" : "partial pending work");
          expect(actual.calls).not.toContain("invoke-human-1.l1.t2.a1");
          expect(actual.calls.some((key: string) => key.includes(".review.") || key.endsWith(".compliance"))).toBe(false);
          const repeat = mode === "successor-capture-cut";
          expect(actual.archives.find((entry: any) => entry.body.frame)?.body.frame.operations).toHaveLength(repeat ? 2 : 1);
          expect(actual.retained.loop.attempt).toBeNull();
          const completedAttempt = repeat ? 3 : 2;
          expect(actual.backlog.tasks.find((task: any) => task.id === "unit")).toMatchObject({ status: "done" });
          expect(actual.archives.find((entry: any) => entry.kind === "unit" && entry.body.taskId === "unit")?.body.result)
            .toMatchObject({ taskId: "unit", attempt: completedAttempt, status: "complete" });
          if (repeat) {
            const restored = actual.archives.find((entry: any) => entry.body.result?.taskId === "unit" &&
              entry.body.result.attempt === completedAttempt).body.result.restore.receipt;
            expect(restored.checkpointRef).toContain(".t1.a2/manifest.json");
          }
          const partial = JSON.parse(JSON.parse(readFileSync(actual.originalManifest.replace("manifest.json", "restore.json"), "utf8")).data);
          expect(Buffer.from(partial.partial[0].image.bytes, "base64").toString()).toBe("partial pending work");
        } else expect(actual.calls).not.toContain("invoke-human-1.l1.compliance");
        if (mode.startsWith("retained-")) {
          const finalLoop = actual.retained.loop;
          if (mode !== "retained-unknown") expect(actual.first.loopReport.halt).toMatchObject({ code: "native-barrier",
            cause: mode.startsWith("retained-permission") ? "native permission denial" : "stopped" });
          if (!success) {
            expect(actual.owned).toBe("partial pending work");
            expect(finalLoop.cursor).toBe(0); expect(finalLoop.phase).toBe("implementation");
            expect(actual.second.status).toBe(actual.first.status);
            if (mode.includes("permission")) expect(actual.second.reason).toContain("native permission denial");
            else expect(actual.second.loopReport.halt).toMatchObject({ code: "native-barrier", cause: "stopped" });
            expect(actual.retained.halt).toEqual(actual.firstRetained.halt);
            expect(actual.calls).not.toContain("invoke-human-1.l1.t2.a1");
            expect(existsSync(actual.originalManifest.replace("manifest.json", "restore.json"))).toBe(false);
          }

        }
        if (mode === "conflict") expect(actual.owned).toBe("foreign edit");
        if (mode === "corrupt-successor") {
          expect(actual.owned).toBe("partial successor work");
          expect((actual.second ?? actual.first).loopReport.halt).toMatchObject({ status: "blocked", code: "checkpoint-witness" });
          expect((actual.second ?? actual.first).loopReport.halt.reason).toContain("Checkpoint observation unavailable:");
        }
      }
    });

  test("checkpoint intention persistence failure prevents modifying dispatch", async () => {
    const root = repository();
    const content = `---\npitako-spec: 1\nid: assignment\nstatus: complete\n---\n${SPEC_SECTIONS.map(title => `## ${title}\nAgreed ${title}.\n`).join("\n")}`;
    const metadata = { ...deterministicScripts, root, commonDir: path.join(root, ".git"),
      selected: { source: path.join(root, ".pitako/plans/assignment.md"), digest: digest(content), chunks: 1 } };
    mkdirSync(path.dirname(metadata.selected.source), { recursive: true });
    writeFileSync(metadata.selected.source, content);
    const resource = executionResource("linux").resolve({ root, id: "assignment", invocation: "human-1",
      missionId: "native.mission-1", missionPath: "/native/actual-mission.json" });
    const binding = preliminarySpec(root, "assignment").binding;
    const storage = new Map<string, any>(), calls: string[] = [];
    const operation = runWorkflowScript({ script: resource.script,
      state: { get: (key: string) => structuredClone(storage.get(key)), set: (key: string, value: any) => {
        if (value.loop?.attempt?.intent) throw Error("checkpoint intention persistence unavailable");
        storage.set(key, structuredClone(value));
      } },
      host: async (key: string) => ({ key, kind: "command" as const, state: "passed" as const, ok: true, exitCode: 0,
        stdout: JSON.stringify({ version: 1, binding, checkout, admission: { maxCycles: 3 } }),
        stderr: "", durationMs: 0, outputPath: "/controlled/inspection.json" }),
      launch: async (key: string, request: any) => {
        calls.push(key);
        if (pitakoAgentFamily(request.agent) === "loop-io") {
          const { operation, ...data } = JSON.parse(request.task);
          if (["advance", "selection", "close", "drain", "taskDelta"].includes(operation)) {
            return await childResponse(key, request, metadata, checkout);
          }
          const input = { ...data, dbPath: path.join(root, ".pi/test-board.db") };
          let value;
          if (operation === "prepare") value = await prepare(input);
          else {
            const applied = apply(input);
            value = { ...applied, view: (await prepare({ ...input, taskId: applied.selected?.id, previousConfirmedUnit: null })).view };
          }
          const { backlog, ...fields } = value;
          const receipt = { ...fields, ...(backlog ? { acceptance: backlog.acceptance } : {}) };
          return { key, ok: true, agent: request.agent, runId: `native-${key}`, output: JSON.stringify(receipt), results: [{ exitCode: 0 }] };
        }
        const task = { id: "unit", title: "unit", goal: "Implement unit", expectedResult: "Implementation completed", status: "pending",
          origin: { kind: "spec", ref: metadata.selected.source }, specRefs: [metadata.selected.source], dependsOn: [],
          gates: [{ id: "unit-check", command: "true", cwd: root, timeoutMs: 30000 }], metric: null, parent: null,
          remaining: "", progress: { nonImproving: 0, last5: [] }, history: [] };
        return childResponse(key, request, metadata, checkout, 1, { select: "unit",
          changes: [{ kind: "add", task, reason: "Derive implementation from spec" }], reason: "Implement the unit",
          acceptance: [{ id: "full", command: "true", cwd: root }] });
      },
      status: async () => { throw Error("No status query expected before modifying dispatch"); },
    });
    workflowSettlements.push(operation.then(() => {}, () => {}));
    const result = await operation;
    expect((result.value as any).status, (result.value as any).reason).toBe("partial");
    expect((result.value as any).reason).toContain("persistence");
    expect(calls.filter(key => !key.includes(".requests-") && !key.includes(".review.verify-") && !/\.seal(?:\.r\d+)?$/.test(key))).toEqual(["invoke-human-1.l1.advance", "invoke-human-1.l1.director", "invoke-human-1.l1.selectionIO"]);
    expect(storage.get("pitako-execute").budget.consumedLoops).toBe(1);
  });
});

describe("plan/execute packaged composition", () => {
  test.each(["missing", "inconclusive", "unavailable", "absent-result", "failed-result"])("registered writer checkpoint-first restoration advances with %s status", async observation => {
    const root = repository(), nativeRoot = repository(), missionPath = path.join(nativeRoot, "mission.json");
    const content = `---\npitako-spec: 1\nid: assignment\nstatus: complete\n---\n${SPEC_SECTIONS.map(title => `## ${title}\nAgreed ${title}.\n`).join("\n")}`;
    mkdirSync(path.join(root, ".pitako/plans"), { recursive: true });
    const source = path.join(root, ".pitako/plans/assignment.md"); writeFileSync(source, content);
    writeFileSync(path.join(root, "earlier"), "valid earlier WIP");
    writeFileSync(path.join(root, "owned"), "valid prior WIP");
    writeFileSync(path.join(root, "deleted"), "prior deletion target");
    const metadata = { ...deterministicScripts, root, commonDir: path.join(root, ".git"), selected: { source, digest: digest(content) } };
    const resource = resourceWithAgentDir(path.join(nativeRoot, "agent")).resolve({
      root, id: "assignment", invocation: "human-1", missionId: "native.mission-1", missionPath });
    const harness = async (input: any, run: typeof runWorkflowScript, response: typeof childResponse, io: any) => {
      if (!process.versions.bun) await import(input.loopLoader);
      const loopIo = await import(new URL("./loop-io.mjs", input.loopModule).href);
      const { executionStatePath } = await import(new URL("../../extensions/execute-state.ts", input.loopModule).href);
      const { readExecuteIntentContext } = await import(new URL("../../extensions/execute-intent.ts", input.loopModule).href);
      const { readExecuteAdmission } = await import(new URL("../../extensions/execute-progress.ts", input.loopModule).href);
      const { executeProjection, resolveRestoreIntents } = await import(new URL("./ledger.mjs", input.loopModule).href);
      const fs = await import("node:fs");
      const legacyResponse = response;
      response = ((key: string, request: any, metadata: any, candidate: any) => legacyResponse(key, request, metadata, candidate, 1,
        request.agent === "pitako.worker" ? { work: "Recovered pending unit", status: "complete", remaining: [],
          knowledge: { findings: [], handoff: "Owned file contains completed pending work" } } : undefined)) as typeof response;
      let director: any;
      const { root, nativeRoot, missionPath, metadata, script, hostCommands, observation, helper } = input;
      const grants = new Map<string, string>(hostCommands.map((grant: any) => [grant.key, grant.command]));
      const { writeFileSync, readFileSync, existsSync, execFileSync, captureCheckpoint, applyCheckpoint, restoreCheckpoint, checkoutEvidence } = io;
      const path = await import("node:path");
      let initial: any, restored: any;
      const storage = new Map<string, any>(), calls: string[] = [];
      let intention: any, checkpointRef = "", beforeRestore: any, restoreReceipt: any;
      const observedCandidate = () => { const { head, fingerprint } = checkoutEvidence(root); return { head, fingerprint }; };
      const request = path.join(nativeRoot, "request.json");
      const invoke = (operation: string, data: any) => {
        // Keep one real restore CLI; capture and inspection use the same owned
        // functions without repeating cold loaders for each recovery step.
        if (operation === "restore" && observation === "missing") {
          writeFileSync(request, JSON.stringify(data));
          return execFileSync(input.inspectionExecutable, ["--preload", input.gitFakeBootstrap, helper, operation, request],
            { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        }
        if (operation === "capture") return JSON.stringify(captureCheckpoint(data.intent, data.paths));
        if (operation === "apply") { applyCheckpoint(data.intent, data.changes); return ""; }
        if (operation === "restore") return JSON.stringify(restoreCheckpoint(resolveRestoreIntents(data.intent), data.authority));
        throw Error("Unexpected checkpoint operation: " + operation);
    };
    const operation = run({ script,
      state: { get: (key: string) => structuredClone(storage.get(key)), set: (key: string, value: any) => {
        storage.set(key, structuredClone(value));
        const file = executionStatePath({ missionPath, missionId: "native.mission-1" });
        fs.mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify(Object.fromEntries(storage)));
      } },
      status: async key => {
        if (key.endsWith(".director")) return structuredClone(director);
        if (observation === "unavailable") throw Error("Public status unavailable");
        return { key, ok: false, output: observation === "inconclusive" ? "No current writer inventory" : "", artifactPaths: [] };
      },
      host: async (key: string) => {
        const command = grants.get(key)!;
        const argv = [...command.matchAll(/'((?:[^']|'\\'')*)'/g)].map(match => match[1].replaceAll("'\\''", "'"));
        if (argv[0] !== input.inspectionExecutable || argv[1] !== require("node:url").fileURLToPath(new URL("./inspect.mjs", input.loopLoader)) ||
            argv.map(value => `'${value.replaceAll("'", "'\\''")}'`).join(" ") !== command)
          throw Error("Unexpected inspection command: " + command);
        const value = JSON.parse(await (await import(new URL("./inspect.ts", input.loopLoader).href)).inspect(argv.slice(2)));
        if (value.admission) value.admission.maxCycles = 1;
        return { key, kind: "command" as const, state: "passed" as const, ok: true, exitCode: 0,
          stdout: JSON.stringify(value), stderr: "", outputPath: path.join(nativeRoot, key + ".log"), durationMs: 0 };
      },
      launch: async (key: string, request: any) => {
        calls.push(key);
        if (/^pitako\.loop-/.test(request.agent)) {
          const { operation, ...data } = JSON.parse(request.task);
          if (["advance", "selection", "close", "drain", "taskDelta"].includes(operation))
            return await response(key, request, metadata, observedCandidate());
          return { key, ok: true, agent: request.agent, runId: `native-${key}`,
            output: JSON.stringify(await loopIo.runOperation(operation, data)), results: [{ exitCode: 0 }] };
        }
        if (request.agent === "pitako.worker" && request.resume) return { key, ok: false, output: "Controlled native resume unavailable",
          error: "Controlled native resume unavailable", artifactPaths: [] };
        const needsCandidate = request.agent === "pitako.checkpoint-sealer" || request.agent === "pitako.checkout-observer" || key.endsWith(".compliance") ||
          (request.agent === "pitako.worker" && key.includes(".t2."));
        const child = await response(key, request, metadata, needsCandidate ? observedCandidate() : undefined);
        if (key.endsWith(".director")) {
          const task = { id: "unit", title: "unit", goal: "Recover owned unit", expectedResult: "Restore owned paths and complete the unit",
            status: "pending", origin: { kind: "spec", ref: metadata.selected.source }, specRefs: [metadata.selected.source],
            dependsOn: [], gates: [{ id: "unit-check", command: 'test "$(cat owned)" = "completed pending work"', cwd: root, timeoutMs: 30000 }],
            metric: null, parent: null, remaining: "", progress: { nonImproving: 0, last5: [] }, history: [] };
          director = legacyResponse(key, request, metadata, undefined, 1, { select: "unit",
            changes: [{ kind: "add", task, reason: "Implement the spec unit" }], reason: "Recover the pending unit",
            acceptance: [{ id: "full", command: "true", cwd: root }] });
          return structuredClone(director);
        }
        if (request.agent === "pitako.worker" && key.includes(".t1.")) {
          const context = readExecuteIntentContext(root, storage.get("pitako-execute"));
          const projection = executeProjection(context.records);
          const continuation = projection.prompt.execution?.continuation ?? projection.prompt.execution?.foldedContinuation;
          const descriptor = { ...context.attempt, checkpoint: context.intent, restore: continuation?.attempt?.restore };
          if (descriptor.restore) {
            restored = { activeWriter: descriptor.restore.authority.activeWriter };
            const fallback = JSON.parse(request.task.split("CHECKPOINT FALLBACK (same pending task, not a metadata repair):\n")[1]!.split("\n")[0]!);
            restoreReceipt = JSON.parse(invoke("restore", { intent: fallback.checkpoint, authority: descriptor.restore.authority }));
            Object.assign(restored, { owned: readFileSync(path.join(root, "owned"), "utf8"),
              deleted: readFileSync(path.join(root, "deleted"), "utf8"), newExists: existsSync(path.join(root, "new")),
              earlier: readFileSync(path.join(root, "earlier"), "utf8") });
            invoke("capture", { intent: descriptor.checkpoint, paths: ["owned"] });
            invoke("apply", { intent: descriptor.checkpoint, changes: [
              { path: "owned", image: { bytes: Buffer.from("completed pending work").toString("base64"), mode: 420 } },
            ] });
            return child;
          }
          const stored = { ...context.cursor, association: context.intent.association };
          intention = context.intent;
          initial = { association: stored.association, task: request.task };
          const captured = JSON.parse(invoke("capture", { intent: intention, paths: ["owned", "deleted", "new"] }));
          checkpointRef = path.join(captured.directory, "manifest.json");
          Object.assign(initial, { captured: existsSync(checkpointRef), owned: readFileSync(path.join(root, "owned"), "utf8") });
          invoke("apply", { intent: intention, changes: [
            { path: "owned", image: { bytes: Buffer.from("interrupted partial").toString("base64"), mode: 420 } },
            { path: "deleted", image: null },
            { path: "new", image: { bytes: Buffer.from("interrupted new").toString("base64"), mode: 420 } },
          ] });
          beforeRestore = stored;
          // Controlled settled external interruption; no worker result admitted.
          const missingResult = ["absent-result", "failed-result"].includes(observation);
          return { ...child, ok: observation === "absent-result", interrupted: !missingResult, structuredOutput: undefined,
            error: missingResult ? "Controlled unit returned without a complete result" : "controlled interrupted unit" };
        }
        return child;
      },
    });
    const completed = await operation;
    const persisted = readExecuteAdmission(root, storage.get("pitako-execute"));
    const units = persisted.records.filter((row: any) => row.kind === "ledger")
      .flatMap((row: any) => row.body.entries).filter((entry: any) => entry.kind === "unit");
    return { completed, calls, persisted: persisted.cursor, association: persisted.admission.association,
      units, restoreReceipt, checkpointRef, beforeRestore, intention, initial, restored };
    };
    return nativeCheckpointCase({ root, nativeRoot, missionPath, metadata, script: resource.script, inspectionExecutable: process.execPath, gitFakeBootstrap,
      loopLoader: new URL("../skills/execute/loader.mjs", import.meta.url).href,
      loopModule: new URL("../skills/execute/loop.ts", import.meta.url).href,
      hostCommands: resource.hostCommands, observation, helper: path.resolve("skills/execute/checkpoint.mjs"),
      module: new URL("../extensions/execute-checkpoint.ts", import.meta.url).href,
      evidence: new URL("../extensions/spec-plans.ts", import.meta.url).href }, harness.toString(), ([exit, stdout, stderr]) => {
      expect(exit, stderr).toBe(0);
      const { completed, calls, persisted, association, units, restoreReceipt, checkpointRef, beforeRestore, intention, initial, restored } = JSON.parse(stdout);
      expect(restored.activeWriter).toBeNull();
      expect(restored.owned).toBe("valid prior WIP");
      expect(restored.deleted).toBe("prior deletion target");
      expect(restored.newExists).toBe(false);
      expect(restored.earlier).toBe("valid earlier WIP");
      expect(intention).toMatchObject({ taskId: "unit", loop: 1, cursor: 0, phase: "implementation" });
      expect(intention.association).toEqual(initial.association);
      expect(initial.task).toContain(JSON.stringify(intention));
      expect(initial.task).toContain(path.resolve("skills/execute/checkpoint.mjs"));
      expect(initial.captured).toBe(true);
      expect(initial.owned).toBe("valid prior WIP");
      expect((completed.value as any).status, (completed.value as any).reason).toBe("partial");
      const completeUnits = units.filter((unit: any) => unit.body.result.status === "complete");
      expect(completeUnits).toHaveLength(1);
      expect(completeUnits[0].body.result).toMatchObject({ taskId: "unit", status: "complete", attempt: 2 });
      expect(calls.filter((key: string) => key.endsWith(".resume"))).toHaveLength(0);
      expect(calls.filter((key: string) => key.includes(".recover"))).toHaveLength(0);
      expect(restoreReceipt.position).toEqual({ loop: 1, cursor: 0, phase: "implementation" });
      expect(restoreReceipt.checkpointRef).toBe(checkpointRef);
      expect(readFileSync(path.join(root, "owned"), "utf8")).toBe("completed pending work");
      expect(readFileSync(path.join(root, "deleted"), "utf8")).toBe("prior deletion target");
      expect(existsSync(path.join(root, "new"))).toBe(false);
      expect(readFileSync(path.join(root, "earlier"), "utf8")).toBe("valid earlier WIP");
      expect(association).toEqual(beforeRestore.association);
      expect(persisted.budget.consumedLoops).toBe(1);
      expect(persisted.loop.cursor).toBe(1);
      expect(completeUnits[0].body.frame.sources).toContain(intention.key);
      expect(completeUnits[0].body.frame.intents[intention.key]).toEqual(intention);
      expect(persisted).not.toHaveProperty("taskFrame");
      expect(calls.filter((key: string) => /\.t\d+\.a\d+$/.test(key))).toHaveLength(2);
      expect(calls).not.toContain("invoke-human-1.l1.t2.a1");
      expect(calls.some((key: string) => key.includes(".review."))).toBe(false);
      expect(calls).not.toContain("invoke-human-1.l1.compliance");
      expect(resource.hostCommands).toHaveLength(3);
      // In-process inspection exposes Git formerly hidden inside opaque CLI children.
      // Measured 133 (132 Git + one shared runtime), plus 14.
      if (observation === "missing") composition.expectProcessBudget(147);
    });
  });

  test.each(["complete", "recovered", "unresolved-plan", "rejected-plan", "decision-overflow", "mismatched-association", "stopped", "permission",
    "analysis-prepare-stop", "analysis-prepare-permission", "analysis-later-stop", "analysis-later-permission",
    "analysis-compliance-stop", "analysis-compliance-permission", "analysis-prepare-thrown-permission",
    "host-opening-stop", "host-opening-identical-failure",
    "host-opening-timeout", "host-opening-command-failure", "host-opening-similar-text", "host-opening-persistence-failure"])(
    "registered Node root settles native calls without changing the %s outcome", mode => composition.ownWorkflow(async () => {
      const root = repository(), spec = assignmentSpec(root);
      const { missionPath, statePath } = missionFiles(repository());
      const { head, fingerprint } = checkoutEvidence(root), checkout = { head, fingerprint };
      const hooks = new Map<string, (event: unknown, context: unknown) => unknown>();
      planExecute({ on: (name: string, hook: (event: unknown, context: unknown) => unknown) => { hooks.set(name, hook); } } as unknown as ExtensionAPI);
      const sessionId = randomUUID(), ctx = { cwd: root, sessionManager: { getSessionId: () => sessionId } };
      hooks.get("session_start")!({}, ctx);
      disposers.push(() => hooks.get("session_shutdown")!({}, ctx));
      const args = { root, id: "assignment", invocation: "human-1", missionId: "native.mission-1", missionPath };
      const resolved = resolveWorkflowResource("pitako.execute", args, sessionId);
      if (!resolved.ok) throw Error(resolved.error);
      const content = spec.content;
      const metadata = { ...deterministicScripts, root, commonDir: path.join(root, ".git"), candidates: [],
        association: { missionId: args.missionId, missionPath }, workflowRunId: randomUUID(),
        selected: { source: `${root}/.pitako/plans/assignment.md`, digest: digest(content), chunks: 1 } };
      const storage = new Map<string, any>(), children: Record<string, any> = {}, hosts: Record<string, any> = {};
      const calls: string[] = [], inspections: string[] = [], originals: any[] = [], publications: any[] = [];
      let hostSaves = 0;
      const permission = "Blocked by pi-subagents permission rule: 'run' is denied.";
      const hostTarget = !mode.startsWith("host-") ? null : mode.includes("-capture-") ? "input-0"
        : mode.includes("-closing-") ? "inspect-loop-1" : "inspect-initial";
      const ambiguousHost = !!hostTarget && !["timeout", "command-failure", "similar-text"].some(kind => mode.endsWith(kind));
      const hostFailure = (key: string, response: any) => key !== hostTarget ? response : { ...response,
        state: mode.endsWith("timeout") ? "timed-out" : mode.endsWith("stop") || mode.endsWith("persistence-failure") ? "stopped" : "failed",
        ok: false, exitCode: null, stdout: "", error: mode.endsWith("timeout") ? "Command timed out after 86400000ms."
          : mode.endsWith("command-failure") ? "Command exited with code 1."
          : mode.endsWith("similar-text") ? "Model said: Command stopped because the workflow was aborted."
          : "Command stopped because the workflow was aborted." };
      const analysisTarget = !mode.startsWith("analysis-") ? null : `invoke-human-1.l2.${mode.includes("-prepare-")
        ? "review.director-prepare" : mode.includes("-later-") ? "review.independent-a-r1" : "compliance"}`;
      const thrownAnalysis = analysisTarget && mode.includes("-thrown-");
      const inspectorTarget = mode === "unresolved-plan" ? "invoke-human-1.l1.recover1" : null;
      const expectedRun = runWorkflowScript({ script: resolved.resource.script,
        state: { get: key => structuredClone(storage.get(key)), set: (key, value) => {
          if ((value as any).hostHalt) {
            hostSaves++;
            if (mode.endsWith("persistence-failure")) throw Error("Controlled essential persistence failure");
          }
          storage.set(key, structuredClone(value));
          writeFileSync(statePath, JSON.stringify(Object.fromEntries(storage)));
        } },
        launch: async (key, request) => {
          calls.push(key);
          if (request.agent === "pitako.checkout-observer") publications.push(JSON.parse(String(request.task)));
          if (["loop-io", "request-observer", "checkout-observer",
            "originals-verifier", "checkpoint-sealer"].includes(pitakoAgentFamily(request.agent) ?? "")) {
            const input = JSON.parse(String(request.task));
            const response: any = input.operation === "advance" && mode === "decision-overflow"
              ? { key, agent: request.agent, runId: `native-${key}`, ok: false, output: JSON.stringify({
                error: "loop-io", reason: "Current DECISIONs exceed 8 KiB; ask the human to consolidate them.", viewOverflow: true }), results: [{ exitCode: 1 }] }
              : await childResponse(key, request, metadata, checkout);
            children[key] = structuredClone(response);
            originals.push({ response, original: structuredClone(response) });
            return response;
          }
          const pending = readBacklog(root, "assignment").backlog;
          const selected = { id: "final", title: "final", goal: "Verify complete candidate", expectedResult: "Focused verification passes", status: "pending",
            origin: { kind: "spec", ref: spec.source }, specRefs: [spec.source], dependsOn: [],
            gates: [{ id: "final-check", command: "true", cwd: root, timeoutMs: 1800000 }], metric: null,
            parent: null, remaining: "", progress: { nonImproving: 0, last5: [] }, history: [] };
          const selection = { select: pending ? pending.tasks.find(task => task.status === "pending")?.id ?? null : selected.id,
            changes: pending ? [] : [{ kind: "add", task: selected, reason: "From admitted spec" }],
            reason: "Most important eligible task", ...(!pending ? { acceptance: [{ id: "full", command: "true", cwd: root }] } : {}) };
          if (key === analysisTarget && thrownAnalysis) throw Error(permission);
          const isInspector = request.agent === "pitako.execution-inspector";
          if (isInspector) expect<string | null>(key).toBe(inspectorTarget);
          const response = isInspector
            ? await childResponse(key, request, metadata, checkout, 2,
              { status: "unresolved", reason: "Actor: artifact owner. Expansion needed: read access to exact binding.",
                original: null, workerResult: null, originalAvailable: false, binding: "unavailable", comparison: "neither",
                provenance: ["/native/exact-unavailable-binding.json"] })
              : await childResponse(key, request, key === analysisTarget ? { ...metadata, nativeOutcome: () =>
                ({ ok: false, ...(mode.endsWith("-stop") ? { stopped: true } : { error: permission }) }) } : metadata, checkout, 2,
              request.agent === "pitako.execution-director" ? selection : request.agent === "pitako.worker"
                ? { status: "complete", work: "Required task verified", remaining: [],
                  knowledge: ["complete", "recovered"].includes(mode)
                    ? { findings: [null, 42, "Current controlled observation"], handoff: { invalid: true } }
                    : { findings: [], handoff: "Current candidate verified" } } : undefined);
          if (request.agent === "pitako.worker") {
            const { intent, records } = readExecuteIntentContext(root, storage.get("pitako-execute"));
            const fallback = String(request.task).split("CHECKPOINT FALLBACK (same pending task, not a metadata repair):\n")[1];
            if (fallback) {
              const restore = JSON.parse(fallback.split("\n")[0]!);
              const sources = Array.isArray(restore.checkpoint) ? restore.checkpoint :
                resolveIntentSelection(records, restore.checkpoint, intent);
              for (const source of sources) expect(records.some(row => row.kind === "intent" &&
                JSON.stringify(row.body) === JSON.stringify(source))).toBe(true);
              restoreCheckpoint(sources, restore.authority);
            }
            captureCheckpoint(intent, ["owned"]);
          }
          if (request.agent === "pitako.worker" && ["complete", "recovered"].includes(mode)) {
            const value = response.structuredOutput;
            // Malformed advisory knowledge never invalidates an otherwise complete result.
            const schema = request.outputSchema as TSchema;
            expect(validateToolArguments({ name: "worker_result", description: "Result", parameters: schema },
              { type: "toolCall", id: "worker", name: "worker_result", arguments: value })).toEqual(value);
            if (mode === "recovered" && key.endsWith(".a1")) delete (response as { structuredOutput?: unknown }).structuredOutput;
          }
          if (mode === "unresolved-plan") {
            if (key.endsWith(".director")) delete (response as { structuredOutput?: unknown }).structuredOutput;
          }
          if (request.agent === "pitako.execution-director" && mode !== "unresolved-plan") {
            const plan = response.structuredOutput;
            const schema = request.outputSchema as TSchema;
            expect((schema as any).properties).not.toHaveProperty("association");
            const tool = { name: "selection", description: "Backlog selection", parameters: schema };
            const validate = (value: any) => validateToolArguments(tool, { type: "toolCall", id: "plan", name: tool.name, arguments: value });
            expect(validate(plan)).toEqual(plan);
            if (mode === "mismatched-association") plan.association = { missionPath: "/wrong" };
            if (mode === "rejected-plan") {
              if (Number(key.match(/\.l(\d+)\./)![1]) === 1) plan.select = "missing";
              else if (Number(key.match(/\.l(\d+)\./)![1]) === 2) {
                expect(request.task).toContain("VERIFIED RETAINED LOOP SUMMARIES");
                expect(request.task).toContain("Selected task must be pending");
              }
            }
          }
          if (request.agent === "pitako.worker" && mode === "stopped") Object.assign(response, { ok: false, stopped: true });
          children[key] = structuredClone(response);
          originals.push({ response, original: structuredClone(response) });
          if (request.agent === "pitako.worker" && mode === "permission") throw Error(permission);
          return response;
        },
        status: async ref => {
          if (mode === "unresolved-plan") return { ok: true, output: "", artifactPaths: [] };
          const original = children[ref] ?? Object.values(children).find(child => child.runId === ref);
          if (!original) throw Error("No exact producer " + ref);
          return structuredClone(original);
        },
        host: async key => {
          inspections.push(key);
          const response = { key, kind: "command" as const, state: "passed" as const, ok: true, exitCode: 0,
            stdout: JSON.stringify({ version: 1, binding: spec.binding, checkout, admission: { maxCycles: 3 } }),
            stderr: "", outputPath: `/native/${key}.log`, durationMs: 0 };
          hosts[key] = structuredClone(response);
          return hostFailure(key, response);
        },
      });
      workflowSettlements.push(expectedRun.then(() => {}, () => {}));
      const expected = await expectedRun;
      const recoveredHost = mode === "host-opening-timeout";
      expect(expected.value).toMatchObject({ status: ["complete", "recovered", "rejected-plan", "mismatched-association"].includes(mode) || recoveredHost ? "complete" : mode === "stopped" || mode.endsWith("-stop") ? "cancelled" : "blocked",
        ...hostTarget && !recoveredHost ? { status: "blocked" } : {},
        loopsConsumed: recoveredHost ? 2 : hostTarget && hostTarget !== "inspect-loop-1" ? 0 : ["complete", "recovered", "mismatched-association"].includes(mode) || analysisTarget ? 2 : mode === "rejected-plan" ? 3 : 1 });
      if (mode === "decision-overflow") {
        expect((expected.value as any).reason).toContain("human to consolidate");
        expect(calls).toEqual(["invoke-human-1.l1.advance"]);
      }
      if (ambiguousHost) {
        expect((expected.value as any).reason).toContain("ambiguous");
        expect((expected.value as any).action.actor).toBe("native run operator");
        expect((expected.value as any).action.started).toBe(false);
      } else if (recoveredHost) {
        expect(inspections).toEqual(["inspect-initial", "inspect-initial.r1"]);
        expect(storage.get("pitako-execute").hostHalt).toBeNull();
      }
      if (hostTarget && !recoveredHost) {
        expect(hostSaves).toBe(0);
        expect([...storage.keys()]).toEqual([]);
        expect(calls).toEqual([]);
        expect(inspections).toEqual([hostTarget]);
        expect((expected.value as any).reason).toContain(hostFailure(hostTarget, hosts[hostTarget]).error);
      }
      if (mode === "unresolved-plan") {
        expect(expected.value).toMatchObject({ reason: expect.stringContaining("Expansion needed: read access"),
          action: { actor: "evidence owner", started: false } });
        expect(storage.get("pitako-execute")).toMatchObject({ action: { role: "execution-inspector",
          key: inspectorTarget, runId: children[inspectorTarget!].runId }, halt: { stage: "recovery" } });
        expect(calls.filter(key => !key.includes(".requests-") && !key.endsWith(".advance"))).toEqual(["invoke-human-1.l1.director", inspectorTarget!]);
      }
      if (mode === "recovered") {
        expect(readBacklog(root, "assignment").backlog!.tasks.find(task => task.id === "final")!.status).toBe("done");
        expect(calls).toContain("invoke-human-1.l1.t1.a2.gate");
        expect(calls.filter(key => /\.t1\.a\d+$/.test(key))).toHaveLength(2);
        expect(calls.filter(key => key.includes(".recover"))).toHaveLength(0);
      }
      for (const { response, original } of originals) expect(response).toEqual(original);
      const retainedTarget = inspectorTarget ?? (thrownAnalysis ? null : analysisTarget);
      const continuation = retainedTarget ? executionResource().resolve(args) : null;
      const retainedAdmission = continuation && execFileSync("sh",
        ["-c", continuation.hostCommands.find(grant => grant.key === "inspect-initial")!.command],
        { cwd: root, encoding: "utf8" });
      if (retainedAdmission) expect(Buffer.byteLength(retainedAdmission)).toBeLessThanOrEqual(4096);
      const replayHarness = `async input => {
        const { runWorkflowScript } = await import(input.workflowModule);
            const storage = new Map(), calls = [], inspections = [];
            let replay = false;
            const statuses = [];
            const options = {
              script: input.script,
              state: { get: async key => structuredClone(storage.get(key)),
                set: async (key, value) => {
                  if (input.mode.endsWith("persistence-failure") && value.hostHalt) throw Error("Controlled essential persistence failure");
                  storage.set(key, structuredClone(value));
                  require("node:fs").writeFileSync(input.statePath, JSON.stringify(Object.fromEntries(storage)));
                } },
              launch: async (key, request) => {
                calls.push(key);
                if (request.agent === "pitako.request-observer") return (${childResponse.toString()})(key, request, input.metadata, input.checkout);
                if (!replay && key === input.analysisTarget && input.mode.includes("-thrown-")) throw Error(input.permission);
                if (!input.children[key]) throw Error("Unexpected child " + key);
                if (input.mode === "permission" && input.children[key].agent === "pitako.worker") throw Error(input.permission);
                // A replacement is prepared to succeed. Replay must not call it.
                if (replay) return { ...structuredClone(input.children[key]), ok: true, stopped: false, error: undefined };
                return structuredClone(input.children[key]);
              },
              status: async ref => {
                statuses.push(ref);
              if (input.mode === "unresolved-plan" && !replay) return { ok: true, output: "", artifactPaths: [] };
              if (input.retainedTarget || ref.includes("director")) {
                  const result = Object.values(input.children).find(child => child.runId === ref || child.key === ref);
                  if (!result) throw Error("Missing exact producer " + ref);
                  return structuredClone(result);
                }
              throw Error("Unexpected recovery");
              },
              host: async key => {
                inspections.push(key);
                if (!input.hosts[key]) throw Error("Unexpected host " + key);
                if (key === input.hostTarget) return input.hostFailure;
                if (replay && key === "inspect-initial" && input.retainedAdmission)
                  return { ...input.hosts[key], stdout: input.retainedAdmission };
                return structuredClone(input.hosts[key]);
              },
            };
            const observed = await runWorkflowScript(options);
            const before = calls.length;
            let repeated;
            const beforeStatus = statuses.length;
            if (input.analysisTarget || input.retainedTarget || input.hostTarget && !input.mode.endsWith("timeout")) {
              replay = true;
              const hostCount = inspections.length;
              repeated = await runWorkflowScript({ ...options, script: input.continuation ?? options.script });
              if (calls.length !== before) throw Error("Analysis was blindly redispatched");
              if (input.hostTarget && (inspections.length !== hostCount + 1 || storage.size !== 0))
                throw Error("A pre-COMMIT host failure must be reobserved without saving a cursor");
            }
            return { value: observed.value, repeated: repeated?.value, statuses: statuses.slice(beforeStatus), calls, inspections,
              retained: storage.get("pitako-execute")?.hostHalt };
      }`;
      await nodeReplay.nativeCheckpointCase({ sdk: false, root, missionPath, statePath, metadata, checkout,
        workflowModule: new URL("../node_modules/pi-subagents/src/workflows/scripted-workflow.js", import.meta.url).href,
        script: resolved.resource.script, children, hosts, mode, permission, analysisTarget, retainedTarget, retainedAdmission,
        continuation: continuation?.script,
        hostTarget, ambiguousHost, hostFailure: hostTarget ? hostFailure(hostTarget, hosts[hostTarget]) : null,
      }, replayHarness, ([exit, output, errors]) => {
        expect(errors).not.toContain("unawaited runs.run launch(es)");
        expect(exit, errors).toBe(0);
        const actual = JSON.parse(output);
        expect(actual.value).toMatchObject({ status: (expected.value as any).status, reason: (expected.value as any).reason,
          loopsConsumed: (expected.value as any).loopsConsumed });
        expect(actual.calls).toEqual(calls);
        if (hostTarget && !recoveredHost) {
          expect(actual.repeated).toMatchObject({ status: "blocked", loopsConsumed: 0,
            reason: (expected.value as any).reason });
          expect(actual.retained).toBeUndefined();
        }
        if (analysisTarget || inspectorTarget) {
          expect(actual.repeated).toMatchObject({ status: (expected.value as any).status,
            reason: (expected.value as any).reason, loopsConsumed: (expected.value as any).loopsConsumed });
          expect(actual.statuses).toEqual(retainedTarget ? [children[retainedTarget].runId] : []);
          expect(actual.inspections.filter((key: string) => key === "inspect-loop-1")).toHaveLength(0);
        } else if (hostTarget && !recoveredHost) {
          expect(actual.inspections).toEqual([hostTarget, hostTarget]);
        } else expect(actual.inspections).toEqual(inspections);
      });
    }));

  // The actual registered expansion and authorized Node admission run here;
  // model work and native child rejections remain controlled boundaries.
  test.each(["fresh", "reentry", "legacy", "interrupted-admission", "exhausted", "capacity", "stop", "permission", "active"])(
    "registered Node capacity closes host-free without an indexed grant: %s", async mode => {
      const root = repository(), nativeRoot = repository(), sessionId = randomUUID();
      const global = path.join(nativeRoot, "agent"), { missionPath, statePath } = missionFiles(nativeRoot);
      mkdirSync(global);
      const spec = assignmentSpec(root);
      const content = mode === "fresh" ? spec.content + '"'.repeat(MAX_SPEC_BYTES - Buffer.byteLength(spec.content)) : spec.content;
      writeFileSync(spec.source, content); writeFileSync(path.join(root, "owned"), "existing WIP");
      // Two close/repair pairs exhaust the short budget; fresh and reentry
      // use the same prefix and then reach a successful final close.
      const maxCycles = mode === "exhausted" ? 4 : 10;
      writeFileSync(path.join(global, "settings.json"), JSON.stringify({ pitako: { execute: { maxCycles } } }));
      const hooks = new Map<string, any>();
      planExecute({ on: (name: string, hook: any) => hooks.set(name, hook) } as unknown as ExtensionAPI);
      const ctx = { cwd: root, sessionManager: { getSessionId: () => sessionId } };
      const previous = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = global;
      try { hooks.get("session_start")({}, ctx); }
      finally { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; }
      disposers.push(() => hooks.get("session_shutdown")({}, ctx));
      const resolved = resolveWorkflowResource("pitako.execute", { root, id: "assignment", invocation: "human-1", missionId: "native.mission-1", missionPath }, sessionId);
      if (!resolved.ok) throw Error(resolved.error);
      const permit = consumeWorkflowResourcePermit(resolved.resource.permit, resolved.resource.script);
      if (typeof permit === "string") throw Error(permit);
      expect(permit.authority.host).toHaveLength(3);
      expect(permit.authority.host![0]!.key).toBe("inspect-initial");
      const metadata = { ...deterministicScripts, root, commonDir: spec.commonDir, requirementCount: 1,
        selected: { source: spec.source, digest: digest(content) } };
      const harness = async (input: any, runWorkflowScript: any, respond: any, io: any) => {
          const fs = io;
          const { readExecuteIntentContext } = await import(input.intentModule);
          const { readExecuteAdmission } = await import(new URL("./execute-progress.ts", input.intentModule).href);
          const { EXECUTE_STATE_VERSION } = await import(new URL("./execute-state.ts", input.intentModule).href);
          const storage=new Map<string, any>(),calls: string[]=[],hosts: string[]=[],originals=new Map<string, any>(),closings=new Map<number, any>();let checkout=input.checkout;
          const { PitakoStore } = await import(new URL("./pitako-store.ts", input.intentModule).href);
          const storeFile = new PitakoStore(input.root).file;
          let walReader: import("../extensions/board/sqlite.ts").SqlDatabase | undefined;
          if(input.mode==="legacy") storage.set("pitako-execute",{version:2,association:{...input.metadata,invocation:"human-1"},snapshot:{content:input.content},loops:[]});
          const options={script:input.script,state:{get:(key: string)=>structuredClone(storage.get(key)),set:(key: string,value: any)=>{storage.set(key,structuredClone(value));fs.writeFileSync(input.statePath,JSON.stringify(Object.fromEntries(storage)));}},
            status:async (key: string)=>originals.get(key),
            host:async(key: string,params: any)=>{
              if(key!==input.grant.key || params.command!==input.grant.command)throw Error("Unexpected host operation "+key);
              hosts.push(key);
              if(input.mode==="interrupted-admission")return {key,kind:"command",state:"failed",ok:false,exitCode:1,stdout:"",stderr:"Controlled admission read failed",durationMs:0};
              fs.writeFileSync(input.statePath,JSON.stringify(Object.fromEntries(storage)));
              let stdout;
              if(input.mode!=="fresh"){
                // Fresh covers CLI transport. Run the same granted inspection in the owned runtime.
                const argv = [...params.command.matchAll(/'((?:[^']|'\\'')*)'/g)].map(match => match[1].replaceAll("'\\''", "'"));
                if(argv.map(value => `'${value.replaceAll("'", "'\\''")}'`).join(" ") !== params.command)
                  throw Error("Unexpected inspection command: " + params.command);
                stdout = await (await import(input.inspector)).inspect(argv.slice(2));
              } else stdout=io.execFileSync("sh",["-c",params.command],{cwd:input.root,encoding:"utf8",stdio:["ignore","pipe","pipe"]});
              if(Buffer.byteLength(stdout)>4096)throw Error("Invalid admission envelope");
              const receipt=JSON.parse(stdout);if(receipt.checkout)checkout=receipt.checkout;
              return {key,kind:"command",state:"passed",ok:true,exitCode:0,stdout,stderr:"",durationMs:0,outputPath:input.missionPath+".admission.log"};
            },
            launch:async(key: string,request: any)=>{
              calls.push(key);const loop=Number(key.match(/\.l(\d+)\./)?.[1]??1);
              if(loop===7 && key.endsWith(".director")){
                if(input.mode==="capacity")throw Error("Active async run capacity exhausted: 4/4 used.");
                if(input.mode==="permission")throw Error("Blocked by pi-subagents permission rule: 'run' is denied.");
                if(input.mode==="stop")return {key,ok:false,stopped:true,output:"Stopped",artifactPaths:[]};
                if(input.mode==="active")return {key,ok:true,state:"running",output:"",artifactPaths:[]};
              }
              let result;
              if(request.agent==="pitako.worker")io.captureCheckpoint(readExecuteIntentContext(input.root, storage.get("pitako-execute")).intent, ["owned"]);
              const completeLoop = ["fresh", "reentry"].includes(input.mode) ? 5 : 11;
              result=await respond(key,request,input.metadata,checkout,completeLoop);
              // Avoid checkpointing the private WAL at every operation close.
              // Each operation still opens its own writer and commits independently.
              if (!walReader && fs.existsSync(storeFile)) {
                const { openSqliteSync } = await import(new URL("./board/sqlite.ts", input.intentModule).href);
                walReader = openSqliteSync(storeFile, { readOnly: true });
              }
              if(request.agent==="pitako.checkout-observer") {
                const observed=JSON.parse(result.output);
                closings.set(loop,{number:loop,closing:{candidate:observed.checkout,ref:result}});
              }
              originals.set(key,result);originals.set(result.runId,result);return result;
            }};
          try {
            const first=await runWorkflowScript(options);let second;
            if(input.mode==="reentry"){
              fs.writeFileSync(input.global+"/settings.json",'{"pitako":{"execute":{"maxCycles":false}}}');
              second=await runWorkflowScript(options);
            }
            const cursor=storage.get("pitako-execute");
            const saved=cursor?.version===EXECUTE_STATE_VERSION ? readExecuteAdmission(input.root,cursor).admission : null;
            return {first:first.value,second:second?.value,calls,hosts,closings:[...closings.values()],saved};
          } finally {
            walReader?.close();
          }
      };
      const identity = checkoutEvidence(root);
      await nativeCheckpointCase({ root, global, missionPath, statePath, content, mode,
        metadata: { ...metadata, inlineLoopIO: true, inlineSealer: true }, script: resolved.resource.script,
        inspector: new URL("../skills/execute/inspect.ts", import.meta.url).href,
        intentModule: new URL("../extensions/execute-intent.ts", import.meta.url).href,
        grant: permit.authority.host![0], checkout: { head: identity.head, fingerprint: identity.fingerprint },
        module: new URL("../extensions/execute-checkpoint.ts", import.meta.url).href,
        evidence: new URL("../extensions/spec-plans.ts", import.meta.url).href }, harness.toString(), ([exit, output, errors]) => {
        expect(exit, errors).toBe(0);
        const observed = JSON.parse(output), saved = observed.saved;
        // Final gaps alternate with repair tasks; the final candidate after two pairs is loop 5.
        const success = ["fresh", "reentry"].includes(mode), early = ["legacy", "interrupted-admission"].includes(mode);
        expect(observed.first).toMatchObject({ status: success ? "complete" : mode === "stop" ? "cancelled" : ["exhausted", "capacity"].includes(mode) ? "partial" : "blocked",
          loopsConsumed: early ? 0 : success ? 5 : mode === "exhausted" ? maxCycles : 7 });
        expect(observed.hosts).toEqual(mode === "legacy" ? [] : mode === "reentry"
          ? ["inspect-initial", "inspect-initial"] : ["inspect-initial"]);
        const closing = observed.closings;
        // Only final loops dispatch a closing observer; repair loops seal their task instead.
        expect(closing.map((loop: any) => loop.number)).toEqual(early ? [] : mode === "exhausted" ? [1, 3] : [1, 3, 5]);
        if (!early) {
          expect(saved.association.maxCycles).toBe(maxCycles); expect(saved.association.digest).toBe(digest(content));
          expect(new Set(closing.map((loop: any) => loop.closing.ref.asyncDir)).size).toBe(closing.length);
          for (const loop of closing) {
            expect(loop.closing.ref.key).toBe(`invoke-human-1.l${loop.number}.checkout`);
            expect(loop.closing.ref.externalAdapter.outputArtifacts.stdoutPath).toBe(`/native/async/invoke-human-1.l${loop.number}.checkout/stdout.log`);
            expect(loop.closing.candidate).toEqual({ head: identity.head, fingerprint: identity.fingerprint });
          }
        }
        if (mode === "reentry") {
          expect(observed.second.status).toBe("complete");
          expect(observed.calls.filter((key: string) => key.endsWith(".checkout"))).toHaveLength(3);
        }
        if (mode === "capacity") expect(observed.first.reason).toContain("capacity exhausted");
        if (mode === "legacy") expect(observed.calls).toEqual([]);
        expect(readFileSync(path.join(root, "owned"), "utf8")).toBe("existing WIP");
      });

    });

  test.each(["partial-association", "foreign", "partial-without-association", "v4"])(
    "conditional initial admission never replaces incompatible retained state: %s", async mode => {
      const root = repository(), nativeRoot = repository();
    assignmentSpec(root);
      const { missionPath, statePath } = missionFiles(nativeRoot);
      const global = path.join(nativeRoot, "agent"); mkdirSync(global);
      writeFileSync(path.join(global, "settings.json"), '{"pitako":{"execute":{"maxCycles":false}}}');
      const resource = resourceWithAgentDir(global).resolve({ root, id: "assignment", invocation: "human-1",
        missionId: "native.mission-1", missionPath });
      const association = { root, missionId: "native.mission-1", missionPath, invocation: "human-1", maxCycles: 5, sourceRefs: [] };
      const retained = { version: mode === "v4" ? 4 : EXECUTE_STATE_VERSION, ...(mode === "partial-without-association" ? { snapshot: { content: "partial" } } :
        { association: mode === "partial-association" ? {} : { ...association, ...(mode === "foreign" ? { missionId: "other" } : {}) } }) };
      const state: Record<string, any> = { "pitako-execute": retained };
      const original = JSON.stringify(state); writeFileSync(statePath, original);
      const command = resource.hostCommands.find(grant => grant.key === "inspect-initial")!.command;
      // The inspector itself must not hide the conflict behind invalid settings.
      let failure = "";
      try { failure = execFileSync("sh", ["-c", command], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); }
      catch (error) { failure = String((error as { stderr: unknown }).stderr); }
      expect(failure).toMatch(/Invalid execute cursor schema/);
      expect(failure).not.toContain("pitako.execute.maxCycles");
      const calls: string[] = [];
      const result = await runWorkflowScript({ script: resource.script,
        state: { get: key => structuredClone(state[key]), set: () => { throw Error("No association replacement permitted"); } },
        launch: async key => { calls.push(key); throw Error("No dispatch permitted"); },
        status: async () => { throw Error("No producer to reconcile"); },
        host: async key => {
          throw Error(`Conflicting request must not read settings: ${key}`);
        } });
      expect(result.value).toMatchObject({ status: "blocked", loopsConsumed: 0 });
      expect(calls).toEqual([]);
      expect(readFileSync(statePath, "utf8")).toBe(original);
    });
});

// A v6 read-only task still owns a captured checkpoint. Interrupted work uses
// checkpoint-first fallback, never a verification-kind legacy native resume.
test.each(["complete", "receipt-save-cut", "result-save-cut", "seal-save-cut", "cursor-save-cut", "pending", "pending-settled"])(
  "registered Node interrupted check continuation retains task ownership: %s", async mode => {
    const root = repository(), nativeRoot = repository(), spec = assignmentSpec(root);
    writeFileSync(path.join(root, "owned"), "Existing interrupted-unit WIP");
    const { missionPath, statePath } = missionFiles(nativeRoot);
    const { head, fingerprint } = checkoutEvidence(root), checkout = { head, fingerprint };
    const agentDir = path.join(nativeRoot, "agent");
    const args = { root, id: "assignment", invocation: "human-1", missionId: "native.mission-1", missionPath };
    const resource = resourceWithAgentDir(agentDir).resolve(args);
    const metadata = { ...deterministicScripts, root, commonDir: path.join(root, ".git"), candidates: [],
      selected: { source: path.join(root, ".pitako/plans/assignment.md"), digest: digest(spec.content), chunks: 1 } };
    // Reuse the file-owned Node/SDK runtime rather than cold-loading it for each cut.
    const harness = `async input => {
      const fs = require("node:fs"), path = require("node:path"), {pathToFileURL} = require("node:url");
        await import(pathToFileURL(input.packageRoot + "/skills/execute/loader.mjs"));
        const {runWorkflowScript} = await import(pathToFileURL(input.packageRoot + "/node_modules/pi-subagents/src/workflows/scripted-workflow.js"));
        const {captureCheckpoint,restoreCheckpoint,sealCheckpointRequest} = await import(pathToFileURL(input.packageRoot + "/extensions/execute-checkpoint.ts"));
        const {readExecuteIntentContext} = await import(pathToFileURL(input.packageRoot + "/extensions/execute-intent.ts"));
        const {executeProjection,resolveSealerIntents} = await import(pathToFileURL(input.packageRoot + "/skills/execute/ledger.mjs"));
        const {executionResource} = await import(pathToFileURL(input.packageRoot + "/extensions/plan-execute.ts"));
        const {pitakoAgentFamily} = await import(pathToFileURL(input.packageRoot + "/skills/agent-names.mjs"));
        const response = eval('(' + input.response + ')');
        // Run the actual sealer in this case's registered Node cwd; the CLI
        // transport is exercised separately, not once for every save cut.
        input.metadata.sealCheckpointRequest = request => sealCheckpointRequest(resolveSealerIntents(request));
        const storage = new Map(), calls = [], statuses = [], originals = new Map();
        let cut = input.mode.includes("cut"), pendingResult;
        const options = { script: input.script,
          state: { get: key => structuredClone(storage.get(key)), set: (key, value) => {
            storage.set(key, structuredClone(value));
            fs.writeFileSync(input.statePath, JSON.stringify(Object.fromEntries(storage)));
            const attempt = value.loop?.attempt;
            if (cut && ((attempt?.number === 2 && (
                input.mode === "receipt-save-cut" && attempt.gate?.stage === "receipt" ||
                input.mode === "result-save-cut" && attempt.stage === "result" ||
                input.mode === "seal-save-cut" && attempt.seal)) ||
                input.mode === "cursor-save-cut" && value.loop?.cursor === 1)) {
              cut = false; throw Error("Controlled continuation save cut");
            }
          } },
          launch: async (key, request) => {
            calls.push({key, resume:request.resume, agent:request.agent});
            if (request.resume) throw Error("v6 backlog task must use checkpoint-first continuation");
            let result;
            if (pitakoAgentFamily(request.agent) === "loop-io") {
              result = await response(key, request, input.metadata, input.checkout);
            } else {
              result = await response(key, request, input.metadata, input.checkout, 1,
                request.agent === "pitako.worker"
                  ? {work:"Verified authorized behavior",status:"complete",remaining:[],knowledge:{findings:[],handoff:""}}
                  : undefined);
              if (request.agent === "pitako.execution-director") {
                const task = {id:"repair",title:"repair",goal:"Verify authorized behavior without writes",expectedResult:"Focused verification passes",
                  status:"pending",origin:{kind:"spec",ref:input.metadata.selected.source},specRefs:[input.metadata.selected.source],
                  dependsOn:[],gates:[{id:"repair-check",command:"true",cwd:input.root,timeoutMs:30000}],metric:null,
                  parent:null,remaining:"",progress:{nonImproving:0,last5:[]},history:[]};
                result.structuredOutput = {select:"repair",changes:[{kind:"add",task,reason:"Spec requires verification"}],
                  reason:"Select remaining work",acceptance:[{id:"full",command:"true",cwd:input.root}]};
              }
              if (request.agent === "pitako.worker") {
                const task = JSON.parse(request.task.split("COMPLETE SELECTED TASK:\\n")[1].split("\\n")[0]);
                const { intent, attempt, records } = readExecuteIntentContext(input.root, storage.get("pitako-execute"));
                if (task.id !== "repair" || intent.taskId !== "repair") throw Error("Task ownership changed");
                const projection = executeProjection(records);
                const continuation = projection.prompt.execution?.continuation ?? projection.prompt.execution?.foldedContinuation;
                const restore = continuation?.attempt?.restore;
                if (restore) {
                  const sources = restore.sourceKeys.map(key => records.find(row => row.kind === "intent" && row.body.key === key)?.body);
                  restoreCheckpoint(sources, restore.authority);
                }
                captureCheckpoint(intent,["owned"]);
                if (attempt.number === 1) result = {...result,ok:false,interrupted:true,structuredOutput:undefined,results:[]};
                else if (input.mode.startsWith("pending")) {
                  pendingResult = structuredClone(result);
                  result = {...result,ok:true,state:"running",structuredOutput:undefined,results:[]};
                  originals.set(key,result); originals.set(result.runId,result);
                  throw Error("Controlled post-launch transport loss");
                }
              }
            }
            originals.set(key,result); originals.set(result.runId,result);
            return result;
          },
          status: async ref => { statuses.push(ref); const found = originals.get(ref); if (!found) throw Error("Unknown exact native reference " + ref); return structuredClone(found); },
          host: async (key,request) => {
            // Identical inspector and approved command in this registered
            // Node runtime; shell transport is covered by the admission cases.
            const argv = [...request.command.matchAll(/'([^']*)'/g)].map(match=>match[1]);
            if (![process.execPath, input.foregroundExecutable].includes(argv[0]) ||
                argv[1] !== input.packageRoot + "/skills/execute/inspect.mjs" ||
                argv.map(value=>"'"+value+"'").join(" ") !== request.command) throw Error("Unexpected inspection command");
            const {inspect} = await import(pathToFileURL(input.packageRoot + "/skills/execute/inspect.ts"));
            const stdout = await inspect(argv.slice(2));
            const value = JSON.parse(stdout); if (value.admission) value.admission.maxCycles = 1;
            return {key,kind:"command",ok:true,state:"passed",exitCode:0,stderr:"",durationMs:0,outputPath:"/native/"+key+".log",stdout:JSON.stringify(value)};
          },
        };
        const first = await runWorkflowScript(options);
        cut = false;
        if (input.mode === "pending-settled" && pendingResult) {
          originals.set(pendingResult.key,pendingResult); originals.set(pendingResult.runId,pendingResult);
        }
        const reenter = () => {
          const prior = process.env.PI_CODING_AGENT_DIR;
          process.env.PI_CODING_AGENT_DIR = input.agentDir;
          try {
            return runWorkflowScript({...options,script:executionResource().resolve(input.args).script});
          } finally {
            if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
            else process.env.PI_CODING_AGENT_DIR = prior;
          }
        };
        const second = await reenter();
        // The cursor-save cut resumes with a terminal outcome; check one more
        // relaunch there rather than repeat terminal replay for every cut.
        const third = input.mode === "cursor-save-cut" ? await reenter() : null;
        const invocation = storage.get("pitako-execute");
        const {readExecuteAdmission} = await import(pathToFileURL(input.packageRoot + "/extensions/execute-progress.ts"));
        const records = invocation ? readExecuteAdmission(input.root, invocation).records : [];
        const units = records.filter(row => row.kind === "ledger").flatMap(row => row.body.entries)
          .filter(entry => entry.kind === "unit");
        return {third:third?.value,first:first.value,second:second?.value,calls,statuses,invocation,units,
          secondWorkerRunId: originals.get("invoke-human-1.l1.t1.a2")?.runId,
          backlog:fs.existsSync(input.root+"/.pitako/backlog/assignment.json") ? JSON.parse(fs.readFileSync(input.root+"/.pitako/backlog/assignment.json","utf8")) : null};
    }`;
    await nodeReplay.nativeCheckpointCase({ sdk: false, missionPath, script: resource.script, metadata,
      checkout, mode, root, statePath, args, agentDir, packageRoot: path.resolve("."),
      foregroundExecutable: process.execPath, response: childResponse.toString() },
    harness, ([exit, output, errors]) => {
      expect(exit, errors).toBe(0);
      expect(errors).not.toContain("unawaited runs.run launch(es)");
      const observed = JSON.parse(output);
      const workers = observed.calls.filter((call: any) => call.agent === "pitako.worker");
      expect(workers.map((call: any) => call.key), JSON.stringify(observed)).toEqual(["invoke-human-1.l1.t1.a1", "invoke-human-1.l1.t1.a2"]);
      expect(observed.calls.some((call: any) => call.resume)).toBe(false);
      expect(observed.invocation.budget.consumedLoops).toBe(1);
      expect(readFileSync(path.join(root, "owned"), "utf8")).toBe("Existing interrupted-unit WIP");
      const gates = observed.calls.filter((call: any) => call.key === "invoke-human-1.l1.t1.a2.gate");
      if (mode === "pending") {
        expect(observed.second.status).not.toBe("complete");
        expect(observed.backlog.tasks[0].status).toBe("pending");
        expect(gates).toHaveLength(0);
      } else {
        if (mode === "complete") expect(observed.first.status).toBe("partial");
        expect(observed.second.status, JSON.stringify(observed)).toBe("partial");
        expect(gates).toHaveLength(1);
        expect(observed.invocation.loop.cursor).toBe(1);
        expect(observed.backlog.tasks[0]).toMatchObject({id:"repair",status:"done"});
        const completed = observed.units.filter((entry: any) => entry.body.result.status === "complete");
        expect(completed).toHaveLength(1);
        expect(observed.secondWorkerRunId).toBeString();
        expect(completed[0].body.result).toMatchObject({ taskId: "repair", status: "complete", attempt: 2,
          ref: { runId: observed.secondWorkerRunId, key: "invoke-human-1.l1.t1.a2" } });
        if (mode === "cursor-save-cut") expect(observed.third.status).toBe("partial");
      }
      expect(observed.calls.filter((call: any) => call.key.endsWith(".director"))).toHaveLength(1);
      expect(observed.calls.some((call: any) => call.key.endsWith("director-synthesis") || call.key.endsWith(".compliance"))).toBe(false);
    });
  });

const publicRootRuntime = nativeCheckpointFixture(composition);
const publicRootHarness = `async (input, _run, response) => {
      const fs = require("node:fs"), path = require("node:path"), {pathToFileURL} = require("node:url");
      const base = input.packageRoot + "/node_modules/pi-subagents/src/";
      const workflowURL = pathToFileURL(fs.realpathSync(base + "workflows/scripted-workflow.js")).href;
      if (!globalThis.publicRootLoader) {
        process.env.PI_SUBAGENTS_TEMP_ROOT = input.nativeRoot;
        const {registerHooks, stripTypeScriptTypes} = require("node:module");
        const sdkURL = pathToFileURL(fs.realpathSync(input.packageRoot + "/node_modules/@earendil-works/pi-coding-agent/dist/index.js")).href;
        const extensionsURL = pathToFileURL(input.packageRoot + "/extensions/").href;
        globalThis.publicRootLoader = registerHooks({load(url, context, next) {
          // Keep the real host exports without loading the unrelated Pi UI and CLI.
          if (url === sdkURL) return {format:"module", shortCircuit:true, source:
            'export {getAgentDir} from ' + JSON.stringify(new URL("./config.js",sdkURL).href) +
            '; export {SessionManager} from ' + JSON.stringify(new URL("./core/session-manager.js",sdkURL).href) +
            '; export {convertToLlm} from ' + JSON.stringify(new URL("./core/messages.js",sdkURL).href) +
            '; export {createReadOnlyTools} from ' + JSON.stringify(new URL("./core/tools/index.js",sdkURL).href) + ';'};
          if (url === workflowURL) return {format:"module", shortCircuit:true, source:
            'export * from ' + JSON.stringify(url + '?original') + '; import {runWorkflowScript as run} from ' + JSON.stringify(url + '?original') +
            '; export function runWorkflowScript(options) { return run({...options, ...globalThis.controlledBoundary(options)}); }'};
          if (url.startsWith(extensionsURL) && url.endsWith(".ts"))
            return {format:"module", shortCircuit:true, source:stripTypeScriptTypes(fs.readFileSync(new URL(url), "utf8"), {sourceUrl:url})};
          return next(url, context);
        }});
      }
      const {createSubagentExecutor} = await import(pathToFileURL(base + "runs/foreground/subagent-executor.js"));
      const {runWorkflowScript} = await import(workflowURL + '?original');
      const {prepareMissionLaunch} = await import(pathToFileURL(base + "missions/lifecycle.js"));
      const {createMissionWorkflowState, missionStatePath} = await import(pathToFileURL(base + "missions/workflow-state.js"));
      const {missionRecordPath, updateMission} = await import(pathToFileURL(base + "missions/store.js"));
      const {writeWorkflowLaunchRecord} = await import(pathToFileURL(base + "workflows/workflow-launch-record.js"));
      const {appendWorkflowChildJournal, workflowChildFingerprint, workflowScriptDigest} = await import(pathToFileURL(base + "workflows/workflow-reuse.js"));
      const {readWorkflowResumeClaim} = await import(pathToFileURL(base + "workflows/workflow-resume-claim.js"));
      const {DIRS} = await import(pathToFileURL(base + "shared/types.js"));
      const {resolveWorkflowResource} = await import(pathToFileURL(base + "workflows/workflow-resources.js"));
      await import(pathToFileURL(input.packageRoot + "/skills/execute/loader.mjs"));
      const {default: planExecute} = await import(pathToFileURL(input.packageRoot + "/extensions/plan-execute.ts"));
      const {readExecuteAdmission} = await import(pathToFileURL(input.packageRoot + "/extensions/execute-progress.ts"));
      const {baselineHistory, executeStore, resolveRestoreIntents, resolveSealerIntents} = await import(pathToFileURL(input.packageRoot + "/skills/execute/ledger.mjs"));
      const {readRequestPage} = await import(pathToFileURL(input.packageRoot + "/skills/execute/observe.mjs"));
      const {canonicalDigest} = await import(pathToFileURL(input.packageRoot + "/extensions/canonical.mjs"));
      const {applyCheckpoint, captureCheckpoint, restoreCheckpoint, sealCheckpointRequest} = await import(pathToFileURL(input.packageRoot + "/extensions/execute-checkpoint.ts"));
      const {checkoutEvidence} = await import(pathToFileURL(input.packageRoot + "/extensions/spec-plans.ts"));
      const {readExecuteIntentContext} = await import(pathToFileURL(input.packageRoot + "/extensions/execute-intent.ts"));
      const {openSqliteSync} = await import(pathToFileURL(input.packageRoot + "/extensions/board/sqlite.ts"));
      const {equal,deepEqual,ok} = require("node:assert/strict");
      if (!input.seam) return true;
      // Native paths are fixed on import; use the runtime's private root only
      // after the preceding case has settled and cleared it.
      const pendingGate = input.seam === "pending gate", repair = input.seam === "repair baseline";
      const successor = input.seam === "standalone successor baseline", restoration = !pendingGate && !repair && !successor;
      const a1 = "invoke-human-1.l1.t1.a1";
      const nextWorker = successor ? "invoke-human-1.l2.t1.a1" : "invoke-human-1.l1.t1.a2";
      const sessionId = require("node:crypto").randomUUID(), sourceId = require("node:crypto").randomUUID();
      const nativeState = {asyncJobs:new Map(),foregroundRuns:new Map(),foregroundControls:new Map(),currentSessionId:sessionId};
      let settle, walReader;
      const settled = new Promise(resolve=>settle=resolve);
      const hooks = new Map(), ctx = {cwd:input.root, sessionManager:{getSessionId:()=>sessionId, getSessionFile:()=>null}, hasUI:false};
      fs.mkdirSync(input.nativeRoot);
      try {
      const mission = prepareMissionLaunch({params:{mission:{title:"Controlled root resume"}}, projectRoot:input.root, ownerSessionId:sessionId});
      const missionPath = missionRecordPath(mission.location, mission.missionId);
      const statePath = missionStatePath(mission.location, mission.missionId);
      const saved = () => JSON.parse(fs.readFileSync(statePath,"utf8"))["pitako-execute"];
      const args = {root:input.root, id:"assignment", invocation:"human-1", missionId:mission.missionId, missionPath};
      const storeFile = executeStore(input.root,args.invocation).store.file;
      planExecute({on:(name, hook)=>hooks.set(name, hook), events:{emit:(_name, request)=>{request.result={ok:true,registration:{dispose(){}}};}}});
      hooks.get("session_start")({},ctx);
      const resolved = resolveWorkflowResource("pitako.execute", args, sessionId);
      if (!resolved.ok) throw Error(resolved.error);
      const script = resolved.resource.script, calls = [];
      const metadata = {root:input.root, commonDir:path.join(input.root,".git"), candidates:[],
        verifier:input.packageRoot + "/extensions/access-receipts.mjs", sealer:input.packageRoot + "/skills/execute/checkpoint.mjs",
        workflowRunId:sourceId,
        recordWorkflowChild:producer=>updateMission(mission.location,mission.missionId,{upsertWorkflowChildren:[{
          ...producer,status:"complete",completedAt:new Date().toISOString()}]}),
        selected:{source:path.join(input.root,".pitako/plans/assignment.md"), digest:input.digest, chunks:1}};
      Object.assign(metadata, { loopIO: input.packageRoot + "/skills/execute/loop-io.mjs" });
      const checkout = () => {
        // Only controlled responses that report checkout evidence need a real Git scan.
        let evidence;
        const read = () => evidence ??= checkoutEvidence(input.root);
        return {get head(){return read().head;}, get fingerprint(){return read().fingerprint;}};
      };
      const originals = new Map(), deltaKey = "invoke-human-1.l1.t1.a1.delta";
      const gates = [], workers = [];
      metadata.gateReceipt = (request, receipt) => { gates.push(request.key); return receipt; };
      // This seam owns public root resume; the sealer CLI has separate coverage.
      metadata.sealCheckpointRequest = request => sealCheckpointRequest(resolveSealerIntents(request));
      if (restoration) metadata.nativeOutcome = key => key === a1 ? {interrupted:true} : undefined;
      if (successor) metadata.readRequestPage = readRequestPage;
      let restoreReceipt, reviewOriginal, baselineCommitted = false;
      let deltaFingerprint;
      const boundary = {
        resolveResume:async ref=>{if (!originals.has(ref)) throw Error("Unknown controlled child " + ref); return ref;},
        launch:async (key, request)=>{
          calls.push(key);
          if (key === deltaKey) deltaFingerprint = workflowChildFingerprint(request);
          let result;
          if (successor && key === "invoke-human-1.l2.selectionIO") {
            const {store} = executeStore(input.root,args.invocation);
            // A paginated foreground request stream defers capture, but none of the requests targets the task.
            // Keep each committed request; reuse the connection for fixture setup.
            await store.withSession(() => {
              for (let i = 0; i < 160; i++) {
                const requestId = i + "-" + "x".repeat(240);
                const body = {v:1,invocation:args.invocation,kind:"cancel",origin:"main",requestId,taskId:"unselected",at:1};
                store.commit("todo:" + args.invocation,undefined,requestId,canonicalDigest(body),()=>({kind:"request",body}));
              }
            });
          }
          if (request.agent === "pitako.worker") {
            workers.push({key, task:request.task});
            const {intent,records} = readExecuteIntentContext(input.root, saved());
            if (restoration && key === nextWorker) {
              const heading = "CHECKPOINT FALLBACK (same pending task, not a metadata repair):";
              const restore = JSON.parse(request.task.split(heading + "\\n")[1].split("\\n")[0]);
              const sources = Array.isArray(restore.checkpoint) ? restore.checkpoint :
                resolveRestoreIntents(restore.checkpoint, records, intent);
              restoreReceipt = restoreCheckpoint(sources, restore.authority);
              equal(fs.readFileSync(path.join(input.root,"owned"),"utf8"), "pre-existing WIP");
            }
            captureCheckpoint(intent, ["owned"]);
            const work = restoration && key === a1 ? "partial interrupted work" : "Verified authorized behavior";
            applyCheckpoint(intent, [{path:"owned",image:{bytes:Buffer.from(work).toString("base64"),mode:420}}]);
            result = await response(key, request, metadata, checkout(), 1,
              {work:"Verified authorized behavior",status:"complete",remaining:[],knowledge:{findings:[],handoff:""}});
            if (restoration && key === a1)
              result = {...result,ok:false,state:"interrupted",structuredOutput:undefined,results:[]};
          } else if (repair && key === a1 + ".task-synthesis") {
            const finding = {summary:"Required error path remains broken",evidence:"owned:1",introducedByDelta:true,affectsTask:true};
            result = await response(key, request, metadata, checkout(), 1, {
              completeness:{verdict:"Repair required",score:8,findings:[finding]},
              correctness:{verdict:"Correct otherwise",score:10,findings:[]},
              scope:{verdict:"In scope",score:10,findings:[]}, conflict:false,
              remaining:["Repair the source-evidenced error path"],diagnosis:"Preserve synthesis diagnosis"
            });
            reviewOriginal = result.results[0].savedOutputPath;
          } else {
            result = await response(key, request, metadata, checkout());
            if (request.agent === "pitako.execution-director") {
              const exists = fs.existsSync(path.join(input.root,".pitako/backlog/assignment.json"));
              const id = exists ? "successor" : "unit";
              const task = {id,title:id,goal:"Verify authorized behavior",expectedResult:"Focused verification passes",
                status:"pending",origin:{kind:"spec",ref:metadata.selected.source},specRefs:[metadata.selected.source],
                dependsOn:[],gates:[{id:"unit-check",command:"true",cwd:input.root,timeoutMs:30000}],metric:null,
                parent:null,remaining:"",progress:{nonImproving:0,last5:[]},history:[]};
              const select = !exists || successor;
              result.structuredOutput = {select:select?id:null,changes:select?[{kind:"add",task,reason:"Spec requires verification"}]:[],
                reason:"Select remaining work",...(!exists?{acceptance:[{id:"full",command:"true",cwd:input.root}]}:{})};
            }
          }
          // Keep the private WAL open; writers still commit independently.
          if (!walReader && fs.existsSync(storeFile)) walReader = openSqliteSync(storeFile, {readOnly:true});
          if (key === nextWorker + ".baseline" && result.ok) baselineCommitted = true;
          for (const entry of result.results ?? []) entry.usage ??= {input:0,output:0,cacheRead:0,cacheWrite:0,cost:0,turns:0};
          originals.set(key,result); originals.set(result.runId,result);
          return result;
        },
        status:async ref=>{const result = originals.get(ref);
          if (!result) {
            if (pendingGate) throw Error("Unexpected retained query " + ref);
            return undefined;
          }
          return structuredClone(result);
        },
        host:async (key, request)=>{
          // Exercise the same inspector in the registered Node runtime; admission tests own shell transport.
          const argv = [...request.command.matchAll(/'([^']*)'/g)].map(match=>match[1]);
          let stdout;
          if (argv[0] === process.execPath && argv[1] === input.packageRoot + "/skills/execute/inspect.mjs" &&
              argv.map(value=>"'"+value+"'").join(" ") === request.command) {
            const {inspect} = await import(pathToFileURL(input.packageRoot + "/skills/execute/inspect.ts"));
            stdout = await inspect(argv.slice(2));
          } else {
            stdout = require("node:child_process").execFileSync("sh",["-c",request.command],{encoding:"utf8",stdio:["ignore","pipe","pipe"]});
          }
          return {key,kind:"command",ok:true,state:"passed",exitCode:0,stderr:"",durationMs:0,outputPath:"/controlled/"+key+".log",
            stdout};
        },
      };
      const state = createMissionWorkflowState(mission.location, mission.missionId);
      if (restoration) fs.writeFileSync(path.join(input.root,"owned"),"pre-existing WIP");
      let cut = false;
      const seeded = await runWorkflowScript({script, ...boundary, state:{get:key=>state.get(key),set:(key,value)=>{
        if (cut || (pendingGate ? value.action?.key?.endsWith(".task-reviewer") : restoration && baselineCommitted)) {
          cut=true;throw Error("Controlled root interruption");
        }
        state.set(key,value);
        if (!pendingGate && !restoration && value.action?.key === nextWorker &&
            value.action.op === "baseline" && value.action.runId === null) {
          cut=true;throw Error("Controlled interruption after saving standalone baseline");
        }
      }}});
      if (!cut) throw Error("Did not reach durable cut: " + JSON.stringify({reason:seeded.value?.reason,calls}));
      const before = saved();
      const params = {workflow:"pitako.execute",args,cwd:input.root,async:true,missionId:mission.missionId};
      const sourceDir = path.join(DIRS.async,sourceId);
      fs.mkdirSync(sourceDir,{recursive:true});
      fs.writeFileSync(path.join(sourceDir,"status.json"),JSON.stringify({runId:sourceId,sessionId,mode:"workflow",state:"stopped",cwd:input.root,
        workflow:{scriptDigest:workflowScriptDigest(script),stopCause:"owner-exited"}}));
      if (pendingGate) appendWorkflowChildJournal(sourceDir, {type:"settle",key:deltaKey,fingerprint:deltaFingerprint,result:originals.get(deltaKey)});
      writeWorkflowLaunchRecord(DIRS.async,sourceId,{version:2,source:"resource",params,scriptDigest:workflowScriptDigest(script),sessionId});
      globalThis.controlledBoundary = native => {
        if (!pendingGate) {
          metadata.workflowRunId = native.workflowRunId;
          return boundary;
        }
        return {...boundary,
        status: async ref => {
          const result = await boundary.status(ref);
          return ref === deltaKey ? {...result,output:"Management preview; no complete delta receipt"} : result;
        },
        // Leave the original delta lookup to native reuse: no replacement agent is registered.
        launch: (key,...args) => (key === deltaKey ? native : boundary).launch(key,...args),
        };
      };
      // Observe settlement without replacing the executor's native state adapter.
      const pi = {sendMessage:()=>{},events:{emit:()=>{}}};
      const executor = createSubagentExecutor({pi,state:nativeState,config:{defaultSessionDir:path.join(input.root,"sessions")},asyncByDefault:true,
        tempArtifactsDir:path.join(input.root,"artifacts"),getSubagentSessionRoot:()=>path.join(input.root,"sessions"),expandTilde:p=>p,
        discoverAgents:()=>({agents:[]}),refreshResultDelivery:()=>{
          // Awaiters resume after the terminal callback and the executor's synchronous cleanup unwind.
          for (const runId of fs.readdirSync(DIRS.async).filter(id=>id !== sourceId)) {
            const file = path.join(DIRS.async,runId,"status.json");
            if (fs.existsSync(file) && ["complete","failed","stopped"].includes(JSON.parse(fs.readFileSync(file,"utf8")).state)) settle(runId);
          }
        }});
      if (!pendingGate) {
        const {store,scope} = executeStore(input.root,args.invocation);
        const tip = store.readRecords(scope);
        const history = baselineHistory(tip.records.find(row=>row.opKey === "operation:" + nextWorker + ".baseline"));
        ok(history, JSON.stringify({seeded:seeded.value,before,calls}));
        equal(before.loop.attempt.number, repair ? 2 : 1);
        equal(before.action.key, restoration ? a1 : nextWorker);
        equal(before.action.op, restoration ? "selection" : "baseline");
        if (!restoration) equal(before.action.runId,null);
        equal(history.ref.seq > before.head.seq, restoration);
        if (successor) {
          const selection = tip.records.find(row=>row.kind === "receipt" && row.body.key === "invoke-human-1.l2.selectionIO");
          const steps = selection.body.result.steps;
          ok(steps.find(step=>step.operation === "requests").result.next > 0);
          equal(steps.find(step=>step.operation === "baseline").result.captured,false);
        }
        const resolvedAgain = resolveWorkflowResource("pitako.execute", args, sessionId);
        ok(resolvedAgain.ok);
        const config = JSON.parse(resolvedAgain.resource.script.match(/^const config = (.+);$/m)[1]);
        deepEqual(config.baselineHistory.cursorHead,before.head);
        deepEqual(config.baselineHistory.sources.find(source=>source.key === nextWorker), history);
        const callsBefore = calls.slice(), gatesBefore = gates.slice();
        const nativeBefore = fs.readdirSync(DIRS.async).sort();
        const refused = await executor.executePublic("public-resume",{action:"resume",id:sourceId},new AbortController().signal,undefined,ctx);
        equal(refused.isError,true);
        ok(JSON.stringify(refused.content).includes("workflow resource 'pitako.execute' changed since the run started"),JSON.stringify(refused));
        equal(readWorkflowResumeClaim(sourceDir),undefined);
        deepEqual(fs.readdirSync(DIRS.async).sort(),nativeBefore);
        deepEqual(calls,callsBefore);
        deepEqual(store.readRecords(scope),tip);
        deepEqual(saved(),before);

        if (repair) {
          // An unavailable host-bound source is a Pitako integrity failure,
          // not another native digest refusal or permission to launch a worker.
          config.baselineHistory.sources = config.baselineHistory.sources.filter(source=>source.key !== nextWorker);
          const missing = await runWorkflowScript({...boundary,state,
            script:resolvedAgain.resource.script.replace(/^const config = .+;$/m,()=> "const config = " + JSON.stringify(config) + ";")});
          equal(missing.value.status,"blocked",missing.value.reason);
          equal(missing.value.code,"execute-continuation-integrity",missing.value.reason);
          deepEqual(store.readRecords(scope),tip);
          deepEqual(saved(),before);
          deepEqual(gates,gatesBefore);
          deepEqual(workers.map(worker=>worker.key),[a1]);
        }
        const blocked = hooks.get("tool_call")({toolName:"subagent",
          input:{workflow:params.workflow,args,cwd:params.cwd,options:{missionId:params.missionId}}},ctx);
        equal(blocked,undefined);
        const relaunched = await executor.executePublic("public-relaunch",params,new AbortController().signal,undefined,ctx);
        ok(!relaunched.isError,JSON.stringify(relaunched));
        const runId = await settled;
        equal(runId,relaunched.details.asyncId);
        const finished = JSON.parse(fs.readFileSync(path.join(DIRS.async,runId,"status.json"),"utf8"));
        equal(finished.state,"complete",finished.error);
        const final = saved();
        const {records} = readExecuteAdmission(input.root,final);
        deepEqual(records.slice(0,tip.records.length),tip.records);
        return {before,final,finished,gates,gatesBefore,
          workers,calls,reviewOriginal,restoreReceipt,
          restored:records.filter(row=>row.kind === "ledger").flatMap(row=>row.body.entries ?? [])
            .find(entry=>entry.body.result?.ref?.key === nextWorker)?.body.result?.restore?.receipt,
          backlog:JSON.parse(fs.readFileSync(path.join(input.root,".pitako/backlog/assignment.json"),"utf8"))};
      }
      const resumed = await executor.executePublic("public-resume",{action:"resume",id:sourceId},new AbortController().signal,undefined,ctx);
      if (resumed.isError) throw Error(JSON.stringify(resumed));
      await settled;
      const claim = JSON.parse(fs.readFileSync(path.join(sourceDir,"resumed-by.1.json"),"utf8"));
      const resumedRun = JSON.parse(fs.readFileSync(path.join(DIRS.async,claim.newRunId,"status.json"),"utf8"));
      const final = JSON.parse(fs.readFileSync(statePath,"utf8"))["pitako-execute"];
      const again = await executor.executePublic("public-resume-again",{action:"resume",id:sourceId},new AbortController().signal,undefined,ctx);
      return {before,final,calls,resumed,again,sourceId,successor:resumedRun,claim,backlog:JSON.parse(fs.readFileSync(path.join(input.root,".pitako/backlog/assignment.json"),"utf8")),seeded:seeded.value};
      } finally {
        if (nativeState.workflowControllers?.size) await settled;
        walReader?.close();
        hooks.get("session_shutdown")?.({},ctx);
        delete globalThis.controlledBoundary;
        fs.rmSync(input.nativeRoot,{recursive:true});
      }
}`;
const publicRootInput = () => ({
  ...publicRootRuntime.nativeCheckpointInput(), sdk: false, packageRoot: path.resolve("."),
  nativeRoot: path.join(publicRootRuntime.nativeCheckpointRoot, "native"),
});
beforeAll(async () => {
  // Node already caches these modules in memory for this file-owned process.
  await publicRootRuntime.startNativeCheckpoint({ sdk: false, executable: "node", compileCache: false });
  await publicRootRuntime.nativeCheckpointCase(publicRootInput(), publicRootHarness, ([exit, , errors]) => {
    expect(exit, errors).toBe(0);
  });
});

// Use the original script digest and the actual saved mission cursor. Native
// resume/relaunch and the registered resource stay real; child responses are controlled.
test.each(["pending gate", "repair baseline", "standalone successor baseline", "restoration baseline ahead of a1"])(
  "registered Node public root continuation from %s", async seam => {
  const root = repository(), spec = assignmentSpec(root);
  const maxCycles = seam === "standalone successor baseline" ? 2 : 1;
  writeFileSync(path.join(root, ".git/info/exclude"), "private-agent/\nnative/\nsessions/\nartifacts/\n");
  mkdirSync(path.join(root, ".pi"), { recursive: true });
  writeFileSync(path.join(root, ".pi/settings.json"), JSON.stringify({ pitako: { execute: { maxCycles } } }));
  await publicRootRuntime.nativeCheckpointCase({
    ...publicRootInput(), root, missionPath: path.join(root, "mission.json"), digest: digest(spec.content), seam,
  }, publicRootHarness, ([exit, output, errors]) => {
    expect(exit,errors).toBe(0);
    expect(errors).not.toContain("unawaited runs.run launch(es)");
    const observed = JSON.parse(output);
    if (seam !== "pending gate") {
      const a1 = "invoke-human-1.l1.t1.a1";
      const worker = maxCycles === 2 ? "invoke-human-1.l2.t1.a1" : "invoke-human-1.l1.t1.a2";
      expect(observed.finished.workflow.resumeOrigin).toBeUndefined();
      expect(observed.finished.workflow.value).toMatchObject({ invocation: "human-1", loopsConsumed: maxCycles, status: "partial" });
      expect(observed.final.action, observed.finished.workflow.value.reason).toEqual({ kind: "terminal" });
      expect(observed.before.budget.consumedLoops).toBe(maxCycles);
      expect(observed.final.budget).toMatchObject({ maxCycles, consumedLoops: maxCycles });
      expect(observed.workers.map((call: { key: string }) => call.key)).toEqual([a1, worker]);
      expect(observed.gates).toEqual([...observed.gatesBefore, `${worker}.gate`]);
      expect(observed.gatesBefore).toEqual(seam === "restoration baseline ahead of a1" ? [] : [`${a1}.gate`]);
      expect(observed.backlog.tasks.every((task: { status: string }) => task.status === "done")).toBe(true);
      if (seam === "repair baseline") {
        const prompt = observed.workers[1].task;
        for (const evidence of ["Required error path remains broken", "Repair the source-evidenced error path",
          "Preserve synthesis diagnosis", observed.reviewOriginal]) expect(prompt).toContain(evidence);
        expect(observed.calls.filter((key: string) => /\.a1\.task-(reviewer|synthesis)$/.test(key))).toEqual([
          `${a1}.task-reviewer`, `${a1}.task-synthesis`]);
      }
      if (seam === "restoration baseline ahead of a1") {
        const { checkpointRef, digest, partialRef, position, candidate } = observed.restoreReceipt;
        expect(checkpointRef).toContain(`/${a1}/manifest.json`);
        expect(observed.restored).toEqual({ checkpointRef, digest, partialRef, position, candidate,
          restoredRef: checkpointRef.replace(/manifest\.json$/, "restored.json") });
        expect(existsSync(observed.restored.restoredRef)).toBe(true);
      }
      return;
    }
    expect(observed.before.action).toMatchObject({kind:"pending",op:"gate",opKey:"invoke-human-1.l1.t1.a1.gate"});
    expect(observed.final.action).toEqual({kind:"terminal"});
    expect(readFileSync(path.join(root, "owned"), "utf8")).toBe("Verified authorized behavior");
    // One task consumes the frozen slot; final acceptance belongs to a later loop.
    expect(observed.final.loop.outcome).toBe("gaps");
    expect(observed.final.budget.maxCycles).toBe(1);
    expect(observed.successor.state, observed.successor.error).toBe("complete");
    expect(observed.successor.workflow.value.invocation).toBe("human-1");
    expect(observed.successor.workflow.value.loopsConsumed).toBe(1);
    expect(observed.final.budget.consumedLoops).toBe(1);
    expect(observed.final.loop.cursor).toBe(1);
    expect(observed.calls.filter((key:string)=>key.endsWith(".t1.a1"))).toHaveLength(1);
    expect(observed.calls.filter((key:string)=>key.endsWith("director-synthesis"))).toHaveLength(0);
    expect(observed.calls.filter((key:string)=>key.endsWith(".compliance"))).toHaveLength(0);
    expect(observed.successor.workflow.resumeOrigin).toMatchObject({sourceRunId:observed.sourceId,attempt:1});
    expect(observed.successor.workflow.value.status).toBe("partial");
    expect(observed.backlog.tasks[0]).toMatchObject({id:"unit",status:"done"});
    expect(observed.calls.filter((key:string)=>key === "invoke-human-1.l1.t1.a1.gate")).toHaveLength(1);
    expect(observed.calls.filter((key:string)=>key === "invoke-human-1.l1.t1.a1.delta")).toHaveLength(1);
    expect(observed.calls.filter((key:string)=>/\.task-(reviewer|synthesis)$/.test(key))).toEqual([
      "invoke-human-1.l1.t1.a1.task-reviewer", "invoke-human-1.l1.t1.a1.task-synthesis"]);
    expect(observed.again.isError).toBe(true);
    expect(JSON.stringify(observed.again.content)).toContain(observed.claim.newRunId);
  });
}, 10000);
