import { correctionSource } from "../correction.mjs";

// Shared by the sandbox reducer and the deterministic observer; published prose never enters the cursor.
export function architectureNative(canonicalDigest, {boundViolations, renderViolations, isStructuredOutputRejection, normalizeResumeLineage}, sha256) {
  const text = value => typeof value === "string" && value.trim().length > 0;
  function utf8Bytes(value) { return encodeURIComponent(value).replace(/%[0-9A-F]{2}|[^%]/g, "x").length; }
  const providerSchema = { type: "object", additionalProperties: false, required: ["status", "report"],
    properties: { status: { enum: ["ready", "blocked"] }, report: { type: "string", minLength: 1 } } };
  const doubtsSchema = { type: "object", additionalProperties: false, required: ["doubts", "humanContext"], properties: {
    humanContext: { type: "string" },
    doubts: { type: "array", maxItems: 80, items: { type: "object", additionalProperties: false,
      required: ["id", "dependsOn", "kind", "question", "decision"], properties: {
        id: { type: "string", maxLength: 32, pattern: "^[A-Za-z0-9_-]+$" },
        dependsOn: { type: "array", maxItems: 8, uniqueItems: true, items: { type: "string", maxLength: 32 } },
        kind: { enum: ["scout", "researcher", "evidence-auditor", "human", "experiment", "deliberation"] },
        question: { type: "string", minLength: 1 }, decision: { type: "string", minLength: 1 },
        recommendation: { type: "string", minLength: 1 },
      } } },
  } };
  const decisionSchema = {
    type: "object", additionalProperties: false,
    required: ["action", "perspectives", "packet", "memo"],
    properties: {
      action: { enum: ["discuss", "finish", "blocked"] },
      perspectives: {
        type: "array", maxItems: 4,
        items: {
          type: "object", additionalProperties: false, required: ["id", "label", "focus"],
          properties: {
            id: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$" },
            label: { type: "string", minLength: 1, maxLength: 64, maxJSONBytes: 128 },
            focus: { type: "string", minLength: 1 },
          },
        },
      },
      packet: { type: "string" },
      memo: { type: "string" },
    },
  };
  const reportSchema = {
    type: "object", additionalProperties: false, required: ["status", "report"],
    properties: {
      status: { enum: ["ready", "blocked"] },
      report: { type: "string", minLength: 1 },
    },
  };
  function doubtViolations(doubts) {
    const factual = item => ["scout", "researcher", "evidence-auditor"].includes(item.kind);
    const human = item => ["human", "experiment"].includes(item.kind);
    const facts = doubts.filter(factual);
    const factIds = new Set(facts.map(item => item.id));
    const seen = new Set(), violations = new Map();
    function add(rule, id) {
      if (!violations.has(rule)) violations.set(rule, new Set());
      violations.get(rule).add(id);
    }
    for (const {id} of facts.slice(8)) add("factual-limit", id);
    for (const {id} of doubts.filter(item => item.kind === "deliberation").slice(8)) add("deliberation-limit", id);
    for (const {id} of doubts.filter(human).slice(64)) add("human-experiment-limit", id);
    for (const item of doubts) {
      if (seen.has(item.id)) add("duplicate-id", item.id);
      seen.add(item.id);
    }
    for (const item of doubts) {
      if (!text(item.question) || !text(item.decision) || (item.recommendation !== undefined && !text(item.recommendation)))
        add("doubt-text", item.id);
      if (factual(item) && item.dependsOn.length) add("factual-dependsOn", item.id);
      if (human(item) && item.recommendation === undefined) add("recommendation-required", item.id);
      for (const id of item.dependsOn) {
        if (!seen.has(id)) add("dependsOn-missing", item.id);
        else if (!factIds.has(id)) add("dependsOn-nonfactual", item.id);
      }
    }
    return boundViolations([...violations].map(([rule, ids]) => ({rule, ids: [...ids]})));
  }

  function boundedText(value, bytes) {
    let result = String(value).slice(0, bytes - 2);
    while (utf8Bytes(JSON.stringify(result)) > bytes) result = result.slice(0, -1);
    return result;
  }
  // Each original pins its own run root; only normalized descendants can be reconstructed.
  function originalPath(original) {
    if (original.savedOutputPath) return original.savedOutputPath; // ephemeral caller-context reference
    const relative = original.relativePath;
    if (!relative) return undefined;
    const artifactRoot = original.artifactRoot;
    if (!artifactRoot || !validAbsolutePath(artifactRoot) || !validRelativePath(relative))
      throw new Error("Architecture original path traversal/outside-root: invalid retained artifact reference.");
    return artifactRoot + "/" + relative;
  }
  function validRelativePath(value) {
    return typeof value === "string" && value.length > 0 && !value.includes("\\") && !value.includes("\0") &&
      !value.split("/").some(part => !part || part === "." || part === "..");
  }
  function validAbsolutePath(value) { return typeof value === "string" && value.startsWith("/") && validRelativePath(value.slice(1)); }
  function relativeOriginal(file, requested) {
    if (!validAbsolutePath(file)) throw new Error("Architecture original path traversal/outside-root: published savedOutputPath must be normalized and absolute.");
    const artifactRoot = file.endsWith("/" + requested) ? file.slice(0, -requested.length - 1) : file.slice(0, file.lastIndexOf("/"));
    if (!validAbsolutePath(artifactRoot) || utf8Bytes(JSON.stringify(artifactRoot)) > 384)
      throw new Error("Architecture original path traversal/outside-root: artifact root exceeds 384 JSON bytes or is invalid; use a shorter artifact root.");
    const relative = file.startsWith(artifactRoot + "/") ? file.slice(artifactRoot.length + 1) : null;
    if (!validRelativePath(relative) || artifactRoot + "/" + relative !== file)
      throw new Error("Architecture original path traversal/outside-root: published savedOutputPath is outside the retained artifact root.");
    if (utf8Bytes(JSON.stringify(relative)) > 160) throw new Error("Architecture original relative path exceeds 160 JSON bytes; use a shorter artifact path.");
    return {relativePath: relative, artifactRoot};
  }

  function originalRef(original) { return { path: originalPath(original), digest: original.digest }; }

  const nativeControlFields = ["state", "stopped", "interrupted", "detached", "detachedReason", "timedOut",
    "exitCode", "processSignal", "terminalOutcome", "recovery", "outputPartial",
    "structuredOutputFailed", "turnBudgetExceeded", "toolBudgetBlocked", "timeoutRecovery", "error"];
  function retainedError(error) {
    // Native failure receipts append report output; report bodies never enter mission state.
    return typeof error === "string" ? error.split("\n\nOutput:\n")[0] : error;
  }
  function nativeReference(result) {
    const reference = {};
    for (const field of ["runId", "agent", "state"])
      if (text(result?.[field])) reference[field] = boundedText(result[field], field === "runId" ? 96 : 64);
    for (const receipt of [result, ...(result?.results ?? [])].filter(Boolean)) {
      for (const field of nativeControlFields)
        if (!["error", "state", "exitCode"].includes(field) && receipt[field]) reference[field] = true;
      if (receipt.exitCode !== undefined && receipt.exitCode !== 0) reference.exitCode = -1;
    }
    return reference;
  }

  function conforms(value, schema, wire = false) {
    if (schema.nullable && value === null) return true;
    if (schema.integer) return Number.isSafeInteger(value) && value >= schema.minimum && value <= schema.maximum;
    if (schema.type === "boolean") return typeof value === "boolean";
    if (schema.type === "number") return Number.isInteger(value) && value >= 0 && value <= 255;
    if (schema.const !== undefined && value !== schema.const) return false;
    if (schema.enum && !schema.enum.includes(value)) return false;
    if (schema.type === "object") return value !== null && typeof value === "object" && !Array.isArray(value) &&
      (!schema.required || schema.required.every(key => Object.hasOwn(value, key))) &&
      Object.entries(value).every(([key, item]) => Object.hasOwn(schema.properties ?? {}, key)
        ? conforms(item, schema.properties[key], wire) : schema.additionalProperties !== false);
    if (schema.type === "array") return Array.isArray(value) &&
      (schema.maxItems === undefined || value.length <= schema.maxItems) &&
      (!schema.uniqueItems || new Set(value.map(item => JSON.stringify(item))).size === value.length) &&
      value.every(item => conforms(item, schema.items, wire));
    if (schema.type === "string") return typeof value === "string" &&
      (schema.minLength === undefined || (wire ? value : value.trim()).length >= schema.minLength) &&
      (schema.maxLength === undefined || (schema.utf8 ? utf8Bytes(value) : value.length) <= schema.maxLength) &&
      (wire || schema.maxJSONBytes === undefined || utf8Bytes(JSON.stringify(value)) <= schema.maxJSONBytes) &&
      (!schema.pattern || new RegExp(schema.pattern).test(value));
    return true;
  }

  function projectNativeOriginal(contract, result) {
    const {key, consultation, revision, attempt} = contract.association;
    const resume = contract.resumeFrom;
    const ids = result?.continuation?.runIds;
    const prefix = result?.ok === false && resume?.lineageDigest && Array.isArray(ids) && ids.length > 2
      ? ids.slice(0, -1) : undefined;
    const resumeLineage = resume && (prefix?.every(text) && prefix.at(-1) === resume.runId && canonicalDigest(prefix) === resume.lineageDigest
      ? prefix : [resume.runId]);
    if (contract.validationLimits !== undefined && contract.access &&
        isStructuredOutputRejection(normalizeResumeLineage(result, resumeLineage), {key, agent: contract.agent})) {
      const error = result.results[0].error ?? result.error;
      const rejection = {key, runId: result.runId, agent: contract.agent, rule: "structured-output",
        excerpt: boundedText(error, 512), sha256: sha256(error)};
      return {entry: {id: contract.id, ...contract.association, runId: result.runId,
        terminal: "failed", status: "rejected", publication: "unpublished", delivery: "not-delivered",
        accessibility: "unknown", essentialAccess: "accessible", sufficient: false,
        rejection, digest: canonicalDigest(rejection)}};
    }
    const value = result?.structuredOutput;
    const children = result?.results ?? [];
    const diagnostics = [];
    const receipts = [result, ...children].filter(Boolean);
    const successfulStates = ["complete", "completed"];
    const pendingStates = ["running", "queued", "pending", "starting"];
    const nonterminal = receipts.some(receipt => receipt.detached || pendingStates.includes(receipt.state));
    const controlFailure = receipts.some(receipt => receipt.stopped || receipt.interrupted || receipt.timedOut ||
      receipt.detached || receipt.processSignal || receipt.recovery ||
      ["cancelled", "stopped"].includes(receipt.state) ||
      ["timed-out", "stopped"].includes(receipt.timeoutRecovery?.termination) || receipt.timeoutRecovery?.recoveryNeeded ||
      receipt.outputPartial || receipt.structuredOutputFailed || receipt.turnBudgetExceeded || receipt.toolBudgetBlocked ||
      // pi-subagents reports terminalOutcome only for partial closure (budget or timeout).
      receipt.terminalOutcome !== undefined ||
      /\bStop\b|Blocked by pi-subagents permission rule:/i.test(receipt.error ?? ""));
    const nativeFailure = nonterminal || controlFailure || receipts.some(receipt =>
      (receipt.exitCode !== undefined && receipt.exitCode !== 0) ||
      (receipt.state !== undefined && !successfulStates.includes(receipt.state)));
    // Native identity witnesses must agree with the requested producer. Missing optional metadata is distinct.
    const producerMatches = (result?.key === undefined || result.key === key) &&
      (result?.agent === undefined || result.agent === contract.agent) && children.every(child =>
        (child.agent === undefined || child.agent === contract.agent) &&
        (child.workflowKey === undefined || child.workflowKey === key) &&
        (child.key === undefined || child.key === key) &&
        (child.runId === undefined || child.runId === result.runId));
    // A returned terminal failed/partial value can be complete delivery without being
    // successful work. A detached/running receipt cannot confirm terminal settlement.
    const terminal = typeof result?.ok === "boolean" && !nonterminal &&
      (result.state === undefined || ["complete", "completed", "failed", "cancelled", "stopped"].includes(result.state)) && text(result?.runId);
    const complete = terminal && !receipts.some(receipt => receipt.outputPartial || receipt.structuredOutputFailed) &&
      producerMatches && conforms(value, contract.schema, contract.validationLimits !== undefined);
    let publication = terminal && utf8Bytes(JSON.stringify(result.runId)) <= 96 && !result.outputSaveError &&
      children.some(child => text(child.savedOutputPath) && utf8Bytes(JSON.stringify(child.savedOutputPath)) <= 1024) && !children.some(child => child.outputSaveError);
    let reference;
    const publishedChild = children.find(child => text(child.savedOutputPath) && !child.outputSaveError && utf8Bytes(JSON.stringify(child.savedOutputPath)) <= 1024);
    if (publishedChild) {
      try { reference = relativeOriginal(publishedChild.savedOutputPath,
        `architecture/${consultation}/v${revision}/${key}-a${attempt}.json`); }
      catch (error) { publication = false; diagnostics.push(error.message); }
    }
    const failedOriginal = !publication && complete ? value : undefined;
    for (const receipt of receipts) if (receipt.error) diagnostics.push(retainedError(receipt.error));
    let barrier;
    if (nativeFailure) {
      const diagnostic = "Native control failure: " + JSON.stringify(nativeReference(result)) +
        receipts.filter(receipt => receipt.error).map(receipt => "; " + retainedError(receipt.error)).join("");
      diagnostics.push(diagnostic);
      // An ordinary terminal failed analysis may be explicitly retried. Control
      // barriers and contradictory success receipts never authorize that route.
      if (nonterminal || controlFailure || result?.ok) {
        barrier = { key, diagnostic: boundedText(diagnostic, 512) };
      }
    }

    if (result?.outputSaveError) diagnostics.push("Mandatory native publication failure: " + result.outputSaveError);
    for (const child of children) if (child.outputSaveError)
      diagnostics.push("Mandatory native publication failure: " + child.outputSaveError);
    if (!producerMatches) diagnostics.push("Native producer association mismatch.");
    const access = complete && contract.access;
    const adequate = complete && access && (value.status === "ready" || value.action !== undefined || Array.isArray(value.doubts));
    const entry = { id: contract.id, ...contract.association, ...nativeReference(result),
      ...(reference ?? {}),
      terminal: terminal ? (result.ok && !nativeFailure ? "succeeded" : "failed") : "unconfirmed",
      status: result?.ok && !nativeFailure && publication && adequate ? "sufficient" : "failed",
      publication: publication ? "published" : "unpublished", delivery: complete ? "complete" : value === undefined ? "not-delivered" : "unproved",
      accessibility: publication ? "unverified" : "unknown",
      essentialAccess: access ? "accessible" : "incomplete", sufficient: Boolean(result?.ok && !nativeFailure && publication && adequate),
      ...(!(result?.ok && !nativeFailure && publication && adequate) ? { diagnostic: boundedText([...diagnostics, ...(!complete ? ["Original completeness/schema/association not demonstrated."]
        : !publication ? ["Mandatory native publication not demonstrated."] : !access ? ["Essential access incomplete or contradictory."] : !adequate ? ["Analysis is blocked or inadequate."] : [])].join("; "), 512) } : {}),
      ...(failedOriginal ? { failedDelivery: true } : {}),
    };
    return {entry, barrier};
  }

  function phaseViolations(value, intent) {
    if (Array.isArray(value.doubts)) return doubtViolations(value.doubts);
    const violations = [];
    const add = (rule, ids = [intent.key]) => violations.push({rule, ids});
    if (value.action === "discuss") {
      if (intent.validationLimits & 1) add("round-limit");
      if (value.perspectives.length < 2) add("perspective-count", [intent.key, ...value.perspectives.map(item => item.id)]);
      const duplicates = value.perspectives.filter(({id}, index) => value.perspectives.findIndex(item => item.id === id) !== index);
      if (duplicates.length) add("duplicate-id", duplicates.map(item => item.id));
      if (!text(value.packet)) add("packet-required");
    } else if (value.action !== undefined) {
      if (!text(value.memo)) add("memo-required");
      if (value.action === "finish" && (intent.validationLimits & 2)) add("comparison-required");
    }
    const invalidMembers = value.perspectives?.filter(item => !text(item.label) || !text(item.focus) ||
      utf8Bytes(JSON.stringify(item.label)) > 128);
    if (invalidMembers?.length) add("perspective-text", invalidMembers.map(item => item.id));
    if (value.report !== undefined && !text(value.report)) add("report-required");
    if (value.status !== undefined && value.humanContext !== undefined && !text(value.humanContext)) add("human-context-required");
    return violations;
  }

  function confirmNativeOriginal(entry, intent, result) {
    intent.terminal = entry.terminal;
    intent.boundary = entry.terminal !== "unconfirmed" && entry.delivery === "complete" &&
      (entry.publication === "published" || entry.failedDelivery === true) ? "confirmed" : "incomplete";
    intent.runId = entry.runId ?? null;
    if (entry.rejection) {
      intent.boundary = "rejected";
      intent.violations = [{rule: "structured-output", ids: [intent.key]}];
      return;
    }
    if (entry.delivery === "complete") {
      const value = result.structuredOutput;
      entry.digest = canonicalDigest(JSON.parse(JSON.stringify(value)));
      const violations = phaseViolations(value, intent);
      if (violations.length) {
        // Transcript failure is advisory; settlement and publication still have to be proven.
        const file = entry.publication === "published" ? originalPath(entry) : undefined;
        const eligible = intent.validationLimits !== undefined &&
          entry.terminal === "succeeded" && entry.essentialAccess === "accessible" && file &&
          result.results?.length === 1 &&
          (result.outputReference === undefined || result.outputReference === file) &&
          ![result, ...(result.results ?? [])].some(receipt =>
            receipt.error || receipt.detachedReason || receipt.metadataSaveError || receipt.artifactOutputSaveFailed ||
            receipt.acceptance?.recovery || receipt.acceptance?.status === "rejected" || receipt.externalAdapter ||
            receipt.runner?.type === "external-cli" || receipt.resumability?.state === "not-resumable" ||
            receipt.outputReference?.path && receipt.outputReference.path !== file ||
            receipt.savedOutputPath && receipt.savedOutputPath !== file);
        intent.boundary = eligible ? "rejected" : "incomplete";
        if (eligible) intent.violations = violations;
        entry.sufficient = false;
        entry.status = eligible ? "rejected" : "failed";
        if (!eligible) {
          entry.diagnostic ??= "Native settlement does not authorize a semantic correction.";
          // Keep the bounded native reason and the rendered violations intact.
          entry.validationDiagnostic = renderViolations(violations);
        }
        return;
      }
      intent.controlOutput = value.action !== undefined
        ? { action: value.action, perspectives: value.action === "discuss" ? value.perspectives.map(({id, label}) => ({id, label})) : [], hasPacket: text(value.packet), hasMemo: text(value.memo) }
        : Array.isArray(value.doubts) ? { doubts: value.doubts.map(({id, kind, dependsOn}) => ({id, kind, dependsOn: value.doubts.filter(item => ["scout", "researcher", "evidence-auditor"].includes(item.kind)).reduce((mask, fact, i) => mask | (dependsOn.includes(fact.id) ? 1 << i : 0), 0)})) }
        : { status: value.status };
    }
  }
  // The disjoint perspective namespace fits its full 32-character ID and the
  // one-character round code (a = 10) inside the native 36-byte key.
  const perspectiveCorrection = /^([1-9a])([A-Za-z0-9][A-Za-z0-9_-]{0,31})-c1$/;
  function correctionKey(key, attempt = 1) {
    if (key === "director-prepare" && attempt > 1) return `director-prepare-a${attempt.toString(36)}-c1`;
    const member = /^r(10|[1-9])-(.+)$/.exec(key);
    return member ? `${member[1] === "10" ? "a" : member[1]}${member[2]}-c1` : `${key}-c1`;
  }
  function predecessorKey(key) {
    const member = perspectiveCorrection.exec(key);
    if (member) return `r${member[1] === "a" ? 10 : member[1]}-${member[2]}`;
    if (/^director-prepare-a[0-9a-z]+-c1$/.test(key)) return "director-prepare";
    return /^(?:director-(?:prepare|(?:doubts|after)-r\d+)|doubts-r\d+-[0-7])-c1$/.test(key) ? key.slice(0, -3) : undefined;
  }
  function nativeLineageDigest(result) {
    const ids = result.continuation?.runIds;
    if (Array.isArray(ids) && ids.length > 1 && ids.at(-1) === result.runId &&
        ids.every(text) && new Set(ids).size === ids.length) return canonicalDigest(ids);
  }
  const slotIndex = key => Number((predecessorKey(key) ?? key).at(-1));

  function architectureOutputSchema(phase) {
    if (phase === "architecture-doubts") return doubtsSchema;
    if (phase === "architecture-prepare" || phase === "architecture-evaluate") return decisionSchema;
    if (phase === "architecture-factual") return { ...providerSchema,
      required: [...providerSchema.required, "humanContext"],
      properties: { ...providerSchema.properties, humanContext: { type: "string", minLength: 1 } } };
    return reportSchema;
  }
  function observeSlotRefs(value) {
    const {consultation, currentDecision: {revision}, rounds, cursor} = value;
    return cursor.dispatches.map(({key, attempt, runId, terminal, digest, validationLimits}) => {
      let phase, producer, round;
      let match;
      const base = predecessorKey(key) ?? key;
      if (base === "director-prepare") {
        phase = "architecture-prepare"; producer = "director";
        round = cursor.control.round === null || cursor.control.stage === "prepare" ? rounds : rounds - 1;
      } else if ((match = /^r(10|[1-9])-([A-Za-z0-9][A-Za-z0-9_-]{0,31})$/.exec(base))) {
        phase = "architecture-perspective"; [, round, producer] = match;
      } else if ((match = /^director-(doubts|after)-r(10|[1-9])$/.exec(base))) {
        phase = match[1] === "doubts" ? "architecture-doubts" : "architecture-evaluate";
        producer = match[1] === "doubts" ? "director-doubts" : "director"; round = match[2];
      } else if ((match = /^doubts-r(10|[1-9])-([0-7])$/.exec(base))) {
        phase = "architecture-factual"; round = match[1];
        // The producer is part of the verified doubts projection, not cursor data.
        producer = null;
      } else throw new Error("Invalid architecture continuation cursor dispatch key.");
      return {association: {consultation, revision, key, attempt, round: Number(round), phase, producer},
        runId, terminal, digest, ...(validationLimits === undefined ? {} : {validationLimits})};
    });
  }
  return { providerSchema, doubtsSchema, decisionSchema, reportSchema, boundedText, originalPath, relativeOriginal, originalRef, observeSlotRefs, retainedError, nativeReference, conforms, projectNativeOriginal, confirmNativeOriginal, architectureOutputSchema, correctionKey, predecessorKey, nativeLineageDigest, slotIndex };
}

export const architectureNativeSource = correctionSource + `const { providerSchema, doubtsSchema, decisionSchema, reportSchema, boundedText, originalPath, relativeOriginal, originalRef, observeSlotRefs, retainedError, nativeReference, conforms, projectNativeOriginal, confirmNativeOriginal, architectureOutputSchema, correctionKey, predecessorKey, nativeLineageDigest, slotIndex } = (${architectureNative.toString()})(canonicalDigest, correction, workflowSha256);\n`;
