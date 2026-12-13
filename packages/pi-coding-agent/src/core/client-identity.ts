import { type ClientIdentity, PI_ATTRIBUTION } from "@gsd/pi-ai";
import { VERSION } from "../config.js";

/**
 * How pi's requests identify it to providers: a detailed `User-Agent` with pi's version, and attribution to pi as a
 * CLI agent.
 */
export function getClientIdentity(): ClientIdentity {
	return {
		userAgent: "detailed",
		version: VERSION,
		attribution: PI_ATTRIBUTION,
	};
}
