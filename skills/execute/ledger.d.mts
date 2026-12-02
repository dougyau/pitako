import type { PitakoStore, StoreRecord, StoreHead, CommitResult, VerifiedStoreRecord } from "../../extensions/pitako-store.ts";
import type { CheckpointIntent, SealerRequest } from "../../extensions/execute-checkpoint.ts";
import type { baselineHistoryFacts } from "../../extensions/execute-state.ts";
import type { Backlog, GateResult } from "./loop.ts";

export { canonicalJSON } from "../../extensions/canonical.mjs";
export function readRequest(raw: string): unknown;
export function baselineHistory(row: VerifiedStoreRecord | undefined): {
  key: string;
  ref: { seq: number; digest: string; contentDigest: string };
  facts: NonNullable<ReturnType<typeof baselineHistoryFacts>>;
} | undefined;
export function closedWorkerHistory(row: VerifiedStoreRecord, sources: readonly VerifiedStoreRecord[]): {
  ref: { seq: number; digest: string; contentDigest: string };
  reference: { key: string; runId: string; sha256: string; path: string };
  value: unknown;
} | undefined;
export function closeInputHistory(row: VerifiedStoreRecord, sources: readonly VerifiedStoreRecord[]): {
  key: string;
  ref: { seq: number; digest: string };
  facts: { taskState: unknown; results: unknown[] };
} | undefined;
export function taskReviewWorkerHistory(input: { seq: number; digest: string }, records: readonly VerifiedStoreRecord[]): {
  ref: { seq: number; digest: string; contentDigest: string };
  reference: { key: string; runId: string; sha256: string; path: string };
  value: unknown;
};
export function taskReviewContextHistory(row: VerifiedStoreRecord): {
  ref: { seq: number; digest: string; contentDigest: string };
  context: { key: string; delta: unknown; requestObservation: number };
};
export function storedGateEvidence(records: readonly VerifiedStoreRecord[], request: any): any;
export function storedGateProjection(store: PitakoStore<ExecuteProjection>, scope: string,
  prefix: { records: readonly StoreRecord[] }, request: any): any;
export function finalGateSelectionRow(rows: readonly VerifiedStoreRecord[], gateKey: string): VerifiedStoreRecord | undefined;
export function finalGateSelectionResult(rows: readonly VerifiedStoreRecord[], row: VerifiedStoreRecord, before?: number): {
  applied: { acceptance: Backlog["acceptance"] };
  selected: VerifiedStoreRecord;
  selection: unknown;
};
export function closeGateWithoutView(receipt: { gates: readonly GateResult[] },
  definitions?: readonly Pick<GateResult, "id">[]): Record<string, unknown>;

type Candidate = { head?: string; fingerprint?: string };
type LoopBody = {
  observation?: { checkout?: Candidate };
  candidate?: Candidate;
  review?: { verdict?: string; reason?: unknown; unresolved?: unknown };
  compliance?: { status?: string; reason?: unknown; unresolved?: unknown; candidate?: Candidate };
  results?: {
    taskId?: string;
    remaining?: unknown;
    diagnosis?: unknown;
    checks?: { current?: unknown };
  }[];
  plan?: { rejection?: { diagnostic?: unknown } };
};

