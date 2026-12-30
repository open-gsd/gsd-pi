import { FOLDER_NOT_TRUSTED } from "@opengsd/contracts";

/** What GSD's session adds to the stream options of a provider that starts a program. */
export interface ProjectTrustOption {
	/** The answer of this process about the project. Only `true` is a yes. */
	projectTrusted?: boolean;
}

/**
 * For a program that reads the project by itself, where GSD cannot limit that.
 * Call it before anything else in the turn.
 */
export function requireTrustedProject(program: string, options: ProjectTrustOption | undefined): void {
	if (options?.projectTrusted === true) return;
	throw new Error(
		`${program} does not start ${FOLDER_NOT_TRUSTED}. ` +
		"To trust it, answer /trust in a terminal and start gsd again. " +
		"For one run, put --approve before the command: gsd --approve, or gsd --approve headless ...",
	);
}
