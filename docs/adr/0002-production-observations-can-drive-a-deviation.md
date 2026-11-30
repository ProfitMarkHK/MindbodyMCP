# Production observations can drive a deviation too

## Status

Accepted. Recording date 2026-11-29. Amends [0001](0001-write-to-observed-sandbox-behaviour.md).

## Context

[0001](0001-write-to-observed-sandbox-behaviour.md) says the server follows
observed behaviour where it differs from `docs/openapi.json`, and that the
sandbox is the only authority for such a deviation.

The sandbox cannot show everything. `SaleDateTime` is the case that raised this
(D-11 in [`mindbody-spec-discrepancies.md`](../mindbody-spec-discrepancies.md)):
the sandbox showed that its time of day is UTC, and that its date is the site's
date was first seen on a production site. Sandbox rows read afterwards agree.
The server runs against production sites, so what they do is what it has to
handle.

## Decision

**Where the specification and the live API disagree, an observation of the live
API decides, whether it was made on the sandbox or on a production site.**

This changes 0001 as follows. Everything else in it stands.

- **Rule 1:** the disagreement is between the specification and the observed
  API, on either environment.
- **Rule 2:** the evidence names the environment it came from. This repository
  is public, so production evidence is recorded without client data, record
  identifiers, sales figures or the business's name.
- **Rule 3:** an observation of the live API is the only authority, from the
  sandbox or from production. The documentation site, a forum post and a
  previous version of this code are still not.
- **Production probes:** they are read-only, and the operator approves each run
  before it happens.
- **Call-site marker:** `// SANDBOX-OBSERVED (differs from spec):` when the
  sandbox shows the whole behaviour, and
  `// PRODUCTION-OBSERVED (differs from spec):` when any part of it rests on
  production. The second line is unchanged.
- **Deviation tables:** the column headed "The sandbox does", here and in
  [`API.md`](../API.md), means what was observed. A row that names no
  environment was observed on the sandbox.

If the sandbox and production disagree with each other, the entry records both
and says which one the code follows and why.

## Consequences

A behaviour that only production shows can now be handled instead of waiting for
the sandbox to show it.

Production evidence is harder to repeat. It needs production credentials, and a
case that depends on a write cannot be staged there freely.

## When this changes

If the sandbox can reproduce a deviation that was recorded from production, add
the sandbox evidence to its entry. If the two then differ, the rule above for
disagreement applies.
