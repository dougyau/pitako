export const reviewSynthesisScript: string;
export function reviewFixedAngleId(targetKind: string): string;
export function reviewAnalysisContract(mode: string, fixedAngle: string): { violations(value: unknown, phase: string,
  key: string, findingIds?: string[]): import("../correction.mjs").Violation[]; schemas: Record<string, unknown> };
export function reviewValidationSuccess(result: any, key: string, agent: string): boolean;
export function normalizeReviewResumeLineage<Result>(result: Result, lineage: readonly string[] | undefined,
  correction: typeof import("../correction.mjs").correction): Result | undefined;
export function reviewPredecessorKeys(key: string, prefix: string, preparedKey?: string): string[] | undefined;
export function reviewStructuredRejection(key: string, runId: string, agent: string, error: string,
  sha256: (bytes: string) => string): {key: string; runId: string; agent: string; rule: "structured-output"; excerpt: string; sha256: string};
export function reviewVerifierStoreFailure(result: unknown, observed: unknown, agentFamily: (agent: unknown) => string | undefined,
  witnesses?: readonly unknown[]): {code: string; recovery?: {root: string; storeId: string}} | undefined;
