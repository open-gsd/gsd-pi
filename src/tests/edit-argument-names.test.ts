import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { validateToolArguments } from "@gsd/pi-ai";
import { createEditTool } from "@gsd/pi-coding-agent/core/tools/edit.js";
import { registerDynamicTools } from "../resources/extensions/gsd/bootstrap/dynamic-tools.js";

const entry = { oldText: "first", newText: "A" };
const tag = '<parameter name="oldText">inside</parameter>';

type EditTool = ReturnType<typeof createEditTool>;

/** The edit tool that the GSD extension registers in place of the built-in one. */
function gsdEditTool(): EditTool {
  const tools: EditTool[] = [];
  registerDynamicTools({ registerTool: (tool: EditTool) => tools.push(tool) } as any);
  return tools.find((tool) => tool.name === "edit")!;
}

for (const [toolName, createTool] of [["built-in", createEditTool], ["GSD", gsdEditTool]] as const) describe(`argument names of the ${toolName} edit tool`, () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gsd-edit-names-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** The same steps as the agent loop: prepare, validate, run. Returns the new file content. */
  async function edit(content: string, args: Record<string, unknown>): Promise<string> {
    const file = join(dir, "a.txt");
    writeFileSync(file, content);
    const tool = createTool(dir);
    const call = { type: "toolCall" as const, id: "1", name: "edit", arguments: { path: "a.txt", ...args } };
    const sent = structuredClone(call.arguments);
    const prepared = tool.prepareArguments!(call.arguments);
    assert.deepEqual(call.arguments, sent, "the call in the transcript must not change");
    await tool.execute("1", validateToolArguments(tool, { ...call, arguments: prepared }) as typeof prepared, undefined, undefined, { cwd: dir } as any);
    return readFileSync(file, "utf8");
  }

  for (const [name, args] of [
    ["oldEntries in place of edits", { oldEntries: [entry] }],
    ["edit in place of edits", { edit: [entry] }],
    ["one object under edit", { edit: entry }],
    ["oldEntries as JSON text", { oldEntries: JSON.stringify([entry]) }],
    ["a parameter tag without an end", { oldEntries: '\n<parameter name="oldText">first', newText: "A" }],
    ["a parameter tag with an end", { edits: '<parameter name="old_text">first</parameter>\n', newText: "A" }],
  ] as [string, Record<string, unknown>][]) {
    test(`accepts ${name}`, async () => {
      assert.equal(await edit("first second", args), "A second");
    });
  }

  test("keeps the spaces and line ends inside a parameter tag", async () => {
    const args = { oldEntries: '<parameter name="oldText">  first\n</parameter>', newText: "A" };
    assert.equal(await edit("x  first\nsecond", args), "xAsecond");
  });

  for (const [oldName, newName] of [["oldText", "newText"], ["old_string", "new_string"]]) {
    test(`makes both changes when oldEntries comes with ${oldName}`, async () => {
      const args = { oldEntries: [entry], [oldName]: "second", [newName]: "B" };
      assert.equal(await edit("first second", args), "A B");
    });
  }

  test("refuses a parameter tag inside a parameter tag", async () => {
    for (const oldEntries of [`<parameter name="oldText">${tag}`, `<parameter name="oldText">${tag}</parameter>`]) {
      await assert.rejects(edit(tag, { oldEntries, newText: "Y" }), /Validation failed for tool "edit"/);
    }
    assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), tag);
  });

  test("replaces real file text that looks like a parameter tag", async () => {
    assert.equal(await edit(`x ${tag}`, { edits: [{ oldText: tag, newText: "Y" }] }), "x Y");
    assert.equal(await edit(`x ${tag}`, { oldText: tag, newText: "Y" }), "x Y");
  });

  for (const wrapper of ["edits", "oldEntries", "edit"]) {
    for (const oldName of ["oldText", "old_string", "oldString"]) {
      test(`${oldName} wins over a parameter tag in ${wrapper}`, async () => {
        for (const newName of ["newText", "new_string", "newString"]) {
          assert.equal(await edit(tag, { [oldName]: tag, [newName]: "Y", [wrapper]: tag }), "Y", newName);
        }
      });
    }
    for (const list of ["edits", "oldEntries", "edit"].filter((name) => name !== wrapper)) {
      test(`a list in ${list} wins over a parameter tag in ${wrapper}`, async () => {
        const args = { [wrapper]: '<parameter name="oldText">second</parameter>', newText: "B", [list]: [entry] };
        assert.equal(await edit("first second", args), "A second");
      });
    }
  }

  test("refuses two parameter tags", async () => {
    await assert.rejects(edit("first second", {
      oldEntries: '<parameter name="oldText">first</parameter>', edit: '<parameter name="oldText">second</parameter>', newText: "Y",
    }), /Validation failed for tool "edit"/);
    assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "first second");
  });

  test("edits wins when a wrong name is there too", async () => {
    assert.equal(await edit("first second", { edits: [entry], edit: [{ oldText: "second", newText: "B" }] }), "A second");
  });

  test("refuses text that is not an edit", async () => {
    await assert.rejects(edit("first", { oldEntries: "change the title" }), /Validation failed for tool "edit"/);
  });
});

test("another tool with the name edit gets its own arguments unchanged", () => {
  const parameters = Type.Object({ path: Type.String(), edit: Type.String(), edits: Type.Optional(Type.Object({ all: Type.Boolean() })) });
  const tool = { name: "edit", description: "Edit with an instruction", parameters };
  for (const args of [{ path: "a.txt", edit: "replace heading" }, { path: "a.txt", edit: "x", edits: { all: true } }]) {
    assert.deepEqual(validateToolArguments(tool, { type: "toolCall", id: "1", name: "edit", arguments: args }), args);
  }
});
