# Gate 13 type fixtures

Compiled by `tests/pagination-gate.test.ts` with `tsc -p tests/fixtures/gate13/tsconfig.json`,
under the same options as `src/`. Never executed, except `escape-cast-call.ts`.

- `escape-*.ts`: one per way a Mindbody read once slipped past the old call-site
  scanner. Each offending line carries `// @ts-expect-error`; if the client's
  types ever stop refusing it, the directive is unused and the compile fails.
  Three escapes are invisible to types and have their own named checks instead:
  `escape-cast-call.ts` (the runtime guard) and `escape-fetch-mindbody.ts` /
  `escape-fetch-dynamic.ts` (the no-network-client check).
- `still-caught.ts`: the forms that must stay compile errors, one directive each.
- `ok-forms.ts`: forms that must compile (multi-line, generic, `fetchAllPages`).
