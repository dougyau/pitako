import { readFileSync } from "node:fs";
import { canonicalDigest, sha256 } from "../../extensions/canonical.mjs";
import { safePath } from "../../extensions/hash-ledger.mjs";
import { executeStore } from "./ledger.mjs";
import { executeAnalysisSlot } from "../agent-names.mjs";
// The ledger installs the owned Node TypeScript loader before this source closure.
const { readNativeOriginal, readReviewOriginal } = await import("./loop.ts");
const { verifyComplianceRenewal } = await import("../../extensions/execute-retained.ts");
const { assertClosingComplianceBudget, isContinuationBudgetCode } = await import("./budget.ts");

// Shared with the sandbox root: publication never depends on a root-only result body.
export function closingCompliance(value, original, agent, candidate, cancelledScope = []) {
  const invalid = [];
  const text = value => typeof value === "string" && value.trim();
  if (!["fulfilled", "gaps", "blocked"].includes(value?.status)) invalid.push("status");
  if (!text(value?.reason)) invalid.push("reason");
  const requirements = value?.requirements;
  if (!Array.isArray(requirements) || !requirements.length) invalid.push("requirements");
  else {
    const seen = new Set();
    for (const [index, item] of requirements.entries()) {
      const path = `requirements.${index}`;
      for (const field of ["id", "source", "reason"])
        if (!text(item?.[field])) invalid.push(`${path}.${field}`);
      if (text(item?.id) && seen.has(item.id)) invalid.push(`${path}.id`);
      seen.add(item?.id);
      if (!["fulfilled", "gap", "blocked", "not-applicable"].includes(item?.status) ||
          value.status === "fulfilled" && !["fulfilled", "not-applicable"].includes(item?.status))
        invalid.push(`${path}.status`);
      if (!Array.isArray(item?.evidence) || !item.evidence.length || !item.evidence.every(text))
        invalid.push(`${path}.evidence`);
      if (!Array.isArray(item?.checks) || !item.checks.every(text)) invalid.push(`${path}.checks`);
      if (invalid.length >= 7) break;
    }
    if (value.status === "fulfilled" && !requirements.some(item => item?.status === "fulfilled"))
      invalid.push("requirements");
  }
  if (invalid.length)
    throw Object.assign(new Error("Compliance lacks a meaningful source/reason/current-evidence requirements inventory."), {
      violations: [{ rule: "compliance-inventory", ids: [original.key, ...new Set(invalid.slice(0, 7))] }],
    });
  let reason = "", remaining = 1080;
  for (const point of value.reason.toWellFormed()) {
    const size = encodeURIComponent(JSON.stringify(point)).replace(/%[0-9A-F]{2}|[^%]/g, "x").length - 2;
    if (size > remaining || reason.length + point.length > 360) break;
    reason += point; remaining -= size;
  }
  const result = { ref: { key: original.key, agent, runId: original.runId,
    results: [{ savedOutputPath: original.path }] }, ok: true, status: value.status, barrier: null,
    reused: false, terminal: null, candidate, original, reason,
    unresolved: value.requirements.filter(item => ["gap", "blocked"].includes(item.status))
      .map(({ id, source, status, reason }) => ({ id, source, status, reason })) };
  const cancelled = cancelledScope.filter(task => !task.completed);
  if (cancelled.length) {
    result.status = "gaps";
    result.reason = cancelled.map(task => `${task.id}: ${task.cancel.reason}`).join("; ");
    result.unresolved.push(...cancelled.map(task => ({ id: task.id, source: "main-session request",
      status: "gap", reason: task.cancel.reason })));
  }
  // A blocked original cannot publish an archive.
  if (value.status !== "blocked") assertClosingComplianceBudget(result);
  return result;
}

export function closingArchive(seed, compliance, reportedUsage) {
  const body = JSON.parse(JSON.stringify(seed.body));
  if (compliance) {
    body.compliance = compliance;
    body.analysisCalls ??= [];
    body.analysisCalls.push({ key: compliance.ref.key, stage: "receipt",
      ref: { key: compliance.ref.key, runId: compliance.ref.runId },
      timeoutMs: seed.complianceTimeoutMs, barrier: null });
    const fields = ["input", "output", "cacheRead", "cacheWrite"];
    const tokens = reportedUsage && fields.every(field => Number.isFinite(reportedUsage[field]) &&
      reportedUsage[field] >= 0) ? fields.reduce((sum, field) => sum + reportedUsage[field], 0) : null;
    body.usage.push({ id: `${compliance.ref.runId}:0`, tokens });
  }
  return { kind: "loop", loop: body.number, body };
}

