# Execute workflows

`/execute <id>` launches the named `pitako.execute` workflow against a complete
spec in the designated worktree. The root owns dispatch, checks, and admission.
The director is read-only and selects one backlog task per implementation loop.
The worker is the only product writer. See the
[execute skill](../skills/execute/SKILL.md) for launch and recovery procedures.

## From admission to final acceptance

Admission binds the native mission, worktree, immutable spec sources, frozen
amendments, and cycle limit. `advance` drains pending writes before it prepares
the backlog and observes requests. The director returns `select`, keyed `changes`,
and a `reason`. `selection` applies the changes against the expected backlog
digest, observes requests, and captures the first worker baseline when eligible.
An implementation loop and a final-phase loop each use one cycle.

```mermaid
flowchart TD
    A["Admit mission, sources, and cycle limit"] --> B["Advance: drain, prepare, observe requests"]
    B --> C["Read-only director"]
    C --> D["Validate and apply selection"]
    D -->|Select a pending task| E["Run worker attempts in the task slot"]
    D -->|No unfinished tasks| F["Run the final phase"]
    E -->|Task settled or gaps, cycles remain| B
    F -->|Gaps, cycles remain| B
    E -->|Halt or cycle limit| G["Return the retained outcome"]
    F -->|Fulfilled, halt, or cycle limit| G
```

## Inside a worker attempt

The root waits for the worker to settle. The gate measures the metric, if the
task has one. It runs the focused checks if the worker reports `complete` or
the task has no metric. The grouped close runs request observation, the gate,
and the seal for attempts that do not reach task review. It reuses a matching
gate receipt instead of running the checks again.

```mermaid
flowchart TD
    A["Capture baseline and run worker"] --> B["Worker settles"]
    B -->|Complete result| C["Run or reuse gate"]
    B -->|Continue, gaps, or blocked| D["Grouped close: observe requests, gate, seal"]
    C -->|Checks pass, no mutation| E["Compute slot delta"]
    C -->|Checks fail or mutate the candidate| D
    E -->|No journaled writes| D
    E -->|Journaled writes| F["Read-only task reviewer, then synthesis"]
    F -->|Admitted| G["Observe requests and seal unit"]
    F -->|Rejected| H["Observe requests and seal pause"]
    H -->|First rejection and repair allowed| I["Run the single repair in the same slot"]
    I --> B
    H -->|Repair rejected or spec exclusion conflict| L["Leave gaps for the director"]
    D -->|Unit verified and admitted| M["Mark task done"]
    G --> M
    D -->|Useful pause, no exhausted repair| N["Try the same task again within the slot limit"]
    N --> A
    D -->|Incomplete repair or failed repair checks| L
    D -->|No useful continuation| L
    D -->|Stall| O["Return task to director or halt on second stall"]
    D -->|Blocked| P["Halt"]
```

Task review uses journaled paths across the slot, including writes later
reverted. It compares the candidate with the slot's original baseline. A review
rejection can authorize one repair even if the first attempt stalled. A
complete repair with passing gates goes through review again, including the
prior blocking findings. Sealing alone does not mark the task done. The
workflow must admit the unit against the same candidate the gate observed.

Progress means a metric result closer to the target than the best so far.
The gate reads the last nonempty metric output line as a finite number. If the
task has no metric, progress means a larger fraction of passing focused checks.

## Inside the final phase

