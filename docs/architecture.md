# Architecture discussions

The [architecture skill](../skills/architecture/SKILL.md) creates or shows a native
mission and launches the named resource `pitako.architecture` (raw script paths
fail). `skills/architecture/workflow.js` owns dispatch and uses the packaged
`pitako.architect` profile for the director and perspective members. Each
consuming gate first runs the model-free `pitako.originals-verifier`; consumers then
receive verified references `{ id, path, digest }` for native originals or
`{ id, store, digest }` for caller context. They read store records using
`pitako_store`. A
contradictory or unavailable original blocks the gate with an explanation.
Agents reason about the same complete decision rather than specialist subtasks.

The workflow supports up to ten rounds. Native continuation references preserve
the discussion and consumed round budget. The final result distinguishes
`completed`, `blocked`, `needs-human`, and `failed`, with a memo or frontier,
limits, and native references.

Only the script coordinates the discussion. The agents do not launch workflows
or delegate. A design memo is not implementation authority or review acceptance.
The former `architecture_start/read/control` tools and managed tables are retired.

Callers supply concrete `workDescription` text, not a name extracted from a brief.
New and resumed child requests expose readable labels, explicit phases and a
concrete first task line without changing keys or retained native session names.
Originals use native file-only publication with actual saved-output witnesses;
references alone do not establish access or sufficiency. Exact essential originals
remain recoverable with producing provenance; missing access blocks conclusions.
The final synthesis remains self-contained. See the skill for failed-original
retention limits and distinctions from optional observability.

The skill is the authoritative usage procedure.

## Discussion rounds

The director prepares a common packet and selects perspectives. The first
round collects independent reports. In later rounds, the script can send an
early report as a peer challenge to the remaining participants. The planning
branch resolves factual doubts before asking the human. Deliberation doubts
go to the director's evaluation.

```mermaid
flowchart TD
    A["Admit complete decision or verify continuation"] --> B["Director prepares a packet"]
    B -->|Discuss| C["Verify round originals and dispatch perspectives"]
    C --> D{"Planning consultation"}
    D -->|No| H["Verify originals and run director evaluation"]
    D -->|Yes| E["Verify originals and collect director doubts"]
    E --> F["Verify originals and collect factual-provider reports"]
    F -->|No human or experiment questions| H
    F -->|Human or experiment questions| G["Verify frontier and pause as needs-human"]
    G -->|Matching human answers on reentry| H
    H --> I["Archive round or final decision in the ledger"]
    I -->|Discuss within round limit| C
    I -->|Finish or blocked| J["Verify final originals and expose the memo"]
    B -->|Blocked, or finish after a valid round| I
```

`completed` means the director finished and the memo passed the final access
gate. `blocked` can return a verified blocking question. `needs-human` returns
the planning frontier by reference. A failed publication, inadequate
perspective report, or native barrier can end the run without a conclusion.

## Limits

| Limit | Value | What it protects | What happens at the limit or on overflow |
| --- | --- | --- | --- |
| Perspective rounds | `maxRounds` defaults to 10; accepts integers from 1 through 10 | Comparison budget across reentry | Invalid input or a changed maximum on continuation is rejected. At the ceiling the director can finish or block, but cannot start another comparison. |
| Perspectives per round | 2 to 4 distinct perspectives | Independent comparison of the complete decision | An invalid roster cannot start the round. |
| Doubts per planning round | 8 factual, 8 deliberation, and 64 human or experiment combined | A bounded factual wave and exact coverage of pending human questions | Invalid doubts fail before factual providers launch. |
| Native launch args | 16,384 compact UTF-8 B; at most 64 items per array, 16 fields per object, and depth 8 | Native argument admission, including answers on reentry | The launch rejects oversized or over-nested args. |
| Mission state | 16,384 UTF-8 B for the pretty-printed architecture cursor wrapper; native whole-file limit 256 KiB | The saved continuation and capacity shared with other state keys | Invalid or oversized saves stop dependent dispatch. Prose stays in originals and closed-round records. |
| Originals verifier and ledger transport | 1 MiB for verifier input; 61,440 B for a verifier or ledger receipt | A whole request and receipt, without truncation | Oversized input is not dispatched. An oversized receipt cannot admit the dependent phase. |

## Validations

| What the workflow checks | When | Result on failure |
| --- | --- | --- |
| Complete decision, mission and consultation identity, version-4 continuation, and ledger anchor | Admission and reentry | Missing or incompatible inputs do not start a round. Lost store data requires proof from exact native originals. |
| Replacement revision, full obligation accounting, and retained human decisions and provenance | Before admitting a changed decision | A stale or incomplete replacement is rejected. A pending replacement only replays with identical content. |
| Native producer and terminal state, schema, actual saved-output witness, and canonical digest | When confirming each original and before a phase consumes its essentials | Inadequate, contradictory, or unavailable essentials stop dependent dispatch. Native Stop or partial output cannot pass on schema alone. |
| Valid round and director action | Before proceeding to a new round or offering a conclusion | Finish requires a valid multi-perspective round. `discuss` needs a valid roster and packet. An invalid result does not trigger a substitute producer. |
| Doubt IDs, factual dependencies, and recommendations for human or experiment questions | Before dispatching factual providers or pausing | Invalid controls do not dispatch providers. A successfully published factual `blocked` report stays unresolved, not settled. |
| Exact pending IDs, consultation, revision, round, dispositions, and provenance | On planning reentry with `humanAnswers` | Invalid or duplicate answers are rejected without advancing. `evidence` and `factualRetry` cannot substitute for answers while paused. |
| Saved steering stage and matching native outcome | During a rolling round and reentry | An unconfirmed send is never resent. Contradictory evidence stops reentry. |

