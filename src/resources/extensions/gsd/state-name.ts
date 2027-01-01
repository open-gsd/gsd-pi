// gsd-pi — The one rule for an id or name from the project state that becomes a file or folder name.

import { plainText } from "../../shared/plain-text.js";
import { isSafePathSegment } from "./safe-path.js";

/** An id or name from the project state is not the name of one file or folder. */
export class UnsafeStateNameError extends Error {}

/** Why `value` cannot name a file or folder, or undefined when it can. */
export function stateNameProblem(value: string): string | undefined {
  if (typeof value === "string" && isSafePathSegment(value)) return undefined;
  return `\`${plainText(String(value))}\` cannot be used as a file name. GSD writes no file with this name.`;
}

/**
 * `value`, when it is the name of one file or folder. Call this where the path is built, for each
 * id or name from the project state. Throws before anything is written.
 */
export function stateName(value: string): string {
  const problem = stateNameProblem(value);
  if (problem) throw new UnsafeStateNameError(problem);
  return value;
}
