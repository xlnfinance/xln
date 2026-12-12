import { randomInt } from 'node:crypto';

export const SUGGESTED_PASSWORD_ALPHABET =
  'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
// WHY 12 chars (~71.45 bits): comfortable for humans to type (suggestion is a
// secondary convenience feature), while BrainVault's memory-hard Argon2id shards
// carry the offline brute-force protection.
export const SUGGESTED_PASSWORD_CHARACTERS = 12;
export const SUGGESTED_PASSWORD_BITS = Math.log2(SUGGESTED_PASSWORD_ALPHABET.length)
  * SUGGESTED_PASSWORD_CHARACTERS;

export function passwordFromIndexes(indexes: readonly number[]): string {
  if (indexes.length !== SUGGESTED_PASSWORD_CHARACTERS) {
    throw new Error('BRAINVAULT_SUGGESTION_LENGTH_INVALID');
  }
  return indexes.map(index => {
    if (!Number.isSafeInteger(index) || index < 0 || index >= SUGGESTED_PASSWORD_ALPHABET.length) {
      throw new Error(`BRAINVAULT_SUGGESTION_INDEX_INVALID:${index}`);
    }
    return SUGGESTED_PASSWORD_ALPHABET[index]!;
  }).join('');
}

export function generateSuggestedPassword(): string {
  return passwordFromIndexes(Array.from(
    { length: SUGGESTED_PASSWORD_CHARACTERS },
    () => randomInt(SUGGESTED_PASSWORD_ALPHABET.length),
  ));
}
