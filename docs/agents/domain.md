# Domain Documentation

This project keeps no architectural decision records and no `CONTEXT.md`.
Intent and design are carried by the code itself: names, types, extracted
functions and tests. Where a fact cannot be expressed in code, it lives in one
of these documents.

| Document | What it holds |
|---|---|
| [`docs/TOOLS.md`](../TOOLS.md) | Every tool, its parameters, guards and return shape. |
| [`docs/CONFIGURATION.md`](../CONFIGURATION.md) | Settings, read-only mode, late-cancel windows, timezones and cache scope. |
| [`docs/AUTH.md`](../AUTH.md) | Where the server runs, whose Mindbody login it uses, and staff sign-in. |
| [`docs/LOCAL_DEV.md`](../LOCAL_DEV.md) | The local sidecar, the credential probe and recovering a refused user token. |
| [`docs/API.md`](../API.md) | Field references, the appointment status table, the pricing map, and the deliberate deviations from the Mindbody spec with the rules for adding one. |
| [`docs/mindbody-spec-discrepancies.md`](../mindbody-spec-discrepancies.md) | The evidence behind every finding: request, status and response, by id (C-n, D-n, E-n, F-n). |
| [`docs/beta-smoke.md`](../beta-smoke.md) | The beta deployment model and the read-only sandbox smoke. |
| [`docs/SECRETS.md`](../SECRETS.md) | How credentials are resolved and kept out of the server's environment. |
| [`docs/quality-gates.md`](../quality-gates.md) | Every gate and its command. |

Skills that look for `CONTEXT.md` or `docs/adr/` should read these instead.
When a decision changes, change the code and tests first, then the document
that records the fact.
