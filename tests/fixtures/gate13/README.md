# Gate 13 type fixtures

Compiled by `tests/pagination-gate.test.ts` with `tsc -p tests/fixtures/gate13/tsconfig.json`,
under the same options as `src/`, so an escape caught here is caught in `src/` too. Never
executed, except `escape-cast-call.ts`. The tsconfig lists `types: ["node"]` because
TypeScript 7 no longer loads `@types/node` unless a file imports a `node:` module.

- `escape-*.ts`: one per way a Mindbody read once slipped past the old call-site
  scanner. Each offending line carries `// @ts-expect-error`; if the client's
  types ever stop refusing it, the directive is unused and the compile fails.
  Three escapes are invisible to types and have their own named checks instead:
  `escape-cast-call.ts` (the runtime guard) and `escape-fetch-mindbody.ts` /
  `escape-fetch-dynamic.ts` (the no-network-client check).
  - `escape-aliased-import.ts`: the client imported under another name.
  - `escape-computed-member.ts`: `client["get"]`.
  - `escape-method-reference.ts`: the method bound away from its receiver, so the
    call site no longer says `.get`.
  - `escape-pager-as-value.ts`: `fetchAllPages` handed around as a value, so the
    path is never at a call site.
  - `escape-renamed-receiver.ts`: a renamed receiver parameter, with the path
    hoisted to a module constant.
  - `escape-renamed-receiver-dynamic.ts`: a renamed receiver with a path built at
    run time.
  - `escape-this-mindbody.ts`: the client held as a class field.
  - `escape-fetch-mindbody.ts`: a script reading Mindbody with the global `fetch`,
    the URL hoisted to a constant.
- `still-caught.ts`: the forms that must stay compile errors, one directive each.
  An unused `@ts-expect-error` fails the gate.
- `ok-forms.ts`: forms that must compile (multi-line, generic, `fetchAllPages`).
