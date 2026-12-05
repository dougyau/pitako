// Both the sandbox review phase and deterministic execute publication use this contract.
export function reviewSynthesisContract(mode) {
  const text = value => typeof value === "string" && value.trim().length > 0;
  const string = { type: "string", minLength: 1 };
  const object = properties => ({
    type: "object", additionalProperties: false, required: Object.keys(properties), properties,
  });
  const list = items => ({ type: "array", items });
  const classification = { enum: ["scoped-defect", "related-improvement", "out-of-scope", "uncertain"] };
  const requirement = { anyOf: [string, { type: "null" }] };
  const decision = { enum: ["include", "discard", "uncertain"] };
  const screening = object({
    verdict: { enum: ["clear", "material-gaps", "blocked"] }, reason: string,
    assessments: list(object({
      findingId: string, requirement, consequence: string, material: { type: "boolean" }, reason: string,
    })),
  });
  const schema = object({
    ...(mode === "execute" ? { screening } : {}),
    status: { enum: ["ready", "blocked"] }, reason: string, memo: string,
    dispositions: list(object({ findingId: string, decision, reason: string, classification, requirement })),
  });
  const scoped = value => classification.enum.includes(value?.classification) &&
    (text(value.requirement) || value.requirement === null) &&
    (value.classification !== "scoped-defect" || text(value.requirement));
  function validate(value, findingIds) {
    const invalid = (message, rule, ids) => {
      throw Object.assign(new Error(message), {rule, ids});
    };
    function exactIds(entries, field, values) {
      const seen = new Set();
      const bad = [];
      for (const entry of entries ?? []) {
        const id = entry?.findingId;
        if (!findingIds.includes(id) || seen.has(id) || !values.includes(entry?.[field]) ||
            !text(entry.evidence ?? entry.reason)) bad.push(id);
        seen.add(id);
      }
      bad.push(...findingIds.filter(id => !seen.has(id)));
      if (bad.length) invalid("Incomplete or invalid synthesis finding dispositions.",
        field === "decision" ? "review-disposition" : "review-screening", bad.filter(text));
    }
    exactIds(value.dispositions, "decision", decision.enum);
    const invalidDispositions = value.dispositions.filter(entry => !scoped(entry) ||
        (entry.classification === "uncertain" && entry.decision === "include"));
    if (invalidDispositions.length)
      invalid("Director returned invalid finding scope or unsupported inclusion.",
        "review-disposition", invalidDispositions.map(entry => entry.findingId));
    if (!text(value.memo)) throw new Error("Director returned no final memo.");
    if (mode !== "execute") return;
    const result = value.screening;
    if (!result || !screening.properties.verdict.enum.includes(result.verdict) ||
        !text(result.reason)) throw new Error("Missing reasoned execute screening.");
    exactIds(result.assessments, "material", [true, false]);
    const contradicted = result.assessments.filter(entry => entry.material &&
      value.dispositions.some(item => item.findingId === entry.findingId &&
        (item.decision === "discard" || ["out-of-scope", "related-improvement"].includes(item.classification))));
    const invalidAssessments = result.assessments.filter(entry => !text(entry.consequence) ||
        (entry.material && !text(entry.requirement)) ||
        !(text(entry.requirement) || entry.requirement === null));
    if (invalidAssessments.length ||
        contradicted.length ||
        (result.verdict === "clear" && result.assessments.some(entry => entry.material)) ||
        (result.verdict === "material-gaps" && !result.assessments.some(entry => entry.material)))
      invalid("Execute screening contradicts dispositions or lacks consequences.", "review-screening",
        [...invalidAssessments, ...contradicted, ...result.assessments.filter(entry => result.verdict === "clear" && entry.material)]
          .map(entry => entry.findingId));
  }
  return { classification, requirement, schema, scoped, validate };
}

export function reviewAnalysisConforms(value, schema) {
  if (schema.anyOf) return schema.anyOf.some(item => reviewAnalysisConforms(value, item));
  if (schema.const !== undefined && value !== schema.const) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.type === "null") return value === null;
  if (schema.type === "boolean") return typeof value === "boolean";
  if (schema.type === "object") return value !== null && typeof value === "object" && !Array.isArray(value) &&
    schema.required.every(key => Object.hasOwn(value, key)) && Object.entries(value).every(([key, item]) =>
      schema.properties[key] ? reviewAnalysisConforms(item, schema.properties[key]) : schema.additionalProperties !== false);
  if (schema.type === "array") return Array.isArray(value) &&
    (schema.minItems === undefined || value.length >= schema.minItems) &&
    (schema.maxItems === undefined || value.length <= schema.maxItems) && value.every(item => reviewAnalysisConforms(item, schema.items));
  if (schema.type === "string") return typeof value === "string" && value.trim().length > 0 &&
    (!schema.pattern || new RegExp(schema.pattern).test(value));
  return true;
}

