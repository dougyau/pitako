export const PITAKO_REVIEWER_AGENTS: readonly string[];
export const PITAKO_LOOP_OPERATIONS: readonly string[];
export function pitakoReviewerAgent(key: unknown): string | undefined;
export function pitakoLoopAgent(operation: string): string;
export function pitakoAgentFamily(agent: unknown): string | undefined;
export function executeAnalysisSlot(key: unknown): {
  base: string; role: "task-reviewer" | "task-synthesis" | "compliance";
  logicalKey: string; generation: number; correction: number;
} | null;
export function reviewSlot(key: unknown): { logicalKey: string; correction: number } | null;
export function reviewValidationPublisher(base: string, key: string, retry?: boolean): string;
export function reviewLaunchPrefix(rootKey: string, loop: number, generation: number): string;
