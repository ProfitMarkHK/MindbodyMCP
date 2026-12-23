# Bounded review loops

Use a bounded review loop when an issue, change, or decision is moved into its own T3 thread. One issue or change per thread; the thread owns the fix/change in its own worktree or checkout. An unsettled thread is a working thread, not an idle one. Evidence-only threads rubberduck the evidence and decision-only threads rubberduck the decision; neither invents a code change to make the loop look active.

- **Coordinator.** Plan the scope, write the brief, choose the gate, call `orchestrator_capabilities` before the first `delegate_task`, integrate the result, and judge convergence. The coordinator does not edit, commit, push, publish, or comment on issues/PRs in the thread's place.
- **Thread.** Do the work in its own checkout. Apply every `blocker` and `substantive` finding, re-run the applicable gate, and send the revised diff or decision to the next reviewer. Do not commit, push, publish, use live credentials, or write to GitHub without approval.

## Round protocol

- Round 0, before any reviewer: run the repository's applicable local gate on the exact diff under review and fix what it reports. The first reviewer round starts only after the gate passes. If it cannot pass, put its raw failing output in the brief instead of sending the diff for review. A reviewer should not be asked to find what a local gate would have caught.
- Choose the reviewer before round 1. A Claude model never reviews work that a Claude model planned, proposed or implemented.
  - **A Claude model did any of that work:** ask the user which model should review. Offer the eligible non-Anthropic models that `orchestrator_capabilities` lists, including any that another provider serves, and wait for the answer. Do not start a round without it.
  - **No Claude model did:** use `providerInstanceId: claudeAgent`, `model: claude-opus-5-6`.
  - **You cannot tell which model did the work:** treat it as Claude's and ask.
- Each round uses a fresh, read-only `delegate_task` with role `review` and that reviewer. Keep the same reviewer for every round; if a Claude model makes the fixes between rounds, a Claude reviewer is no longer allowed, so ask. This is a deliberate exception to the fallback guidance in [`AGENTS.md`](../../AGENTS.md), "Delegation". Call `orchestrator_capabilities` once per thread first; use the reviewer only after that call confirms it. Do not substitute another provider, model, native tools, Workflow, or a CLI. If the provider/model is unavailable or the delegate fails, stop the loop and report the exact error.
- The brief gives one bounded scope, the files to read first, established facts, the exact evidence to return, the current diff or decision, and the last gate result. Ask for findings classified as `blocker`, `substantive`, or `nit`, each with `file:line` evidence, and an explicit verdict: `only nits remain` or not.
- Fix every `blocker` and `substantive` finding in the same round where practical. Re-run the applicable gate. Send the revised diff or decision, the gate output, and the prior findings to a new delegate in the next round; never reuse a completed delegate for a new verdict.
- Stop early when a fresh reviewer says `only nits remain`. Otherwise stop at three rounds. If the cap is reached without convergence, report the cap, the outstanding `blocker`/`substantive` findings, and the gate result; do not do a fourth round by hand.

## Evidence and gates

- Record the reviewer link, the finding list with `file:line` evidence, the exact edits made in response, and raw gate output with secrets redacted.
- Gate evidence records the diff it ran on: a SHA-256 of `git diff <base>` (working tree against the base, so uncommitted edits count), printed next to the gate output. Evidence whose hash differs from the current diff is stale and must be re-run before it is cited to a reviewer or in a handoff.
- [`docs/quality-gates.md`](../quality-gates.md) is authoritative and `bun run check` is the full local gate; do not copy gate counts into prose.
- An agent's PASS is advisory. A second, independent agent re-runs the applicable gate before the result is relied on. Manual gates stay manual and are reported as manual, not as green.

## Cost and concurrency

- One issue per thread, one review delegate per round, and no more than three rounds. Run review delegates serially unless the user explicitly raises the concurrency cap; parallel work elsewhere in the thread is fine.
- Keep briefs short: send the diff or decision, the specific question, and the evidence requested, not the whole thread history. Stop at the first `only nits remain`; do not ask for another review to polish nits.
- Duplicated review is a cost, not a safety feature. The coordinator integrates and judges; it does not silently become a second reviewer. A new delegate reviews only the current state, with the prior findings attached.

## Handoff

- End each thread with: rounds used; edits per round; remaining nits; gate command and result; delegate links; commit/push/publish state (`none` unless approved); and any unresolved decision for the user. Lead with the outcome, then what was verified, what was assumed, and what remains.