## Continuation and retained evidence

All consultations require an explicit mission, stable consultation identity and
complete versioned `currentDecision`. Reentry requires the exact version-4
continuation. Older incompatible formats are not migrated.
A changed decision requires a full associated `replacement` with
the expected revision. It accounts for preserved and replaced obligations and
retains active human content and provenance. Resuming an unchanged decision or
adding facts changes neither the revision nor the original round maximum.
Ambiguous dispatch stops reentry. Only an explicitly authorized selective
terminal factual retry can reconcile planning doubts without another comparison.

Planning uses the same script with native mission-backed consultation counts and
a distinct doubts phase between rounds. Context providers are read-only and
script-dispatched; human preferences return to foreground grilling. Execution
needs use `experiment` doubts with a proposed probe and expected observation;
the foreground runs only authorized probes outside the repository and returns
results as humanAnswers with command/environment/observation provenance.
Successfully published, schema-valid factual status `blocked` remains unresolved,
with status and verified original references in dependent questions' prerequisiteFacts and the
director's evaluation. Native failures still abort. No factualRetry is accepted
while paused; a later round may narrow the fact or raise an experiment.

Contract v4 retains model-authored prose in native originals and closed-round
store records, never mission state. Archived model access items use SQLite row
refs and the item ID within `body.originals`; live path receipts keep their
existing format. Access receipts are no-clobber records in
`access:architecture-<consultation>`, except the completed memo receipt. HUMAN
#4224 keeps that original file, byte for byte, outside the database so it can
witness a restored chain; it is neither indexed nor copied into SQLite.
The verified hash-chain ledger in the cwd-local `.pi/pitako/pitako.db` scope
`arch:<consultation>`
retains admissions, replacements, caller answers/evidence with provenance and
closed rounds. The single `pitako-architecture` mission key holds a closed
16384-byte cursor (including the pretty-printed wrapper): identity, revision
and decision digest, head, round counts, phase, current slots, frontier/context
refs, steering stages and any pending replacement digest. A committed
consultation uses this same key and fences the old writer. Decision bodies,
rosters, native paths and diagnostics are not in the cursor.
Fresh perspectives read their focus and packet in the director original; factual
providers read their doubt by id in the doubts original. Latest caller-context
ledger references remain active in subsequent rounds; each context record chains
earlier active answers/evidence through `priorActive` entries with exact
`{store, digest}`, and those chained records are active too. The ledger
observer reconstructs the current context references at the saved store head.
If the store is lost, the writer verifies native ledger requests and
settlements against that head, restores the chain, and rebinds the context
references. Missing or contradictory native originals cause a terminal
integrity failure without renewing the original round count.
For a completed consultation, the same memo gate can pass under the restored
store. The verifier checks the full restored chain and uses native history to
prove the old receipt's scope, sequences, digests and item identities. Failed
correspondence is a terminal integrity failure. The receipt bytes stay intact,
and `checkReceipt` still rejects the old store ID.
If a store-backed access item is unavailable after the ledger observation, the
current root halts without launching the consumer or publishing a gate receipt.
The existing observer on same-consultation relaunch rechecks the store; the
consumer uses its normal gate after successful rehydration.
For an open rolling round, the same observer checks the challenge original and
native child journal. Reentry before `sending` records a verified unavailable
route as missed without registering the old sibling. A sibling that settles
after the cursor save can be adopted from its matching native settlement and
published original; an unsettled sibling is not redispatched. `sending` without
a verified outcome is unconfirmed and is never resent. A verified outcome
without its sending boundary, a contradiction, or a rejected live transport is
an integrity failure. Steering is persisted in SQLite only at round close.
Foreground reads the
verified doubts/factual originals to ask the human, and the verified memo reference
to read a conclusion (the returned excerpt is only a preview).
Prose has no D4 caps or projection compaction. Eight factual doubts, eight deliberation doubts and
64 human/experiment IDs are checked before confirmation.

Round close empties the dispatch slots; the pinned round record supplies the
previous roster, original references, next director packet or memo, and
steering outcomes. On reentry the existing ledger observer restores this
projection at the saved head and checks each live slot against its matching
native settlement and published digest. It reconstructs the verified path,
phase controls and diagnostics rather than reading them from mission state.
An identical append replay returns the original result; a stale writer adopts
the committed head without applying or acknowledging the rejected operation.
When the tip contains committed human answers after a lost cursor save, relaunch
verifies the answer record's slot and phase basis, restores the open round and
continues evaluation. If a native steering outcome exists but no saved sending
stage proves it, the continuation halts without dispatch.
The observer's receipt is limited to 61440 bytes.

A pending replacement stores only kind, expectedRevision and canonical SHA-256.
Reentry MUST resubmit the identical complete replacement: matching digest finishes
the idempotent append, saves the decision digest and anchor, and clears the marker; missing or
different input blocks before any child. A confirmed failed comparison is archived
as a failed ledger round before a caller-requested new prepare, without changing
consumed/valid counts or making failed originals later essentials. Identical replay
reconciles an append/save cut. Native barriers never disappear through archiving.
