// File Purpose: Regression tests for Dependabot automation workflow wiring.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import YAML from "yaml";

const workflow = YAML.parse(
  readFileSync(".github/workflows/dependabot-auto-merge.yml", "utf8"),
);

test("dependabot automation is scoped to open-gsd/gsd-pi", () => {
  const lockfileJob = workflow.jobs["pnpm-lockfile-sync"];
  const mergeJob = workflow.jobs["auto-merge"];
  assert.match(lockfileJob.if, /open-gsd\/gsd-pi/);
  assert.match(mergeJob.if, /open-gsd\/gsd-pi/);
  assert.match(lockfileJob.if, /dependabot\[bot\]/);
  assert.match(mergeJob.if, /check_suite/);
});

test("lockfile sync uses RELEASE_PAT and pinned third-party actions", () => {
  const steps = workflow.jobs["pnpm-lockfile-sync"].steps;
  const tokenGate = steps.find((step) =>
    step.name?.includes("Require release token"),
  );
  assert.ok(tokenGate);
  assert.match(tokenGate.run, /RELEASE_PAT/);

  const checkout = steps.find((step) =>
    step.uses?.startsWith("actions/checkout@"),
  );
  assert.ok(checkout);
  assert.match(checkout.uses, /@[0-9a-f]{40}/);
  assert.match(
    readFileSync(".github/workflows/dependabot-auto-merge.yml", "utf8"),
  /actions\/checkout@[0-9a-f]{40} # v/,
  );

  const pnpm = steps.find((step) =>
    step.uses?.startsWith("pnpm/action-setup@"),
  );
  assert.match(pnpm.uses, /@[0-9a-f]{40}/);

  const install = steps.find((step) => step.name?.includes("Regenerate pnpm-lock"));
  assert.match(install.run, /pnpm install --lockfile-only/);
});

test("auto-merge fetches metadata and blocks semver-major", () => {
  const steps = workflow.jobs["auto-merge"].steps;
  const metadata = steps.find((step) =>
    step.uses?.startsWith("dependabot/fetch-metadata@"),
  );
  assert.ok(metadata);
  assert.match(metadata.uses, /@[0-9a-f]{40}/);

  const gate = steps.find((step) => step.name === "Decide auto-merge eligibility");
  assert.match(gate.run, /version-update:semver-major/);
  assert.match(gate.run, /github-actions/);

  const merge = steps.find((step) => step.name === "Approve and enable squash auto-merge");
  assert.match(merge.run, /gh pr merge/);
  assert.match(merge.run, /--auto --squash/);
});