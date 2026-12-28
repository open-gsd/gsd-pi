You are running the GSD **code-review** workflow — review source files changed during recent work for bugs, security issues, and code quality problems.

## Scope

{{scope}}

## Depth

{{depth}}

## Fix mode

{{fixMode}}

## Process

1. **Determine the file set.** Use the explicit `--files` list if provided. Otherwise derive the changed source files from the active slice's recent commits / SUMMARY, or fall back to the git diff against the base branch. Exclude `.gsd/`, lockfiles, generated/vendored code, and docs unless `--files` names them.

2. **Gather diff-first context.** Run `git diff` for the file set (or the relevant commit range) and use that as the primary review evidence. Use `read` only when the diff is insufficient — new/untracked files, truncated hunks, or missing surrounding context needed for a finding. Do **not** read every changed file when the diff already covers the edits. If the Tool Call Loop Guard blocks a tool in auto mode, stop tool calls for this turn and return control to recovery. In an interactive review, use the last result of a blocked read or query when the message leaves other tools open. Otherwise stop calling tools for this turn and continue in text.

3. **Review at the requested depth:**
   - **quick** — bugs, security, and correctness only.
   - **standard** (default) — quick + maintainability, error handling, edge cases.
   - **deep** — standard + performance, concurrency, API design, test coverage gaps.

   Ground every finding in the actual code with file path + line reference. Categorize each by severity (critical / warning / nit) and type (bug, security, quality, performance).

4. **Write the review.** Produce `.gsd/reviews/{{reviewId}}-REVIEW.md` with the findings table and per-finding detail (location, issue, suggested fix).

5. **Present results.** Summarize counts by severity and list the critical findings first.

6. **Fix mode** (only when `--fix` is set): for each finding that is safely auto-fixable (deterministic, no behavior change beyond the fix), apply it. After each fix batch, run the project's tests. Commit atomically with the finding IDs referenced in the message. Do not auto-apply findings that are ambiguous or that change public behavior — surface those for a human decision instead.

## Success criteria

- Every finding cites a concrete file path and line.
- Findings are categorized by severity and type.
- The review is written to `.gsd/reviews/`.
- Fixes only touch safely-auto-fixable findings, and tests run after each batch.
