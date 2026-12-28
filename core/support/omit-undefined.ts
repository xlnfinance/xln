type OptionalKeys<T> = { [K in keyof T]-?: undefined extends T[K] ? K : never }[keyof T];

type Defined<T> =
  & { [K in Exclude<keyof T, OptionalKeys<T>>]: T[K] }
  & { [K in OptionalKeys<T>]?: Exclude<T[K], undefined> };

/** The same fields in the same order without those that are `undefined`: hashes and the wire tell the two apart. */
export const omitUndefined = <T extends object>(value: T): Defined<T> =>
  Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as Defined<T>;