export function reviewFixedAngleId(targetKind) {
  return targetKind === "plan" ? "decision-fidelity" : "evidence-contract";
}

export function reviewAnalysisContract(mode, fixedAngle) {
  const {classification, requirement, schema: synthesis, scoped, validate} = reviewSynthesisContract(mode);
  const optionalSkills = [
    "ponytail-review", "blast-radius", "how", "why", "investigate-first",
    "principle-boundary-discipline", "principle-type-system-discipline",
    "principle-separate-before-serializing-shared-state",
    "principle-make-operations-idempotent", "principle-model-the-domain",
    "principle-minimize-reader-load", "technical-writing",
  ];
  const string = {type: "string", minLength: 1};
  const object = properties => ({type: "object", additionalProperties: false, required: Object.keys(properties), properties});
  const list = items => ({type: "array", items});
  const status = {enum: ["ready", "blocked"]};
  const schemas = {
    prepare: object({status, reason: string, angles: {...list(object({
      id: {type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,28}$"}, focus: string,
      skills: list({enum: optionalSkills}),
    })), minItems: 1, maxItems: 1}}),
    independent: object({status, reason: string, coverage: string, findings: list(object({
      title: string, location: string, scenario: string, evidence: string, impact: string, classification, requirement,
    }))}),
    synthesis,
  };
  function violations(value, phase, key, findingIds) {
    if (!reviewAnalysisConforms(value, schemas[phase])) return [{rule: "review-schema", ids: [key]}];
    if (value.status === "blocked") return [];
    if (phase === "prepare") {
      const angle = value.angles[0];
      if (angle.id === fixedAngle || new Set(angle.skills).size !== angle.skills.length)
        return [{rule: "review-angle", ids: [angle.id]}];
    } else if (phase === "independent") {
      const producer = /(?:^|\.)independent-([A-Za-z0-9][A-Za-z0-9_-]{0,28}-r[12])(?:\.c[12])?$/.exec(key)?.[1] ?? key;
      const ids = value.findings.flatMap((finding, i) => scoped(finding) ? [] : [`${producer}-${i + 1}`]);
      if (ids.length) return [{rule: "review-finding", ids}];
    } else try { validate(value, [...findingIds].sort()); }
    catch (error) { return [{rule: error.rule ?? "review-schema", ids: error.ids?.length ? error.ids : [key]}]; }
    return [];
  }
  return {schemas, optionalSkills, violations};
}

// Positive identity, publication and terminal evidence is required even for a locally invalid schema.
export function reviewValidationSuccess(result, key, agent) {
  return result?.ok === true && typeof result.runId === "string" && !!result.runId &&
    (result.key === key || result.key === undefined && result.workflowKey === key) &&
    result.agent === agent && result.results?.length === 1 &&
    typeof result.results[0].savedOutputPath === "string" && !!result.results[0].savedOutputPath &&
    ![result, ...result.results].some(row =>
      row.runId !== undefined && row.runId !== result.runId ||
      row.agent !== undefined && row.agent !== agent ||
      [row.key, row.workflowKey, row.nativeKey].some(value => value !== undefined && value !== key) ||
      row.error || row.nativeBarrier || row.nativeFailure || row.terminalOutcome !== undefined ||
      row.state !== undefined && !["complete", "completed"].includes(row.state) ||
      row.exitCode !== undefined && row.exitCode !== 0 || row.acceptance?.recovery || row.controlEvents?.length ||
      row.runner?.type === "external-cli" ||
      ["stopped", "interrupted", "detached", "recovery", "timedOut", "processSignal", "toolBudgetBlocked",
        "turnBudgetExceeded", "structuredOutputFailed", "outputPartial", "truncation", "outputSaveError",
        "metadataSaveError", "transcriptError", "artifactOutputSaveFailed", "externalAdapter"].some(flag => row[flag]));
}

