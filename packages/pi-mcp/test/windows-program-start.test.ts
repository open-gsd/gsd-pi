// GSD: on Windows a program with a bare name comes from PATH, never from the current folder.
import type * as Fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { McpClient, StdioTransport } from "../src/index.js";

const { crossSpawn, files } = vi.hoisted(() => ({
	crossSpawn: Object.assign(vi.fn(), { sync: vi.fn() }),
	files: new Set<string>(),
}));

vi.mock("cross-spawn", () => ({ default: crossSpawn }));
vi.mock("node:fs", async (importOriginal) => ({
	...(await importOriginal<typeof Fs>()),
	accessSync: (path: string) => {
		if (!files.has(path)) throw new Error("ENOENT");
	},
	statSync: () => ({ isDirectory: () => false }),
}));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const env = { PATH: ';.;tools;"C:\\Program Files\\nodejs"', PATHEXT: ".EXE;.CMD" };

beforeEach(() => {
	Object.defineProperty(process, "platform", { ...platform, value: "win32" });
	files.clear();
	for (const name of ["npm.cmd", ".\\npm.cmd", "tools\\npm.cmd"]) files.add(name);
	crossSpawn.mockReset();
	crossSpawn.sync.mockReset();
});

afterEach(() => {
	Object.defineProperty(process, "platform", platform);
});

describe("StdioTransport on Windows", () => {
	const connect = () =>
		new McpClient({ name: "test", version: "1.0.0" }).connect(new StdioTransport({ command: "npm", env }));

	it("starts the match on PATH by its full path", async () => {
		files.add("C:\\Program Files\\nodejs\\npm.cmd");
		crossSpawn.mockImplementation(() => {
			throw new Error("recorded");
		});
		await expect(connect()).rejects.toThrow("recorded");
		expect(crossSpawn.mock.calls[0]?.[0]).toBe("C:\\Program Files\\nodejs\\npm.cmd");
	});

	it("starts nothing when PATH has no match", async () => {
		await expect(connect()).rejects.toMatchObject({ code: "ENOENT" });
		expect(crossSpawn).not.toHaveBeenCalled();
	});
});
