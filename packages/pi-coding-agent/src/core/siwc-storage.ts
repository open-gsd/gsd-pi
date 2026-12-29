/** Separate crash-atomic SIWC file. The lock anchor is never replaced. */
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FileAuthStorageBackend } from "./auth-storage.js";

export class AtomicChatGPTStorage extends FileAuthStorageBackend {
	constructor(private readonly path: string) {
		super(path + ".anchor");
	}
	protected override readCurrent(): string | undefined {
		if (!existsSync(this.path)) return undefined;
		const stat = lstatSync(this.path);
		if (!stat.isFile() || stat.isSymbolicLink() ||
			(process.platform !== "win32" && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()))) {
			throw new Error("ChatGPT account file permissions are unsafe");
		}
		return readFileSync(this.path, "utf8");
	}
	protected override writeCurrent(content: string): void {
		const dir = dirname(this.path);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const temp = join(dir, ".chatgpt-accounts-" + randomUUID() + ".tmp");
		let fd: number | undefined;
		try {
			fd = openSync(temp, "wx", 0o600);
			writeFileSync(fd, content, "utf8");
			fsyncSync(fd);
			closeSync(fd);
			fd = undefined;
			renameSync(temp, this.path);
			// Persist the renamed directory entry on Unix. Windows ACL and
			// replacement durability remain an explicit release acceptance gate.
			if (process.platform !== "win32") {
				const directoryFd = openSync(dir, "r");
				try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
			}
		} finally {
			if (fd !== undefined) closeSync(fd);
			try { unlinkSync(temp); } catch { /* already renamed or never created */ }
		}
	}
}
