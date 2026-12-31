// Project/App: gsd-pi
// File Purpose: Which files in a folder are workflow definitions. The list of the project files that need a
// yes and the lookup of workflows both ask this, so that they agree. Imports nothing from other GSD files.

import { readdirSync, statSync } from "node:fs";
import { extname, join } from "node:path";

const DEFINITION_ENDINGS = new Set([".yaml", ".yml", ".md"]);

/** The names of the definition files directly in `folder`. Folders do not count: GSD keeps artifacts there. */
export function workflowDefinitionFiles(folder: string): string[] {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return [];
  }
  return names.filter((name) => {
    if (!DEFINITION_ENDINGS.has(extname(name).toLowerCase())) return false;
    try {
      return statSync(join(folder, name)).isFile();
    } catch {
      return false;
    }
  });
}
