// Keep the factory self-contained: named workflows embed it in the sandbox.
function correctionContract() {
  const rules = [
    "factual-limit", "deliberation-limit", "human-experiment-limit", "duplicate-id",
    "doubt-text", "factual-dependsOn", "recommendation-required", "dependsOn-missing", "dependsOn-nonfactual",
    "perspective-count", "perspective-text", "packet-required", "memo-required", "round-limit", "comparison-required",
    "report-required", "human-context-required", "briefing-required",
    "director-output-required", "director-plan-fields",
    "worker-output-required", "worker-report-json", "worker-binding-json",
    "task-review-answer", "task-review-finding", "task-review-conflict", "compliance-inventory",
    "review-schema", "review-angle", "review-finding", "review-disposition", "review-screening",
    "structured-output", "correction-capacity",
  ];
  function matchesIntercomReceipt(error, result, child) {
    // The foreground receipt is for one failed child, without a worktree handoff.
    const {agent, runId} = result;
    const targetPart = value => value.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "agent";
    const target = `subagent-${targetPart(agent)}-${targetPart(runId)}-1`;
    const artifact = child.artifactPaths?.outputPath;
    const session = child.sessionFile;
    const entry = value => `- ${agent} [failed]: ${value}`;
    return result.error === [
      error, "", "Delivered single subagent result via intercom.", `Run: ${runId}`, "Children: 1 failed",
      ...(typeof artifact === "string" ? ["Artifacts:", entry(artifact)] : []),
      "Run intercom targets (may be inactive after completion):", entry(target),
      ...(typeof session === "string" ? ["Sessions:", entry(session)] : []),
      "Full grouped output was sent over intercom.",
    ].join("\n");
  }
  function isStructuredOutputRejection(result, {key, agent}) {
    const errorAllowed = error => typeof error === "string" &&
      (error === "Missing structured_output call; this step has outputSchema and must finish by calling structured_output." ||
        error === "structured_output was invoked but no valid output was captured." ||
        error.startsWith("Structured output validation failed:"));
    if (result?.ok !== false || (result.state !== undefined && result.state !== "failed") ||
        !key || result.key !== key || !agent || result.agent !== agent ||
        typeof result.runId !== "string" || !result.runId.trim() || /[\u0000-\u001f]/.test(result.runId) ||
        !Array.isArray(result.results) || result.results.length !== 1) return false;
    try {
      if (encodeURIComponent(result.runId).replace(/%[0-9A-F]{2}|[^%]/g, "x").length > 96) return false;
    } catch { return false; }
    const [child] = result.results;
    if (child?.structuredOutputFailed !== true || child.exitCode !== 1 ||
        result.structuredOutputFailed || result.exitCode !== undefined || result.success === true ||
        child.ok === true || child.success === true ||
        child.state !== undefined && child.state !== "failed" ||
        child.agent !== undefined && child.agent !== agent ||
        child.runId !== undefined && child.runId !== result.runId ||
        child.key !== undefined && child.key !== key ||
        child.workflowKey !== undefined && child.workflowKey !== key) return false;
    if (result.continuation !== undefined) {
      const runIds = result.continuation?.runIds;
      if (!Array.isArray(runIds) || runIds.length !== 1 || runIds[0] !== result.runId) return false;
    }
    // Only recognized foreground display suffixes can follow the child's bare diagnostic.
    const error = child.error === undefined ? result.error : child.error;
    if (!errorAllowed(error) || typeof result.error !== "string" ||
        (child.error === undefined && /\n\s*\n/.test(error)) ||
        (result.error !== error && !result.error.startsWith(`${error}\n\nOutput:\n`) &&
          !(typeof result.outputArtifactPath === "string" &&
            result.error === `${error}\n\nOutput artifact: ${result.outputArtifactPath}`) &&
          !matchesIntercomReceipt(error, result, child))) return false;
    // structuredOutputPath and structuredOutputSchemaPath are assigned before validation, not publication witnesses.
    return ![result, child].some(row =>
      ["stopped", "interrupted", "detached", "detachedReason", "timedOut", "processSignal", "recovery",
        "timeoutRecovery", "outputPartial", "turnBudgetExceeded", "toolBudgetBlocked", "wrapUpRequested", "contextOverflow", "skipped",
        "outputSaveError", "metadataSaveError", "transcriptError", "artifactOutputSaveFailed",
        "externalAdapter", "savedOutputPath", "outputReference", "outputPathMapping",
      ].some(flag => row[flag]) || row.terminalOutcome !== undefined || row.structuredOutput !== undefined || row.controlEvents?.length ||
      row.runner?.type === "external-cli" || row.resumability?.state === "not-resumable" ||
      row.acceptance?.recovery || row.acceptance?.status === "rejected" ||
      /Blocked by pi-subagents permission rule:|\bStop observed\b/i.test(row.error ?? ""));
  }
  function normalizeResumeLineage(result, predecessor) {
    if (!predecessor?.length) return result;
    if (predecessor.includes(result?.runId)) return undefined;
    const ids = result?.continuation?.runIds;
    if (!Array.isArray(ids) || ids.length < 2) return result;
    // Native may know only the immediate parent, or the parent's full lineage.
    const prefix = ids.slice(0, -1);
    if (ids.at(-1) !== result.runId || !(prefix.length === 1 && prefix[0] === predecessor.at(-1) ||
        prefix.length === predecessor.length && predecessor.every((id, index) => id === prefix[index]))) return result;
    return {...result, continuation: {runIds: [result.runId]}};
  }
  function boundViolations(violations) {
    return violations.slice(0, 8).map(({rule, ids}) => {
      if (!rules.includes(rule)) throw new Error(`Unknown correction rule: ${rule}`);
      return {rule, ids: [...new Set(ids)].slice(0, 8)};
    });
  }
  function renderViolations(violations) {
    const rows = boundViolations(violations);
    // Compact [rule, ...ids] rows leave room for one max-width doubt ID per row.
    const rendered = rows.map(({rule}) => [rule]);
    const bytes = value => encodeURIComponent(value).replace(/%[0-9A-F]{2}|[^%]/g, "x").length;
    // Keep every rule; give each row a chance to name IDs before adding more to any one row.
    for (let index = 0; index < 8; index++) {
      rows.forEach(({ids}, row) => {
        if (index >= ids.length) return;
        rendered[row].push(ids[index]);
        if (bytes(JSON.stringify(rendered)) > 512) rendered[row].pop();
      });
    }
    return JSON.stringify(rendered);
  }
  function correctionVerdict({barrier, violations, correcting}) {
    if (barrier) return "barrier";
    if (!violations.length) return "accept";
    return correcting ? "exhausted" : "correct";
  }
  function correctionTask(task, violations) {
    return `${task}\nThe previous output failed Pitako validation: ${renderViolations(violations)}
Return the complete corrected value again in the same schema, not just the changes.`;
  }
  return {isStructuredOutputRejection, normalizeResumeLineage, boundViolations, renderViolations, correctionVerdict, correctionTask};
}

export const correction = correctionContract();
export const correctionSource = `const correction = (${correctionContract.toString()})();\n`;
