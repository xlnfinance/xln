import { randomInt } from 'node:crypto';

export const SUGGESTED_PASSWORD_ALPHABET =
  'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
export const SUGGESTED_PASSWORD_CHARACTERS = 10;
export const SUGGESTED_PASSWORD_BITS = Math.log2(SUGGESTED_PASSWORD_ALPHABET.length)
  * SUGGESTED_PASSWORD_CHARACTERS;

const safeIndexPreview = (value: unknown): string => {
  if (typeof value === 'symbol') return value.toString();
  try {
    return String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
};

export function passwordFromIndexes(indexes: readonly number[]): string {
  if (!Array.isArray(indexes) || indexes.length !== SUGGESTED_PASSWORD_CHARACTERS) {
    throw new Error('BRAINVAULT_SUGGESTION_LENGTH_INVALID');
  }
  const chars: string[] = [];
  for (let i = 0; i < SUGGESTED_PASSWORD_CHARACTERS; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(indexes, i)) {
      throw new Error(`BRAINVAULT_SUGGESTION_INDEX_INVALID:hole@${i}`);
    }
    const index = indexes[i];
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= SUGGESTED_PASSWORD_ALPHABET.length) {
      throw new Error(`BRAINVAULT_SUGGESTION_INDEX_INVALID:${safeIndexPreview(index)}`);
    }
    chars.push(SUGGESTED_PASSWORD_ALPHABET[index]!);
  }
  return chars.join('');
}

export function generateSuggestedPassword(): string {
  return passwordFromIndexes(Array.from(
    { length: SUGGESTED_PASSWORD_CHARACTERS },
    () => randomInt(SUGGESTED_PASSWORD_ALPHABET.length),
  ));
}
