import { compareCanonicalText } from '../../books/swap/swap-keys';

export function sortTransformerEntries<TKey extends string, T>(
  entries: Iterable<[TKey, T]>,
): Array<[TKey, T]> {
  return Array.from(entries).sort((left, right) => compareCanonicalText(left[0], right[0]));
}
