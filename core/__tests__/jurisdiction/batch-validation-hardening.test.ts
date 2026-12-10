import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateJBatch,
  validateProofBody,
} from '../../jurisdiction/machine/batch-validation';
import { encodeInt512 } from '../../protocol/crypto/abi-money';

const makeEmptyBatch = () => ({
  reserveToExternalToken: [] as unknown[],
  externalTokenToReserve: [] as unknown[],
  reserveToReserve: [] as unknown[],
  reserveToCollateral: [] as unknown[],
  collateralToReserve: [] as unknown[],
  settlements: [] as unknown[],
  disputeStarts: [] as unknown[],
  counterDisputes: [] as unknown[],
  disputeFinalizations: [] as unknown[],
  revealSecrets: [] as unknown[],
  hashLadderRegistrations: [] as unknown[],
});

const makeValidProofBody = () => ({
  watchSeed: '0x' + '11'.repeat(32),
  leftResponseSeconds: 300,
  rightResponseSeconds: 300,
  offdeltas: [encodeInt512(0n)],
  tokenIds: [1n],
  transformers: [],
});

describe('jurisdiction batch-validation hardening', () => {
  it('accepts valid proof body and empty/valid JBatch', () => {
    assert.doesNotThrow(() => validateProofBody(makeValidProofBody(), 'PROOF'));
    assert.doesNotThrow(() => validateJBatch(makeEmptyBatch(), 'BATCH'));
  });

  it('rejects sparse arrays in proof offdeltas and tokenIds instead of skipping holes in .map()', () => {
    const sparseOffdeltas = makeValidProofBody();
    sparseOffdeltas.offdeltas = new Array(2);
    assert.throws(() => validateProofBody(sparseOffdeltas, 'PROOF'), /PROOF_OFFDELTAS_SPARSE_0/);

    const sparseTokenIds = makeValidProofBody();
    sparseTokenIds.tokenIds = new Array(2);
    assert.throws(() => validateProofBody(sparseTokenIds, 'PROOF'), /PROOF_TOKEN_IDS_SPARSE_0/);
  });

  it('rejects sparse witness.reveals array in hashLadderRegistrations', () => {
    const batch = makeEmptyBatch();
    batch.hashLadderRegistrations.push({
      counterpartyEntity: '0x' + 'aa'.repeat(32),
      targetRole: true,
      fullHash: '0x' + 'bb'.repeat(32),
      partialRoot: '0x' + 'cc'.repeat(32),
      witness: {
        fillRatio: 50,
        fullSecret: '0x' + 'dd'.repeat(32),
        reveals: new Array(4),
      },
    });
    assert.throws(() => validateJBatch(batch, 'BATCH'), /REVEALS_SPARSE_0/);
  });

  it('rejects negative numeric integers (asymmetry with bigint non-negative check)', () => {
    const negProof = makeValidProofBody();
    negProof.leftResponseSeconds = -1;
    assert.throws(() => validateProofBody(negProof, 'PROOF'), /PROOF_LEFT_RESPONSE_SECONDS/);

    const negTokenBatch = makeEmptyBatch();
    negTokenBatch.reserveToExternalToken.push({
      receivingEntity: '0x' + 'aa'.repeat(32),
      tokenId: -1,
      amount: 10n,
    });
    assert.throws(() => validateJBatch(negTokenBatch, 'BATCH'), /BATCH_R2E_0_TOKENID/);

    const negFillRatio = makeEmptyBatch();
    negFillRatio.hashLadderRegistrations.push({
      counterpartyEntity: '0x' + 'aa'.repeat(32),
      targetRole: false,
      fullHash: '0x' + 'bb'.repeat(32),
      partialRoot: '0x' + 'cc'.repeat(32),
      witness: {
        fillRatio: -5,
        fullSecret: '0x' + 'dd'.repeat(32),
        reveals: ['0x1', '0x2', '0x3', '0x4'],
      },
    });
    assert.throws(() => validateJBatch(negFillRatio, 'BATCH'), /FILL_RATIO/);
  });

  it('rejects sparse top-level record arrays in JBatch', () => {
    const batch = makeEmptyBatch();
    batch.revealSecrets = new Array(1);
    assert.throws(() => validateJBatch(batch, 'BATCH'), /BATCH_REVEAL_SECRETS_SPARSE_0/);
  });
});
