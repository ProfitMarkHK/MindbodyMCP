# What good tests look like

Gate 1 says the suite passes. This file decides whether passing means
anything. Read it when judging Gate 4 (test quality), when Gate 4b
(state-transition coverage) applies, and whenever a change adds or edits tests.
Both gates are defined in [quality-gates.md](quality-gates.md).

## The bar every unit test must clear

**The assertion must be independent of the implementation.** The only
exceptions are the four listed under [When an assertion may depend on the
implementation](#when-an-assertion-may-depend-on-the-implementation). The
standing question: if a realistic bug were introduced, would this test fail? A
test that would still pass is restating the implementation, not testing it.

Ask the reverse as well: would this test still pass after a refactor that
changes no behaviour? If not, the test is coupled to the implementation unless
one of the four exceptions covers it.

A good unit test:

- supplies known inputs and asserts exact expected outputs, errors or side
  effects, or asserts a property that must hold across generated inputs
  (property-based testing)
- asserts on outputs or on state, not only on "returned without error" or the
  presence of a log line
- covers invalid inputs, missing data, timeouts and failure paths, not only the
  happy path
- is deterministic: no wall-clock time, no live network, no unseeded
  randomness. Time and randomness arrive through a seam (an injected clock or
  generator) so a failure path can be frozen and replayed
- runs in the suite that executes on every change: `bun test ./tests`

A test that counts calls without asserting what was passed to them proves less
than it appears to. If the behaviour is "back off with growing delays" or "do
not fetch again", assert the recorded delays or the recorded call count, not
merely that the code called something.

## Full-task tests are judged differently

End-to-end, acceptance and smoke tests check the final state of the system with
ordinary code, assert invariants rather than exact step sequences, and may
legitimately touch the live network or record an explicit skip when the
environment has no data. See [../tests/e2e-mcp-server.test.ts](../tests/e2e-mcp-server.test.ts)
and [../tests/live/README.md](../tests/live/README.md). The independence
question applies to them unchanged; the other criteria above are unit-test
criteria.

## When an assertion may depend on the implementation

Four kinds of assertion may legitimately fail when the code behind them is
refactored. Each is acceptable only in the form given here.

- **An exchange at a boundary the code does not own.** What the code sends to
  or accepts from a clock, a network endpoint, a queue or a database can be
  recorded and asserted directly, because the exchange is part of the
  behaviour. Record it at that boundary. Do not record calls between the code's
  own parts.
- **State the code does not expose (Gate 4b).** When a transition produces no
  observable output, assert the call counts, arguments and order that the
  transition produces. Record them at a boundary from the first case where one
  exists. Do not add a hook to an internal function only so a test can observe
  it.
- **A performance or security requirement.** When a latency limit, a memory
  limit or an authorisation check is itself a requirement, a test asserts on it
  directly, even though the fast or safe implementation is part of "how".
- **A declared property of the source.** When documentation declares that code
  is clock-free, does no I/O or makes no network call, a lint rule or source
  search may test the source text.

Outside these four, a test that fails after a behaviour-preserving refactor
fails Gate 4. Fix: assert on outputs or state, or on an exchange at a boundary.

## Three failure smells

Each smell looks like coverage but can pass while the behaviour under test is
wrong.

**Circular assertion.** The test computes its expected value with the same
code it is testing, so a wrong formula and a wrong expectation move together
and the test still passes. It proves plumbing at best. Fix: take the expected
value from an independent source, or hard-code a literal computed once by hand
and recorded with its derivation.

**Vacuous pass.** A guard means the test's real assertion never runs. The usual
shape is asserting only when the response is non-empty, or accepting an empty
result as success. The suite passes while proving nothing. Fix: assert the
response is non-empty, or turn "no data" into an explicit skip with a status
visible in the output.

**Masking fixture.** The fixture never enters the branch under test, so wrong
behaviour passes as correct. A degenerate input that happens to produce the
right answer is the classic case. Fix: choose a fixture that discriminates
between the correct answer and the most plausible wrong answer, and say in the
test which wrong answer it would catch.

## Before submitting a test

1. Does it check a deterministic unit of logic, or a full task outcome? Both
   are valid; the assertion style differs.
2. Is the expected value derived independently of the code under test?
3. Name the realistic bug it would catch. If no bug comes to mind, the test is
   decorative.
4. Can a second reviewer verify the expected outcome without reading the
   implementation?
5. Would this test still pass after a refactor that changes no behaviour? If
   not, which of the four exceptions covers it?
6. If the code retains state across calls, which transition does this test
   enter? (Gate 4b.)
7. Does it only assert that an invalid state cannot occur? If a constructor,
   sum type or parse boundary could make the state unrepresentable, prefer the
   construction and keep a boundary test that valid input is accepted and
   invalid input rejected. Keep the test when the invariant is external, the
   language cannot express it, or a cast or escape hatch bypasses the
   construction.

## The state-transition audit (Gate 4b)

Most code that retains state hides implicit state machines. This repository's
changed code often does: the TTL cache in [../src/cache/index.ts](../src/cache/index.ts)
(hit, miss, expiry, site-scoped delete), the pagination cursor in
`fetchAllPages` in [../src/api/client.ts](../src/api/client.ts) (advance,
terminate, replay guard, page budget), the retry counter in the same client,
the OAuth token lifecycle in [../src/api/auth.ts](../src/api/auth.ts) (issue,
refresh before expiry, refusal), the cancellation guards in
[../src/tools/appointmentManagement.ts](../src/tools/appointmentManagement.ts)
and [../src/tools/cancelBooking.ts](../src/tools/cancelBooking.ts), and the
seat bookkeeping in [../src/tools/seatState.ts](../src/tools/seatState.ts).
The states are rarely declared anywhere. They are implied by the code.

The audit:

1. **Enumerate.** List every piece of state the changed code retains across
   calls, and the transitions the code implements around it.
2. **Check entry.** For each transition, either a test enters it, or say why
   it is unreachable. The interesting ones are the failure and edge
   transitions the code explicitly implements: a rejected request evicted so
   the next call retries; the runaway-loop guard firing; a failed fetch
   leaving no cache entry; a newer record not downgraded by a stale one;
   duplicates collapsing; an iteration budget honoured.
3. **Test through observable effects.** State is usually not exposed, so
   assert transitions by what can be observed: call counts, recorded
   arguments, output contents and order. Record them at a boundary the code
   does not own where one exists. The limits are in [When an assertion may
   depend on the implementation](#when-an-assertion-may-depend-on-the-implementation).

The gap pattern this audit exists for: happy-path transitions get tested
naturally, while failure and edge transitions the author took care to
implement go unentered.

The examples above are illustrations, not a checklist. Enumerate the machines
the code in front of you actually retains, and name the transitions in the
project's own terms.
