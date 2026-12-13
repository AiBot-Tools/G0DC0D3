# Guided Conclave workflows

Open **Conclave** just below **Loops** in the sidebar. On first use this opens
**Lead & Team**. The header shortcut still opens **Pair Review** on first use.
Reopening the dock in the same chat keeps the current setup. If a mission is
already on stage, use **+ New Mission** to configure the next one.

Choose the shape that fits the job.

| Preset | Shape | Best starting use |
| --- | --- | --- |
| Lead & Team | Lead plans → 1–3 specialists investigate → same lead answers | Divide an investigation across different models |
| Pair Review | Writer → Reviewer → same writer revises once | Everyday proposals, explanations and patch drafts |
| Independent Audit | Correctness + Security + Requirements → combined findings | Review supplied code or designs without anchoring reviewers on one another |
| Draft & Review | Writer → Reviewer + Test planner → final brief | Larger proposals with a separate verification plan |

## Set up a mixed team

1. Give the lead a specific question. For example, ask it to explain onboarding friction across setup, error messages and keyboard navigation.
2. Choose a lead model and one, two or three specialists. Pick the first specialist's model and click **Copy specialist 1** to reuse its selection across the visible specialists. You can then override any one of them.
3. Check the route and pass count, then launch. A lead with three specialists takes five passes. Each pass may need multiple model calls. The chat budget still applies.
4. On **Stage**, the lead appears at the center. Select a worker for details. The report count includes only successful specialist reports. **Timeline** and **Cards** retain the other runs in this chat.

For example, use Neon with one Fable specialist, or Astra with three Neon specialists. Availability depends on your own connections. Each selector shows the connection type. Auto follows the chat route and the same provider that returned the plan produces the final answer.

The lead writes one labeled assignment per specialist. Each specialist receives the original mission and the plan, works independently and sends evidence back to the lead. The plan is text. It cannot launch extra agents or change permissions. A failed plan stops dispatch. If some specialist reports are missing, the run is partial. If all are missing, the run fails.

## Review workflows

```mermaid
flowchart LR
  D[Drafter] --> R[Reviewer]
  D --> T[Test planner]
  R --> F[Final brief]
  T --> F
```

The drafter finishes before the two independent checks start. The final brief
receives the draft and both reviews. Every role, including the finalizer, has its
own model selector. Pair Review has two selectors: its final revision reuses the
actual writer provider, including when Auto routed the first draft. There is one
revision, not a debate loop. Explicit selections are pinned; an unavailable or failed
model is reported instead of silently replaced. Auto retains the existing chat
route and fallback policy. The existing Custom team modes remain available.

In the three review workflows, cards can move between positions with a pointer or arrow keys. Their stage
numbers and dependencies stay fixed. Small panels present the same sequence as
a vertical list. Layout and selections are session UI state: they reset on chat
changes and session clearing. Switching presets preserves each preset's selections
and layout separately within that session. They are not saved team templates.

## Execution contract

- `GET /api/conclave/workflows` exposes server-owned role definitions, stages,
  edges, capability flags, execution limits and privacy-eligible models.
- `POST /api/conclave/run` accepts `workflowId` and `workflowAssignments` mapping
  role IDs to provider IDs. Empty or missing values mean Auto. Pair Review uses
  `drafter` / `reviewer`; Independent Audit uses `correctness` / `security` /
  `requirements` / `finalizer`; Draft & Review uses `drafter` / `reviewer` /
  `test-planner` / `finalizer`. Lead & Team accepts a numeric `specialistCount` of 1 to 3 and assignments for `lead` and the first N of `specialist-1`, `specialist-2`, `specialist-3`. The picker starts at two and sends its chosen count. Direct API calls without a count use all three slots.
- Client modes, personas and coordinates cannot rewrite a preset's topology.
  Both run endpoints validate the workflow before dispatch.
- The existing Conclave round engine handles checkpoints, budgets, human gates,
  cancellation and resume. No second scheduler or graph execution library is added.
- Each specialist is bounded to eight model turns; the chat's total call budget
  still applies, including finalization. Cloud fan-out is bounded to two active
  roles. Routes that include local inference use one active role per Conclave run.
  This is a per-run limit, not a global GPU scheduler across multiple chats.
