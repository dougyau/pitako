export type CorrectionRule =
  | "factual-limit" | "deliberation-limit" | "human-experiment-limit" | "duplicate-id"
  | "doubt-text" | "factual-dependsOn" | "recommendation-required" | "dependsOn-missing" | "dependsOn-nonfactual"
  | "perspective-count" | "perspective-text" | "packet-required" | "memo-required" | "round-limit" | "comparison-required"
  | "report-required" | "human-context-required" | "briefing-required"
  | "director-output-required" | "director-plan-fields"
  | "worker-output-required" | "worker-report-json" | "worker-binding-json"
  | "task-review-answer" | "task-review-finding" | "task-review-conflict" | "compliance-inventory"
  | "review-schema" | "review-angle" | "review-finding" | "review-disposition" | "review-screening"
  | "structured-output" | "correction-capacity";
export type Violation = { rule: CorrectionRule; ids: readonly string[] };
export const correction: {
  isStructuredOutputRejection(receipt: unknown, lane: {key: string; agent: string}): boolean;
  normalizeResumeLineage<T>(receipt: T, predecessor?: readonly string[]): T | undefined;
  boundViolations(violations: readonly Violation[]): Violation[];
  renderViolations(violations: readonly Violation[]): string;
  correctionVerdict(input: {barrier: boolean; violations: readonly Violation[]; correcting: boolean}): "barrier" | "accept" | "correct" | "exhausted";
  correctionTask(task: string, violations: readonly Violation[]): string;
};
export const correctionSource: string;
