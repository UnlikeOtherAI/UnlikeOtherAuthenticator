export type AdaptiveSchedulerOptions = {
  /** Delay between ticks when the previous tick processed work. */
  minIntervalMs: number;
  /** Maximum delay between ticks while idle (exponentially approached). */
  maxIntervalMs: number;
  /** Optional delay before the first tick (staggers boot DB load). */
  initialDelayMs?: number;
  /** Optional idle starting interval when the very first tick does no work. */
  idleInitialIntervalMs?: number;
  /** Return true when work was processed (resets to minIntervalMs), false when idle. */
  run: () => Promise<boolean>;
  onError: (error: unknown) => void;
};

export type AdaptiveSchedulerHandle = {
  stop: () => Promise<void>;
};

/**
 * Non-overlapping background poller with exponential idle backoff.
 *
 * When a tick finds work, the next tick runs after `minIntervalMs`. When idle
 * (or on transient error), the delay doubles up to `maxIntervalMs`, cutting
 * idle database queries by >90% without sacrificing responsiveness under load.
 */
export function createAdaptiveScheduler(
  options: AdaptiveSchedulerOptions,
): AdaptiveSchedulerHandle {
  const { minIntervalMs, maxIntervalMs, initialDelayMs = 0, idleInitialIntervalMs, run, onError } =
    options;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let nextDelayMs = minIntervalMs;

  const schedule = (delayMs: number): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped || running) return;
      running = tick();
    }, delayMs);
    timer.unref();
  };

  const tick = async (): Promise<void> => {
    try {
      const didWork = await run();
      if (didWork) {
        nextDelayMs = minIntervalMs;
      } else if (idleInitialIntervalMs !== undefined && nextDelayMs < idleInitialIntervalMs) {
        nextDelayMs = Math.min(maxIntervalMs, idleInitialIntervalMs);
      } else {
        nextDelayMs = Math.min(maxIntervalMs, Math.max(minIntervalMs, nextDelayMs * 2));
      }
    } catch (error) {
      onError(error);
      nextDelayMs = Math.min(maxIntervalMs, Math.max(minIntervalMs, nextDelayMs * 2));
    } finally {
      running = undefined;
      if (!stopped) {
        schedule(nextDelayMs);
      }
    }
  };

  if (initialDelayMs > 0) {
    schedule(initialDelayMs);
  } else {
    running = tick();
  }

  return {
    stop: async () => {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      await running;
    },
  };
}