- Specialist turns inherit the chat's effort and sampling settings; finalization
  receives the chat's sampling settings. A Fast chat no longer silently gives its
  specialist turns the provider's default medium effort.
- Audit first passes have separate histories and do not receive sibling reports,
  even when local inference serializes them. Only finalization receives all reports.
  Agreement is not treated as proof; disagreements and provenance must survive.
- Guided roles use fixed built-in instructions. Saved custom personas or external
  harness overrides cannot replace them. Custom team behavior remains separate.
- A failed draft blocks dependent reviewers. A failed review remains visible as
  incomplete evidence and produces a partial run, even if synthesis succeeds.
- If every specialist fails, the run fails without asking a finalizer to invent a report.
- Workflow identity, role model selections and finalizer selection are checkpointed
  with the existing task state and removed by the existing task/session wipe.

**These specialists are read-only.** The drafter returns a proposal or patch text;
the test planner supplies reproducible checks marked NOT RUN. Conclave does not
apply code, browse the web or execute smoke tests in these presets. Capability
badges make that visible before launch. Chat permissions can further restrict
inspection. A completed run means the brief
was produced, not that the proposed software passed verification. Executable
verification should later use the existing sandboxed worker/adoption boundary,
with explicit artifacts and real test results passed between stages.

## Why these shapes

[Anthropic's workflow guidance](https://www.anthropic.com/research/building-effective-agents)
supports simple, explicit chains and evaluator feedback where criteria are clear.
[Google Research's comparison of agent systems](https://research.google/blog/towards-a-science-of-scaling-agent-systems-when-and-why-agent-systems-work/)
finds that coordination benefits depend on task structure, with sequential tasks
sometimes harmed by extra agents. Neither establishes this preset as universally
optimal, or validates Conclave's model-role pairings.

These are starting presets, not empirically ranked Conclave configurations. Before adding automatic architecture
selection, compare it against a single-agent baseline on the same missions,
models and budgets. Measure rubric quality, unresolved defects, wall time, calls,
cost and recovery rate. Keep those measurements local and opt-in; do not market
prior model-fit scores as measured workflow quality.

## Verification

`node --test test/conclave-workflows.test.mjs test/conclave-presets.test.mjs`
tests topology validation, routing, independent context, real Broker reads,
local/cloud concurrency bounds, human and budget pause/resume, failures and
read-only capabilities with deterministic providers.

`npm run smoke:conclave-workflows` runs an isolated Chromium session through all
four launch flows, returning lead, repeated specialists, resizing, per-preset model selection, keyboard/pointer movement,
capability labels, Custom team and 390px layouts. No paid provider calls are made.

For opt-in live testing against an already-loaded loopback model:

```sh
CONCLAVE_MODEL_URL=http://127.0.0.1:8080/v1 \
CONCLAVE_MODEL='your-loaded-model-id' \
CONCLAVE_REPORT=/tmp/conclave-live-report.json \
npm run smoke:conclave-tasks
```

This runs an invoice correction, a null-user/ownership code review and a local
setup UX review through each preset (twelve runs). It records outputs, timings,
calls, evidence reads, structural assertions and narrow content checks. Workspaces
and runtime state are disposable; reports default to the temporary directory.
No model download/reload, cloud calls, file writes by agents or shell execution.
Conclave human gates are set to sovereign to finish the matrix; human checkpoints
are exercised separately in deterministic integration tests. Passing this smoke
does not establish comparative model quality or superiority over a single agent.
The live matrix uses Fast effort, temperature 0, the normal read-only tool set,
a 2,048-token initial specialist output allowance, a 120-second request timeout
and a 240-second deadline per case. Finalization requests up to 6,144 tokens,
subject to the provider's effective ceiling. The provider catalog can raise the
constructor's requested ceiling; that value is not a guaranteed hard cap here.
These deliberately bounded smoke settings differ from normal local-provider
defaults. A failure identifies a problem under this configuration, not a failure
of every model or budget. Fast effort is inherited by specialist turns; the
existing finalization `draft()` API receives sampling settings but not effort.
Set `CONCLAVE_CASE=pair-review:invoice` (or another preset/task pair) to repeat one case.

Set `CONCLAVE_SCREENSHOT_DIR` to save desktop and mobile previews from the smoke.
The repository's full test, typecheck, deep-smoke and desktop-build gates also apply.