export function resolveClosingPublication(root, request) {
  if (Object.keys(request).sort().join(",") !== "compliance,input,invocation,storeId" ||
      Object.keys(request.input ?? {}).sort().join(",") !== "digest,seq" ||
      request.compliance !== null && Object.keys(request.compliance ?? {}).sort().join(",") !== "key,runId")
    throw new Error("Closing publication integrity: invalid reference request");
  const { store, scope } = executeStore(root, request.invocation);
  const saved = store.readRecords(scope);
  const input = saved.records.find(row => row.seq === request.input.seq && row.digest === request.input.digest);
  const slot = executeAnalysisSlot(request.compliance?.key);
  const seedRow = saved.records.findLast(row => row.kind === "review-originals" &&
    row.body.archiveSeed?.input.seq === request.input.seq &&
    row.body.archiveSeed.input.digest === request.input.digest &&
    (request.compliance === null || slot?.role === "compliance" &&
      `${slot.base}.compliance` === row.body.archiveSeed.complianceKey));
  if (saved.identity.storeId !== request.storeId || !input || !seedRow)
    throw new Error("Closing publication integrity: missing archive seed");
  let seed = seedRow.body.archiveSeed;
  const admission = saved.records.find(row => row.kind === "root-admission")?.body;
  if (!admission) throw new Error("Closing publication integrity: missing admission");
  function lineage(key, correction) {
    const marker = saved.records.find(row => row.opKey === (correction === 1
      ? `analysis-rejection:${key}` : `validation-retry:${key}`));
    if (marker && (marker.kind !== "marker" || marker.seq <= seedRow.seq ||
        marker.requestDigest !== canonicalDigest(marker.body) ||
        canonicalDigest(marker.body.input) !== canonicalDigest(request.input) ||
        (correction === 1 ? marker.body.rejected?.rejectedRef.key !== key :
          marker.body.successor !== `${key}.c2`)))
      throw new Error("changed compliance correction lineage");
    return marker;
  }
  try {
    for (const original of seedRow.body.originals) readReviewOriginal(original);
    let compliance, usage;
    if (request.compliance) {
      if (slot.correction && (!lineage(slot.logicalKey, 1) || slot.correction === 2 && !lineage(slot.logicalKey, 2)))
        throw new Error("missing compliance correction lineage");
      if (slot.generation > 1) {
        const deadline = verifyComplianceRenewal(root, admission.association, seed.complianceKey,
          request.compliance, slot.logicalKey, key =>
            lineage(key, 2) ? `${key}.c2` : lineage(key, 1) ? `${key}.c1` : key);
        seed = { ...seed, complianceTimeoutMs: deadline };
      }
      const verified = readNativeOriginal(root, { association: admission.association }, request.compliance, "pitako.reviewer");
      compliance = closingCompliance(verified.value, { ...request.compliance,
        path: verified.reference.path, digest: canonicalDigest(verified.value) }, verified.agent, seed.body.candidate,
        seed.body.cancelledScope);
      usage = verified.usage;
      if (verified.value.status === "blocked") throw new Error("blocked compliance cannot publish");
    }
    let spec;
    if (seed.expected.count === 0) {
      const { source, digest } = admission.association;
      if (seed.spec?.path !== source || seed.spec?.sha256 !== digest)
        throw new Error("admitted spec reference mismatch");
      const bytes = readFileSync(safePath(source));
      if (sha256(bytes) !== digest) throw new Error("admitted spec SHA-256 mismatch");
      spec = { content: bytes.toString("utf8"), digest };
    }
    return { admission, expected: { invocation: request.invocation, ...seed.expected },
      body: { record: closingArchive(seed, compliance, usage),
        ...(spec ? { spec } : {}) } };
  } catch (error) {
    if (isContinuationBudgetCode(error.code)) throw error;
    throw new Error(`Closing original integrity mismatch: ${error.message}`);
  }
}
