/**
 * Zero-dependency reactive store implementing the Svelte `Readable`/`Writable`
 * contract (`subscribe`, `set`, `update`, `get`). Lets shared modules run in
 * both React (`ui/`) and Svelte (`frontend/`) without pulling `svelte/store`
 * into the React build graph.
 */
export type Subscriber<T> = (value: T) => void;
export type Unsubscriber = () => void;
export type Updater<T> = (value: T) => T;

export interface Readable<T> {
  subscribe(run: Subscriber<T>): Unsubscriber;
}

export interface Writable<T> extends Readable<T> {
  set(value: T): void;
  update(updater: Updater<T>): void;
}

export const writable = <T>(initial: T): Writable<T> => {
  let value = initial;
  const subscribers = new Set<Subscriber<T>>();

  const set = (next: T): void => {
    if (Object.is(value, next)) return;
    value = next;
    for (const run of Array.from(subscribers)) {
      run(value);
    }
  };

  const update = (updater: Updater<T>): void => {
    set(updater(value));
  };

  const subscribe = (run: Subscriber<T>): Unsubscriber => {
    subscribers.add(run);
    run(value);
    return () => {
      subscribers.delete(run);
    };
  };

  return { subscribe, set, update };
};

export const get = <T>(store: Readable<T>): T => {
  let value!: T;
  const unsubscribe = store.subscribe(next => {
    value = next;
  });
  unsubscribe();
  return value;
};
