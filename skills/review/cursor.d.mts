export function reviewCursorContract(rejectionReceipt?: (result: any, resumeLineage?: readonly string[]) => ReturnType<typeof import("./synthesis.mjs").reviewStructuredRejection> | undefined): {
  key: string;
  schema: any;
  validate(key: string, value: unknown): {
    identity: string; scopeId: string; parentScope: string | null; prefix: string;
    terminal: {outcome: "completed" | "blocked" | "failed"; storeId: string; head: {seq: 1; hash: string}} | string | null;
    models: Record<"r1" | "r2" | "synthesis", {key: string; model: string}>;
  };
  witness(result: unknown, resumeLineage?: readonly string[]): unknown;
};
export const reviewCursorScript: string;
