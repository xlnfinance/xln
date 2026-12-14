/** Runs one operation at a time, in call order. */
export type SerialLock = <T>(run: () => Promise<T>) => Promise<T>;

export const createSerialLock = (): SerialLock => {
  let queue = Promise.resolve();
  return async run => {
    const predecessor = queue;
    let release = (): void => undefined;
    queue = new Promise<void>(resolve => {
      release = resolve;
    });
    await predecessor;
    try {
      return await run();
    } finally {
      release();
    }
  };
};
