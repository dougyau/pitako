export const missingStructuredOutput = "Missing structured_output call; this step has outputSchema and must finish by calling structured_output.";
const rejected = "structured_output was invoked but no valid output was captured.";
const validationFailed = "Structured output validation failed: /report is required";

export function structuredOutputRejection(key: string, agent: string, error = validationFailed) {
  const runId = `native-${key}`;
  const output = "Model closing prose";
  return {key, agent, runId, ok: false, output, error: `${error}\n\nOutput:\n${output}`,
    results: [{agent, runId, workflowKey: key, exitCode: 1, structuredOutputFailed: true, error,
      structuredOutputPath: "/artifacts/structured-output/output.json",
      structuredOutputSchemaPath: "/artifacts/structured-output/schema.json", finalOutput: output}]};
}

export function intercomStructuredOutputRejection(key: string, agent: string, error = validationFailed) {
  const receipt = structuredOutputRejection(key, agent, error);
  const artifact = "/artifacts/display.md";
  const session = "/sessions/run-0/session.jsonl";
  const display = `Delivered single subagent result via intercom.
Run: ${receipt.runId}
Children: 1 failed
Artifacts:
- ${agent} [failed]: ${artifact}
Run intercom targets (may be inactive after completion):
- ${agent} [failed]: subagent-${agent.replace(".", "-")}-${receipt.runId}-1
Sessions:
- ${agent} [failed]: ${session}
Full grouped output was sent over intercom.`;
  return {...receipt, error: `${error}\n\n${display}`, outputArtifactPath: artifact,
    results: [{...receipt.results[0]!, artifactPaths: {outputPath: artifact}, sessionFile: session}]};
}

export const structuredOutputLane = {key: "initial-scout", agent: "pitako.scout"};
const receipt = structuredOutputRejection(structuredOutputLane.key, structuredOutputLane.agent);
const intercom = intercomStructuredOutputRejection(receipt.key, receipt.agent);
const misboundIntercom = {...intercom, error: intercom.error.replace(`\nRun: ${intercom.runId}\n`, "\nRun: other-run\n")};
const child = receipt.results[0]!;
const nested = (patch: object) => ({...receipt, results: [{...child, ...patch}]});
export const structuredOutputReceiptCases = [
  {name: "missing call", expected: "correct", receipt: structuredOutputRejection(receipt.key, receipt.agent, missingStructuredOutput)},
  {name: "no valid capture", expected: "correct", receipt: structuredOutputRejection(receipt.key, receipt.agent, rejected)},
  {name: "wrapped validation diagnostic, raw 96-byte run identity", expected: "correct", receipt: {
    ...nested({runId: "é".repeat(48), state: "failed"}), runId: "é".repeat(48), state: "failed",
  }},
  {name: "display artifact without inline output", expected: "correct", receipt: {...receipt,
    outputArtifactPath: "/artifacts/display.md", error: `${validationFailed}\n\nOutput artifact: /artifacts/display.md`,
    continuation: {runIds: [receipt.runId]},
  }},
  {name: "Intercom-delivered rejection", expected: "correct", receipt: intercom},
  {name: "Intercom receipt with a mismatched Run line", expected: "barrier", receipt: misboundIntercom},
  {name: "Intercom receipt with a mismatched Run line and no nested diagnostic", expected: "barrier", receipt: {
    ...misboundIntercom, results: [{...misboundIntercom.results[0]!, error: undefined}],
  }},
  {name: "Intercom receipt followed by a resume refusal", expected: "barrier", receipt: {
    ...intercom, error: `${intercom.error}\n\nResume refused: retained session no longer available`,
  }},
  {name: "bare outer rejection without nested error text", expected: "correct", receipt: {...nested({error: undefined}), error: missingStructuredOutput}},
  {name: "invalid schema", expected: "barrier", receipt: {...receipt, error: "Structured output invocation was rejected: invalid outputSchema."}},
  {name: "validator unavailable", expected: "barrier", receipt: {...receipt, error: "Structured output invocation was rejected: validator unavailable."}},
  {name: "unclassified text", expected: "barrier", receipt: {...receipt, error: "Model failed"}},
  {name: "unclassified nested error despite allowlisted outer text", expected: "barrier", receipt: nested({error: "Model failed"})},
  {name: "no successful rejection", expected: "barrier", receipt: {...receipt, ok: true}},
  {name: "queued settlement", expected: "barrier", receipt: {...receipt, state: "queued"}},
  {name: "external runner", expected: "barrier", receipt: nested({runner: {type: "external-cli"}})},
  {name: "non-resumable child", expected: "barrier", receipt: {...receipt, resumability: {state: "not-resumable"}}},
  {name: "refused resume", expected: "barrier", receipt: {...receipt, error: "Resume refused: retained session no longer available"}},
  {name: "outer resume refusal after an allowlisted child error", expected: "barrier", receipt: {
    ...receipt, error: `${validationFailed}\n\nResume refused: retained session no longer available`,
  }},
  {name: "empty nested results", expected: "barrier", receipt: {...receipt, results: []}},
  {name: "additional nested child", expected: "barrier", receipt: {...receipt, results: [child, child]}},
  {name: "wrong exit", expected: "barrier", receipt: nested({exitCode: 2})},
  {name: "contradictory outer exit", expected: "barrier", receipt: {...receipt, exitCode: 0}},
  {name: "missing structured rejection flag", expected: "barrier", receipt: nested({structuredOutputFailed: undefined})},
  {name: "extra partial-output control flag", expected: "barrier", receipt: nested({outputPartial: true})},
  {name: "contradictory publication", expected: "barrier", receipt: nested({savedOutputPath: "/other/original.json"})},
  {name: "contradictory structured value", expected: "barrier", receipt: nested({structuredOutput: {report: "Published"}})},
  {name: "output save failed", expected: "barrier", receipt: nested({outputSaveError: "failed"})},
  {name: "metadata save failed", expected: "barrier", receipt: {...receipt, metadataSaveError: "failed"}},
  {name: "missing key", expected: "barrier", receipt: {...receipt, key: undefined}},
  {name: "wrong key", expected: "barrier", receipt: {...receipt, key: "other"}},
  {name: "missing agent", expected: "barrier", receipt: {...receipt, agent: undefined}},
  {name: "wrong agent", expected: "barrier", receipt: {...receipt, agent: "pitako.researcher"}},
  {name: "missing run identity", expected: "barrier", receipt: {...receipt, runId: undefined}},
  {name: "over 96 UTF-8 bytes", expected: "barrier", receipt: {...nested({runId: "é".repeat(49)}), runId: "é".repeat(49)}},
  {name: "wrong nested run identity", expected: "barrier", receipt: nested({runId: "different-run"})},
  {name: "wrong nested agent", expected: "barrier", receipt: nested({agent: "pitako.researcher"})},
  {name: "wrong nested key", expected: "barrier", receipt: nested({workflowKey: "other"})},
  {name: "wrong continuation run identity", expected: "barrier", receipt: {...receipt, continuation: {runIds: ["different-run"]}}},
  {name: "Stop", expected: "barrier", receipt: {...receipt, stopped: true}},
  {name: "permission", expected: "barrier", receipt: nested({error: "Blocked by pi-subagents permission rule: no resume"})},
  {name: "timeout", expected: "barrier", receipt: nested({timedOut: true})},
] as const;
