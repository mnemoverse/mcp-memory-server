/**
 * Time as the room client sees it. An object and not bare functions, so that a
 * test can play a server outage of half an hour in a moment.
 */
export const clock = {
  now: (): number => Date.now(),
  sleep: (ms: number): Promise<void> => new Promise((wake) => setTimeout(wake, ms)),
  /** Blocks the process. Only for the short moments around a lock or a busy file. */
  nap: (ms: number): void => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  },
};

/** The UTC day, which is how Core counts its own daily limits. */
export const today = (): string => new Date(clock.now()).toISOString().slice(0, 10);
