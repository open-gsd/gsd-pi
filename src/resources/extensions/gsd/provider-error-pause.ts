import type { PauseAutoOptions } from "./auto/loop-deps.js";

export type ProviderErrorPauseUI = {
  notify(message: string, level?: "info" | "warning" | "error" | "success"): void;
};

/**
 * Pause auto-mode due to a provider error.
 *
 * For transient errors (rate limits, server errors, overloaded), schedules
 * an automatic resume after a delay. For permanent errors (auth, billing),
 * pauses indefinitely — user must manually resume.
 */
export async function pauseAutoForProviderError(
  ui: ProviderErrorPauseUI,
  errorDetail: string,
  pause: (options: PauseAutoOptions) => Promise<void>,
  options?: {
    isRateLimit?: boolean;
    isTransient?: boolean;
    retryAfterMs?: number;
    resume?: () => void;
  },
): Promise<void> {
  const shouldAutoResume = (options?.isRateLimit || options?.isTransient)
    && options.retryAfterMs
    && options.retryAfterMs > 0
    && options.resume;

  if (shouldAutoResume) {
    const delaySec = Math.ceil(options!.retryAfterMs! / 1000);
    const reason = options!.isRateLimit ? "Rate limited" : "Server error (transient)";
    ui.notify(
      `${reason}${errorDetail}. Auto-resuming in ${delaySec}s...`,
      "warning",
    );
    // Auto-mode resumes by itself, so nobody has to come back. The headless host
    // ends the run on the pause, so there the user must know.
    await pause(process.env.GSD_HEADLESS === "1" ? {} : { desktopNotification: "none" });

    // Schedule auto-resume after the delay
    setTimeout(() => {
      const resumeMsg = options!.isRateLimit
        ? "Rate limit window elapsed. Resuming auto-mode."
        : "Server error recovery delay elapsed. Resuming auto-mode.";
      ui.notify(resumeMsg, "info");
      options!.resume!();
    }, options!.retryAfterMs!);
  } else {
    ui.notify(`Auto-mode paused due to provider error${errorDetail}`, "warning");
    await pause({});
  }
}
