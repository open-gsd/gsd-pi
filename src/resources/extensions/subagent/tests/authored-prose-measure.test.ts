import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Markdown, type MarkdownTheme, visibleWidth } from "@gsd/pi-tui";

// The GSD-specific opt-in is implemented in the pinned Pi overlay. Keep these
// product regressions outside vendored tests so a future pin cannot erase them.
const identity = (text: string) => text;
const theme: MarkdownTheme = {
	heading: identity, link: identity, linkUrl: identity,
	code: identity, codeBlock: identity, codeBlockBorder: identity,
	quote: identity, quoteBorder: identity, hr: identity, listBullet: identity,
	bold: identity, italic: identity, strikethrough: identity, underline: identity,
};
const prose = "word 漢字 ".repeat(40).trimEnd();
const widest = (lines: readonly string[]) => Math.max(...lines.map((line) => visibleWidth(line.trimEnd())));

function render(source: string, width: number, measure = 0, padding = 0): readonly string[] {
	const markdown = new Markdown(source, padding, 0, theme);
	markdown.proseMeasure = measure;
	return markdown.render(width);
}

describe("authored report prose measure (#2931)", () => {
	it("caps only opted-in top-level prose by display cells while keeping full frame width", () => {
		assert.ok(widest(render(prose, 160)) > 88, "default must retain host width");
		const capped = render(prose, 160, 88);
		assert.ok(widest(capped) <= 88, "opted-in prose must not exceed its measure");
		assert.ok(capped.every((line) => visibleWidth(line) === 160), "frame padding must retain host width");
		assert.deepEqual(render(prose, 40, 88, 2), render(prose, 40, 0, 2), "narrow host (including padding) wins");
	});

	it("recomputes the reused block cache when the measure changes at the same width", () => {
		const markdown = new Markdown(prose, 0, 0, theme);
		const baseline = [...markdown.render(160)];
		markdown.proseMeasure = 88;
		const capped = [...markdown.render(160)];
		assert.ok(widest(capped) <= 88);
		assert.notDeepEqual(capped, baseline);
		markdown.proseMeasure = 40;
		assert.ok(widest(markdown.render(160)) <= 40);
		markdown.proseMeasure = 0;
		assert.deepEqual(markdown.render(160), baseline);
		assert.equal(markdown.getText(), prose, "presentation must not rewrite source");
	});

	it("keeps protected block rendering unchanged and streaming reuse bounded", () => {
		const protectedBlocks = [
			`\`\`\`\n${"c".repeat(110)}\n\`\`\``,
			`# ${"heading ".repeat(18).trimEnd()}`,
			`- ${"list item ".repeat(15).trimEnd()}`,
			`> ${"quoted words ".repeat(13).trimEnd()}`,
			`| ${"t".repeat(50)} | ${"u".repeat(50)} |\n| --- | --- |\n| value | content |`,
		];
		for (const block of protectedBlocks) {
			const original = render(block, 160);
			assert.ok(widest(original) > 88, "fixture must exercise content wider than the measure");
			assert.deepEqual(render(block, 160, 88), original, "protected block must retain its existing host-width layout");
		}
		const markdown = new Markdown(`${prose}\n\n${protectedBlocks[0]}`, 0, 0, theme);
		markdown.proseMeasure = 88;
		markdown.render(160);
		const appended = `${markdown.getText()}\n\n${prose}`;
		markdown.setText(appended);
		assert.deepEqual(markdown.render(160), render(appended, 160, 88), "streamed and cold block renders must agree");
		assert.equal(markdown.getText(), appended);
	});
});
