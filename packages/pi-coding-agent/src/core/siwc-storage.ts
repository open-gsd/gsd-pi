/** Separate bounded crash-atomic SIWC file. The lock anchor is never replaced. */
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { AuthOperationOptions } from "@gsd/pi-ai";
import { FileAuthStorageBackend } from "./auth-storage.js";

const MAX_ACCOUNT_BYTES = 4 * 1024 * 1024;
const MAX_ANCHOR_BYTES = 4096;
const UNSAFE = "ChatGPT account file permissions or storage path are unsafe";
const TOO_LARGE = "ChatGPT account storage exceeds the size limit";
const POSIX = process.platform !== "win32";
const READ_FLAGS = constants.O_RDONLY | (POSIX ? constants.O_NOFOLLOW | constants.O_NONBLOCK : 0);
type LockResult<T> = { result: T; next?: string };
type LockIdentity = { directory: Stats; anchor: Stats };

function missing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}
function sameFile(left: Stats, right: Stats): boolean {
	return left.dev === right.dev && left.ino === right.ino;
}
function assertPrivateFile(stat: Stats, maxBytes: number): void {
	if (!stat.isFile() || stat.nlink !== 1 ||
		(POSIX && ((stat.mode & 0o7777) !== 0o600 || stat.uid !== process.getuid?.()))) throw new Error(UNSAFE);
	if (stat.size > maxBytes) throw new Error(TOO_LARGE);
}

/**
 * The immediate directory must be private. Other users must not be able to
 * replace its ancestors. Root-owned sticky temp directories and trusted
 * ancestor symlinks (e.g. macOS /var) are supported, then the resolved chain
 * is checked too. This is a local-owner boundary, not protection from the
 * same UID controlling the entire installation. Windows ACL acceptance is
 * still a release gate; do not infer Windows ownership from POSIX modes.
 */
function assertAncestorChain(dir: string): void {
	for (let current = dir; ; current = dirname(current)) {
		const stat = lstatSync(current);
		if (!stat.isDirectory() && !stat.isSymbolicLink()) throw new Error(UNSAFE);
		if (POSIX) {
			if (stat.uid !== 0 && stat.uid !== process.getuid?.()) throw new Error(UNSAFE);
			if (stat.isDirectory() && (stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0) throw new Error(UNSAFE);
		}
		if (current === dirname(current)) break;
	}
}
function privateDirectory(dir: string): Stats {
	const stat = lstatSync(dir);
	if (!stat.isDirectory() || (POSIX && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()))) throw new Error(UNSAFE);
	assertAncestorChain(dir);
	const canonical = realpathSync(dir);
	assertAncestorChain(canonical);
	if (!sameFile(stat, lstatSync(canonical))) throw new Error(UNSAFE);
	return stat;
}

/** Open without following links; verify the descriptor, not just its name. */
function readPrivateFile(path: string, maxBytes: number, allowMissing: boolean): string | undefined {
	let before: Stats;
	try { before = lstatSync(path); } catch (error) {
		if (allowMissing && missing(error)) return undefined;
		throw error;
	}
	assertPrivateFile(before, maxBytes);
	let fd: number;
	try { fd = openSync(path, READ_FLAGS); } catch { throw new Error(UNSAFE); }
	try {
		const opened = fstatSync(fd);
		assertPrivateFile(opened, maxBytes);
		if (!sameFile(before, opened)) throw new Error(UNSAFE);
		// The input may grow after the size check. Read at most cap + 1 and
		// reject a changed descriptor or a replaced pathname before returning.
		const buffer = Buffer.alloc(Math.min(opened.size + 1, maxBytes + 1));
		let size = 0;
		while (size < buffer.length) {
			const count = readSync(fd, buffer, size, buffer.length - size, null);
			if (count === 0) break;
			size += count;
		}
		const after = fstatSync(fd);
		assertPrivateFile(after, maxBytes);
		const named = lstatSync(path);
		assertPrivateFile(named, maxBytes);
		if (!sameFile(opened, after) || !sameFile(after, named) || size !== opened.size ||
			after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) throw new Error(UNSAFE);
		return buffer.subarray(0, size).toString("utf8");
	} finally { closeSync(fd); }
}

