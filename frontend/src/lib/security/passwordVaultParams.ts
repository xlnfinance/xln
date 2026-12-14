/** Password vault v2 parameters. Changing these requires a new record version. */
export const ARGON2_MEMORY_KIB = 65_536;
export const ARGON2_ITERATIONS = 3;
export const ARGON2_PARALLELISM = 1;
export const ARGON2_HASH_BYTES = 32;

export type PasswordKeyRequest = { password: Uint8Array; salt: Uint8Array };
