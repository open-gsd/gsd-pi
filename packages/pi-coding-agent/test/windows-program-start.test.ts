// GSD: on Windows a program with a bare name comes from PATH, never from the current folder.
import type * as Fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnProcess, spawnProcessSync } from "../src/utils/child-process.js";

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

describe("spawnProcess on Windows", () => {
	const options = { encoding: "utf-8", env } as const;

	it("starts the match on PATH by its full path", () => {
		files.add("C:\\Program Files\\nodejs\\npm.cmd");
		spawnProcess("npm", ["root"], { env });
		spawnProcessSync("npm", ["root"], options);
		expect(crossSpawn.mock.calls[0]?.[0]).toBe("C:\\Program Files\\nodejs\\npm.cmd");
		expect(crossSpawn.sync.mock.calls[0]?.[0]).toBe("C:\\Program Files\\nodejs\\npm.cmd");
	});

	it("starts nothing when PATH has no match", () => {
		expect(() => spawnProcess("npm", ["root"], { env })).toThrow("spawn npm ENOENT");
		expect(spawnProcessSync("npm", ["root"], options)).toMatchObject({
			status: null,
			stderr: "",
			error: { code: "ENOENT" },
		});
		expect(crossSpawn).not.toHaveBeenCalled();
		expect(crossSpawn.sync).not.toHaveBeenCalled();
	});

	it("takes a script without an extension after the other matches", () => {
		files.add("C:\\Program Files\\nodejs\\npm");
		spawnProcess("npm", [], { env });
		files.add("C:\\Program Files\\nodejs\\npm.cmd");
		spawnProcess("npm", [], { env });
		expect(crossSpawn.mock.calls.map(([command]) => command)).toEqual([
			"C:\\Program Files\\nodejs\\npm",
			"C:\\Program Files\\nodejs\\npm.cmd",
		]);
	});

	it("uses a command with a folder part as given", () => {
		spawnProcess("D:\\own\\npm.cmd", [], { env });
		spawnProcess(".\\npm.cmd", [], { env });
		expect(crossSpawn.mock.calls.map(([command]) => command)).toEqual(["D:\\own\\npm.cmd", ".\\npm.cmd"]);
	});
});