export class AtomicChatGPTStorage extends FileAuthStorageBackend {
	private readonly path: string;
	private readonly anchor: string;
	constructor(path: string) {
		const absolute = resolve(path);
		super(absolute + ".anchor");
		this.path = absolute;
		this.anchor = absolute + ".anchor";
	}
	private prepareLock(): LockIdentity {
		const dir = dirname(this.path);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const identity = privateDirectory(dir);
		// Create the lock anchor ourselves with O_EXCL; the inherited generic
		// backend must not create/follow an unexpected anchor on our behalf.
		let fd: number | undefined;
		try {
			fd = openSync(this.anchor, "wx", 0o600);
			writeFileSync(fd, "{}", "utf8");
			fsyncSync(fd);
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
		} finally { if (fd !== undefined) closeSync(fd); }
		const anchor = lstatSync(this.anchor);
		readPrivateFile(this.anchor, MAX_ANCHOR_BYTES, false);
		const lockIdentity = { directory: identity, anchor };
		this.verifyLockDirectory(lockIdentity);
		return lockIdentity;
	}
	private verifyLockDirectory(identity: LockIdentity): void {
		if (!sameFile(identity.directory, privateDirectory(dirname(this.path))) ||
			!sameFile(identity.anchor, lstatSync(this.anchor))) throw new Error(UNSAFE);
		readPrivateFile(this.anchor, MAX_ANCHOR_BYTES, false);
		if (!sameFile(identity.anchor, lstatSync(this.anchor))) throw new Error(UNSAFE);
	}
	override withLock<T>(fn: (current: string | undefined) => LockResult<T>): T {
		const identity = this.prepareLock();
		return super.withLock((current) => {
			this.verifyLockDirectory(identity);
			const result = fn(current);
			this.verifyLockDirectory(identity);
			return result;
		});
	}
	override async withLockAsync<T>(fn: (current: string | undefined) => Promise<LockResult<T>>, options?: AuthOperationOptions): Promise<T> {
		options?.signal?.throwIfAborted();
		const identity = this.prepareLock();
		return super.withLockAsync(async (current) => {
			this.verifyLockDirectory(identity);
			const result = await fn(current);
			this.verifyLockDirectory(identity);
			return result;
		}, options);
	}
	protected override readCurrent(): string | undefined {
		privateDirectory(dirname(this.path));
		return readPrivateFile(this.path, MAX_ACCOUNT_BYTES, true);
	}
	protected override writeCurrent(content: string): void {
		if (Buffer.byteLength(content, "utf8") > MAX_ACCOUNT_BYTES) throw new Error(TOO_LARGE);
		const dir = dirname(this.path);
		const identity = privateDirectory(dir);
		const temp = join(dir, ".chatgpt-accounts-" + randomUUID() + ".tmp");
		let fd: number | undefined;
		try {
			fd = openSync(temp, "wx", 0o600);
			writeFileSync(fd, content, "utf8");
			fsyncSync(fd);
			closeSync(fd);
			fd = undefined;
			if (!sameFile(identity, privateDirectory(dir))) throw new Error(UNSAFE);
			renameSync(temp, this.path);
			// Persist the renamed directory entry on Unix. Windows ACL and
			// replacement durability remain an explicit release acceptance gate.
			if (POSIX) {
				const directoryFd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
				try { if (!sameFile(identity, fstatSync(directoryFd))) throw new Error(UNSAFE); fsyncSync(directoryFd); }
				finally { closeSync(directoryFd); }
			}
		} finally {
			if (fd !== undefined) closeSync(fd);
			try { unlinkSync(temp); } catch { /* already renamed or never created */ }
		}
	}
}
