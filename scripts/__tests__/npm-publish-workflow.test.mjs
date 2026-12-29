// Project/App: gsd-pi
// File Purpose: Regression tests for npm publish workflow channel policy.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import YAML from "yaml";

const workflow = YAML.parse(
  readFileSync(".github/workflows/npm-publish.yml", "utf8"),
);
const packageJson = JSON.parse(readFileSync("package.json", "utf8"));

function latestCondition(...dependencies) {
  const checks = dependencies.map((job) => `needs.${job}.result == 'success'`);
  return "${{ !cancelled() && !failure() && github.event.inputs.channel == 'latest' && " + checks.join(" && ") + " }}";
}
const prereleaseChannel =
  "${{ github.event.inputs.channel == 'latest' && 'dev' || github.event.inputs.channel }}";
const prereleaseRef =
  "${{ github.event.inputs.channel == 'latest' && 'main' || github.event.inputs.ref || (github.event.inputs.channel == 'next' && 'next' || 'main') }}";
const prereleasePublishStep = `Publish @${prereleaseChannel}`;

test("npm publish exposes only supported npm channels", () => {
  const channel = workflow.on.workflow_dispatch.inputs.channel;

  assert.equal(channel.required, true);
  assert.equal(channel.default, "dev");
  assert.deepEqual(channel.options, ["dev", "next", "latest"]);
});

test("latest validates an explicit production version before stamping or publishing dev", () => {
  const input = workflow.on.workflow_dispatch.inputs.production_version;
  assert.equal(input.type, "string");
  assert.equal(input.default, "");
  assert.equal(input.required, false);
  const plan = workflow.jobs["prod-release-plan"].steps.find((step) => step.id === "release");
  assert.equal(plan.env.PRODUCTION_VERSION, "${{ inputs.production_version }}");

  const job = workflow.jobs["prerelease-publish"];
  assert.equal(job.if, "${{ !inputs.resume_prerelease_run }}");
  const checks = job.steps.filter((step) => step.env?.PRODUCTION_VERSION !== undefined);
  assert.equal(checks.length, 1, "only the early version check should receive the override");
  const [check] = checks;
  assert.equal(check.if, "${{ inputs.channel == 'latest' && inputs.production_version != '' }}");
  assert.equal(check.env.PRODUCTION_VERSION, plan.env.PRODUCTION_VERSION);
  assert.equal(check.run, "node scripts/generate-changelog.mjs > /dev/null");
  assert.ok(!check["continue-on-error"]);
  const index = job.steps.indexOf(check);
  assert.ok(index < job.steps.findIndex((step) => step.id === "stamp"));
  assert.ok(index < job.steps.findIndex((step) => step.name === prereleasePublishStep));
});

test("prerelease publish gates through the effective prerelease GitHub Environment", () => {
  assert.equal(workflow.jobs["prerelease-publish"].environment, prereleaseChannel);
});

