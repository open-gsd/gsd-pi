// Project/App: gsd-pi
// File Purpose: Where GSD makes the commits and the branch for a workflow or a quick task, and merges a
// quick task. They work on the whole checkout, and the yes for a project covers only its folder.

import { resolve } from "node:path";

import { plainText } from "../../shared/plain-text.js";
import { filesReason } from "../../shared/project-notice.js";
import { isProjectTrusted, projectTrustRoot } from "../../shared/project-trust.js";
import { runGit } from "./git-service.js";
import { isSamePath } from "./safe-path.js";

/**
 * Why GSD makes no commit and no branch for a task in the project of `basePath`, or undefined when
 * it may: with a yes for the files, or when the project is the root of its checkout. `rule` is the
 * part of the message that says what needs the yes.
 */
export function whyNoTaskBranch(
  basePath: string,
  rule = "makes a branch only with the project's yes. Working on the current branch.",
): string | undefined {
  if (isProjectTrusted(basePath)) return undefined;
  const checkout = runGit(basePath, ["rev-parse", "--show-toplevel"], { allowFailure: true });
  // A worktree that GSD made is its own checkout, and its project is another folder.
  if (checkout && [basePath, projectTrustRoot(basePath)].some((folder) => folder && isSamePath(folder, checkout))) return undefined;
  // Git prints forward slashes on Windows too.
  const place = checkout ? `This project is inside the repository ${plainText(resolve(checkout))}` : "Git names no root for this checkout";
  return `${place}, so GSD ${rule} Reason: ${filesReason(basePath)}`;
}