Acceptance runs the backlog's full procedure. Integrated review shares the
[review phases](review.md#review-phases), but uses the execute cursor and adds
materiality screening. Compliance independently checks the complete frozen
specs and amendments, not just the task list. Review and compliance receive
the same committed blocking acceptance evidence, even if no worker ran.

```mermaid
flowchart TD
    A["Run or reuse final acceptance"] -->|Current, blocking checks pass| B["Integrated adversarial review"]
    B -->|Clear screening| C["Whole-spec compliance"]
    B -->|Material gaps| G["Record gaps and close the loop"]
    C -->|Gaps| G
    C -->|Fulfilled| D["Closing: verify checkout and archive"]
    D -->|Same candidate and current evidence| E["Complete invocation"]
    D -->|Candidate changed| G
    A -->|Ordinary check failure or mutation| G
    A -->|Eligible timeout, environment error, or repeated failure halt| H["Return a halt"]
    B -->|Blocked| H
    C -->|Blocked| H
```

Ordinary acceptance failures and material review or compliance gaps can
create new backlog tasks. They do not reopen settled tasks or start a hidden
repair. Closing requires the same candidate, current checks, clear
screening, and fulfilled compliance. A native barrier or an essential save
failure can stop any phase.

## Limits

Byte limits apply to UTF-8. A limit on a serialized value includes its JSON
framing unless the row identifies a text field.

| Limit | Value | What it protects | What happens at the limit or on overflow |
| --- | --- | --- | --- |
| Selected spec and inherited sources | 39,936 B for the complete selected snapshot; at most two inherited `sourceRefs` | Complete source delivery without concatenating inherited files into the snapshot | Admission rejects oversized snapshots or too many refs. |
| Invocation cycles | `pitako.execute.maxCycles`, default 3, configurable as a positive safe integer | The authorized work budget, including the final phase | The worktree setting overrides the global setting at admission. At exhaustion with gaps, the invocation ends `partial`. Relaunch does not renew cycles. |
| Attempts and stalls | At most 3 attempts per slot. Three consecutive non-improving attempts mark a stall. The second stall of the same task ID halts. | Repeated work without progress | Attempt 4 is refused. A stalled task needs a changed definition or a split before selection can proceed. A second stall returns `needs-decision`. |
| Task-review repair | One per slot; no extra cycle | The scope of a review-driven correction | A second rejection, incomplete repair, or failed repair checks leave gaps. A spec exclusion conflict skips repair. |
| Execute cursor | 16,384 B including the pretty-printed state wrapper | Bounded mission state | The workflow rejects the save. An essential save failure prevents dependent dispatch. |
| Loop-io transport and worker reserve | 61,440 B for transport and for the launch budget including reserves; 23,552 B reserved for the worker original and its metadata | Complete JSON below the native 64 KiB stdout tail | Oversized receipts fail closed. A launch that cannot fit the reserved evidence is refused before dispatch. |
| Selected task and backlog `remaining` | 5,632 B for the selected-task projection with settlement reserve; 1,024 B for backlog `remaining` text | Task definition, progress, and continuation in the grouped budget | Backlog validation rejects oversized tasks or text. The text bound is not the worker result schema. |
| Board view | 12,288 B for a grouped view; 5,919 B for the serialized current HUMAN and DECISION array | Binding rules and room for gate evidence | Advisory posts can be omitted. Binding rules are never truncated. Overflow halts for human consolidation. |
| Task-review recovery projection | 8,192 B | Bounded reviewer and synthesis projections, not the native originals | The workflow refuses an oversized projection instead of dropping evidence. |
| Worker handoff and gate tail | 2,048 B each | Advisory continuity and inline diagnostics | Handoffs and tails are clipped, and the wire can carry less. Gate logs remain available by digest. |
| Worker and execute-owned analysis deadlines | 4 h by default per worker attempt or analysis child | A bounded worker or analysis run | Eligible pure timeouts halt as `partial`. `workerMs` and `reviewerMs` can override the defaults. |
| Gate deadlines | 30 min per command by default. `gateFloorMs` can raise the effective deadline and defaults to 0 ms. The metric has a 30 min allowance. | Sequential checks and the enclosing gate or grouped close | The transport deadline is the sum of effective command deadlines, the metric allowance if present, and 1 h overhead, with a 4 h minimum and a 2,147,483,647 ms maximum. A timed-out command is not a pass. |
| Timeout overrides | Optional `args.timeouts` fields are safe integers from 1 through 86,400,000 ms | Operational changes without rewriting saved intentions | Invalid values are rejected. Omitted fields keep their values. An empty object resets defaults. |
| Timeout renewal | At most 3 generations per eligible step, including the first, subject to the attempt limit for workers | Recovery without unlimited relaunch | At the cap, a new invocation is required. Renewal requires a strictly larger applicable timeout and does not clear a native barrier. |
| Technical retries | Up to 3 total attempts each for transient initial inspection or state saves, and for retryable closing publication | Recovery of the same operation, not permission to repeat work | Permanent failures and native barriers are not retried through these routes. Exhaustion reports the retained cause. |
| Native per-run spawn budget | pi-subagents `maxSubagentSpawnsPerRun`, default 64, configurable outside the named launch | Child fan-out for a native top-level run | The exact pre-launch refusal yields `budget-exhausted` after a save. Repeated exhaustion without progress halts for human intervention. |
| Pitako's full test suite | 10 s per test through `bun run test` | The suite's own test deadline, separate from workflow deadlines | Bun fails a timed-out test. See [Verification](../GATES.md). |

The launch budget can reject an otherwise eligible third attempt. The
[grouped a3 after a failed a2](engineering.md#grouped-capture-of-a-third-attempt)
measures 64,253 B at the realistic maximum and fails closed.

## Validations

| What the workflow checks | When | Result on failure |
| --- | --- | --- |
| Physical worktree and mission identity, complete selected and inherited sources and their hashes, frozen amendments, and admitted settings | Admission and applicable reentry; consumers must read and hash the complete source references | Stop before dependent work. An incompatible association or changed original is not a new admission. |
| Backlog schema and expected digest, task dependencies, focused gates, and a changed definition for stalled re-selection | `advance` and `selection` | Invalid backlog bytes or digest drift halt. Invalid task selection leaves diagnosed gaps. |
| Checkpoint intent, journaled writes, native worker producer and original digest | Before worker dispatch, gate admission, and checkpoint recovery as applicable | No blind redispatch or unit admission. Recovery requires the retained evidence and current native authority. |
| Frozen commands, metric, and candidate before and after checks | At gates and gate receipt reuse | Failed or mutating gates cannot admit a unit. Reuse requires a matching intact receipt. |
| Slot delta provenance and synthesis scores for completeness, correctness, and scope | After passing gates on a complete file-writing task | Admission requires all three scores to be at least 9, no blocking finding, and no spec exclusion conflict. `introducedByDelta: true` and `affectsTask: true` block. For a carried task, a finding also blocks unless it is known to predate the task. Rejection follows the repair limit above. |
| Final selection and acceptance evidence | Before final acceptance and before review or compliance consumes its results | Unfinished tasks prevent final selection. An exception needs a current Board HUMAN reference and at least one command must remain blocking. An environment error blocks rather than becoming a task. |
| Review originals, materiality screening, and the compliance inventory | Before dependent final phases | Missing or contradictory evidence prevents a conclusion. Only `clear` permits compliance. A fulfilled inventory cannot be empty or entirely not applicable. |
| Singular terminal checkout observation and matching candidate | At ordinary closing | Missing or invalid publication cannot close the invocation. Candidate drift makes prior acceptance and analyses stale. |

## How an invocation ends

- **The root continues.** A settled task or remaining gaps return control to the
  next loop while cycles remain. Fulfillment closes the invocation. Last-slot
  gaps end it as `partial`, with remaining work requiring new human authorization.
- **The foreground relaunches the same invocation.** A pure timeout can renew
  only the eligible step after verified terminal evidence, with no Stop or
  other barrier. The applicable `reviewerMs`, `workerMs`, or `gateFloorMs` must
  exceed the reported `launchedMs`. For gate transport, the derived total must
  exceed it too. The worker timeout route applies to the exact restoring
  worker. On `budget-exhausted`, a fresh top-level launch renews native run
  capacity, not execute cycles. If native resume refuses the workflow resource
  digest within the same installed version, a fresh named launch with identical
  args and no `reuseFrom` lets Pitako reconcile the saved cursor without
  repeating committed gates or admitted work. This is not a migration. An
  accidental interruption normally uses native resume if the runtime permits it.
- **A human ruling precedes a new invocation.** For a human-needed `blocked`
  halt, `needs-decision`, a recorded Stop, or HUMAN and DECISION overflow,
  the foreground does not advance the old invocation. The human resolves the
  impediment and supplies a current ruling for the spec's Board topic as
  `HUMAN`. A recorded Stop requires a real later continuation request. Binding
  band overflow requires consolidation rather than omission. A new invocation
  does not override native Stop, permission, or activity barriers.

The same worktree's `.pitako/backlog/<spec-id>.json` persists across invocations.
Done and obsolete task IDs remain in the backlog. A new invocation does not
erase admitted work or reopen task IDs.
