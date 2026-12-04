// Clean: a.ts imports b.ts, and b.ts imports nothing, so there is no cycle.
import { b } from "./b";

export const a = b + 1;
