import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

/**
 * Serialize a single strict JSONL record.
 *
 * Framing is LF-only. Payload strings may contain other Unicode separators such as
 * U+2028 and U+2029. Clients must split records on `\n` only.
 */
export function serializeJsonLine(value: unknown): string {
	return `${JSON.stringify(value)}\n`;
}

/**
 * Attach an LF-only JSONL reader to a stream.
 *
 * This intentionally does not use Node readline. Readline splits on additional
 * Unicode separators that are valid inside JSON strings and therefore does not
 * implement strict JSONL framing.
 */
export function attachJsonlLineReader(stream: Readable, onLine: (line: string) => void): () => void {
	const decoder = new StringDecoder("utf8");
	const parts: string[] = [];

	const emitLine = (line: string) => {
		onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
	};

	const onData = (chunk: string | Buffer) => {
		// Scan only the incoming chunk and join fragments once per complete line.
		const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
		let start = 0;
		let newline: number;
		while ((newline = text.indexOf("\n", start)) !== -1) {
			const tail = text.slice(start, newline);
			const line = parts.length ? parts.join("") + tail : tail;
			parts.length = 0;
			emitLine(line);
			start = newline + 1;
		}
		if (start < text.length) parts.push(text.slice(start));
	};

	const onEnd = () => {
		const line = parts.join("") + decoder.end();
		parts.length = 0;
		if (line.length) emitLine(line);
	};

	const onError = (_err: Error) => {
		// Stream errors are non-fatal for JSONL reading
	};

	stream.on("data", onData);
	stream.on("end", onEnd);
	stream.on("error", onError);

	return () => {
		stream.off("data", onData);
		stream.off("end", onEnd);
		stream.off("error", onError);
	};
}