test("production checks every native artifact before approval", (t) => {
  const check = workflow.jobs["prod-native-check"];
  assert.ok(check);
  assert.equal(check.needs, "prod-native-build");
  assert.equal(check.if, latestCondition("prod-native-build"));
  assert.deepEqual(check.permissions, { contents: "read" });
  assert.equal(check.environment, undefined);
  const [download, verify] = check.steps;
  assert.match(download.uses, /^actions\/download-artifact@/);
  assert.deepEqual(download.with, { pattern: "native-*", path: "artifacts", "merge-multiple": false });

  const platforms = workflow.jobs["prod-native-build"].strategy.matrix.include.map((entry) => entry.platform);
  const copy = workflow.jobs["prod-release"].steps.find((step) => step.name === "Copy native binaries to platform packages");
  for (const step of [verify, copy]) {
    const list = step.run.match(/for platform in ([^;]+); do/)[1].split(" ");
    assert.deepEqual(list.toSorted(), platforms.toSorted());
  }

  const dir = mkdtempSync(join(tmpdir(), "native-check-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = () => {
    const result = spawnSync("bash", ["-e", "-c", verify.run], { cwd: dir, encoding: "utf8" });
    assert.ifError(result.error);
    return result.status;
  };
  const files = platforms.map((platform) => {
    const folder = join(dir, "artifacts", "native-" + platform);
    mkdirSync(folder, { recursive: true });
    return join(folder, "gsd_engine.node");
  });
  for (const file of files.slice(2)) writeFileSync(file, "binary");
  assert.equal(run(), 1, "three files cannot pass");
  for (const file of files.slice(0, 2)) writeFileSync(file, "binary");
  assert.equal(run(), 0, "all five files pass");
  writeFileSync(files.at(-1), "");
  assert.equal(run(), 1, "an empty file cannot pass");
});

test("production publish keeps the prod approval gate", () => {
  assert.equal(
    workflow.jobs["prod-release"].if,
    latestCondition("prod-release-plan", "prod-native-check"),
  );
  assert.deepEqual(workflow.jobs["prod-release"].needs, [
    "prod-release-plan",
    "prod-native-check",
  ]);
  assert.equal(workflow.jobs["prod-release"].environment, "prod");
});

test("prerelease publish preserves channel-specific default refs", () => {
  const checkout = workflow.jobs["prerelease-publish"].steps.find(
    (step) => step.uses?.startsWith("actions/checkout@"),
  );

  assert.equal(workflow.on.workflow_dispatch.inputs.ref.default, "");
  assert.equal(checkout.with.token, "${{ github.token }}");
  assert.equal(checkout.with.ref, prereleaseRef);
  assert.match(checkout.with.ref, /github\.event\.inputs\.channel == 'latest'/);
  assert.match(checkout.with.ref, /github\.event\.inputs\.channel == 'next'/);
  assert.match(checkout.with.ref, /'next'/);
  assert.match(checkout.with.ref, /'main'/);
});

test("npm publish supports token auth fallback for prerelease", () => {
  const input = workflow.on.workflow_dispatch.inputs.publish_auth;

  assert.equal(input.default, "trusted");
  assert.deepEqual(input.options, ["trusted", "token"]);

  const publish = workflow.jobs["prerelease-publish"].steps.find(step => step.name === prereleasePublishStep);
  assert.equal(
    publish.env.NODE_AUTH_TOKEN,
    "${{ github.event.inputs.publish_auth == 'token' && secrets.NPM_TOKEN || '' }}",
  );
});

test("publish jobs use GitHub-hosted runners for npm provenance", () => {
  assert.equal(workflow.jobs["prerelease-publish"]["runs-on"], "ubuntu-latest");
  assert.equal(workflow.jobs["prod-release"]["runs-on"], "ubuntu-24.04");
});

test("production publish plans the release and builds native artifacts in the same workflow", () => {
  const plan = workflow.jobs["prod-release-plan"];
  const nativeBuild = workflow.jobs["prod-native-build"];

  assert.ok(plan, "production publish must plan the release version");
  assert.equal(plan.if, latestCondition("prerelease-verify", "live-provider-check"));
  assert.deepEqual(plan.needs, ["prerelease-verify", "live-provider-check"]);
  assert.equal(plan.outputs.version, "${{ steps.release.outputs.version }}");
  assert.equal(plan.outputs.source_sha, "${{ steps.release.outputs.source_sha }}");
  assert.ok(
    plan.steps.some((step) => step.uses?.startsWith("actions/upload-artifact@")),
    "release metadata must be passed to the gated publish job",
  );

  assert.ok(nativeBuild, "production publish must build native binaries");
  assert.equal(nativeBuild.if, latestCondition("prod-release-plan"));
  assert.equal(nativeBuild.needs, "prod-release-plan");
  assert.deepEqual(
    nativeBuild.strategy.matrix.include.map((entry) => entry.platform).sort(),
    [
      "darwin-arm64",
      "darwin-x64",
      "linux-arm64-gnu",
      "linux-x64-gnu",
      "win32-x64-msvc",
    ],
  );
  assert.ok(
    nativeBuild.steps.some((step) => step.uses?.startsWith("actions/upload-artifact@")),
    "native artifacts must be uploaded for the production release job",
  );
});

test("npm publish opts into Node 24 actions runtime and quiet npm install noise", () => {
  assert.equal(workflow.env.FORCE_JAVASCRIPT_ACTIONS_TO_NODE24, "true");
  assert.equal(workflow.env.NPM_CONFIG_AUDIT, "false");
  assert.equal(workflow.env.NPM_CONFIG_FUND, "false");
  assert.equal(workflow.env.NPM_CONFIG_LOGLEVEL, "error");
});

test("main package publish verifies native engine packages first", () => {
  const prereleaseSteps = workflow.jobs["prerelease-publish"].steps;
  const prereleaseVerify = prereleaseSteps.find(
    (step) => step.name === "Verify native platform packages exist",
  );
  const prereleasePublishIndex = prereleaseSteps.findIndex(
    (step) => step.name === prereleasePublishStep,
  );
  const prereleaseVerifyIndex = prereleaseSteps.indexOf(prereleaseVerify);

  assert.ok(prereleaseVerify, "prerelease publish must verify native packages");
  assert.match(prereleaseVerify.run, /npm run verify:native-platform-packages/);
  assert.doesNotMatch(prereleaseVerify.run, /--any-version/);
  assert.ok(prereleaseVerifyIndex > -1 && prereleaseVerifyIndex < prereleasePublishIndex);

  const prodSteps = workflow.jobs["prod-release"].steps;
  const prodNativePublish = prodSteps.find(
    (step) => step.name === "Publish native platform packages for release version",
  );
  const prodVerify = prodSteps.find(
    (step) => step.name === "Verify native platform packages for release version",
  );
  const prodPublishIndex = prodSteps.findIndex(
    (step) => step.name === "Publish release to npm @latest",
  );
  const prodNativePublishIndex = prodSteps.indexOf(prodNativePublish);
  const prodVerifyIndex = prodSteps.indexOf(prodVerify);

  assert.ok(prodNativePublish, "production publish must publish native packages");
  assert.match(prodNativePublish.run, /publish-engine-packages\.sh/);
  assert.equal(
    prodNativePublish.env.ENGINE_VERSION,
    "${{ needs.prod-release-plan.outputs.version }}",
  );
  assert.ok(prodVerify, "production publish must verify native packages");
  assert.match(prodVerify.run, /npm run verify:native-platform-packages/);
  assert.ok(
    prodNativePublishIndex > -1 && prodNativePublishIndex < prodVerifyIndex,
  );
  assert.ok(prodVerifyIndex > -1 && prodVerifyIndex < prodPublishIndex);
});

test("main package publish validates tarball before publishing", () => {
  const prereleaseSteps = workflow.jobs["prerelease-publish"].steps;
  const prereleaseValidate = prereleaseSteps.find(
    (step) => step.name === "Validate package is installable",
  );
  const prereleasePublishIndex = prereleaseSteps.findIndex(
    (step) => step.name === prereleasePublishStep,
  );

  assert.ok(prereleaseValidate, "prerelease publish must run validate-pack");
  assert.match(prereleaseValidate.run, /pnpm run validate-pack/);
  assert.ok(prereleaseSteps.indexOf(prereleaseValidate) < prereleasePublishIndex);

  const prodSteps = workflow.jobs["prod-release"].steps;
  const prodValidate = prodSteps.find(
    (step) => step.name === "Validate package is installable",
  );
  const prodPublishIndex = prodSteps.findIndex(
    (step) => step.name === "Publish release to npm @latest",
  );

  assert.ok(prodValidate, "production publish must run validate-pack");
  assert.match(prodValidate.run, /pnpm run validate-pack/);
  assert.ok(prodSteps.indexOf(prodValidate) < prodPublishIndex);
});

test("production release runs optional live workflow test on the configured OpenAI model", () => {
  const steps = workflow.jobs["prod-release"].steps;
  const idx = (name) => steps.findIndex((step) => step.name === name);

  const buildRelease = idx("Build release");
  const liveWorkflow = idx("Run live workflow LLM tests (optional)");
  const liveRegression = idx("Run live regression tests (against release build)");

  assert.ok(liveWorkflow > -1, "prod-release must include optional live workflow coverage");
  assert.ok(buildRelease > -1 && buildRelease < liveWorkflow, "live workflow must use the built release binary");
  assert.ok(liveWorkflow < liveRegression, "live workflow should run before non-LLM live regression checks");

  const step = steps[liveWorkflow];
  assert.match(step.run, /GSD_SMOKE_BINARY="\$\(pwd\)\/dist\/loader\.js"/);
  assert.match(step.run, /pnpm run test:live-workflow/);
  assert.equal(step.env.OPENAI_API_KEY, "${{ secrets.OPENAI_API_KEY }}");
  assert.equal(step.env.GSD_LIVE_TESTS, "1");
  assert.equal(step.env.GSD_LIVE_WORKFLOW_REQUIRE_PASS, "1");
  assert.equal(step.env.GSD_LIVE_WORKFLOW_MODEL, "openai/gpt-5.4-mini");
});

test("a failed opt-in live workflow run fails the release step", () => {
  const step = workflow.jobs["prod-release"].steps.find(
    (candidate) => candidate.name === "Run live workflow LLM tests (optional)",
  );
  // Run the step script as the runner does, with a stub pnpm in place of the paid live run.
  const runStep = (pnpmExitCode) => {
    const dir = mkdtempSync(join(tmpdir(), "gsd-live-gate-"));
    try {
      mkdirSync(join(dir, "dist"));
      writeFileSync(join(dir, "dist", "loader.js"), "");
      mkdirSync(join(dir, "bin"));
      writeFileSync(join(dir, "bin", "pnpm"), `#!/bin/sh\nexit ${pnpmExitCode}\n`, { mode: 0o755 });
      return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], {
        cwd: dir,
        env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}` },
      }).status;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  assert.equal(runStep(0), 0, "a passing live workflow run must pass the step");
  assert.notEqual(runStep(1), 0, "a failed live workflow run must fail the step");
  assert.notEqual(step["continue-on-error"], true, "a failed live workflow run must block the release");
});

test("prerelease verification blocks release planning on the auto-mode acceptance bed", () => {
  const steps = workflow.jobs["prerelease-verify"].steps;
  const buildHelpersIndex = steps.findIndex(
    (step) => step.name === "Build auto-mode acceptance bed helpers",
  );
  const acceptanceBedIndex = steps.findIndex(
    (step) => step.name === "Run auto-mode acceptance bed (against installed binary)",
  );
  const acceptanceBed = steps.find(
    (step) => step.name === "Run auto-mode acceptance bed (against installed binary)",
  );

  assert.ok(buildHelpersIndex > -1, "prerelease verification must build the acceptance bed helpers");
  assert.match(steps[buildHelpersIndex].run, /pnpm run build:core/);
  assert.ok(buildHelpersIndex < acceptanceBedIndex, "acceptance bed helpers must exist before the bed runs");
  assert.ok(acceptanceBed, "prerelease verification must run the auto-mode acceptance bed");
  assert.notEqual(
    acceptanceBed["continue-on-error"],
    true,
    "a wedged acceptance bed must block the release",
  );
  assert.match(acceptanceBed.run, /GSD_SMOKE_BINARY=\$\(which gsd\)/);
  assert.match(acceptanceBed.run, /pnpm run test:auto-acceptance/);
  assert.equal(
    packageJson.scripts["test:auto-acceptance"],
    "node tests/acceptance-bed/auto-milestone-bed.mjs",
  );
  assert.equal(workflow.jobs["live-provider-check"].needs, "prerelease-verify");
});

test("production release publishes workspace packages and verifies ALL packages before cutting the GitHub release", () => {
  const steps = workflow.jobs["prod-release"].steps;
  const idx = (name) => steps.findIndex((s) => s.name === name);

  const workspacePublish = idx("Publish workspace packages to npm");
  const mainPublish = idx("Publish release to npm @latest");
  const verifyAll = idx("Verify all required packages are published on npm");
  const pushTag = idx("Push release tag");
  const pushMain = idx("Push release commit to main");
  const ghRelease = idx("Create GitHub Release");

  // Workspace packages publish before the main package.
  assert.ok(workspacePublish > -1, "prod-release must publish workspace packages");
  assert.ok(workspacePublish < mainPublish, "workspace packages must publish before the main package");
  assert.match(steps[workspacePublish].run, /publish-workspace-packages\.sh/);
  assert.match(steps[workspacePublish].run, /prepack-resolve-workspace\.cjs/);

  // The full verification gate runs AFTER all publishing and BEFORE the release is cut.
  assert.ok(verifyAll > -1, "prod-release must verify all required packages on npm");
  assert.match(steps[verifyAll].run, /verify-npm-release\.mjs/);
  assert.ok(verifyAll > mainPublish, "verify must run after the main package is published");
  assert.ok(verifyAll < pushTag, "verify must run before the release tag is pushed");
  assert.ok(verifyAll < ghRelease, "verify must run before the GitHub release is created");

  // The tag is pushed on its own and first. Branch rulesets do not apply to
  // tags but do apply to main, so chaining both pushes in one step lets a
  // rejected main push take the tag down with it - which is how v1.16.0
  // reached npm with no tag and no GitHub release.
  assert.ok(pushTag > -1, "prod-release must push the release tag");
  assert.ok(pushMain > -1, "prod-release must push the release commit to main");
  assert.ok(pushTag < pushMain, "the release tag must be pushed before the main branch push");
  assert.doesNotMatch(steps[pushTag].run, /push origin main/, "the tag push must not also push main");
});

test("production release updates README highlights in the release commit", () => {
  const steps = workflow.jobs["prod-release"].steps;
  const idx = (name) => steps.findIndex((s) => s.name === name);

  const updateChangelog = idx("Update CHANGELOG.md");
  const updateReadme = idx("Update README release highlights");
  const commitRelease = idx("Commit and tag release");

  assert.ok(updateReadme > updateChangelog, "README highlights should use generated release notes");
  assert.ok(updateReadme < commitRelease, "README highlights must be staged into the release commit");
  assert.match(steps[updateReadme].run, /update-readme-release-highlights\.mjs/);
  assert.match(steps[updateReadme].run, /release-metadata\/release-notes\.md/);
  assert.match(steps[commitRelease].run, /git add .*README\.md/);
});

test("main package publish uses explicit prepack and restoration", () => {
  const prereleasePublish = workflow.jobs["prerelease-publish"].steps.find(
    (step) => step.name === prereleasePublishStep,
  );
  assert.match(prereleasePublish.run, /prepack-resolve-workspace\.cjs/);
  assert.match(prereleasePublish.run, /postpack-restore-workspace\.cjs/);

  const prodPublish = workflow.jobs["prod-release"].steps.find(
    (step) => step.name === "Publish release to npm @latest",
  );
  assert.match(prodPublish.run, /prepack-resolve-workspace\.cjs/);
  assert.match(prodPublish.run, /postpack-restore-workspace\.cjs/);
});

test("production release stages bundled open-gsd-hermes version files", () => {
  const steps = workflow.jobs["prod-release"].steps;
  const commitRelease = steps.find((step) => step.name === "Commit and tag release");

  assert.ok(commitRelease, "prod-release must create a release commit");
  assert.match(commitRelease.run, /integrations\/hermes\/pyproject\.toml/);
  assert.match(commitRelease.run, /integrations\/hermes\/open_gsd_hermes\/gsd_client\.py/);
});

test("the longer live workflow still requires explicit opt-in", () => {
  const input = workflow.on.workflow_dispatch.inputs.run_live_tests;
  assert.equal(input.type, "boolean");
  assert.equal(input.default, false);
  const paidSteps = workflow.jobs["prod-release"].steps.filter(step => step.env?.GSD_LIVE_TESTS === "1");
  assert.equal(paidSteps.length, 1);
  for (const step of paidSteps) assert.equal(step.if, "${{ inputs.run_live_tests }}");
});

test("only the latest candidate can use the live environment and only its test receives keys", () => {
  const input = workflow.on.workflow_dispatch.inputs.live_provider_check;
  assert.deepEqual(input.options, ["required", "off"]);
  assert.equal(input.default, "required");
  const job = workflow.jobs["live-provider-check"];
  assert.equal(job.if, latestCondition("prerelease-verify"));
  assert.equal(job.environment, "live-providers");
  assert.equal(job["runs-on"], "ubuntu-latest");
  assert.deepEqual(job.permissions, { contents: "read" });
  const [policy, checkout, node, install, check] = job.steps;
  assert.equal(policy.if, undefined);
  assert.equal(checkout.with.ref, "${{ needs.prerelease-verify.outputs.source_sha }}");
  assert.equal(checkout.with["persist-credentials"], false);
  assert.equal(node.with["package-manager-cache"], false);
  assert.equal(node.with.cache, undefined);
  assert.equal(install.env.VERSION, "${{ needs.prerelease-verify.outputs.version }}");
  assert.match(install.run, /@opengsd\/gsd-pi@\$VERSION/);
  assert.match(install.run, /sha512sum/);
  assert.match(check.run, /node tests\/live\/provider-check.ts/);
  for (const step of job.steps.slice(1)) assert.equal(step.if, "${{ inputs.live_provider_check == 'required' }}");
  assert.ok(!job["continue-on-error"] && job.steps.every(s => !s["continue-on-error"]));
  for (const key of ["LIVE_TEST_ANTHROPIC_API_KEY", "LIVE_TEST_OPENAI_API_KEY"]) {
    assert.equal(check.env[key], "${{ secrets." + key + " }}");
  }
  for (const file of readdirSync(".github/workflows").filter(f => /\.ya?ml$/.test(f))) {
    const parsed = YAML.parse(readFileSync(".github/workflows/" + file, "utf8"));
    if (file === "npm-publish.yml") {
      assert.deepEqual(Object.keys(parsed.on), ["workflow_dispatch"]);
      const gate = parsed.jobs["live-provider-check"];
      delete gate.environment;
      const runner = gate.steps.at(-1);
      delete runner.env;
      runner.run = runner.run.replace("$LIVE_TEST_ANTHROPIC_API_KEY", "").replace("$LIVE_TEST_OPENAI_API_KEY", "");
      assert.doesNotMatch(JSON.stringify(gate), /actions\/(?:cache|upload-artifact|download-artifact)@/);
    }
    assert.doesNotMatch(JSON.stringify(parsed), /live-providers|LIVE_TEST_(ANTHROPIC|OPENAI)_API_KEY/);
  }
});

test("only an explicit off with a public reason can skip the live calls", t => {
  const policy = workflow.jobs["live-provider-check"].steps[0];
  const dir = mkdtempSync(join(tmpdir(), "live-policy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const summary = join(dir, "summary");
  const run = (mode, reason) => spawnSync("bash", ["-ec", policy.run], {
    encoding: "utf8", env: { ...process.env, MODE: mode, REASON: reason, GITHUB_ACTOR: "release-owner", GITHUB_STEP_SUMMARY: summary },
  });
  assert.equal(run("required", "").status, 0);
  for (const [mode, reason] of [["off", "  "], ["off", "why\n::warning::other"], ["optional", "why"], ["", ""]]) {
    assert.notEqual(run(mode, reason).status, 0);
  }
  const result = run("off", "provider outage");
  assert.equal(result.status, 0);
  assert.match(result.stdout, /::warning::/);
  for (const output of [result.stdout, readFileSync(summary, "utf8")]) {
    assert.match(output, /release-owner/);
    assert.match(output, /\d{4}-\d{2}-\d{2}T/);
    assert.match(output, /provider outage/);
  }
});

test("the live install accepts only the authenticated bytes on resume", t => {
  const dir = mkdtempSync(join(tmpdir(), "live-install-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const step = workflow.jobs["live-provider-check"].steps.find(s => s.env?.DIGEST);
  const verify = workflow.jobs["prerelease-verify"];
  assert.equal(step.env.DIGEST, "${{ needs.prerelease-verify.outputs.recovered_digest }}");
  assert.equal(step.env.RESUME, "${{ inputs.resume_prerelease_run }}");
  assert.equal(verify.outputs.recovered_digest, "${{ steps.install.outputs.digest }}");
  assert.equal(verify.outputs.version, verify.steps.find(s => s.id === "install").env.PUBLISH_VERSION);
  const digest = createHash("sha512").update("verified").digest("hex");
  const recovered = join(dir, "recovered-prerelease");
  mkdirSync(recovered);
  writeFileSync(join(recovered, "package.tgz"), "verified");
  writeFileSync(join(recovered, "package.tgz.sha512"), digest + "  package.tgz\n");
  const output = join(dir, "output");
  const recover = spawnSync("bash", ["-ec", "npm() { :; }\n" + verify.steps.find(s => s.id === "install").run], {
    cwd: dir, env: { ...process.env, GITHUB_OUTPUT: output, RESUME_RUN: "123" },
  });
  assert.equal(recover.status, 0);
  assert.equal(readFileSync(output, "utf8"), "digest=" + digest + "\n");
  const run = (resume, bytes) => {
    writeFileSync(join(dir, "package.tgz"), bytes);
    const mock = `sleep() { :; }
      npm() {
        if [ "$1" = install ]; then echo install; return; fi
        if [ "$attempt" = 1 ]; then return 1; fi
        echo package.tgz
      }`;
    return spawnSync("bash", ["-ec", mock + "\n" + step.run], {
      encoding: "utf8",
      env: { ...process.env, RUNNER_TEMP: dir, VERSION: "1.2.3-dev.abcdef1", DIGEST: digest, RESUME: resume },
    });
  };
  assert.match(run("", "fresh").stdout, /install/);
  assert.match(run("123", "verified").stdout, /install/);
  const mismatch = run("123", "changed");
  assert.notEqual(mismatch.status, 0);
  assert.doesNotMatch(mismatch.stdout, /install/);
});

test("the provider runner gets both values over stdin and a clean environment", t => {
  const step = workflow.jobs["live-provider-check"].steps.at(-1);
  const dir = mkdtempSync(join(tmpdir(), "live-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = join(dir, "node");
  writeFileSync(fake, `#!/bin/bash
    test "$1" = tests/live/provider-check.ts || exit 2
    test -x "$GSD_SMOKE_BINARY" && test -x "$CLAUDE_BINARY" || exit 3
    test -z "$LIVE_TEST_ANTHROPIC_API_KEY$LIVE_TEST_OPENAI_API_KEY$UNRELATED" || exit 4
    read -r first && read -r second && test "$first:$second" = "1:2"
  `, { mode: 0o755 });
  for (const file of [".bin/gsd", "@anthropic-ai/claude-code-linux-x64/claude"]) {
    const path = join(dir, "candidate/node_modules", file);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "", { mode: 0o755 });
  }
  const result = spawnSync("bash", ["-ec", step.run], { encoding: "utf8", timeout: 3000, env: {
    PATH: dir + ":/usr/bin:/bin", RUNNER_TEMP: dir, UNRELATED: "present",
    LIVE_TEST_ANTHROPIC_API_KEY: String(1), LIVE_TEST_OPENAI_API_KEY: String(2),
  }});
  assert.equal(result.status, 0);
  assert.equal(result.stdout + result.stderr, "");
});

test("production checks the planned source after approval and before creating the version commit", () => {
  const steps = workflow.jobs["prod-release"].steps;
  for (const name of ["Verify release source is still current", "Commit and tag release"]) {
    const step = steps.find(s => s.name === name);
    assert.equal(step.env.RELEASE_SOURCE_SHA, "${{ needs.prod-release-plan.outputs.source_sha }}");
    const result = spawnSync("bash", ["-ec", 'git() { echo moved; }\n' + step.run], {
      env: { ...process.env, RELEASE_SOURCE_SHA: "checked" }, encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /Re-run NPM Publish/);
  }
});
