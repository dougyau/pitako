import { pitakoLoopAgent } from "../agent-names.mjs";

/** Pure part of director admission; also used on the retained settlement. */
export function planConflictReason(value, result, expectedRunId, equal, expectedKey) {
  const text = value => typeof value === "string" && value.trim().length > 0;
  if (result && ((result.agent && result.agent !== "pitako.execution-director") ||
      !text(result.runId) || (expectedRunId && result.runId !== expectedRunId) ||
      (expectedKey && result.key !== undefined && ![expectedKey, result.runId].includes(result.key)) ||
      result.results?.some(child => child.agent && child.agent !== "pitako.execution-director" ||
        child.runId && child.runId !== result.runId ||
        expectedKey && (child.key && child.key !== expectedKey || child.workflowKey && child.workflowKey !== expectedKey))))
    return "backlog selection producer/run identity conflict.";
  if (text(result?.output) && /^\s*\{/.test(result.output)) {
    let binding;
    try { binding = JSON.parse(result.output); } catch { return "Invalid complete backlog selection binding JSON."; }
    if (!equal(binding, value)) return "Changed/conflicting backlog selection binding; no edits authorized.";
  }
  return null;
}

export function directorSelectionKey(key) {
  return key.replace(/\.director(?:\.c1|(\.d1|\.c2))?$/, (_, retry) => `.selectionIO${retry ?? ""}`);
}

export function directorRecoverySubject(key) {
  const suffix = key.split(".").at(-1);
  return suffix === "director" ? "loop-plan" : `loop-plan:${suffix}`;
}

export function directorValidationPublisherAgent(key, directorKey, retry = false) {
  const stem = `${directorKey}.validation${retry ? "-retry" : ""}`;
  if (key.startsWith(stem) && /^(?:\.r[12])?$/.test(key.slice(stem.length)))
    return pitakoLoopAgent(retry ? "verifySelection" : "selection");
  // Selection replay can discover and publish the initial rejection before live validation ran.
  const selection = directorSelectionKey(directorKey) + (directorKey.endsWith(".c1") ? ".c1" : "");
  if (!retry && key.startsWith(selection) && /^\.r[1-9]\d*$/.test(key.slice(selection.length)))
    return pitakoLoopAgent("selection");
}

export function directorPlanViolations(value, key) {
  const text = value => typeof value === "string" && value.trim().length > 0;
  if (value === undefined) return [{ rule: "director-output-required", ids: [key] }];
  const fields = [];
  if (value?.select !== null && !text(value?.select)) fields.push("select");
  if (!Array.isArray(value?.changes)) fields.push("changes");
  if (!text(value?.reason)) fields.push("reason");
  return fields.length ? [{ rule: "director-plan-fields", ids: [key, ...fields] }] : [];
}

export function directorHasPublication(result) {
  return Boolean(result.outputReference || result.outputPathMapping ||
    result.results?.some(row => row.savedOutputPath || row.outputReference?.path) ||
    result.artifactPaths?.some(file => typeof file === "string" && file.endsWith(".json")));
}

export function directorValidationSuccess(result, agent = "pitako.execution-director") {
  return result?.ok === true && result.agent === agent &&
    typeof result.runId === "string" && /^[a-f0-9-]{36}$/.test(result.runId) &&
    Array.isArray(result.results) && result.results.length === 1 && result.results[0].exitCode === 0 &&
    ![result, ...result.results].some(row =>
      row.error || row.terminalOutcome || row.state && !["complete", "completed"].includes(row.state) ||
      row.controlEvents?.length || row.acceptance?.recovery ||
      row.runner?.type === "external-cli" ||
      ["stopped", "interrupted", "detached", "recovery", "timedOut", "processSignal", "toolBudgetBlocked",
        "turnBudgetExceeded", "structuredOutputFailed", "outputPartial", "truncation", "outputSaveError",
        "metadataSaveError", "transcriptError", "artifactOutputSaveFailed", "externalAdapter"].some(flag => row[flag]));
}

export function directorStructuredOutputRejection(result, key, correction, predecessor, first) {
  if (!result || directorHasPublication(result) || predecessor && result.runId === predecessor.runId) return false;
  const lineage = result.continuation?.runIds;
  if (predecessor && Array.isArray(lineage) && lineage.length > 1) {
    // A resumed child may report the history of its bound predecessor.
    const prior = predecessor.key.endsWith(".c1") && first && lineage.length === 3 ? [first.runId] : [];
    const expected = [...prior, predecessor.runId, result.runId];
    if (lineage.length !== expected.length || expected.some((id, index) => id !== lineage[index])) return false;
    result = { ...result, continuation: { runIds: [result.runId] } };
  }
  return correction.isStructuredOutputRejection(result, { key, agent: "pitako.execution-director" });
}

export function analysisOutputConflict(result, key, agent, runId = result?.runId) {
  return result?.agent !== agent || result.runId !== runId ||
    result.key !== undefined && result.key !== key ||
    result.results?.some(child => child.agent !== undefined && child.agent !== agent ||
      child.runId !== undefined && child.runId !== runId ||
      [child.key, child.workflowKey].some(value => value !== undefined && value !== key));
}

export function workerResumeConflict(result, resumeRunId, equal) {
  if (resumeRunId === undefined) return null;
  const lineage = result?.continuation?.runIds;
  return resumeRunId === result?.runId || !Array.isArray(lineage) ||
    !equal(lineage.slice(-2), [resumeRunId, result?.runId])
    ? "Worker continuation identity conflicts with frozen attempt." : null;
}

// Other report-contract failures already use the ordinary rejected-attempt path.
export function workerReportViolations(result, key, correction, equal, runId = result?.runId, resumeRunId) {
  const agent = "pitako.worker";
  if (result?.key !== key || analysisOutputConflict(result, key, agent, runId) ||
      workerResumeConflict(result, resumeRunId, equal)) return [];
  const value = result.structuredOutput;
  const binding = workerBindingIssue(result, equal);
  if (binding === "conflict") return [];
  // Normalize only the continuation whose source the caller already bound.
  const rejection = resumeRunId === undefined ? result :
    {...result, continuation: {runIds: [runId]}};
  if (correction.isStructuredOutputRejection(rejection, { key, agent }))
    return [{ rule: "structured-output", ids: [key] }];
  if (!directorValidationSuccess(result, agent)) return [];
  if (binding === "invalid") return [{ rule: "worker-binding-json", ids: [key] }];
  // A receipt that advertises an original but omits its value is a delivery
  // gap. It is not evidence that the worker failed to supply a report.
  if ((value === undefined || value === null) && !directorHasPublication(result))
    return [{ rule: "worker-output-required", ids: [key] }];
  if (typeof value === "string") {
    try { JSON.parse(value); }
    catch { return [{ rule: "worker-report-json", ids: [key] }]; }
  }
  return [];
}

export function workerBindingIssue(result, equal) {
  if (typeof result?.output !== "string" || !/^\s*\{/.test(result.output)) return null;
  let binding;
  try { binding = JSON.parse(result.output); }
  catch { return "invalid"; }
  return equal(binding, result.structuredOutput) ? null : "conflict";
}

// A gate/checkpoint is still owned by the logical attempt; an original keeps its real producer.
export function workerAttemptProducer(ref) {
  return ref?.lineage ?? ref;
}

export function validationHalt(label, rendered, head, input, ref) {
  return { status: "blocked", code: "validation-exhausted",
    reason: `${label} validation exhausted: ${rendered}`, ref, head, input };
}

export const directorValidationSource =
  `${[directorSelectionKey, directorRecoverySubject, directorPlanViolations, directorHasPublication, directorValidationSuccess, directorStructuredOutputRejection, analysisOutputConflict,
    workerResumeConflict, workerReportViolations, workerBindingIssue, workerAttemptProducer, validationHalt]
    .map(helper => helper.toString()).join("\n")}\n`;

export function inspectorConflictReason(result, equal) {
  const value = result?.structuredOutput;
  if (!result?.ok || !value || !Array.isArray(value.provenance) || !value.provenance.length ||
      !value.provenance.every(item => typeof item === "string" && item.trim()) ||
      typeof value.reason !== "string" || !value.reason.trim() ||
      !["recovered", "lost", "conflict", "unresolved"].includes(value.status)) return null;
  if (typeof result.output === "string" && /^\s*\{/.test(result.output)) {
    let binding;
    try { binding = JSON.parse(result.output); } catch { return "Invalid complete recovery binding JSON."; }
    if (!equal(binding, value)) return "Changed/conflicting recovery binding.";
  }
  if (value.status === "conflict" || value.binding === "changed" || value.comparison === "different-full-json")
    return `Changed/conflicting recovery evidence: ${value.reason}`;
  return null;
}

export function viewOverflowReason(receipt) {
  return receipt?.error === "loop-io" && receipt.viewOverflow === true && typeof receipt.reason === "string"
    ? receipt.reason : null;
}

export function checkpointWitnessIssue(witness, expected) {
  if (["key", "taskId", "attempt", "loop", "cursor"].some(field => witness[field] !== expected[field]))
    return "Checkpoint observation conflicts with pending unit.";
  return typeof witness.error === "string" && witness.error.trim()
    ? `Checkpoint observation unavailable: ${witness.error}` : null;
}

export function checkpointMismatchReason(paths) {
  const octal = mode => mode == null ? "unknown" : `0${mode.toString(8).padStart(3, "0")}`;
  // Show known mode changes before a long bytes-only entry can fill the excerpt.
  const hasModeChange = entry => entry.journaledMode != null && entry.actualMode != null &&
    entry.journaledMode !== entry.actualMode;
  const details = [...paths].sort((left, right) => Number(hasModeChange(right)) - Number(hasModeChange(left))).map(entry => {
    const modeChange = entry.journaledMode !== entry.actualMode
      ? `mode ${octal(entry.journaledMode)} → ${octal(entry.actualMode)} at ` : "";
    return `${modeChange}${entry.path}: journaled sha256 ${entry.journaled ?? "absence"}, actual sha256 ${entry.actual ?? "absence"}, last step partially applied: ${entry.partiallyApplied}`;
  }).join("; ");
  const diagnostic = details.length > 300 ? `${details.slice(0, 300).toWellFormed()}…` : details;
  // Legacy halt digests include the exact reason text.
  if (paths.every(entry => entry.journaledMode === undefined))
    return `Checkpoint journal integrity conflict: ${diagnostic}.\nReturn the files to their journaled bytes before starting a new invocation.`;
  const modes = [...new Set(paths.flatMap(entry => entry.journaledMode == null ? [] : [octal(entry.journaledMode)]))];
  const restore = modes.length ? `Restore the journaled bytes and mode (${modes.join(", ")}) before starting a new invocation.` : "";
  const inspect = paths.some(entry => entry.journaledMode == null)
    ? "Inspect the checkpoint journal for paths without a journaled mode before starting a new invocation." : "";
  return `Checkpoint journal integrity conflict: ${diagnostic}.\n${[restore, inspect].filter(Boolean).join(" ")}`;
}

/** Project native references without retaining output bodies. */
export function nativeReference(childKey, result, timeout = false) {
  const ref = { key: childKey };
  const text = value => typeof value === "string" && value.trim().length > 0;
  const review = childKey.includes(".review.");
  // A timeout must project the same witnesses from live delivery and the journal.
  const controls = review || timeout;
  if (review && !timeout && text(result?.error)) ref.error = result.structuredOutput === undefined ? result.error
    : result.error.split("\n\nOutput:\n")[0]
      .replaceAll(JSON.stringify(result.structuredOutput, null, 2), "[retained failed original]")
      .replaceAll(JSON.stringify(result.structuredOutput), "[retained failed original]");
  for (const field of ["agent", "runId", "asyncDir", "outputReference", "outputArtifactPath", "outputPathMapping", "artifactPaths", "externalAdapter",
    ...(controls ? ["model", "nativeKey", "workflowKey", "outputSaveError", "metadataSaveError", "exitCode", "timedOut", "terminalOutcome", "stopped", "interrupted", "detached", "recovery", "toolBudgetBlocked", "state"] : [])])
    if (result?.[field] !== undefined) ref[field] = result[field];
  // Only the recovery barrier is control evidence; full acceptance metadata and
  // per-result debug paths stay in the native run.
  const recovery = item => item?.acceptance?.recovery !== undefined ? { acceptance: { recovery: item.acceptance.recovery } } : {};
  if (controls) Object.assign(ref, recovery(result));
  if (!controls) {
    const witnesses = result?.results?.filter(entry => text(entry.structuredOutputPath) || text(entry.savedOutputPath))
      .map(entry => Object.fromEntries(["structuredOutputPath", "savedOutputPath"].filter(field => text(entry[field])).map(field => [field, entry[field]])));
    if (witnesses?.length) ref.results = witnesses;
    return ref;
  }
  if (result?.key !== undefined && result.key !== childKey && result.key !== result.runId) ref.nativeKey = result.key;
  const witnesses = result?.results?.map(entry => Object.fromEntries(
    ["index", "key", "agent", "runId", "workflowKey", "savedOutputPath", "outputReference", "structuredOutputPath",
      "outputSaveError", "metadataSaveError", "exitCode", "terminalOutcome", "state", "stopped", "interrupted", "timedOut", "detached", "recovery", "toolBudgetBlocked"]
      .filter(field => entry[field] !== undefined).map(field => [field, entry[field]]).concat(Object.entries(recovery(entry)))));
  if (witnesses?.length) ref.results = witnesses;
  return ref;
}

/** Positive barriers in a concrete settlement, never a status preview. */
export function settledBarrier(result) {
  if (!result) return null;
  for (const field of ["stopped", "interrupted"])
    if (result[field]) return field;
  for (const field of ["stopped", "interrupted"])
    if (result.results?.some(child => child[field])) return field;
  for (const field of ["detached", "recovery"])
    if (result[field]) return field;
  if (["running", "queued", "pending", "paused", "stopped", "interrupted", "detached", "recovery", "rejected"].includes(result.state)) return result.state;
  if (result.results?.some(child => child.stopped || child.interrupted || child.detached ||
      child.acceptance?.recovery || child.toolBudgetBlocked)) return "native child barrier";
  if (/Blocked by pi-subagents permission rule:/.test(result.error ?? "")) return "native permission denial";
  return null;
}
