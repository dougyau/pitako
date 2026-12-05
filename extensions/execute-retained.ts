import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createRequire } from "node:module";
import { executionStatePath, readContinuation } from "./execute-state.ts";
import { EXECUTE_CURSOR_KEY, validateExecuteCursor, type ExecuteCursor } from "./execute-cursor.ts";
import { executeAdmissionEvidence, readExecuteAdmission, readExecuteProgress, readExecuteReviewGate } from "./execute-progress.ts";
import { canonicalDigest, sha256 } from "./canonical.mjs";
import { executeAnalysisSlot, pitakoAgentFamily, pitakoReviewerAgent, reviewSlot, reviewLaunchPrefix, reviewValidationPublisher } from "../skills/agent-names.mjs";
import { correction } from "../skills/correction.mjs";
import { PitakoStore, StoreError, type VerifiedStoreRecord } from "./pitako-store.ts";
import { EXECUTE_TRANSPORT_MAX, FOLDED_GATE_TAIL_MAX } from "../skills/execute/budget.ts";
import { nativeSettlementMatchesAgent, readNativeOriginal, readWorkerOriginal } from "../skills/execute/loop.ts";
import { planConflictReason, checkpointMismatchReason, settledBarrier, inspectorConflictReason, viewOverflowReason, checkpointWitnessIssue, directorValidationPublisherAgent,
	validationHalt, workerReportViolations, workerResumeConflict } from "../skills/execute/halt-evidence.mjs";
import { normalizeReviewResumeLineage, reviewAnalysisContract, reviewPredecessorKeys, reviewValidationSuccess,
	reviewStructuredRejection, reviewVerifierStoreFailure } from "../skills/review/synthesis.mjs";
import { checkReceipt } from "./access-receipts.mjs";
import type { CheckpointIntent } from "./execute-checkpoint.ts";
import type { ExecuteIntentBody } from "./execute-intent.ts";
const { safePath } = createRequire(import.meta.url)("./hash-ledger.mjs") as { safePath(file: string): string };

