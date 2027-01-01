import { readdirSync } from "node:fs";
import { statePath, StatePathError } from "./safe-path.js";

/** Keep a bounded list for one notification or one doctor issue. */
export class LogPathProblems {
  private readonly messages: string[] = [];
  private omitted = 0;

  add(problem: StatePathError): void {
    if (this.messages.length < 10) this.messages.push(problem.message);
    else this.omitted++;
  }

  get message(): string {
    const details = this.messages.join("\n");
    return this.omitted ? `${details}\nand ${this.omitted} more` : details;
  }
}

/** Doctor can still count the ordinary files in a folder with links. */
export function logFileNames(
  root: string,
  folder: "activity" | "debug",
  problems: LogPathProblems,
): string[] {
  const names: string[] = [];
  try {
    const dir = statePath(root, "directory", folder);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile()) names.push(entry.name);
      else if (entry.isSymbolicLink()) {
        try { statePath(root, "entry", folder, entry.name); }
        catch (error) { if (error instanceof StatePathError) problems.add(error); }
      }
    }
  } catch (error) {
    if (error instanceof StatePathError) problems.add(error);
    // A missing or unreadable log folder contributes no files.
  }
  return names;
}
