import { producerFacetRows, type WidthOps } from "./producer-facet-rows.js";
import type { ProducerActivityCache } from "./producer-activity-footer-cache.js";

/**
 * Pure footer block for producer activity (#2936). The footer calls this with the
 * cache snapshot it already holds; no I/O, no runner access. Returns no rows when
 * there is no producer state, so the footer keeps its original single row.
 *
 * Rules, each covered by producer-footer-rows.test.ts:
 * - unavailable facets are rendered as unavailable, never as zero;
 * - shared read time is stamped on the first facet; a distinct stored read time
 *   is preserved when only async jobs were refreshed;
 * - each facet is bounded to the width on its own (see producerFacetRows).
 */
export function producerFooterRows(
	snapshot: ProducerActivityCache | undefined,
	width: number,
	ops: WidthOps,
	formatStamp: (refreshedAt: number) => string,
): string[] {
	if (!snapshot || snapshot.lines.length === 0) return [];
	const stamp = snapshot.refreshedAt != null ? ` (${formatStamp(snapshot.refreshedAt)})` : "";
	if (snapshot.storedRefreshedAt != null && snapshot.storedRefreshedAt !== snapshot.refreshedAt && snapshot.lines.length > 1) {
		const storedStamp = ` (${formatStamp(snapshot.storedRefreshedAt)})`;
		return [...producerFacetRows(snapshot.lines.slice(0, 1), width, stamp, ops),
			...producerFacetRows(snapshot.lines.slice(1), width, storedStamp, ops)];
	}
	return producerFacetRows(snapshot.lines, width, stamp, ops);
}
