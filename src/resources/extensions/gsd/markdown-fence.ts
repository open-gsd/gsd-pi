// Project/App: gsd-pi
// File Purpose: Fenced code block boundaries in Markdown.

export interface FenceState {
  char: string;
  length: number;
}

/**
 * CommonMark fenced-code tracking: a fence opens with three or more backticks
 * or tildes indented at most three spaces and closes only with a bare line of
 * the same character at least as long as its opening delimiter at the same
 * indentation limit, so a ``` example inside a ```` block stays fenced and a
 * four-space-indented delimiter is an indented code block, not a fence.
 */
export function fenceTransition(state: FenceState | undefined, text: string): FenceState | undefined {
  if (state === undefined) {
    const opening = /^ {0,3}(`{3,}|~{3,})/u.exec(text);
    return opening === null ? undefined : { char: opening[1][0], length: opening[1].length };
  }
  const closing = /^ {0,3}(`{3,}|~{3,})\s*$/u.exec(text);
  if (closing !== null && closing[1][0] === state.char && closing[1].length >= state.length) return undefined;
  return state;
}

/**
 * The text outside fenced code blocks, and the number of blocks. A plan nests
 * blocks in list items, so a fence counts at any indentation and after a bullet.
 */
export function splitFencedCode(markdown: string): { text: string; blockCount: number } {
  const outside: string[] = [];
  let blockCount = 0;
  let fence: FenceState | undefined;
  for (const line of markdown.split(/\r?\n/)) {
    if (fence !== undefined) {
      fence = fenceTransition(fence, line.trimStart());
      continue;
    }
    const content = line.replace(/^\s*(?:(?:[-*+]|\d+[.)])\s+)*/, "");
    // Backticks later on the line make it inline code: ```npm test```
    if (!/^`{3,}[^`]*`/.test(content)) fence = fenceTransition(undefined, content);
    if (fence === undefined) outside.push(line);
    else blockCount++;
  }
  return { text: outside.join("\n"), blockCount };
}
