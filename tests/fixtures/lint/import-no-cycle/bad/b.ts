// Intentional violation: import/no-cycle. b.ts imports a.ts, which imports b.ts.
import { a } from "./a";

export const b = a + 1;
