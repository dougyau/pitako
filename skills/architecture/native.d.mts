import type { correction } from "../correction.mjs";

export const architectureNativeSource: string;
export function architectureNative(canonicalDigest: (value: unknown) => string, correctionContract: typeof correction, sha256: (value: string) => string): {
  architectureOutputSchema(phase: string): unknown;
  projectNativeOriginal(contract: unknown, result: unknown): { entry: unknown; barrier?: unknown };
  confirmNativeOriginal(entry: unknown, dispatch: unknown, result: unknown): void;
};
