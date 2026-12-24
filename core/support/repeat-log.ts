const REMIND_MS = 60 * 60 * 1000;

/**
 * For a loop that would print the same line on every round while something is down. A new value of a key is printed at
 * once. While it lasts, one line an hour says how often it came back. The caller clears a key when the trouble is over.
 */
export const createRepeatFilter = (now: () => number = Date.now) => {
  const last = new Map<string, { value: string; printedAt: number; repeated: number }>();
  return {
    /** How many equal lines were kept back since the last printed one, or null: print nothing now. */
    next: (key: string, value: string): number | null => {
      const seen = last.get(key);
      if (seen?.value === value) {
        seen.repeated += 1;
        if (now() - seen.printedAt < REMIND_MS) return null;
      }
      last.set(key, { value, printedAt: now(), repeated: 0 });
      return seen?.value === value ? seen.repeated - 1 : 0;
    },
    clear: (key: string): void => {
      last.delete(key);
    },
  };
};
