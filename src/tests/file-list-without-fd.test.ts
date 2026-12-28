import { beforeEach, afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setupAutocomplete } from "@gsd/agent-modes/modes/interactive/interactive-autocomplete.js";
import type { CombinedAutocompleteProvider } from "@gsd/pi-tui";
import { getBinDir } from "@gsd/pi-coding-agent/config.js";
import { getToolPath } from "@gsd/pi-coding-agent/utils/tools-manager.js";

describe("file list for @", () => {
  const cwd = process.cwd();
  const saved = { PATH: process.env.PATH, GSD_CODING_AGENT_DIR: process.env.GSD_CODING_AGENT_DIR };
  let dir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "gsd-file-list-")));
    const project = join(dir, "project");
    mkdirSync(join(project, "src"), { recursive: true });
    writeFileSync(join(project, "src", "main.ts"), "");
    writeFileSync(join(project, "src", "other.ts"), "");
    writeFileSync(join(project, "my notes.md"), "");
    writeFileSync(join(project, "readme.md"), "");
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".gitignore"), "");
    // No program can be found: neither in PATH nor in GSD's own folder.
    process.env.PATH = join(dir, "no-programs");
    process.env.GSD_CODING_AGENT_DIR = join(dir, "agent");
    process.chdir(project);
  });
  afterEach(() => {
    process.chdir(cwd);
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  function createProvider(): CombinedAutocompleteProvider {
    let provider: CombinedAutocompleteProvider | undefined;
    const editor = {
      setAutocompleteProvider(value: CombinedAutocompleteProvider) {
        provider = value;
      },
    };
    setupAutocomplete({
      session: { promptTemplates: [], scopedModels: [], extensionRunner: null },
      settingsManager: { getEnableSkillCommands: () => false, getRespectGitignoreInPicker: () => true },
      skillCommands: new Map(),
      defaultEditor: editor,
      editor,
    } as unknown as Parameters<typeof setupAutocomplete>[0]);
    assert.ok(provider);
    return provider;
  }

  /** The values that GSD offers after the user typed `text`. */
  async function offered(text: string, signal = new AbortController().signal): Promise<string[] | undefined> {
    const found = await createProvider().getSuggestions([text], 0, text.length, { signal });
    return found?.items.map((item) => item.value);
  }

  test("without fd, @ lists the files and folders, but not .git", async () => {
    assert.equal(getToolPath("fd"), null);
    assert.deepEqual(await offered("see @"), ["@src/", "@.gitignore", '@"my notes.md"', "@readme.md"]);
    assert.deepEqual(await offered("see @src/"), ["@src/main.ts", "@src/other.ts"]);
    assert.deepEqual(await offered("@src/ma"), ["@src/main.ts"]);
    assert.deepEqual(await offered('@"my no'), ['@"my notes.md"']);
  });

  test("without fd, a .git file of a worktree is left out too", async () => {
    rmSync(".git", { recursive: true });
    writeFileSync(".git", "");
    assert.deepEqual(await offered("@.g"), ["@.gitignore"]);
  });

  test("without fd, the chosen file replaces only the text after @", async () => {
    const provider = createProvider();
    const found = await provider.getSuggestions(["see @src/ma"], 0, 11, { signal: new AbortController().signal });
    assert.ok(found);
    const result = provider.applyCompletion(["see @src/ma now"], 0, 11, found.items[0], found.prefix);
    assert.equal(result.lines[0], "see @src/main.ts  now");
  });

  test("without fd, a stopped request does not read the folder", async () => {
    assert.equal(await offered("see @", AbortSignal.abort()), undefined);
  });

  test("without fd, no list when nothing matches or there is no @", async () => {
    assert.equal(await offered("@zzz"), undefined);
    assert.equal(await offered("hello"), undefined);
  });

  test("with fd, only fd decides what the list shows", async () => {
    // This fd cannot run, so it finds nothing.
    mkdirSync(getBinDir(), { recursive: true });
    writeFileSync(join(getBinDir(), process.platform === "win32" ? "fd.exe" : "fd"), "");
    assert.ok(getToolPath("fd"));
    assert.equal(await offered("see @"), undefined);
  });
});
