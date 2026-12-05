import type { Violation } from "../correction.mjs";

export function planConflictReason(value: unknown, result: { agent?: unknown; runId?: unknown; output?: unknown } | undefined,
  expectedRunId: string | null | undefined, equal: (left: unknown, right: unknown) => boolean, expectedKey?: string): string | null;
export function directorSelectionKey(key: string): string;
export function directorRecoverySubject(key: string): string;
export function directorValidationPublisherAgent(key: string, directorKey: string, retry?: boolean): string | undefined;
export function directorPlanViolations(value: unknown, key: string): Violation[];
export function directorHasPublication(result: unknown): boolean;
export function directorValidationSuccess(result: unknown, agent?: string): boolean;
export function directorStructuredOutputRejection(result: unknown, key: string, correction: typeof import("../correction.mjs").correction,
  predecessor?: { key: string; runId: string }, first?: { key: string; runId: string }): boolean;
export function analysisOutputConflict(result: unknown, key: string, agent: string, runId?: string): boolean;
export function workerResumeConflict(result: unknown, resumeRunId: string | undefined,
  equal: (left: unknown, right: unknown) => boolean): string | null;
export function workerReportViolations(result: unknown, key: string, correction: typeof import("../correction.mjs").correction,
  equal: (left: unknown, right: unknown) => boolean, runId?: string, resumeRunId?: string): Violation[];
export function workerBindingIssue(result: unknown, equal: (left: unknown, right: unknown) => boolean): "invalid" | "conflict" | null;
export function workerAttemptProducer(ref: {key: string; runId: string; lineage?: {key: string; runId: string}}): {key: string; runId: string};
export function validationHalt(label: string, rendered: string, head: unknown, input: unknown, ref: unknown): {
  status: "blocked"; code: "validation-exhausted"; reason: string; ref: unknown; head: unknown; input: unknown;
};
export const directorValidationSource: string;
export function checkpointMismatchReason(paths: { path: string; journaled: string | null; actual: string | null;
  partiallyApplied: boolean; journaledMode?: number | null; actualMode?: number | null }[]): string;
export function settledBarrier(result: unknown): string | null;
export function nativeReference(childKey: string, result: unknown, timeout?: boolean): Record<string, unknown>;
export function inspectorConflictReason(result: unknown, equal: (left: unknown, right: unknown) => boolean): string | null;
export function viewOverflowReason(receipt: unknown): string | null;
export function checkpointWitnessIssue(witness: unknown, expected: { key: string; taskId: string;
  attempt: number; loop: number; cursor: number }): string | null;