const record = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === "object" && !Array.isArray(value);
function haltExcerpt(reason: string) {
	let result = "", remaining = 1080;
	for (const point of reason.replace(/[\uD800-\uDFFF]/gu, "\uFFFD")) {
		const bytes = Buffer.byteLength(JSON.stringify(point)) - 2;
		if (bytes > remaining || result.length + point.length > 360) break;
		result += point;
		remaining -= bytes;
	}
	return result;
}
function readJson(file: string): unknown {
	try { return JSON.parse(readFileSync(file, "utf8")); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

export function earlyAnalysisReplayRole(cursor: ExecuteCursor) {
	const { action, loop } = cursor;
	if (cursor.halt || cursor.hostHalt || !loop || action.kind !== "launched" || action.role !== "reviewer")
		return;
	const prefix = `invoke-${cursor.invocation}${cursor.epoch ? `.e${cursor.epoch}` : ""}`;
	const base = `${prefix}.l${loop.number}`;
	if (loop.phase === "director" && loop.number > 1 &&
		["", ".g2", ".g3"].some(generation => action.key === `${base}${generation}.demand-observation`)) return "demand";
	const review = !loop.taskId && ["implementation", "review"].includes(loop.phase) &&
		(/\.review\.(?:director-prepare|independent-[A-Za-z0-9_.-]+-r[12])$/.test(action.key) ||
			(cursor.review?.generation ?? 1) > 1 && action.runId === null && action.key.endsWith(".review.director-synthesis"));
	if (review) return "review";
}

export function isEarlyReviewProducer(key: string, prefix: string) {
	return key.startsWith(prefix) && /^(?:director-prepare|independent-[A-Za-z0-9_.-]+-r[12])$/.test(key.slice(prefix.length));
}

export function earlyAnalysisReplayGap(cursor: ExecuteCursor, missionPath: string, missionId: string) {
	const kind = earlyAnalysisReplayRole(cursor);
	if (!kind) return;
	const prefix = `invoke-${cursor.invocation}${cursor.epoch ? `.e${cursor.epoch}` : ""}`;
	const loop = cursor.loop!.number;
	const base = `${prefix}.l${loop}`;
	// Demand can replay either advance form, but both use the one early replay allowance.
	const retryKeys = kind === "demand" ? [`${base}.advance.r1`, `${prefix}.l${loop - 1}.nextAdvance.r1`]
		: [`${base}.acceptance.gate.r1`];
	const mission = readJson(missionPath);
	if (!record(mission) || mission.id !== missionId || !Array.isArray(mission.workflowChildren))
		throw new Error(`Early ${kind} replay native mission identity mismatch.`);
	const children = mission.workflowChildren;
	const admitted = retryKeys.find(key => children.some(child => record(child) && child.key === key));
	if (admitted)
		return `early-${kind}-replay-gap: early-cut class B: ${admitted} was already admitted and cannot bind the current ${kind} originals.`;
}

class NativeSettlementError extends Error {
	readonly kind: "missing" | "conflict";

	constructor(kind: "missing" | "conflict") {
		super(kind === "missing" ? "Native settlement unavailable." : "Native settlement integrity failure: conflicting records.");
		this.kind = kind;
	}
}

export function readNativeSettlement(file: string, key: string, runId: string, agent: string) {
	if (!path.isAbsolute(file) || path.basename(file) !== "workflow-children.jsonl")
		throw new Error("Invalid native settlement path.");
	const settlements = readFileSync(safePath(file), "utf8").split("\n").flatMap(line => {
		try { return [JSON.parse(line)]; } catch { return []; }
	}).filter(entry => entry.type === "settle" && entry.key === key && entry.result?.runId === runId);
	if (!settlements.length) throw new NativeSettlementError("missing");
	const settled = settlements.at(-1)?.result;
	if (!record(settled) || !nativeSettlementMatchesAgent(settled, agent) ||
		settled.key !== undefined && settled.key !== key && settled.key !== runId ||
		settlements.some(entry => !isDeepStrictEqual(entry.result, settled)))
		throw new NativeSettlementError("conflict");
	return settled;
}

function readBoundStatus(root: string, admission: ReturnType<typeof readExecuteAdmission>["admission"]["association"],
	producer: { key: string; runId: string | null }, agent: string) {
	const mission = readJson(admission.missionPath);
	const family = pitakoAgentFamily(agent);
	const children = record(mission) && mission.id === admission.missionId && Array.isArray(mission.workflowChildren)
		? mission.workflowChildren.filter(child => child.key === producer.key &&
			(producer.runId === null || child.runId === producer.runId)) : [];
	const producerAgent = children[0]?.agent;
	const runId = children.length === 1 ? children[0].runId : undefined;
	const directories = children.length === 1 && Array.isArray(children[0].artifactPaths)
		? children[0].artifactPaths.filter((file: unknown): file is string =>
			typeof file === "string" && path.isAbsolute(file) && path.basename(file) === runId) : [];
	if (typeof runId !== "string" || directories.length !== 1 || !family || pitakoAgentFamily(producerAgent) !== family)
		throw new Error("Retained halt native producer or path integrity failure.");
	const directory = directories[0];
	const status = readJson(safePath(path.join(directory, "status.json")));
	if (!record(status) || status.runId !== runId || status.workflowKey !== producer.key ||
		status.cwd !== root || typeof status.parentWorkflowRunId !== "string" ||
		path.basename(status.parentWorkflowRunId) !== status.parentWorkflowRunId ||
		Array.isArray(status.steps) && status.steps.some(step => step?.agent !== producerAgent))
		throw new Error("Retained halt native status integrity failure.");
	return { status, directory, runId, agent: producerAgent,
		journal: path.join(path.dirname(directory), status.parentWorkflowRunId, "workflow-children.jsonl") };
}

function readBoundSettlement(...args: Parameters<typeof readBoundStatus>) {
	const { status, runId, journal, agent } = readBoundStatus(...args);
	return { timeoutMs: status.timeoutMs, result: readNativeSettlement(journal, args[2].key, runId, agent) };
}

function readHaltSettlement(...args: Parameters<typeof readBoundSettlement>) {
	return readBoundSettlement(...args).result;
}

function workerBaselineRequest(row: VerifiedStoreRecord, operation: "baseline" | "close",
	intent: VerifiedStoreRecord) {
	const body = row.body, request = record(body) && body.request;
	if (row.kind !== "operation" || !record(body) || body.operation !== operation || !record(request) ||
		row.opKey !== `operation:${request.key}` || row.seq >= intent.seq ||
		row.requestDigest !== canonicalDigest({operation, ...request}))
		throw new StoreError("execute-continuation-integrity", "Worker resume lacks its committed baseline operation.");
	return request;
}

export function workerFoldedResumeBinding(records: readonly VerifiedStoreRecord[], key: string) {
	const intent = records.find(row => row.opKey === `intent:${key}`);
	const saved = intent?.body;
	if (intent?.kind !== "intent" || !record(saved) || saved.key !== key ||
		typeof saved.attempt !== "number" || saved.attempt < 2) return;
	const priorKey = key.replace(/\.a\d+$/, `.a${saved.attempt - 1}`);
	const close = records.find(row => row.opKey === `operation:${priorKey}.close`);
	if (!close) return;
	const {gate, nextBaseline} = workerBaselineRequest(close, "close", intent);
	// The close records the raw report status; a verified pause can admit it as "continue".
	if (!record(nextBaseline) || !Object.values(nextBaseline).some(next =>
		record(next) && next.key === key && isDeepStrictEqual({...next, baseline: saved.baseline}, saved)) ||
		!record(gate) || (gate.workerStatus !== "continue" && gate.workerStatus !== "complete" && gate.workerStatus !== "gaps") ||
		!record(gate.checkpoint) || gate.checkpoint.key !== priorKey ||
		!record(gate.worker) || ![priorKey, `${priorKey}.c1`].includes(String(gate.worker.key)) ||
		typeof gate.worker.runId !== "string" || !gate.worker.runId)
		return;
	return { key, intent: {seq: intent.seq, digest: intent.digest},
		close: {seq: close.seq, digest: close.digest}, resumeRunId: gate.worker.runId };
}

export function workerResumeFromBaseline(records: readonly VerifiedStoreRecord[], key: string): string | undefined {
	const intent = records.find(row => row.opKey === `intent:${key}`);
	const saved = intent?.body;
	if (intent?.kind !== "intent" || !record(saved) || saved.key !== key) return;
	const baseline = records.find(row => row.opKey === `operation:${key}.baseline`);
	if (baseline) {
		const request = workerBaselineRequest(baseline, "baseline", intent);
		const packet = readContinuation(request.continuation);
		const attempt = record(packet) && packet.attempt;
		if (record(attempt) && attempt.key === key && typeof attempt.resume === "string" &&
			attempt.resume && isDeepStrictEqual(attempt.resumeAfter, saved.baseline))
			return attempt.resume;
		return;
	}
	// The speculative grouped baseline precedes revival; only the launch marker can bind a resume.
	const marker = records.find(row => row.opKey === `worker-resume:${key}`);
	if (!marker) return;
	const binding = workerFoldedResumeBinding(records, key);
	if (!binding || marker.kind !== "marker" || marker.seq <= intent.seq ||
		marker.requestDigest !== canonicalDigest(binding) || !isDeepStrictEqual(marker.body, binding))
		throw new StoreError("execute-continuation-integrity", "Worker resume marker differs from its committed baseline.");
	return binding.resumeRunId;
}

const reviewIntegrity = (reason: string) => new Error(`Integrated review validation integrity failure: ${reason}.`);
const rejectionKey = (key: string) => `review-rejection:${key}`;
const reviewRetryKey = (key: string) => `review-validation-retry:${key}`;

export function verifyIntegratedReviewChain(root: string, cursor: ExecuteCursor, missionPath: string) {
	const {action, loop} = cursor;
	if (!loop || loop.taskId || !["review", "compliance", "closing"].includes(loop.phase) ||
		action.kind !== "launched" || action.role !== "reviewer") return;
	const base = `invoke-${cursor.invocation}${cursor.epoch ? `.e${cursor.epoch}` : ""}.l${loop.number}`;
	const mission = readJson(missionPath);
	const trace = reviewSlot(action.key)?.correction || cursor.review?.slots.some(ref => reviewSlot(ref.key)?.correction) ||
		record(mission) && Array.isArray(mission.workflowChildren) &&
		mission.workflowChildren.some(child => typeof child.key === "string" && child.key.startsWith(`${base}.rv-`));
	if (!trace) return;
	try {
		const store = new PitakoStore(root, undefined, {root: cursor.root, storeId: cursor.storeId});
		const {records} = store.readRecords(`exec:${cursor.invocation}.e${cursor.epoch}`);
		if (records[cursor.head.seq - 1]?.digest !== cursor.head.hash)
			throw reviewIntegrity("saved review head is missing");
	} catch (error) {
		throw reviewIntegrity(error instanceof Error ? error.message : String(error));
	}
}

export function integratedReviewEvidence(root: string, association: CheckpointIntent["association"],
	records: readonly VerifiedStoreRecord[], base: string, prefix: string, input: { seq: number; digest: string }) {
	const gate = records.filter(row => ["", ".g2", ".g3"].some(generation =>
		row.opKey === `final-gate:${base}.acceptance${generation}.gate`)).at(-1);
	const selection = records[input.seq - 1];
	const mission = readJson(association.missionPath);
	if (!gate || gate.kind !== "final-gate" || selection?.digest !== input.digest ||
		selection.kind !== "operation" || (selection.body as { operation: string }).operation !== "selection" ||
		!record(mission) || mission.id !== association.missionId || !Array.isArray(mission.workflowChildren))
		throw reviewIntegrity("unbound review operation");
	const gateHead = { seq: gate.seq, hash: gate.digest };
	const isKey = (key: unknown): key is string => typeof key === "string" && key.startsWith(prefix) &&
		/^(?:director-prepare|director-synthesis|independent-[A-Za-z0-9][A-Za-z0-9_-]{0,28}-r[12])(?:\.c[12])?$/.test(key.slice(prefix.length));
	const inventory = mission.workflowChildren;
	const children = inventory.filter(child => isKey(child.key));
	if (new Set(children.map(child => child.key)).size !== children.length)
		throw reviewIntegrity("ambiguous review producer");
	const rejected = new Map<string, { key: string; runId: string; digest: string; violations: ReturnType<typeof correction.boundViolations> }>();
	const retries = new Set<string>();
	const publishers = new Map<string, { key: string; runId: string; agent: string }>();
	const sources = new Map<string, Record<string, any>>();
	const exact = (key: string, runId: string, agent: string) => {
		const child = inventory.find(item => item.key === key && item.runId === runId);
		const status = readBoundStatus(root, association, { key, runId }, agent);
		if (!child || child.agent !== agent || status.status.parentWorkflowRunId !== child.workflowRunId ||
			!Array.isArray(status.status.steps) || status.status.steps.length !== 1)
			throw reviewIntegrity(`wrong native producer for ${key}`);
		const result = readNativeSettlement(status.journal, key, runId, agent);
		const step = status.status.steps[0];
		if (!Array.isArray(result.results) || result.results.length !== 1 || !record(step) ||
			![result, result.results[0], step].every(row => !row.agent || row.agent === agent))
			throw reviewIntegrity(`native settlement identity differs for ${key}`);
		return { result: result as Record<string, any> & { results: Record<string, any>[] }, status: status.status, step, child };
	};
	function read(key: string, runId: string) {
		const cached = sources.get(key);
		if (cached?.runId === runId) return cached;
		const agent = pitakoReviewerAgent(key);
		if (!agent) throw reviewIntegrity(`unknown reviewer for ${key}`);
		const {result, status, step} = exact(key, runId, agent);
		const lane = {key, agent};
		const slot = reviewSlot(key)!;
		let lineage: string[] | undefined;
		if (!result.ok && (!slot.correction || slot.correction === 1 || retries.has(slot.logicalKey))) {
			const preparation = slot.logicalKey === `${prefix}director-synthesis` ? children.filter(child =>
				reviewSlot(child.key)!.logicalKey === `${prefix}director-prepare` && !rejected.has(child.key)) : [];
			const prepared = preparation.length === 1 ? preparation[0] : undefined;
			const value = prepared && read(prepared.key, prepared.runId).structuredOutput;
			if (prepared && (value?.status !== "ready" ||
				reviewAnalysisContract("execute", "evidence-contract").violations(value, "prepare", prepared.key).length))
				throw reviewIntegrity("unproved preparation predecessor for synthesis");
			const ids = reviewPredecessorKeys(key, prefix, prepared?.key)?.map(predecessor =>
				predecessor === prepared?.key ? prepared.runId : rejected.get(predecessor)?.runId);
			if (ids?.every((id): id is string => typeof id === "string" && !!id)) lineage = ids;
		}
		const normalized = normalizeReviewResumeLineage(result, lineage, correction);
		const structured = ![result, ...result.results, step].some(row => row.nativeBarrier || row.nativeFailure) &&
			correction.isStructuredOutputRejection(normalized, lane);
		if (structured) {
			if (status.state !== "failed" || settledBarrier(status) || status.nativeBarrier || status.nativeFailure ||
				!correction.isStructuredOutputRejection({
					...normalized, ...status, error: result.error, results: [{...result.results[0], ...step}],
				}, lane)) throw reviewIntegrity(`structured-output status differs for ${key}`);
		} else {
			if (status.state !== "complete" || step.exitCode !== 0 || !reviewValidationSuccess(result, key, agent) ||
				!reviewValidationSuccess({...result, results: [{...result.results[0], ...step}]}, key, agent))
				throw reviewIntegrity(`unconfirmed, blocked or unpublished native settlement for ${key}`);
			const file = safePath(result.results[0].savedOutputPath);
			const body = readJson(file);
			if (body === undefined || canonicalDigest(body) !== canonicalDigest(result.structuredOutput) ||
				canonicalDigest(body) !== canonicalDigest(step.structuredOutput) ||
				!children.some(child => child.key === key && child.runId === runId && child.artifactPaths?.includes(file)))
				throw reviewIntegrity(`changed or missing publication for ${key}`);
		}
		sources.set(key, result);
		return result;
	}
	function evidence(key: string, runId: string) {
		const result = read(key, runId);
		const ref = {key, runId};
		if (!result.ok) {
			const error: string = result.results[0].error ?? result.error;
			const receipt = reviewStructuredRejection(key, runId, result.agent, error, sha256);
			return {...ref, digest: canonicalDigest(receipt),
				violations: [{rule: "structured-output" as const, ids: [key]}], receipt};
		}
		const logical = reviewSlot(key)!.logicalKey;
		const phase = logical.endsWith("director-prepare") ? "prepare" :
			logical.endsWith("director-synthesis") ? "synthesis" : "independent";
		const findingIds = phase === "synthesis" ? children.filter(child =>
			child.key.startsWith(`${prefix}independent-`) && !rejected.has(child.key)).flatMap(child =>
			read(child.key, child.runId).structuredOutput.findings.map((_: unknown, i: number) =>
				`${reviewSlot(child.key)!.logicalKey.slice(`${prefix}independent-`.length)}-${i + 1}`)) : undefined;
		const violations = correction.boundViolations(reviewAnalysisContract("execute", "evidence-contract")
			.violations(result.structuredOutput, phase, key, findingIds));
		return violations.length ? {...ref, digest: canonicalDigest(result.structuredOutput), violations} : undefined;
	}
	function publisher(key: string) {
		const matches = inventory.filter(child => child.key === key);
		const child = matches[0];
		if (matches.length !== 1 || child.agent !== "pitako.loop-verify-selection" ||
			typeof child.workflowRunId !== "string" || !/^[a-f0-9-]{36}$/.test(child.workflowRunId))
			throw reviewIntegrity(`missing or mismatched publisher for ${key}`);
		return child;
	}
	function verifyPublisher(row: VerifiedStoreRecord, bound: { key: string; workflowRunId: string }, key: string) {
		const child = publisher(key);
		if (bound?.key !== key || bound.workflowRunId !== child.workflowRunId || !child.runId)
			throw reviewIntegrity(`changed publisher for ${key}`);
		const {result, status, step} = exact(key, child.runId, child.agent);
		const receipt = JSON.parse(typeof result.output === "string" ? result.output.trim().split("\n").at(-1)! : "null");
		if (status.state !== "complete" || step.exitCode !== 0 || !result.ok ||
			[result, ...result.results, step].some(item => settledBarrier(item) || item.error || item.timedOut ||
				item.terminalOutcome || item.outputSaveError || item.metadataSaveError || item.exitCode && item.exitCode !== 0) ||
			receipt?.head?.seq !== row.seq || receipt.head.hash !== row.digest)
			throw reviewIntegrity(`unconfirmed publisher for ${key}`);
		publishers.set(key, {key, runId: child.runId, agent: child.agent});
	}
	for (const row of records.slice(gate.seq)) {
		const body = row.body as any;
		const key = body?.rejected?.key;
		if (typeof key === "string" && isKey(key) && row.opKey.startsWith("review-rejection:")) {
			const expected = evidence(key, body.rejected.runId);
			if (!expected || row.kind !== "marker" || row.opKey !== rejectionKey(key) ||
				canonicalDigest(body.input) !== canonicalDigest(input) || canonicalDigest(body.gate) !== canonicalDigest(gateHead) ||
				row.requestDigest !== canonicalDigest(body) || canonicalDigest(body.rejected) !== canonicalDigest(expected))
				throw reviewIntegrity(`changed marker for ${key}`);
			verifyPublisher(row, body.publisher, reviewValidationPublisher(base, key));
			rejected.set(key, expected);
		}
		const logical = body?.successor && reviewSlot(body.successor)?.logicalKey;
		if (logical && isKey(logical) && row.opKey.startsWith("review-validation-retry:")) {
			const ref = rejected.get(`${logical}.c1`);
			const old = records[row.seq - 2];
			const halt = ref && validationHalt("Review", correction.renderViolations(ref.violations),
				{seq: old.seq, hash: old.digest}, input, ref);
			if (!halt || row.kind !== "marker" || row.opKey !== reviewRetryKey(logical) ||
				old.opKey !== rejectionKey(`${logical}.c1`) || canonicalDigest(body.input) !== canonicalDigest(input) ||
				body.successor !== `${logical}.c2` || canonicalDigest(halt) !== canonicalDigest(body.halt) ||
				row.requestDigest !== canonicalDigest(body))
				throw reviewIntegrity(`changed validation retry for ${logical}`);
			verifyPublisher(row, body.publisher, reviewValidationPublisher(base, ref!.key, true));
			retries.add(logical);
		}
	}
	for (const child of children) {
		const slot = reviewSlot(child.key)!;
		if (slot.correction && !rejected.has(slot.logicalKey) ||
			slot.correction === 2 && (!rejected.has(`${slot.logicalKey}.c1`) || !retries.has(slot.logicalKey)))
			throw reviewIntegrity(`missing predecessor marker for ${child.key}`);
	}
	return { gate, gateHead, children, rejected, retries, publishers, evidence, read, publisher, exact, inventory };
}

function retainedIntegratedReview(root: string, cursor: ExecuteCursor, association: CheckpointIntent["association"]) {
	const {action, loop} = cursor;
	if (!loop || loop.taskId || !["review", "compliance", "closing"].includes(loop.phase) || cursor.hostHalt ||
		action.kind !== "launched" || action.role !== "reviewer") return;
	const rootKey = `invoke-${cursor.invocation}${cursor.epoch ? `.e${cursor.epoch}` : ""}`;
	const prefix = reviewLaunchPrefix(rootKey, loop.number, cursor.review?.generation ?? 1);
	const base = `${rootKey}.l${loop.number}`;
	const store = new PitakoStore(root, undefined, {root: cursor.root, storeId: cursor.storeId});
	const {records, head} = store.readRecords(`exec:${cursor.invocation}.e${cursor.epoch}`);
	const hasMarkers = records.some(row => row.opKey.startsWith(`review-rejection:${prefix}`));
	const reviewAction = action.key.startsWith(prefix) && reviewSlot(action.key);
	for (let generation = 1; generation < (cursor.review?.generation ?? 1); generation++) {
		const retired = reviewLaunchPrefix(rootKey, loop.number, generation);
		if (records.some(row => row.opKey.startsWith(`review-rejection:${retired}`)))
			integratedReviewEvidence(root, association, records, base, retired, action.input);
	}
	if (!hasMarkers && !reviewAction && !cursor.review?.slots.some(ref => reviewSlot(ref.key)?.correction)) return;
	const history = integratedReviewEvidence(root, association, records, base, prefix, action.input);
	const {gate, children, rejected, retries, publishers, inventory} = history;
	for (const key of new Set([action.key, ...(cursor.review?.slots ?? []).map(ref => ref.key), ...children.map(child => child.key)])) {
		if (!key.startsWith(prefix)) continue;
		const slot = reviewSlot(key);
		if (slot?.correction && !rejected.has(slot.logicalKey) ||
			slot?.correction === 2 && (!rejected.has(`${slot.logicalKey}.c1`) || !retries.has(slot.logicalKey)))
			throw reviewIntegrity(`missing marker for the retained ${key}`);
		for (const retry of [false, true]) {
			const publisher = reviewValidationPublisher(base, key, retry);
			if (!publishers.has(publisher) && inventory.some(child => child.key === publisher))
				throw reviewIntegrity(`missing marker for ${publisher}`);
		}
	}
	if (!reviewAction || cursor.halt && cursor.halt.stage !== "validation-exhausted" ||
		records.some(row => row.opKey === `review-originals:${base}.reviewOriginals`)) return;
	let correctable = hasMarkers;
	if (!correctable) for (const child of children) {
		if (!child.runId) continue;
		try { if (history.evidence(child.key, child.runId)) correctable = true; }
		catch { /* A barrier alone stays on the ordinary review replay route. */ }
	}
	if (!correctable) return;

	const originals = children.filter(child => !rejected.has(child.key)).map(child => history.read(child.key, child.runId));
	for (const ref of [...cursor.review?.slots ?? [], action]) {
		if (!ref.key.startsWith(prefix)) continue;
		const original = originals.find(item => item.key === ref.key);
		const source = rejected.get(ref.key) ?? original;
		if (ref.runId && ref.runId !== source?.runId ||
			"digest" in ref && ref.digest && ref.digest !== (rejected.get(ref.key)?.digest ??
				(original ? canonicalDigest(original.structuredOutput) : null)))
			throw reviewIntegrity(`cursor original differs for ${ref.key}`);
	}
	const verifierBase = `${prefix}verify-synthesis`;
	let verifier = inventory.find(child => child.key === verifierBase);
	for (let retry = 1; verifier; retry++) {
		const next = inventory.find(child => child.key === `${verifierBase}.store.r${retry}`);
		if (!next) break;
		verifier = next;
	}
	let reviewAccess;
	if (verifier) {
		const {result, status, step} = history.exact(verifier.key, verifier.runId, verifier.agent);
		const failure = () => reviewIntegrity("settled review access receipt changed or unavailable");
		if (!result.ok || status.state !== "complete" || settledBarrier(result))
			throw failure();
		const response = JSON.parse(String(result.output));
		// A clean store-busy settlement has no receipt. Review replays its existing verifier retry.
		const busy = !settledBarrier(status) && step.exitCode === 0 &&
			typeof result.output === "string" && Buffer.byteLength(result.output) <= EXECUTE_TRANSPORT_MAX &&
			reviewVerifierStoreFailure({ ...result, agent: verifier.agent }, response, pitakoAgentFamily, [status, step])
				?.code === "store-busy";
		if (!busy) {
			const gate = `${prefix}synthesis`;
			const request = {missionPath: association.missionPath, namespace: `execute-${cursor.invocation}`, gate};
			const access = checkReceipt(request, root);
			const reports = originals.filter(ref => ref.key.startsWith(`${prefix}independent-`));
			if (access.status !== "verified" || access.receipt?.store?.storeId !== cursor.storeId ||
				response.receipt?.digest !== access.receipt?.digest || reports.length !== 4 || access.items?.length !== reports.length ||
				access.items.some(({id, path}) => !reports.some(ref => id === `${ref.key}.v1.a1` && path === ref.results[0].savedOutputPath)))
				throw failure();
			reviewAccess = {...result, key: verifier.key};
		}
	}
	return {head, gate: readExecuteReviewGate(root, cursor, gate), originals,
		rejected: [...rejected.values()].map(ref => {
			const row = records.find(row => row.opKey === rejectionKey(ref.key))!;
			return {ref, head: {seq: row.seq, hash: row.digest}};
		}), retries: [...retries], publishers: [...publishers.values()], reviewAccess};
}

export function verifyComplianceRenewal(root: string, association: Parameters<typeof readBoundSettlement>[1],
	base: string, producer: { key: string; runId: string }, logicalKey = producer.key,
	retiredKey = (key: string) => key) {
	const prefix = base.slice(0, -".compliance".length);
	const keys = [base, `${prefix}.g2.compliance`, `${prefix}.g3.compliance`];
	const index = keys.indexOf(logicalKey);
	let deadline = 0;
	if (index < 1) throw new Error("Invalid compliance renewal key.");
	for (const key of keys.slice(0, index + 1)) {
		const prior = key !== logicalKey;
		const { result, timeoutMs } = readBoundSettlement(root, association,
			{ key: prior ? retiredKey(key) : producer.key, runId: prior ? null : producer.runId }, "pitako.reviewer");
		const entries = [result, ...(Array.isArray(result.results) ? result.results.filter(record) : [])];
		if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs <= deadline ||
			timeoutMs > 86400000 || settledBarrier(result) ||
			entries.some(entry => entry.state === "cancelled" || record(entry.terminalOutcome) &&
				["cancelled", "stopped", "budget_exhausted"].includes(String(entry.terminalOutcome.reason))) ||
			(prior && !entries.some(entry => entry.timedOut === true ||
				record(entry.terminalOutcome) && entry.terminalOutcome.reason === "timeout")))
			throw new Error("Compliance renewal lacks exact terminal timeout and raised deadline evidence.");
		deadline = timeoutMs;
	}
	return deadline;
}

function nativeHaltWitness(native: Record<string, unknown>, key: string, agent: string) {
	const cause = settledBarrier(native);
	if (typeof native.runId === "string" && cause && !["running", "queued", "pending"].includes(cause))
		// The verified settlement names the producer's actual role agent.
		return { ref: { key, runId: native.runId, agent: typeof native.agent === "string" ? native.agent : agent }, cause, originalDigest: canonicalDigest(native) };
}

function readCheckpointWitness(root: string, missionPath: string, missionId: string,
	producer: { key: string; runId: string }, binding: string) {
	const mission = readJson(missionPath);
	const runs = record(mission) && mission.id === missionId && Array.isArray(mission.runs)
		? mission.runs.filter(run => run.runId === producer.runId && run.mode === "workflow") : [];
	const directory = runs.length === 1 && runs[0].asyncDir;
	if (typeof directory !== "string" || !path.isAbsolute(directory) || path.basename(directory) !== producer.runId ||
		!/^inspect-initial(?:\.r[12])?$/.test(producer.key))
		throw new Error("Checkpoint observation native workflow integrity failure.");
	const status = readJson(safePath(path.join(directory, "status.json")));
	if (!record(status) || status.runId !== producer.runId || status.cwd !== root ||
		!record(status.workflowGraph) || status.workflowGraph.runId !== producer.runId ||
		!Array.isArray(status.workflowGraph.nodes) || !status.workflowGraph.nodes.some(node =>
			node.kind === "host-step" && node.id === producer.key &&
			node.hostStep?.verdict === "pass" && node.hostStep.reportPath === `${producer.key}.log`))
		throw new Error("Checkpoint observation native host step integrity failure.");
	// Native artifact placement is session, project, or temp. Use only the
	// exact named report of this receipted root, never a newer inspection.
	const locations = new Set([
		path.join(root, ".pi/subagents/artifacts"),
		path.join(path.dirname(path.dirname(directory)), "artifacts"),
		...(typeof status.sessionId === "string" && path.isAbsolute(status.sessionId)
			? [path.join(path.dirname(status.sessionId), "subagent-artifacts")] : []),
	]);
	const logs = [...locations].flatMap(location => {
		const file = safePath(path.join(location, "outputs", producer.runId, "host", `${producer.key}.log`));
		try {
			const info = statSync(file);
			if (!info.isFile() || info.size > 61440) throw new Error("Checkpoint observation native log integrity failure.");
			return [readFileSync(file, "utf8")];
		} catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
	});
	const originals = logs[0]?.split("\n").filter(line => line.startsWith("{"));
	if (logs.length !== 1 || originals?.length !== 1 || Buffer.byteLength(originals[0]!) > 4096)
		throw new Error("Checkpoint observation native original missing, ambiguous or invalid.");
	const value = JSON.parse(originals[0]!);
	if (value.version !== 1 || value.binding !== binding || !record(value.checkpointObservation))
		throw new Error("Checkpoint observation native admission integrity mismatch.");
	return value.checkpointObservation;
}

/** Small halt witnesses from the verified prefix, not a new source of replay inputs. */
export function retainedExecuteHalt(root: string, value: ExecuteCursor) {
	const closing = !value.halt && !value.hostHalt && value.loop && value.action.kind === "launched" &&
		value.action.role === "reviewer" && (executeAnalysisSlot(value.action.key)?.role === "compliance" ||
			value.loop.phase === "closing" && value.action.runId && reviewSlot(value.action.key)?.logicalKey.endsWith(".director-synthesis"));
	if (!value.halt && !closing) return;
	const { cursor, records, admission } = readExecuteAdmission(root, value);
	const { halt, loop, action } = cursor;
	const last = cursor.inFlight.at(-1);
	if (halt?.stage === "checkpoint-witness" && last?.role === "host-observation" && loop?.attempt?.intent) {
		const pointer = loop.attempt.intent;
		const row = records[pointer.seq - 1];
		const intent = row?.kind === "intent" && row.digest === pointer.digest ? row.body as ExecuteIntentBody : null;
		if (!intent) throw new Error("Checkpoint observation intent integrity failure.");
		const ref = { key: last.key, runId: last.runId };
		const witness = readCheckpointWitness(root, admission.association.missionPath, admission.association.missionId,
			ref, cursor.admissionBinding);
		const reason = checkpointWitnessIssue(witness, intent);
		if (!reason) throw new Error("Checkpoint observation native original integrity failure.");
		return { conflict: { reason: haltExcerpt(reason), ref, originalDigest: canonicalDigest(witness) } };
	}
	if (halt?.stage === "native-settlement") {
		const producer = cursor.inFlight.at(-1);
		if (!producer) throw new Error("Barrier lacks its exact native producer.");
		const { key, runId, role } = producer;
		const agent = `pitako.${role}`;
		const native = nativeHaltWitness(readHaltSettlement(root, admission.association, { key, runId }, agent), key, agent);
		if (native) return { native };
		throw new Error("Native barrier settlement integrity failure.");
	}
	if (closing && loop && action.kind === "launched") {
		const checkoutKey = `invoke-${cursor.invocation}${cursor.epoch ? `.e${cursor.epoch}` : ""}.l${loop.number}.checkout`;
		const attempt = (key: string) => key === checkoutKey ? 0 :
			key.startsWith(`${checkoutKey}.r`) && /^[1-9]\d*$/.test(key.slice(checkoutKey.length + 2))
				? Number(key.slice(checkoutKey.length + 2)) : NaN;
		// A new root's status lookup cannot resolve the prior workflow's key to a run ID.
		const checkouts = new Map<number, { key: string; runId: string }>();
		function remember(key: string, runId: string) {
			const index = attempt(key);
			if (!Number.isSafeInteger(index)) return;
			if (checkouts.has(index) && checkouts.get(index)!.runId !== runId)
				throw new Error(`Closing producer identity changed for ${key}.`);
			checkouts.set(index, { key, runId });
		}
		const mission = readJson(admission.association.missionPath);
		const analyses: { key: string; runId: string; agent: unknown }[] = [];
		if (record(mission) && mission.id === admission.association.missionId && Array.isArray(mission.workflowChildren))
			for (const child of mission.workflowChildren) {
				if (!record(child) || typeof child.key !== "string" || typeof child.runId !== "string") continue;
				if (child.agent === "pitako.checkout-observer")
					remember(child.key, child.runId);
				if (child.key === action.key && (action.runId === null || child.runId === action.runId))
					analyses.push({ key: child.key, runId: child.runId, agent: child.agent });
			}
		const closingAnalysis = analyses.length === 1 && pitakoAgentFamily(analyses[0]?.agent) === "reviewer"
			? analyses[0] : undefined;
		for (const ref of cursor.inFlight)
			if (ref.role === "checkout-observer") remember(ref.key, ref.runId);
		let next = 0, latest = -1;
		while (checkouts.has(next)) next++;
		for (const index of checkouts.keys()) latest = Math.max(latest, index);
		const checkout = checkouts.get(latest);
		function settlement(key: string, runId: string | null, agent: string) {
			try {
				return readHaltSettlement(root, admission.association, { key, runId }, agent);
			} catch {
				// Before settlement, missing evidence is normal. A reported terminal barrier must match a witness.
				return undefined;
			}
		}
		const agent = "pitako.checkout-observer";
		function checkoutEvidence(ref: { key: string; runId: string }) {
			try {
				const { status, directory, runId, journal, agent: producerAgent } = readBoundStatus(root, admission.association, ref, agent);
				try {
					return { result: readNativeSettlement(journal, ref.key, runId, producerAgent) };
				} catch (error) {
					if (error instanceof NativeSettlementError) {
						if (error.kind !== "missing") throw error;
					} else if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
					// Without a settlement, bound checkout stdout can still identify a committed publication.
					const step = Array.isArray(status.steps) && status.steps.length === 1 ? status.steps[0] : null;
					const process = step?.externalProcess;
					const stdout = process?.stdoutPath;
					if (status.state !== "complete" || step?.agent !== agent || step.runner?.type !== "external-cli" ||
						step.error || step.stopped || step.interrupted || step.timedOut || step.outputSaveError ||
						step.artifactOutputSaveFailed || step.metadataSaveError || step.transcriptError ||
						process?.exitCode !== 0 || process.processSignal ||
						typeof stdout !== "string" || path.dirname(stdout) !== directory) return;
					const file = safePath(stdout), stat = statSync(file);
					if (stat.isFile() && stat.size <= 61440) return { stdout: readFileSync(file, "utf8") };
				}
			} catch (error) {
				if (error instanceof NativeSettlementError) throw error;
				// A checkout may not have settled or published yet.
			}
		}
		const latestEvidence = checkout && checkoutEvidence(checkout);
		const latestSettlement = latestEvidence?.result;
		const producers = [{ key: checkout?.key ?? checkoutKey, runId: checkout?.runId ?? null, agent },
			...(action.runId ? [{ key: action.key, runId: action.runId, agent: "pitako.reviewer" }] : [])];
		const closingBarriers = producers.flatMap(({ key, runId, agent }) => {
			const result = agent === "pitako.checkout-observer" ? latestSettlement : settlement(key, runId, agent);
			const witness = result && nativeHaltWitness(result, key, agent);
			return witness ? [witness] : [];
		});
		const scope = `exec:${cursor.invocation}.e${cursor.epoch}`;
		// A retry after a lost save can itself fail after an earlier attempt reported COMMIT.
		const publisher = [...checkouts.entries()].sort(([a], [b]) => b - a).map(([, ref]) => ref).find(ref => {
			const evidence = ref === checkout ? latestEvidence : checkoutEvidence(ref);
			const result = evidence?.result;
			if (result && (result.ok !== true || settledBarrier(result) || result.state !== undefined || result.terminalOutcome ||
				!Array.isArray(result.results) || result.results.length !== 1 || result.results[0]?.exitCode !== 0)) return false;
			const output = result?.output ?? evidence?.stdout;
			if (typeof output !== "string" || Buffer.byteLength(output) > 61440) return false;
			try {
				const receipt = JSON.parse(output);
				const head = receipt?.store?.head, references = receipt?.store?.P?.preview?.closeReferences;
				return receipt?.ok === true && receipt.version === 1 && receipt.root === root &&
					receipt.commonDir === admission.association.commonDir && receipt.store.storeId === cursor.storeId &&
					Number.isSafeInteger(head?.seq) && head.seq > action.input.seq && /^[a-f0-9]{64}$/.test(head.hash) &&
					(head.seq > cursor.head.seq || records[head.seq - 1]?.digest === head.hash) &&
					Array.isArray(references) && references.some(ref => ref?.loop === loop.number &&
						ref.scope === scope && ref.seq === head.seq && ref.digest === head.hash);
			} catch {
				return false;
			}
		});
		return { closingCheckout: { ref: checkout ?? null, nextKey: next ? `${checkoutKey}.r${next}` : checkoutKey,
			settled: !!latestSettlement, ...(publisher ? { publisher } : {}) },
			...(closingAnalysis ? { closingAnalysis } : {}),
			...(closingBarriers.length ? { closingBarriers } : {}) };
	}
	if (halt?.stage === "plan-conflict" && last?.role === "execution-inspector") {
		const ref = { key: last.key, runId: last.runId };
		const native = readHaltSettlement(root, admission.association, ref, "pitako.execution-inspector");
		const reason = inspectorConflictReason(native, isDeepStrictEqual);
		if (!reason) throw new Error("Inspector conflict native original integrity failure.");
		return { conflict: { reason: haltExcerpt(reason), ref,
			originalDigest: canonicalDigest({ value: native.structuredOutput,
				...(native.output === undefined ? {} : { output: native.output }) }) } };
	}
	if (halt?.stage === "plan-conflict" && action.kind === "launched" &&
		action.role === "execution-director" && action.runId) {
		const ref = { key: action.key, runId: action.runId };
		const native = readHaltSettlement(root, admission.association, ref, "pitako.execution-director");
		const reason = planConflictReason(native.structuredOutput, native, ref.runId, isDeepStrictEqual, ref.key);
		if (reason) return { conflict: { reason, ref,
			originalDigest: canonicalDigest({ ...(native.structuredOutput === undefined ? {} : { value: native.structuredOutput }),
				...(native.output === undefined ? {} : { output: native.output }) }) } };
	}
	if (halt && ["backlog-conflict", "view-overflow"].includes(halt.stage)) {
		const producer = [...cursor.inFlight].reverse().find(ref => ref.role === "loop-io");
		if (!producer) throw new Error(`${halt.stage} native producer integrity failure.`);
		const ref = { key: producer.key, runId: producer.runId };
		const native = readHaltSettlement(root, admission.association, ref, "pitako.loop-io");
		const line = typeof native.output === "string" ? native.output.trim().split("\n").at(-1) : undefined;
		if (!line || Buffer.byteLength(line) > 61440)
			throw new Error(`${halt.stage} native receipt integrity failure.`);
		const receipt = JSON.parse(line);
		if (halt.stage === "view-overflow" && receipt?.overflowAdmission && cursor.backlogDigest === null) {
			const { head, storeId, associationDigest, topicId, key } = receipt.overflowAdmission;
			const operation = records[cursor.head.seq - 1];
			if (!isDeepStrictEqual(head, cursor.head) || storeId !== cursor.storeId ||
				associationDigest !== cursor.associationDigest || topicId !== cursor.boardTopicId ||
				operation?.opKey !== `operation:${key}` || ref.key.replace(/\.r\d+$/, "") !== key)
				throw new Error("Board overflow committed admission integrity mismatch.");
		}
		const reason = halt.stage === "view-overflow" ? viewOverflowReason(receipt) :
			receipt?.error === "loop-io" && typeof receipt.reason === "string" && receipt.reason.startsWith("backlog-conflict:")
				? receipt.reason : null;
		if (reason) return { conflict: { reason: haltExcerpt(reason), ref, originalDigest: canonicalDigest(receipt) } };
	}
	if (halt?.stage === "checkpoint-integrity") {
		const producer = [...cursor.inFlight].reverse().find(ref => ref.role === "checkpoint-sealer" ||
			ref.role === "loop-io" && /\.close(?:\.r\d+)?$/.test(ref.key));
		if (producer) {
			const native = readHaltSettlement(root, admission.association, producer, `pitako.${producer.role}`);
			// The halt names the producer's actual role agent, as the workflow recorded it.
			const ref = { key: producer.key, runId: producer.runId, agent: native.agent };
			if (native.ok !== true || typeof native.output !== "string" || Buffer.byteLength(native.output) > 61440)
				throw new Error("Checkpoint halt native receipt integrity failure.");
			const receipt = JSON.parse(native.output.trim().split("\n").at(-1)!);
			const observed = producer.role === "checkpoint-sealer" ? receipt :
				receipt.projection?.steps.find((step: { operation: string }) => step.operation === "seal")?.result.receipt;
			if (observed?.outcome === "mismatch" && Array.isArray(observed.paths))
				return { checkpoint: { reason: checkpointMismatchReason(observed.paths), ref,
					originalDigest: canonicalDigest(observed) } };
			throw new Error("Checkpoint halt native original integrity failure.");
		}
	}
	if (!halt || !loop || action.kind !== "pending") return;
	if (halt.stage === "semantic-block" && loop.phase === "implementation" && loop.outcome === "blocked") {
		const close = records.find(row => row.seq === action.input.seq && row.digest === action.input.digest);
		const body = close?.body as { operation?: string; request: { key: string; gate: Parameters<typeof readWorkerOriginal>[0] } } | undefined;
		if (close?.kind !== "operation" || body?.operation !== "close") return;
		const input = body.request.gate;
		const receipt = [...records].reverse().find(row => row.kind === "marker" &&
			(row.body as { key?: string }).key === `${body.request.key}.gate`);
		const gate = (receipt?.body as { workerOriginal?: ReturnType<typeof readWorkerOriginal>;
			result?: { receipt?: { mutated: boolean; stalled: boolean; gates: { id: string; status: string; logRef: string; tail: string }[] } } } | undefined);
		const saved = gate?.workerOriginal;
		const original = readWorkerOriginal(input, false);
		if (!saved) throw new Error("Blocked worker committed gate original is missing.");
		const worker = original.value;
		if (!isDeepStrictEqual(saved.reference, original.reference) ||
			worker.status !== "blocked" || typeof worker.work !== "string" ||
			!Array.isArray(worker.remaining) || !worker.remaining.every(item => typeof item === "string"))
			throw new Error("Blocked worker native original integrity mismatch.");
		const observed = gate?.result?.receipt;
		const diagnosis = observed?.mutated ? "Gate commands mutated the candidate."
			: observed?.stalled ? "Three consecutive non-improving attempts; return the task to the director."
			: observed?.gates.filter(entry => entry.status !== "pass").map(entry =>
				`${entry.id}: ${entry.status}; ${entry.logRef}; ${entry.tail.slice(0, FOLDED_GATE_TAIL_MAX)}`).join("\n") ||
				worker.remaining.join("; ") || worker.work;
		const { sha256: digest, ...ref } = original.reference;
		// The root applies the same excerpt rule as ordinary worker admission.
		return { worker: { diagnosis: diagnosis.slice(0, 360), ref: { ...ref, digest } } };
	}
	if (halt.stage === "needs-decision") {
		const key = `invoke-${cursor.invocation}${cursor.epoch ? `.e${cursor.epoch}` : ""}.l${loop.number}.settlement`;
		const settled = [...records].reverse().find(row => row.kind === "marker" &&
			(row.body as { key?: string }).key === key);
		const needsDecision = (settled?.body as { result?: { needsDecision?: unknown } } | undefined)?.result?.needsDecision;
		if (record(needsDecision)) return { needsDecision };
	}
	if (["repeat-acceptance", "environment"].includes(halt.stage) && action.op === "gate") {
		const producer = cursor.inFlight.find(ref => ref.role === "loop-io" &&
			ref.key.replace(/\.r\d+$/, "") === (cursor.action.kind === "pending" && cursor.action.opKey));
		if (!producer) throw new Error("Final acceptance halt native producer integrity failure.");
		const native = readHaltSettlement(root, admission.association, producer, "pitako.loop-io");
		if (!native.ok || typeof native.output !== "string" || Buffer.byteLength(native.output) > 61440)
			throw new Error("Final acceptance halt native receipt integrity failure.");
		const saved = JSON.parse(native.output.trim().split("\n").at(-1)!);
		const { finalGate: _ref, storeId: _id, receiptDigest: _digest, ...inline } = saved;
		const gate = saved.receipt ?? inline;
		const final = records.find(row => row.opKey === `final-gate:${action.opKey}`);
		const finalBody = final?.body as { receiptDigest: string } | undefined;
		if (final?.kind !== "final-gate" || finalBody?.receiptDigest !== canonicalDigest(gate))
			throw new Error("Final acceptance halt gate record integrity mismatch.");
		type Selection = { operation: string; request: { key: string; apply?: { key: string } } };
		const selection = [...records].reverse().find(row => {
			if (row.kind !== "operation" || row.seq >= final.seq) return false;
			const { operation, request } = row.body as Selection;
			return operation === "selection" &&
				request.apply?.key.replace(/\.selection(?:\.d1|\.c2)?$/, ".acceptance.gate") === action.opKey;
		});
		const selectionBody = selection?.body as Selection | undefined;
		const selectionReceipt = records.find(row => row.kind === "receipt" && row.seq > action.input.seq &&
			(row.body as { key?: string }).key === selectionBody?.request?.key);
		const receipt = selectionReceipt?.body as { result?: { steps: { operation: string;
			result: { acceptance?: { id: string; exception?: { humanRef: number } }[] } }[] } } | undefined;
		const acceptance = receipt?.result?.steps.find(step => step.operation === "apply")?.result.acceptance;
		if (selectionBody?.operation !== "selection" || !acceptance || !Array.isArray(gate.gates) || !Array.isArray(gate.view?.posts))
			throw new Error("Final acceptance halt lacks its exact gate or selection original.");
		const failed = gate.gates.filter((result: { id: string; status: string; exit: number }) => {
			const exception = acceptance.find(command => command.id === result.id)?.exception;
			return !(exception && gate.view.posts.some((post: { type: string; id: number }) =>
				post.type === "HUMAN" && post.id === exception.humanRef)) &&
				(halt.stage === "environment" ? ["timeout", "error"].includes(result.status) :
					result.status !== "pass" || result.exit !== 0);
		});
		const results = failed.map((result: { id: string; status: string; logRef: string }) =>
			`${result.id}: ${result.status} (${result.logRef})`).join("; ");
		return { acceptance: { reused: gate.reused, ...(gate.rerunOf ? { rerunOf: gate.rerunOf } : {}),
			results: results.slice(0, 360) } };
	}
}

/** Only read-only originals already referenced by this invocation's current loop. */
export function retainedAnalyses(root: string, source: string, digest: string, context: unknown) {
	return retainedProjection(root, source, digest, context)?.originals ?? [];
}

/** Preliminary inert originals, independently compared by native admission. */
export function boundRetainedAnalyses(root: string, commonDir: string, source: string, digest: string,
	binding: string, context: unknown) {
	try {
		const projection = retainedProjection(root, source, digest, context, { commonDir, binding });
		if (!projection || !projection.originals.length && !projection.validationPublishers?.length &&
			!projection.reviewValidation && !projection.workerReport) return undefined;
		return { ...projection, digest: createHash("sha256").update(JSON.stringify(projection)).digest("hex") };
	} catch (error) {
		if (error instanceof StoreError) throw error;
		throw new Error(`${String(error instanceof Error ? error.message : error)} Selected source ${source}; expected binding ${binding}; observed recovery projection unavailable. Preserve the admitted snapshot and exact native references; inspect the linked originals and reconcile the pending subject under current native authority, without redispatch or automatic recapture.`);
	}
}
function retainedProjection(root: string, source: string, digest: string, context: unknown,
	bound?: { commonDir: string; binding: string }) {
	if (!record(context) || typeof context.missionPath !== "string" || !path.isAbsolute(context.missionPath) ||
		typeof context.invocation !== "string" || typeof context.missionId !== "string")
		throw new Error("Expected exact mission and invocation for retained analysis inspection.");
	const mission = readJson(executionStatePath({ missionPath: context.missionPath, missionId: context.missionId }));
	const value = record(mission) ? mission[EXECUTE_CURSOR_KEY] : undefined;
	if (value === undefined || record(value) && typeof value.invocation === "string" &&
		value.invocation && value.invocation !== context.invocation) return undefined;
	validateExecuteCursor(EXECUTE_CURSOR_KEY, value);
	verifyIntegratedReviewChain(root, value, context.missionPath);
	const progress = readExecuteProgress(root, value);
	const { cursor, records } = progress;
	const loop = cursor.loop;
	if (!loop || !["director", "implementation", "review", "compliance", "closing"].includes(loop.phase)) return undefined;
	const rootKey = `invoke-${cursor.invocation}${cursor.epoch ? `.e${cursor.epoch}` : ""}`;
	const prefix = `${rootKey}.l${loop.number}.`;
	const generation = cursor.review?.generation ?? 1;
	const reviewPrefix = reviewLaunchPrefix(rootKey, loop.number, generation);
	const subjects = new Map<string, { key: string; runId: string | null }>();
	const haltedGate = /^(?:timeout|gate-renewal-(?:stop|interrupt|permission))$/.test(cursor.halt?.stage ?? "") &&
		cursor.action.kind === "pending" &&
		cursor.action.op === "gate"
		? cursor.inFlight.find(ref => ref.role === "loop-io" && /\.gate(?:\.r\d+)?$/.test(ref.key)) : undefined;
	if (haltedGate) subjects.set(haltedGate.key, haltedGate);
	const haltedReviewSealer = cursor.action.kind === "launched" && cursor.action.role === "reviewer" &&
		executeAnalysisSlot(cursor.action.key)?.role.startsWith("task-") &&
		["checkpoint-integrity", "native-barrier"].includes(cursor.halt?.stage ?? "")
		? `${executeAnalysisSlot(cursor.action.key)!.base}.seal` : null;
	if (haltedReviewSealer) subjects.set(haltedReviewSealer, { key: haltedReviewSealer, runId: null });
	const interrupted = ["native-barrier", "native-permission"].includes(cursor.halt?.stage ?? "") && cursor.action.kind === "launched" &&
		["execution-director", "worker", "reviewer"].includes(cursor.action.role) && cursor.action.runId
		? cursor.action : cursor.action.kind === "pending" && ["native-barrier", "native-permission"].includes(cursor.halt?.stage ?? "")
			? [...cursor.inFlight].reverse().find(ref => ref.role === "loop-io" &&
				ref.key.replace(/\.r\d+$/, "") === (cursor.action.kind === "pending" && cursor.action.opKey))
			: undefined;
	if (interrupted) subjects.set(interrupted.key, interrupted);
	const timedOutWorker = cursor.halt?.stage === "timeout" && cursor.action.kind === "launched" &&
		cursor.action.role === "worker" && cursor.action.runId ? cursor.action : undefined;
	if (timedOutWorker) subjects.set(timedOutWorker.key, timedOutWorker);
	for (const ref of [...cursor.inFlight, ...(cursor.review?.slots ?? []),
		...(cursor.review?.verifier ? [cursor.review.verifier] : []),
		...(cursor.action.kind === "launched" ? [cursor.action] : [])]) {
		// A gate cursor can still carry later in-memory review slots after a lost save.
		// Those producers are not part of the operation admitted at this head.
		if (executeAnalysisSlot(ref.key)?.role.startsWith("task-") &&
			(cursor.action.kind === "launched" && cursor.action.role === "worker" ||
				cursor.action.kind === "pending" && cursor.action.op === "gate")) continue;
		if (!(ref.key.startsWith(prefix) || ref.key.startsWith(reviewPrefix)) ||
			!executeAnalysisSlot(ref.key) && !reviewSlot(ref.key) && !/(?:\.review\.[^.]+|\.demand-observation|\.recover\d+)$/.test(ref.key) ||
			ref.key.endsWith(".demand-observation") && loop.phase !== "director") continue;
		const prior = subjects.get(ref.key);
		if (prior?.runId && ref.runId && prior.runId !== ref.runId)
			throw new Error("Conflicting retained analysis producer references.");
		subjects.set(ref.key, { key: ref.key, runId: ref.runId ?? prior?.runId ?? null });
	}
	const action = cursor.action;
	const directorKeys = loop.phase === "director" && !cursor.hostHalt &&
		(!cursor.halt || ["recovery", "validation-exhausted"].includes(cursor.halt.stage)) &&
		action.kind === "launched" && ["execution-director", "execution-inspector"].includes(action.role)
		? ["", ".c1", ".d1", ".c2"].map(suffix => `${prefix}director${suffix}`) : [];
	const pendingWorker = !cursor.halt && !cursor.hostHalt && loop.phase === "implementation" &&
		action.kind === "launched" && action.role === "worker" && !action.runId && action.op &&
		["selection", "baseline", "close"].includes(action.op) && /\.a\d+$/.test(action.key) ? action.key : null;
	if (!subjects.size && !directorKeys.length && !pendingWorker) return undefined;
	const admission = executeAdmissionEvidence(progress);
	const association = admission.association;
	if (bound && (cursor.admissionBinding !== bound.binding || association.commonDir !== bound.commonDir ||
		!isDeepStrictEqual(association.sourceRefs, context.sourceRefs)))
		throw new Error("Retained recovery binding differs or predates bound admission. Preserve the original snapshot and native references; restore reliable exact bytes or inspect native state, never migrate or recapture this root.");
	if (association.root !== root || association.source !== source || association.digest !== digest ||
		association.invocation !== context.invocation || association.missionId !== context.missionId ||
		association.missionPath !== context.missionPath)
		throw new Error("Retained analysis association differs from the selected invocation.");
	const reviewValidation = bound ? retainedIntegratedReview(root, cursor, association) : undefined;
	const nativeMission = readJson(context.missionPath);
	if (!record(nativeMission) || nativeMission.id !== context.missionId)
		throw new Error("Retained native mission identity differs.");
	const validationKey = (!cursor.halt || cursor.halt.stage === "validation-exhausted") && !cursor.hostHalt &&
		action.kind === "launched" && action.role === "reviewer" && executeAnalysisSlot(action.key) ? action.key : null;
	const pendingAnalysis = validationKey && action.kind === "launched" && action.runId === null ? validationKey : null;
	if ((validationKey || directorKeys.length) && !Array.isArray(nativeMission.workflowChildren))
		throw new Error("Analysis validation recovery native child inventory unavailable.");
	const children = Array.isArray(nativeMission.workflowChildren) ? nativeMission.workflowChildren.filter(record) : [];
	let workerReport;
	if (pendingWorker) {
		const exact = children.filter(child => child.key === pendingWorker);
		if (exact.length > 1 || exact.length && (exact[0]!.agent !== "pitako.worker" || typeof exact[0]!.runId !== "string"))
			throw new Error("Unconfirmed execute worker producer identity.");
		if (exact.length) {
			const runId = exact[0]!.runId as string;
			try {
				const settled = readHaltSettlement(root, association, {key: pendingWorker, runId}, "pitako.worker");
				const resume = workerResumeFromBaseline(records, pendingWorker);
				// A contradictory terminal receipt still identifies which run to observe, not which report to correct.
				if (workerResumeConflict(settled, resume, isDeepStrictEqual) ||
					workerReportViolations(settled, pendingWorker, correction, isDeepStrictEqual, runId, resume).length)
					workerReport = {key: pendingWorker, runId};
			} catch (error) {
				if (!(error instanceof NativeSettlementError && error.kind === "missing") &&
					(error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
	}
	const validationPublishers = validationKey || directorKeys.length ? children.flatMap(child => {
		const { key, runId, agent } = child;
		if (typeof key !== "string") return [];
		const analysis = validationKey && key.startsWith(validationKey) &&
			/^\.(?:validation|validation-replay|validation-retry)(?:\.r[12])?$/.test(key.slice(validationKey.length));
		const director = directorKeys.map(directorKey => directorValidationPublisherAgent(key, directorKey) ??
			directorValidationPublisherAgent(key, directorKey, true)).find(Boolean);
		if (!analysis && !director) return [];
		if (director ? agent !== director : pitakoAgentFamily(agent) !== "loop-io")
			throw new Error("Analysis validation publisher identity mismatch.");
		if (typeof runId !== "string" || !runId)
			throw new Error(`Analysis validation publisher lacks an exact run identity for ${key}.`);
		return [{ key, runId }];
	}) : [];
	if (earlyAnalysisReplayRole(cursor) === "review") {
		// A cut can lose receipt saves for the entire independent review wave.
		// Capture the same generation's native siblings that the gate replay verifies.
		for (const child of children) {
			const { key, runId } = child;
			if (typeof key !== "string" || !isEarlyReviewProducer(key, reviewPrefix) ||
				pitakoAgentFamily(child.agent) !== "reviewer" || typeof runId !== "string") continue;
			const prior = subjects.get(key)?.runId;
			if (prior && prior !== runId) throw new Error("Conflicting retained analysis producer references.");
			subjects.set(key, { key, runId });
		}
	}
	// Missing run ids attach only to the same native workflow as a receipted sibling.
	const parents = new Set(children.filter(child => [...subjects.values()].some(ref =>
		ref.runId && child.key === ref.key && child.runId === ref.runId)).map(child => child.workflowRunId));
	if (haltedReviewSealer) {
		// A later seal retry can belong to a relaunched root, unlike its review originals.
		const sealers = children.filter(child => typeof child.key === "string" &&
			(child.key === haltedReviewSealer || child.key.startsWith(`${haltedReviewSealer}.r`) &&
				/^[1-9]\d*$/.test(child.key.slice(haltedReviewSealer.length + 2)))).sort((a, b) =>
				Number(String(b.key).match(/\.r(\d+)$/)?.[1] ?? 0) -
				Number(String(a.key).match(/\.r(\d+)$/)?.[1] ?? 0));
		if (sealers.length) {
			subjects.delete(haltedReviewSealer);
			subjects.set(String(sealers[0]!.key), { key: String(sealers[0]!.key), runId: String(sealers[0]!.runId) });
		}
	}
	const isSealer = (key: unknown) => typeof key === "string" && haltedReviewSealer &&
		(key === haltedReviewSealer || key.startsWith(`${haltedReviewSealer}.r`));
	const isGate = (key: unknown) => key === haltedGate?.key;
	const isInterruption = (key: unknown) => key === interrupted?.key;
	const isTaskReviewFailure = (key: unknown) => cursor.halt?.stage === "task-review-model" &&
		cursor.action.kind === "launched" && cursor.action.role === "reviewer" && key === cursor.action.key &&
		executeAnalysisSlot(cursor.action.key)?.role.startsWith("task-");
	const synthesisHalt = cursor.halt?.stage === "semantic-block" &&
		cursor.action.kind === "launched" && reviewSlot(cursor.action.key)?.logicalKey.endsWith(".review.director-synthesis");
	const isTimeout = (key: unknown) => ["timeout", "reviewer-renewal-barrier"].includes(cursor.halt?.stage ?? "") &&
		cursor.action.kind === "launched" && cursor.action.role === "reviewer" &&
		(cursor.action.key.endsWith(".demand-observation") || executeAnalysisSlot(cursor.action.key)?.role === "compliance" ||
			cursor.action.key.includes(".review.") ? key === cursor.action.key :
			executeAnalysisSlot(cursor.action.key)?.role.startsWith("task-") && executeAnalysisSlot(key)?.role.startsWith("task-"));
	const saved = records.flatMap(row => {
		const body = row.body as { originals?: Record<string, unknown>[];
			entries?: { kind: string; body: { result?: { taskReview?: Record<string, Record<string, unknown>> } } }[] };
		if (row.kind === "review-originals") return body.originals ?? [];
		if (row.kind === "ledger") return (body.entries ?? []).filter(entry => entry.kind === "unit")
			.flatMap(entry => Object.values(entry.body.result?.taskReview ?? {}));
		return [];
	}).reverse();
	const refs: Record<string, unknown>[] = [...subjects.values()].map(subject => {
		// A fresh root cannot look up a prior root's child by workflow key.
		// For the current analysis intention, check the exact mission key even
		// when the cursor has no receipted reviewer sibling to identify the parent.
		const pending = subject.key === pendingAnalysis && subject.runId === null;
		const matches = children.filter(child => child.key === subject.key &&
			(pending || (subject.runId ? child.runId === subject.runId : parents.has(child.workflowRunId))));
		if (pending && matches.length && (matches.length !== 1 ||
			pitakoAgentFamily(matches[0]!.agent) !== "reviewer" || typeof matches[0]!.runId !== "string" || !matches[0]!.runId))
			throw new Error("Task review recovery producer identity or settlement integrity mismatch.");
		const allowed = isInterruption(subject.key) ? [`pitako.${interrupted!.role}`] : [
			"pitako.reviewer", "pitako.execution-inspector",
			...(isSealer(subject.key) ? ["pitako.checkpoint-sealer"] : []),
			...(subject.key === timedOutWorker?.key ? ["pitako.worker"] : []),
			...(isGate(subject.key) ? ["pitako.loop-io"] : [])];
		const family = pitakoAgentFamily(matches[0]?.agent);
		if (matches.length !== 1 || !family || !allowed.map(pitakoAgentFamily).includes(family))
			return { ...subject, error: `Retained native producer unavailable or ambiguous (${matches.length} matches for ${subject.key}/${subject.runId}).` };
		const child = matches[0]!;
		const paths = Array.isArray(child.artifactPaths) ? child.artifactPaths.filter((file): file is string =>
			typeof file === "string" && path.isAbsolute(file)) : [];
		const directories = paths.filter(file => path.basename(file) === child.runId);
		const originals = paths.filter(file => path.basename(file) === `${subject.key}.json`);
		return { key: subject.key, runId: child.runId, agent: child.agent, nativeState: child.status,
			asyncDir: directories.length === 1 ? directories[0] : undefined,
			results: originals.map(file => ({ savedOutputPath: file })),
			saved: saved.find(original => original.key === subject.key && original.runId === child.runId) };
	});
	const originals = refs.filter(record).map(ref => {
		const identity = { key: ref.key, runId: ref.runId };
		try {
			if (ref.error) throw new Error(String(ref.error));
			if (typeof ref.runId !== "string" || typeof ref.agent !== "string" || typeof ref.asyncDir !== "string" ||
				!path.isAbsolute(ref.asyncDir) || path.basename(ref.asyncDir) !== ref.runId)
				throw new Error("Invalid retained analysis reference.");
			const native = readJson(path.join(ref.asyncDir, "status.json"));
			if (native !== undefined && (!record(native) || native.runId !== ref.runId ||
				(native.cwd !== undefined && native.cwd !== root) ||
				(native.workflowKey !== undefined && native.workflowKey !== ref.key) ||
				Array.isArray(native.steps) && native.steps.some(step => step?.agent !== undefined && step.agent !== ref.agent)))
				throw new Error("Retained native producer conflicts with its reference.");
			const status = record(native) ? native : {};
			const workerTimeout = ref.key === timedOutWorker?.key;
			if (isSealer(ref.key) || isGate(ref.key) || isTimeout(ref.key) || workerTimeout || isInterruption(ref.key) || isTaskReviewFailure(ref.key)) {
				if (typeof status.parentWorkflowRunId !== "string" ||
					path.basename(status.parentWorkflowRunId) !== status.parentWorkflowRunId)
					throw new Error("Native settlement reference unavailable.");
				const journal = path.join(path.dirname(ref.asyncDir), status.parentWorkflowRunId, "workflow-children.jsonl");
				const settled = readNativeSettlement(journal, String(ref.key), ref.runId, ref.agent);
				if (isInterruption(ref.key)) {
					if (settled.key !== undefined && settled.key !== ref.key && settled.key !== ref.runId)
						throw new Error("Native reviewer settlement key mismatch.");
					const entries = [settled, ...(Array.isArray(settled.results) ? settled.results.filter(record) : [])];
					const cause = entries.some(item => /^Blocked by pi-subagents permission rule:/.test(String(item.error ?? "")))
						? "native permission denial" : ["stopped", "interrupted"].find(cause => entries.some(item =>
						item[cause] === true || item.state === cause ||
						cause === "stopped" && record(item.terminalOutcome) &&
							["stopped", "cancelled"].includes(String(item.terminalOutcome.reason))));
					return { ...identity, agent: ref.agent, cause: cause ?? null, path: journal, digest: canonicalDigest(settled) };
				}
				if (isTimeout(ref.key) || workerTimeout)
					return { ...identity, settlement: settled, launchedMs: status.timeoutMs, digest: canonicalDigest(settled) };
				if (isTaskReviewFailure(ref.key))
					return { ...identity, settlement: settled, digest: canonicalDigest(settled) };
				if (isGate(ref.key)) {
					const { output, structuredOutput, ...gate } = settled;
					if (Array.isArray(gate.results)) gate.results = gate.results.map(entry => {
						const { task, output, structuredOutput, ...control } = entry;
						return control;
					});
					// After receipt replay, the halt can name the replay child, not the
					// child that ran the commands. Bind its output to the exact gate row.
					const row = records.at(-1);
					const final = action.kind === "pending" && row?.kind === "final-gate" &&
						row.opKey === `final-gate:${action.opKey}`
						? row.body as { producer: string; receiptDigest: string; receipt: { rerunOf?: unknown } } : undefined;
					let replayedGateDigest;
					if (row && final?.receipt.rerunOf && final.producer !== ref.key) {
						if (!settled.ok || typeof output !== "string" || Buffer.byteLength(output) > EXECUTE_TRANSPORT_MAX)
							throw new Error("Final acceptance timeout replay lacks its terminal receipt.");
						const replay = JSON.parse(output.trim().split("\n").at(-1)!);
						if (replay.storeId !== cursor.storeId || replay.finalGate?.seq !== row.seq ||
							replay.finalGate?.digest !== row.digest || replay.finalGate?.producer !== final.producer ||
							canonicalDigest(replay.receipt ?? null) !== final.receiptDigest)
							throw new Error("Final acceptance timeout replay differs from the committed gate.");
						replayedGateDigest = row.digest;
					}
					return { ...identity, gate, path: journal, digest: canonicalDigest(settled),
						witnessDigest: canonicalDigest(gate), ...(replayedGateDigest ? { replayedGateDigest } : {}) };
				}
				return { ...identity, sealer: settled, digest: canonicalDigest(settled) };
			}
			if (native === undefined && ["stopped", "failed", "running", "interrupted", "detached"].includes(String(ref.nativeState)))
				return { ...identity, ok: false, state: ref.nativeState };
			// Corrections enter marker-verified replay regardless of the routing hint.
			if (validationKey && ref.key === validationKey && !executeAnalysisSlot(validationKey)?.correction && status.state === "failed") {
				const key = validationKey;
				const agent = pitakoReviewerAgent(key);
				try {
					const result = readHaltSettlement(root, association, { key, runId: ref.runId }, ref.agent);
					// Routing hint only. Loop-io checks the journal and native status again
					// against the committed operation before writing a rejection.
					if (agent && correction.isStructuredOutputRejection(result, { key, agent }))
						return { ...identity, ok: false, state: "failed", structuredOutputRejected: true };
				} catch (error) {
					if (!(error instanceof NativeSettlementError && error.kind === "missing") &&
						(error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
			}
			if (typeof status.state === "string" && status.state !== "complete")
				return { ...identity, ok: false, state: status.state };
			const step = Array.isArray(status.steps) && status.steps.length === 1 ? status.steps[0] : undefined;
			if (record(step) && (step.stopped || step.interrupted || step.detached || step.exitCode !== undefined && step.exitCode !== 0))
				return { ...identity, ok: false, stopped: !!step.stopped, interrupted: !!step.interrupted, detached: !!step.detached };
			let original: unknown = record(step) ? step.structuredOutput : undefined;
			const saved = record(ref.saved) ? ref.saved : undefined;
			if (saved?.body !== undefined) {
				if (original !== undefined && !isDeepStrictEqual(original, saved.body))
					throw new Error("Conflicting complete retained analysis originals.");
				original = saved.body;
			}
			const witnesses = Array.isArray(ref.results) ? ref.results.filter(record) : [];
			let publishedPath: string | undefined;
			for (const witness of witnesses) {
				if (typeof witness.savedOutputPath === "string") {
					const value = readJson(safePath(witness.savedOutputPath));
					if (value !== undefined) {
						if (original !== undefined && !isDeepStrictEqual(original, value))
							throw new Error("Conflicting complete retained analysis originals.");
						original = value;
						publishedPath = witness.savedOutputPath;
					}
				}
			}
			if (!record(original)) throw new Error("Complete retained analysis original unavailable.");
			if (saved?.digest !== undefined && canonicalDigest(original) !== saved.digest)
				throw new Error("Conflicting complete retained analysis originals.");
			if (bound && saved && executeAnalysisSlot(ref.key)?.role.startsWith("task-")) return undefined;
			return { ...identity, agent: ref.agent, ok: true, ...(status.state === "complete" ? { state: "complete" } : {}),
				...((synthesisHalt || cursor.halt?.stage === "timeout") &&
					String(ref.key).includes(".review.") && publishedPath ? { path: publishedPath } : {}),
				structuredOutput: original };
		} catch (error) {
			return { ...identity, ok: false, error: String(error instanceof Error ? error.message : error) };
		}
	});
	return { version: 1, association, loop: loop.number, references: refs.map(({ key, runId }) => ({ key, runId })),
		originals: originals.filter(Boolean), ...(validationPublishers.length ? { validationPublishers } : {}),
		...(workerReport ? {workerReport} : {}),
		...(reviewValidation ? {reviewValidation} : {}) };
}
