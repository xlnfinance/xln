/** Longer than the gap inside a double click, and than the moment a finished button needs to be noticed. */
const HOLD_MS = 700;

/**
 * One command at a time per form. The latch closes inside the click, before React can render a
 * disabled button, and opens a moment after the work ends: an embedded send only queues and returns
 * in milliseconds, so without the hold the second click of a double click sends the command again.
 */
export function createSubmissionGuard<Action extends string>(
  onBusy: (action: Action | null) => void,
  onError: (message: string) => void,
  holdMs = HOLD_MS,
): (action: Action, work: () => Promise<void>) => Promise<void> {
  let held = false;
  return async (action, work) => {
    if (held) return;
    held = true;
    onBusy(action);
    try {
      await work();
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    }
    await new Promise(resolve => setTimeout(resolve, holdMs));
    held = false;
    onBusy(null);
  };
}