type ProjectionReference = { scope: string; seq: number; digest: string };
type InputReference = Pick<ProjectionReference, "seq" | "digest">;
type ProjectionPage<T> = { items: T[]; total: number; omitted: number; ref: ProjectionReference | null };
type LoopSummary = {
  loop: number;
  status: "complete" | "gaps";
  gaps: string;
  review: string;
  compliance: string;
  rejection: string;
};
type AttemptProjection = {
  lastAttempt: {
    taskId: string; number: number;
    result: unknown;
    checkpoint?: unknown; launch?: unknown; revival?: unknown;
    gate?: { receipt: { after: Candidate; progress: { nonImproving?: number }; stalled: boolean; contextPeak: number | null } };
    halt?: unknown; restore?: ProjectionReference | null;
  } | null;
};
type SelectedTask = {
  id: string; status: string; dependsOn: string[];
  gates: { id: string; command: string; cwd: string; timeoutMs?: number }[];
  metric: { command: string; unit: string; target: number } | null;
  [field: string]: unknown;
};
type RootAdmission = {
  association: CheckpointIntent["association"];
  admissionBinding: string;
  amendments: unknown[];
  revivalContextPeak: number;
  startedAt: number;
  timeouts: { values: Record<string, number>; since: { loop: number; attempt: number } } | null;
  models: {
    taskReviewer: string; taskSynthesis: string;
    r1: { key: string; model: string }; r2: { key: string; model: string }; synthesis: { key: string; model: string };
  };
};
export type ExecuteProjection = {
  control: AttemptProjection & {
    selectedTask: (Pick<SelectedTask, "id" | "status"> & { ref: ProjectionReference }) | null;
    intent: ProjectionReference | null;
    admission: InputReference | null;
    operation: { operation: "advance" | "selection" | "close"; key: string; input: InputReference; loop?: number } | null;
    plan: InputReference | null;
    taskFrame: InputReference | null;
  };
  prompt: {
    selectedTask: SelectedTask | null; admission: RootAdmission | null;
    execution?: { plan: unknown; backlogPath: string | null; checkpoint: CheckpointIntent | null; worker: unknown;
      continuationRef?: InputReference; foldedContinuation?: unknown };
  };
  preview: ExecutePreview;
};
type ExecutePreview = {
  loopSummaries: LoopSummary[];
  closeReferences: (ProjectionReference & { loop: number })[];
  planRejections: { loop: number; diagnostic: string }[];
  admittedTasks: ProjectionPage<{ id: string; status: string; title: string; goal: string; remaining?: string; dependsOn: string[]; dependenciesOmitted: number }>;
  manifest: { digest: string | null; length: number; current: string | null };
  view: (ProjectionPage<{ id: number; type: string; content: string }> & { topicId: number; authority: string }) | null;
  criterionStatuses: ProjectionPage<{ criterion: number; status: "not-run" | "passed" | "failed"; candidate: Candidate; loop: number }>;
  usage: { tokens: number; known: number; unknown: number };
  pendingDemand: {
    requests: ProjectionPage<{ v: 1; invocation: string; requestId: string; taskId: string; kind: "cancel" | "delete"; origin: string; at: string | number }> & { next?: number | null };
    sources: (ProjectionReference & { loop: number; gaps: string; review: string; compliance: string })[];
  };
};
type LedgerAnchor = { count: number; head: string | null };
type LedgerRecord = { seq: number; prev: string | null; kind: "spec" | "unit" | "loop"; loop: number; body: LoopBody & Record<string, unknown> };
export function closingAdvancePacket(rows: readonly VerifiedStoreRecord[], P: ExecuteProjection,
  identity: { storeId: string }, body: LedgerRecord["body"]): Record<string, unknown>;
export function closingArchiveSource(rows: readonly VerifiedStoreRecord[], number: number): {
  input: InputReference; fields: Record<string, unknown>; ref: InputReference & { contentDigest: string };
} | undefined;
type LedgerRequest = {
  expected: LedgerAnchor;
  spec?: { content: string; digest: string };
  record: { kind: "unit" | "loop"; loop: number; body: unknown };
};
type ExecuteCommit = Extract<CommitResult<ExecuteProjection>, { outcome: "appended" | "replay" }>;

export function ledgerPath(root: string, invocation: string): string;
export function executeScope(invocation: string, epoch?: number): string;
export function executeEpoch(invocation: string, key: string): number;
export function withExecuteStore<T>(root: string, invocation: string, fn: () => T | Promise<T>, epoch?: number | null,
  cursor?: { storeId: string; expectedHead: StoreHead }): Promise<T>;
export function executeProjection(rows: readonly StoreRecord[]): ExecuteProjection;
export function fullExecuteProjection(rows: readonly StoreRecord[]): ExecuteProjection;
export function projectionWithRow(rows: readonly StoreRecord[], opKey: string, kind: string, body: unknown, offset?: number): ExecuteProjection;
export function validateWorkerLaunch(intent: CheckpointIntent, projection: ExecuteProjection, view?: { posts: { id: number }[] } | null): number;
export function executeStore(root: string, invocation: string, writer?: boolean, epoch?: number): { store: PitakoStore<ExecuteProjection>; scope: string; head?: StoreHead };
export function commitExecute(root: string, invocation: string, opKey: string, requestDigest: string, kind: string, body: unknown): ExecuteCommit;
export function admitExecuteRoot(root: string, invocation: string, admission: RootAdmission): ExecuteCommit & { result: RootAdmission };
export function committedIntent(intent: CheckpointIntent, candidate: { head: string; fingerprint: string }): { seq: number; digest: string };
export function resolveSealerIntents(request: Record<string, unknown>): SealerRequest;
export function resolveRestoreIntents(source: unknown): CheckpointIntent | CheckpointIntent[];
export function resolveIntentSelection(rows: readonly VerifiedStoreRecord[], selection: unknown, position: CheckpointIntent): CheckpointIntent[];
export function committedSeal(request: SealerRequest, receipt: unknown): ExecuteCommit;
export function verifyLedger(root: string, invocation: string, expected: LedgerAnchor, epoch?: number): LedgerRecord[];
export function loopSummaries(root: string, invocation: string, expected: LedgerAnchor): LoopSummary[];
export function ledgerProjection(root: string, invocation: string, expected: LedgerAnchor, closing?: Record<string, unknown>): {
  storeId: string; head: { seq: number; hash: string }; P: ExecuteProjection;
};
export function isLedgerIntegrityError(error: unknown): boolean;
export function verifyExecuteStoreForWrite(root: string): { storeId: string; root: string };
export function appendLedger(root: string, invocation: string, request: LedgerRequest): LedgerAnchor;

export function summarizeLoops(records: readonly {
  kind: string;
  loop: number;
  body: LoopBody;
}[]): LoopSummary[];
