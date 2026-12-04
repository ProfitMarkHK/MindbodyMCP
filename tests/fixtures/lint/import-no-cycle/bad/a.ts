// Intentional violation: import/no-cycle. a.ts and b.ts import each other.
// Excluded from `bun run lint` by .oxlintrc.json ignorePatterns; scripts/review-gates.ts lints it.
import { b } from "./b";

export const a = b + 1;
