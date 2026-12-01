import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import path from "node:path";
import { createJiti } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/jiti-loader.js";
import { BOARD_VIEW_AUTHORITY, viewBudget } from "../extensions/board/store.ts";
import { EXECUTE_TASK_GATES_MAX } from "../extensions/execute-cursor.ts";
import { SPEC_SECTIONS } from "../extensions/spec-plans.ts";
import { continuationBytes } from "../skills/execute/budget.ts";
import { readTaskGateWire } from "../skills/execute/loop.ts";
import { transportOutput } from "../skills/execute/loop-io.mjs";
import { executeControllerFixture, type ControllerHost } from "./fixtures/execute-workflow.ts";

const jiti = createJiti(import.meta.url, { fsCache: false, moduleCache: false, tryNative: false });
const { executionResource } = await jiti.import<typeof import("../extensions/plan-execute.ts")>("../extensions/plan-execute.ts");

const { fixture } = executeControllerFixture();
const spec = "---\npitako-spec: 1\nid: spec\nstatus: complete\n---\n" +
  SPEC_SECTIONS.map(section => `## ${section}\nRetain the exact admitted subject.\n`).join("\n");
const invocation = "human-1";
const checkoutKey = `invoke-${invocation}.l1.checkout`;

function executeResolved(host: ControllerHost) {
  const root = realpathSync(host.root);
  const { script } = executionResource().resolve({ id: "spec", root, invocation,
    missionId: "native.mission-1", missionPath: path.join(root, ".pi/subagents/native-missions/native-mission.json") });
  const configLine = /^const config = \{[^\n]*\};$/gm;
  expect(script.match(configLine)).toHaveLength(1);
  return host.executeNative({}, script.replace(configLine, ""));
}

function compactClosing(corrupt = false) {
  const host = fixture(spec, { taskCount: 0 });
  host.setLaunchRespond(async (request, normal) => {
    const response = await normal();
    if (request.agent !== "pitako.checkout-observer") return response;
    const output = JSON.parse(response.output!);
    expect(output).toMatchObject({ ok: true, store: { P: { prompt: { closing: {
      source: { digest: expect.stringMatching(/^[a-f0-9]{64}$/) },
    } } } } });
    if (corrupt) {
      output.store.P.prompt.closing.source.digest = "0".repeat(64);
      return { ...response, output: JSON.stringify(output) };
    }
    return response;
  });
  return host;
}

function checkoutLaunches(host: ControllerHost) {
  return host.launches.filter(call => call.agent === "pitako.checkout-observer").map(call => call.key);
}

test("jiti-resolved execute publishes compact closing on its first checkout attempt", async () => {
  const host = compactClosing();
  const outcome = await executeResolved(host);
  expect(outcome.status, outcome.reason).toBe("complete");
  expect(checkoutLaunches(host)).toEqual([checkoutKey]);
});

test("jiti-resolved execute halts on a changed compact closing source without retries", async () => {
  const host = compactClosing(true);
  const outcome = await executeResolved(host);
  expect(outcome.status).toBe("blocked");
  expect(outcome.code, outcome.reason).toBe("execute-continuation-integrity");
  expect(outcome.reason).not.toContain("Checkout publication pending");
  expect(checkoutLaunches(host)).toEqual([checkoutKey]);
});

test("jiti-resolved execute delivers decoded packed gates to task review", async () => {
  const host = fixture(spec, {
    gateTail: () => "",
    boardAuthority: BOARD_VIEW_AUTHORITY,
    gatePosts: (_key, evidence) => {
      const post = { id: 1, type: "FINDING", content: "", metadata: null };
      const view = { topicId: 1, authority: BOARD_VIEW_AUTHORITY, posts: [post], omitted: 0 };
      post.content = "x".repeat(viewBudget(0) - continuationBytes({ ...evidence, view }) + 1);
      return view.posts;
    },
  });
  const gates = Array.from({ length: EXECUTE_TASK_GATES_MAX }, (_, i) =>
    ({ id: `gate-${i}`.padEnd(190, "x"), command: "true", cwd: ".", timeoutMs: 1_800_000 }));
  host.setRespond((request, normal) => {
    const result = normal();
    if (request.key === `invoke-${invocation}.l1.director`)
      result.structuredOutput.changes[0].task.gates = gates;
    return result;
  });
  let wire: { gates: unknown; progress: unknown } | undefined;
  host.setLaunchRespond(async (request, normal) => {
    const response = await normal();
    if (request.key !== `invoke-${invocation}.l1.t1.a1.gate`) return response;
    const output = transportOutput("gate", JSON.parse(response.output!));
    wire = JSON.parse(output);
    return { ...response, output };
  });
  const outcome = await executeResolved(host);
  expect(typeof wire?.gates, outcome.reason).toBe("string");
  expect(outcome.status, outcome.reason).toBe("complete");
  const gateEvidence = "Observed gate results (command definitions and status, exit, bounded tail, log reference):\n";
  const review = host.launches.find(call => call.task.includes(gateEvidence));
  expect(review).toBeDefined();
  const evidence = review!.task.split(gateEvidence)[1]!.split("\n")[0]!;
  expect(JSON.parse(evidence.slice(0, -1)).results).toEqual(readTaskGateWire(wire!, gates).gates);
});
