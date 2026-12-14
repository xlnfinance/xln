import { argon2id } from 'hash-wasm';
import { ARGON2_HASH_BYTES, ARGON2_ITERATIONS, ARGON2_MEMORY_KIB, ARGON2_PARALLELISM } from './passwordVaultParams';

// One worker per request. The seed and the encrypted record stay in the wallet.
self.onmessage = async ({ data }: MessageEvent<unknown>) => {
  if (!data || typeof data !== 'object' || !('password' in data) || !(data.password instanceof Uint8Array)) {
    self.postMessage('PASSWORD_VAULT_REQUEST_INVALID');
    return;
  }
  const { password } = data;
  let derived: Uint8Array | undefined;
  try {
    if (!('salt' in data) || !(data.salt instanceof Uint8Array) || data.salt.length !== 16 || !password.length) {
      self.postMessage('PASSWORD_VAULT_REQUEST_INVALID');
      return;
    }
    derived = await argon2id({
      password,
      salt: data.salt,
      memorySize: ARGON2_MEMORY_KIB,
      iterations: ARGON2_ITERATIONS,
      parallelism: ARGON2_PARALLELISM,
      hashLength: ARGON2_HASH_BYTES,
      outputType: 'binary',
    });
    self.postMessage(derived, { transfer: [derived.buffer] });
  } catch {
    self.postMessage('PASSWORD_VAULT_DERIVATION_FAILED');
  } finally {
    password.fill(0);
    if (derived?.byteLength) derived.fill(0);
  }
};
