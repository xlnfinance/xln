import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decodeStartupSigners } from '../../../node/api/server/startup-signers';

describe('decodeStartupSigners hardening', () => {
  it('decodes valid startup signers and returns deeply frozen records', () => {
    const signers = decodeStartupSigners(
      JSON.stringify([
        { seed: 'test-seed-1', label: ' primary ' },
        { seed: 'test-seed-2', label: 'secondary' },
      ]),
    );
    assert.equal(signers.length, 2);
    assert.deepEqual(signers[0], { seed: 'test-seed-1', label: 'primary' });
    assert.equal(Object.isFrozen(signers), true);
    assert.equal(Object.isFrozen(signers[0]), true);
    assert.deepEqual(decodeStartupSigners(undefined), []);
  });

  it('rejects non-string raw inputs and oversized JSON payloads', () => {
    assert.throws(() => decodeStartupSigners(123 as unknown as string), /STARTUP_SIGNERS_JSON_INVALID/);
    assert.throws(() => decodeStartupSigners(null as unknown as string), /STARTUP_SIGNERS_JSON_INVALID/);
    assert.throws(() => decodeStartupSigners(Symbol('raw') as unknown as string), /STARTUP_SIGNERS_JSON_INVALID/);

    const oversized = JSON.stringify([{ seed: 'a'.repeat(300_000), label: 'x' }]);
    assert.throws(() => decodeStartupSigners(oversized), /STARTUP_SIGNERS_PAYLOAD_TOO_LARGE/);
  });

  it('rejects oversized seed/label fields, NUL bytes, and control characters in labels', () => {
    const longSeed = JSON.stringify([{ seed: 's'.repeat(4097), label: 'ok' }]);
    assert.throws(() => decodeStartupSigners(longSeed), /STARTUP_SIGNER_SEED_INVALID:0/);

    const nulSeed = JSON.stringify([{ seed: 'seed\0injected', label: 'ok' }]);
    assert.throws(() => decodeStartupSigners(nulSeed), /STARTUP_SIGNER_SEED_INVALID:0/);

    const longLabel = JSON.stringify([{ seed: 'seed-1', label: 'l'.repeat(257) }]);
    assert.throws(() => decodeStartupSigners(longLabel), /STARTUP_SIGNER_LABEL_INVALID:0/);

    const crlfLabel = JSON.stringify([{ seed: 'seed-1', label: 'ops\r\ninjected' }]);
    assert.throws(() => decodeStartupSigners(crlfLabel), /STARTUP_SIGNER_LABEL_INVALID:0/);
  });

  it('rejects duplicate trimmed labels and invalid signer counts', () => {
    const dup = JSON.stringify([
      { seed: 'seed-1', label: 'alpha' },
      { seed: 'seed-2', label: ' alpha ' },
    ]);
    assert.throws(() => decodeStartupSigners(dup), /STARTUP_SIGNER_LABEL_DUPLICATE:alpha/);
    assert.throws(() => decodeStartupSigners('[]'), /STARTUP_SIGNERS_ARRAY_INVALID/);
  });
});