export function reviewStructuredRejection(key, runId, agent, error, sha256) {
  let excerpt = "";
  for (const point of error.replace(/[\uD800-\uDFFF]/gu, "\uFFFD")) {
    if (encodeURIComponent(excerpt + point).replace(/%[0-9A-F]{2}|[^%]/g, "x").length > 512) break;
    excerpt += point;
  }
  return {key, runId, agent, rule: "structured-output", excerpt, sha256: sha256(error)};
}

export function reviewNativeBarrier(result) {
  const entries = [result, ...(result?.results ?? [])].filter(Boolean);
  if (entries.some(entry => entry.stopped)) return "stop";
  if (entries.some(entry => entry.nativeBarrier || entry.nativeFailure || entry.interrupted || entry.detached ||
      entry.timedOut || entry.terminalOutcome?.reason === "timeout" || entry.recovery ||
      entry.toolBudgetBlocked || entry.acceptance?.recovery ||
      /Blocked by pi-subagents permission rule:/.test(entry.error ?? ""))) return "native-barrier";
}

// A resumed review can continue from a retained run in a fresh native root.
// Match every reported ancestor against the verified suffix of the review chain.
export function normalizeReviewResumeLineage(result, lineage, correction) {
  if (lineage?.includes(result?.runId)) return undefined;
  const length = result?.continuation?.runIds?.length;
  return correction.normalizeResumeLineage(result, length > 1 ? lineage?.slice(1 - length) : lineage);
}

export function reviewPredecessorKeys(key, prefix, preparedKey) {
  const predecessors = key => {
    const logical = key.replace(/\.c[12]$/, "");
    return key.endsWith(".c2") ? [logical, `${logical}.c1`] : key.endsWith(".c1") ? [logical] : [];
  };
  const prior = predecessors(key);
  if (key.replace(/\.c[12]$/, "") !== `${prefix}director-synthesis`) return prior;
  if (preparedKey) return [...predecessors(preparedKey), preparedKey, ...prior];
}

export function reviewRejectionReceipt(result, key, agent, correction, sha256, resumeLineage) {
  if (reviewNativeBarrier(result) ||
      !correction.isStructuredOutputRejection(normalizeReviewResumeLineage(result, resumeLineage, correction), {key, agent}) ||
      [result, ...result.results].some(item => [item.nativeKey, item.workflowKey].some(value => value !== undefined && value !== key)))
    return;
  return reviewStructuredRejection(key, result.runId, agent, result.results[0].error ?? result.error, sha256);
}

function reviewVerifierNativeSuccess(result, children, agentFamily) {
  return result?.ok && (result.agent === undefined || agentFamily(result.agent) === "originals-verifier") &&
    !children.some(item => item.error || item.stopped || item.interrupted || item.timedOut || item.detached ||
      (item.exitCode !== undefined && item.exitCode !== 0));
}

export function reviewVerifierStoreFailure(result, observed, agentFamily, witnesses = []) {
  const children = [result, ...(result?.results ?? []), ...witnesses].filter(Boolean);
  if (!reviewVerifierNativeSuccess(result, children, agentFamily) || observed?.v !== 1 ||
      children.some(item => item.nativeBarrier || item.nativeFailure || item.recovery || item.terminalOutcome ||
        item.truncation || item.outputSaveError || item.toolBudgetBlocked || item.acceptance?.recovery)) return;
  if (observed.code === "store-busy" && Object.keys(observed).length === 2) return {code: observed.code};
  const text = value => typeof value === "string" && value.trim().length > 0;
  if (["store-corrupt", "cursor-ahead", "store-replaced", "store-unavailable", "wrong-cwd", "superseded", "missing-record"].includes(observed.code) &&
      ["code,v", "code,recovery,v"].includes(Object.keys(observed).sort().join(",")) &&
      (observed.recovery === undefined || (text(observed.recovery?.root) && text(observed.recovery.storeId))) &&
      !children.some(item => (item.state !== undefined && !["complete", "completed"].includes(item.state)) ||
        item.metadataSaveError || item.transcriptError || item.outputPartial || item.processSignal))
    return {code: observed.code, recovery: observed.recovery};
}

export const reviewSynthesisScript = `${[reviewSynthesisContract, reviewAnalysisConforms, reviewFixedAngleId, reviewAnalysisContract,
  reviewValidationSuccess, reviewStructuredRejection, reviewNativeBarrier, normalizeReviewResumeLineage,
  reviewRejectionReceipt, reviewVerifierNativeSuccess, reviewVerifierStoreFailure].map(fn => fn.toString()).join("\n")}\n`;
