// Project/App: GSD-2
// File Purpose: Regression tests for native binary publish workflow resilience.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import YAML from "yaml";

const workflow = YAML.parse(
  readFileSync(".github/workflows/build-native.yml", "utf8"),
);
const publishJob = workflow.jobs.publish;

test("build-native publish uses GitHub-hosted runners for npm provenance", () => {
  assert.equal(publishJob["runs-on"], "ubuntu-latest");
});

test("build-native exposes platform_packages_only bootstrap input", () => {
  const input = workflow.on.workflow_dispatch.inputs.platform_packages_only;

  assert.equal(input.default, "false");
  assert.deepEqual(input.options, ["false", "true"]);
});

test("build-native publish uses resilient engine package script", () => {
  const step = publishJob.steps.find(
    (entry) => entry.name === "Publish platform packages",
  );

  assert.ok(step, "publish job must publish platform packages");
  assert.match(step.run, /publish-engine-packages\.sh/);
  assert.equal(step.env.TAG_FLAG, "${{ steps.version-check.outputs.tag_flag }}");
});

test("build-native can skip main package when bootstrapping engine packages", () => {
  const gatedSteps = [
    "Install dependencies",
    "Build",
    "Verify dist exists",
    "Validate package is installable",
    "Publish workspace packages",
    "Publish main package",
    "Post-publish smoke test",
    "Post-publish MCP server smoke test",
  ];

  for (const name of gatedSteps) {
    const step = publishJob.steps.find((entry) => entry.name === name);
    assert.ok(step, `expected publish job step ${name}`);
    assert.match(
      step.if,
      /platform_packages_only != 'true'/,
      `${name} must skip when platform_packages_only=true`,
    );
  }
});

test("build-native requires token auth when engine packages are missing from npm", () => {
  const step = publishJob.steps.find(
    (entry) => entry.name === "Require token auth for packages not on npm yet",
  );
  const tokenCheck = publishJob.steps.find(
    (entry) => entry.name === "Verify NPM_TOKEN is configured for token bootstrap",
  );

  assert.ok(step, "publish job must guard trusted auth when packages are new");
  assert.equal(step.if, "github.event.inputs.publish_auth != 'token'");
  assert.match(step.run, /npm-release-packages\.cjs --workspace-dirs/);
  assert.match(step.run, /do not exist on npm yet/);
  assert.match(step.run, /publish_auth=token/);

  assert.ok(tokenCheck, "publish job must verify NPM_TOKEN for token bootstrap");
  assert.equal(tokenCheck.if, "github.event.inputs.publish_auth == 'token'");
  assert.match(tokenCheck.run, /NPM_TOKEN/);
});

test("build-native publishes the workspace and main package only under next", () => {
  const steps = publishJob.steps;
  const workspacePublish = steps.find(
    (entry) => entry.name === "Publish workspace packages",
  );
  const mainPublishIndex = steps.findIndex(
    (entry) => entry.name === "Publish main package",
  );
  const workspacePublishIndex = steps.indexOf(workspacePublish);
  const smoke = steps.find(
    (entry) => entry.name === "Post-publish MCP server smoke test",
  );

  assert.equal(workspacePublish.env.TAG_FLAG, "--tag next");
  assert.ok(workspacePublishIndex > -1 && workspacePublishIndex < mainPublishIndex);
  // Publishing goes through the shared, derived-list script so this path can't
  // drift from the production release path (and can't re-introduce the hardcoded
  // list that omitted publishable workspace packages).
  assert.match(workspacePublish.run, /publish-workspace-packages\.sh/);
  assert.match(workspacePublish.run, /prepack-resolve-workspace\.cjs/);
  assert.match(workspacePublish.run, /postpack-restore-workspace\.cjs/);

  const mainPublish = steps.find((entry) => entry.name === "Publish main package");
  assert.equal(mainPublish.env.PUBLISH_TAG, "next");
  assert.match(mainPublish.run, /prepack-resolve-workspace\.cjs/);
  assert.match(mainPublish.run, /postpack-restore-workspace\.cjs/);

  assert.ok(smoke, "workflow must smoke-test the standalone MCP server package");
  assert.match(smoke.run, /npm install "@opengsd\/mcp-server@\$\{VERSION\}"/);
  assert.match(smoke.run, /gsd-mcp-server/);
});

test("build-native refuses a full stable release before any upload", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-tag-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const steps = publishJob.steps;
  const detect = steps.find(s => s.id === "version-check");
  assert.ok(steps.indexOf(detect) < steps.findIndex(s => s.name === "Publish platform packages"));
  assert.ok(!detect.if && !detect["continue-on-error"]);
  assert.equal(detect.env.PLATFORM_ONLY, "${{ inputs.platform_packages_only }}");
  assert.equal(detect.env.PLATFORM_VERSION, "${{ inputs.platform_version }}");
  for (const [version, only, accepted, root = version] of [
    ["1.2.3-next.1", "false", false, "1.2.3"],
    ["1.2.3", "false", false], ["1.2.3", "true", true], ["1.2.3-next.1", "false", true],
  ]) {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: root }));
    const result = spawnSync("bash", ["-ec", detect.run], { cwd: dir,
      encoding: "utf8",
      env: { ...process.env, PLATFORM_VERSION: version, PLATFORM_ONLY: only, GITHUB_OUTPUT: join(dir, version) },
    });
    assert.equal(result.status, accepted ? 0 : 1);
    if (!accepted) assert.match(result.stdout, /NPM Publish/);
    else assert.ok(readFileSync(join(dir, version), "utf8").includes("tag_flag=--tag " + (only === "true" ? "latest" : "next")));
  }
});

test("only NPM Publish can publish the main package under latest", () => {
  const publishers = [];
  for (const file of readdirSync(".github/workflows").filter(f => /\.ya?ml$/.test(f))) {
    const { jobs } = YAML.parse(readFileSync(".github/workflows/" + file, "utf8"));
    for (const [id, job] of Object.entries(jobs)) {
      for (const step of job.steps ?? []) {
        if (!/^\s*(?:node scripts\/publish-npm-package\.mjs \. |(?:npm|pnpm) publish\b)/m.test(step.run)) continue;
        if (file === "build-native.yml" && step.env?.PUBLISH_TAG === "next" && step.run.includes('"${PUBLISH_TAG}"')) continue;
        if (id === "prerelease-publish" && file === "npm-publish.yml") {
          assert.match(step.env.CHANNEL, /channel == 'latest' && 'dev'/);
          assert.ok(step.run.includes('"${CHANNEL}"'));
          continue;
        }
        publishers.push([file, id]);
      }
    }
  }
  assert.deepEqual(publishers, [["npm-publish.yml", "prod-release"]]);
});

test("manual publication and weekly cleanup use protected environments", () => {
  assert.equal(publishJob.environment, "npm-bootstrap");
  const cleanup = YAML.parse(readFileSync(".github/workflows/cleanup-dev-versions.yml", "utf8")).jobs.cleanup;
  assert.equal(cleanup.environment, "npm-cleanup");
  assert.equal(cleanup.steps.at(-1).env.NODE_AUTH_TOKEN, "${{ secrets.NPM_CLEANUP_TOKEN }}");
});
