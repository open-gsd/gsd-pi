import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildReadmeReleaseHighlights } from "../update-readme-release-highlights.mjs";
import { buildDiscordReleasePayload } from "../release-discord-summary.cjs";

function history(t, messages, version = "1.2.3") {
  const cwd = mkdtempSync(join(tmpdir(), "release-notes-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "scripts"));
  copyFileSync(new URL("../generate-changelog.mjs", import.meta.url), join(cwd, "scripts/generate-changelog.mjs"));
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ version }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.org", ...args], { cwd });
  git("init", "-q");
  git("commit", "--allow-empty", "-m", "base");
  git("tag", "v1.2.3");
  for (const message of messages) git("commit", "--allow-empty", "-m", message);

  return (override = "") => spawnSync(process.execPath, ["scripts/generate-changelog.mjs"], {
    cwd, encoding: "utf8", env: { ...process.env, PRODUCTION_VERSION: override },
  });
}

test("breaking subjects and footers appear once, ahead of ordinary entries", (t) => {
  const run = history(t, [
    "fix: repair output", "feat: add help", "fix(gsd)!: change layout",
    "refactor: move files\n\nBREAKING CHANGE: old layout retired",
    "chore: rename option\n\nBREAKING-CHANGE: use the new spelling",
  ]);
  const notes = "### Breaking Changes\n- rename option\n- move files\n- **gsd**: change layout\n\n### Added\n- add help\n\n### Fixed\n- repair output";
  for (const [override, bump, version] of [["", "major", "2.0.0"], ["1.3.0", "minor", "1.3.0"]]) {
    const result = run(override);
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.newVersion, version);
    assert.equal(output.bumpType, bump);
    assert.equal(output.releaseNotes, notes);
    assert.ok(output.changelogEntry.startsWith(`## [${version}] - `));
    assert.ok(output.changelogEntry.endsWith("\n\n" + notes));
    if (override) assert.match(result.stderr, /2\.0\.0.*1\.3\.0/);
  }
});

test("a production override rejects invalid versions and regressions against either baseline", (t) => {
  const run = history(t, ["fix!: change layout"], "1.4.0");
  for (const version of ["1.3.0", "1.4.0", "01.5.0", "1.5", "v1.5.0", "1.5.0-dev", "1.5.0\n", "9007199254740992.0.0"]) {
    const result = run(version);
    assert.equal(result.status, 1, version);
    assert.match(result.stderr, /PRODUCTION_VERSION.*1\.4\.0/);
    assert.equal(result.stdout, "");
  }
  assert.notEqual(history(t, ["fix: repair output"], "1.0.0")("1.2.3").status, 0);
});

test("ordinary release JSON is byte-for-byte unchanged", (t) => {
  const result = history(t, ["fix(cli): repair output", "feat: add help"])();
  const date = new Date().toISOString().slice(0, 10);
  const releaseNotes = "### Added\n- add help\n\n### Fixed\n- **cli**: repair output";
  assert.equal(result.stdout, JSON.stringify({
    bumpType: "minor", newVersion: "1.3.0",
    changelogEntry: `## [1.3.0] - ${date}\n\n${releaseNotes}`, releaseNotes,
  }, null, 2));
});

test("README labels breaking changes first even in a short summary", () => {
  const body = "### Added\n- add help\n- add examples\n\n### Breaking Changes\n- **gsd**: change layout";
  const readme = buildReadmeReleaseHighlights(body, { maxHighlights: 2 });
  assert.match(readme, /### Breaking Changes\n- \*\*gsd:\*\* Change layout\.\n\n### Other highlights\n- .*Add help\./);
  assert.doesNotMatch(readme, /examples/);
});

test("Discord puts the breaking section before additions", () => {
  const body = "### Added\n- add help\n\n### Breaking Changes\n- **gsd**: change layout";
  const discord = buildDiscordReleasePayload({ release: { tagName: "v1.3.0", body } });
  assert.match(discord.content, /\*\*Breaking Changes\*\*\n- .*change layout\n\n\*\*Added\*\*/);
});
