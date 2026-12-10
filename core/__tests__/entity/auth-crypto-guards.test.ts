import { describe, expect, test } from 'bun:test';
import {
  deriveEntityEncryptionPublicKey,
  provisionEntityEncryptionKey,
  requireEntityEncryptionPrivateKey,
} from '../../entity/auth/crypto';
import type { EntityRuntimeContext } from '../../entity/runtime-context';

const VALID_KEY = '0x' + '11'.repeat(32);
const ZERO_KEY = '0x' + '00'.repeat(32);

describe('entity auth crypto runtime guards', () => {
  test('rejects all-zero private key and non-string/blank entityId', () => {
    expect(() => deriveEntityEncryptionPublicKey(ZERO_KEY, 'entity-1')).toThrow('ENTITY_ENCRYPTION_PRIVATE_KEY_INVALID');
    expect(() => deriveEntityEncryptionPublicKey(null as unknown as string, 'entity-1')).toThrow('ENTITY_ENCRYPTION_PRIVATE_KEY_INVALID');
    expect(() => deriveEntityEncryptionPublicKey(VALID_KEY, '   ')).toThrow('ENTITY_ENCRYPTION_ENTITY_ID_INVALID');
    expect(() => deriveEntityEncryptionPublicKey(VALID_KEY, Symbol('id') as unknown as string)).toThrow('ENTITY_ENCRYPTION_ENTITY_ID_INVALID');
  });

  test('requireEntityEncryptionPrivateKey rejects corrupted cached keys and null env', () => {
    expect(() => requireEntityEncryptionPrivateKey(null as unknown as EntityRuntimeContext, 'entity-1')).toThrow('ENTITY_ENCRYPTION_PRIVATE_KEY_UNAVAILABLE');
    const badEnv = {
      infrastructure: { entityEncryptionPrivateKeys: new Map([['entity-1', 'not-a-hex-key']]) },
    } as unknown as EntityRuntimeContext;
    expect(() => requireEntityEncryptionPrivateKey(badEnv, 'entity-1')).toThrow('ENTITY_ENCRYPTION_PRIVATE_KEY_INVALID');
  });

  test('provisionEntityEncryptionKey normalizes existing key and rejects null env', () => {
    expect(() => provisionEntityEncryptionKey(null as unknown as EntityRuntimeContext, 'entity-1', VALID_KEY)).toThrow('ENTITY_ENCRYPTION_ENV_INVALID');
    const env = {
      infrastructure: { entityEncryptionPrivateKeys: new Map([['entity-1', VALID_KEY.toUpperCase()]]) },
    } as unknown as EntityRuntimeContext;
    const pub = provisionEntityEncryptionKey(env, 'entity-1', VALID_KEY);
    expect(pub).toMatch(/^0x[0-9a-f]{64}$/);
  });
});
