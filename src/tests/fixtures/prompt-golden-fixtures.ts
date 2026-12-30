// Project/App: gsd-pi
// File Purpose: Shared prompt fixture definitions for Phase 0 characterization and Phase 2 reduction targets.

export const promptGoldenUnits = [
  {
    unitType: "plan-slice",
    // Re-baseline (19259 -> 19494): project knowledge is now read from the
    // database, and this DB-less fixture gets the explicit 141-char
    // "Project Knowledge unavailable" block (block + separator). Measured
    // 11652 chars here; 141 / 0.6 = 235 keeps the headroom unchanged.
    phase2StartChars: 19494,
    requiredMarkers: [
      "UNIT: Plan Slice S01",
      "Inlined Context",
      "gsd_plan_slice",
      "Baseline Slice",
    ],
  },
  {
    unitType: "execute-task",
    // Tool Surface guidance and related prompt additions have grown this prompt;
    // the baseline is adjusted so the gate still tracks shrinkage from the
    // original oversized prompts while allowing today's ~8586-char fixture.
    // Re-baseline (14320 -> 14379): the work checkpoint is now a database row.
    // The Tool Surface block advertises `gsd_checkpoint_save` (+23 chars) and
    // the empty Resume State line names the Work Checkpoint, not the continue
    // file (+12 chars). Measured 8625 chars in CI; 35 / 0.6 = 59 keeps the
    // headroom unchanged.
    // Re-baseline (14379 -> 14530): the Gates And Verification section now
    // carries the #2665 evidence-row packaging rule (one command per
    // `gsd_exec` call, never chained or piped) folded into the existing
    // `gsd_exec` bullet. Measured 8673 chars in CI-style rendering;
    // 151 / 0.6 = 251 keeps the headroom unchanged.
    // Re-baseline (14530 -> 14757): this prompt now gets the project rules at
    // the minimal level too, so this DB-less fixture has the same "Project
    // Knowledge unavailable" block as plan-slice (136 chars with separator).
    // 136 / 0.6 = 227 keeps the headroom unchanged.
    // Re-baseline (14757 -> 15702): the background process rule now also covers
    // services: who owns a port, waiting for an answer, stopping temporary
    // services, and keeping those that a later step or the Verify command
    // needs (+567 chars). Measured 9361 chars from source in a checkout
    // with a 42-char path; 567 / 0.6 = 945 keeps the headroom unchanged at 60
    // there. The prompt contains the checkout path, so a longer path uses
    // some of that headroom.
    phase2StartChars: 15702,
    requiredMarkers: [
      "UNIT: Execute Task T01",
      "Inlined Task Plan",
      "Background process rule",
      "Verification Evidence",
      "blocker_discovered",
      "gsd_task_complete",
      "Invalid plan/Verify",
      "blockerDiscovered: true",
      "name the bad command, not just a deviation",
      "Implement baseline harness",
    ],
  },
  {
    unitType: "complete-slice",
    // Tool Surface guidance and subsequent feature additions (most recently,
    // explicit terminal-handoff stop rules for gsd_task_reopen/gsd_replan_slice
    // per issue #846) have grown this prompt; the baseline is adjusted so the
    // gate still tracks shrinkage from the original oversized prompts while
    // allowing today's ~9487-char fixture.
    // T025 re-baseline (15400 -> 15900): rendered fixture measured 9418 chars
    // at 04f3ba14e (the last adjustment — its "~9154" note was a short-tmp-path
    // Linux measurement; the gate was already over cap there) and 9454 chars at
    // HEAD c6935a65b. The +36-char net growth since is deliberate content
    // (DB-authoritative milestone lifecycle #1476, terminal-handoff stop-rule
    // tightening), mostly offset by #1475 prompt compression — not accidental
    // bloat.
    // Re-baseline (15900 -> 16000): the Tool Surface block now advertises the
    // exact allowed GSD lifecycle tool and subagent tokens derived from the
    // unit's tool contract, which removed the near-miss HARD BLOCKs that
    // stalled auto-mode runs. Measured 9487 chars here; floor(16000 * 0.6) =
    // 9600 restores roughly the headroom the #846 adjustment used, which
    // 15900's 9540 cap had shrunk to 53 chars.
    // Re-baseline (16000 -> 16235): the same 141-char "Project Knowledge
    // unavailable" block as plan-slice. Measured 9690 chars here; 141 / 0.6 =
    // 235 keeps the headroom unchanged.
    phase2StartChars: 16235,
    requiredMarkers: [
      "UNIT: Complete Slice S01",
      "Tool Surface",
      "Inlined Context",
      "gsd_slice_complete",
      "Slice Summary",
    ],
  },
] as const;

export type PromptGoldenUnitType = typeof promptGoldenUnits[number]["unitType"];
