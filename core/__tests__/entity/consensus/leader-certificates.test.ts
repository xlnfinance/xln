import { describe, expect, test } from 'bun:test';
import {
  normalizePrecommitBundles,
  verifyHashPrecommitSignatures,
} from '../../../entity/consensus/leader/certificates';

const SIGNER_1 = '0x1111111111111111111111111111111111111111';
const CONFIG: any = {
  mode: 'proposer-based',
  validators: [SIGNER_1.toUpperCase()],
  shares: { [SIGNER_1]: 1n },
  threshold: 1n,
};

describe('leader/certificates runtime guards', () => {
  test('normalizePrecommitBundles normalizes valid bundles and rejects sparse/blank/non-string signatures', () => {
    const valid = normalizePrecommitBundles(CONFIG, new Map([[`  ${SIGNER_1.toUpperCase()}  `, ['0xsig1']]]), 'CTX');
    expect(valid.get(SIGNER_1)).toEqual(['0xsig1']);

    const sparse: any[] = [];
    sparse[0] = '0xsig1';
    sparse.length = 2;
    expect(() => normalizePrecommitBundles(CONFIG, new Map([[SIGNER_1, sparse]]), 'CTX')).toThrow(/SIGNATURE_ENTRY_INVALID/);
    expect(() => normalizePrecommitBundles(CONFIG, new Map([[SIGNER_1, ['   ']]]), 'CTX')).toThrow(/SIGNATURE_ENTRY_INVALID/);
    expect(() => normalizePrecommitBundles(CONFIG, new Map([[SIGNER_1, [123 as any]]]), 'CTX')).toThrow(/SIGNATURE_ENTRY_INVALID/);
  });

  test('normalizePrecommitBundles rejects non-Map bundles and Symbol/null-proto signers without TypeError', () => {
    expect(() => normalizePrecommitBundles(CONFIG, null as any, 'CTX')).toThrow(/BUNDLES_NOT_MAP/);
    expect(() => normalizePrecommitBundles(CONFIG, new Map([[Symbol('s') as any, ['0xsig']]]), 'CTX')).toThrow(/UNKNOWN_SIGNER/);
    expect(() => normalizePrecommitBundles(CONFIG, new Map([[Object.create(null) as any, ['0xsig']]]), 'CTX')).toThrow(/UNKNOWN_SIGNER/);
  });

  test('verifyHashPrecommitSignatures rejects non-array, sparse, whitespace, and non-string sig/hash inputs', () => {
    const manifest: any[] = [{ type: 'entityFrame', hash: '0x' + 'a'.repeat(64), context: 'c' }];
    expect(() => verifyHashPrecommitSignatures({} as any, SIGNER_1, null as any, ['0xsig'], 'CTX')).toThrow(/EMPTY_HASH_MANIFEST/);
    expect(verifyHashPrecommitSignatures({} as any, SIGNER_1, manifest, null as any, 'CTX')).toBe(false);
    expect(verifyHashPrecommitSignatures({} as any, '' as any, manifest, ['0xsig'], 'CTX')).toBe(false);
    expect(verifyHashPrecommitSignatures({} as any, SIGNER_1, manifest, ['   '], 'CTX')).toBe(false);
    expect(verifyHashPrecommitSignatures({} as any, SIGNER_1, manifest, [{} as any], 'CTX')).toBe(false);

    const sparseSigs: any[] = [];
    sparseSigs.length = 1;
    expect(verifyHashPrecommitSignatures({} as any, SIGNER_1, manifest, sparseSigs, 'CTX')).toBe(false);

    const badHashManifest: any[] = [{ type: 'entityFrame', hash: 123, context: 'c' }];
    expect(verifyHashPrecommitSignatures({} as any, SIGNER_1, badHashManifest, ['0xsig'], 'CTX')).toBe(false);
  });
});
