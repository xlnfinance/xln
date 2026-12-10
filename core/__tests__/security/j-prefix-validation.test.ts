import { describe, expect, test } from 'bun:test';
import {
  validateJPrefixAttestation,
  validateJPrefixCertificate,
} from '../../entity/consensus/j-prefix/prefix-validation';
import { FinancialDataCorruptionError } from '../../protocol/boundary/validation-primitives';

const makeValidAttestation = () => ({
  version: 1,
  entityId: '0x1111111111111111111111111111111111111111111111111111111111111111',
  targetEntityHeight: 5,
  parentFrameHash: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  validatorId: 'validator-1',
  jurisdictionRef: 'evm:1',
  baseHeight: 10,
  scannedThroughHeight: 20,
  tipBlockHash: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  eventHistoryRoot: '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
  rangeHash: '0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
  blocks: [],
  headers: [
    { jHeight: 10, jBlockHash: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' },
  ],
  signature: '0x1234',
});

const makeValidCertificate = () => {
  const attestation = makeValidAttestation();
  return {
    version: 1,
    entityId: attestation.entityId,
    targetEntityHeight: 5,
    parentFrameHash: attestation.parentFrameHash,
    jurisdictionRef: attestation.jurisdictionRef,
    baseHeight: 10,
    selected: {
      jurisdictionRef: attestation.jurisdictionRef,
      baseHeight: 10,
      scannedThroughHeight: 20,
      tipBlockHash: attestation.tipBlockHash,
      eventHistoryRoot: attestation.eventHistoryRoot,
      rangeHash: attestation.rangeHash,
      blocks: [],
    },
    attestations: new Map([['validator-1', attestation]]),
  };
};

describe('j-prefix validation hardening', () => {
  test('accepts valid attestation and certificate', () => {
    expect(() => validateJPrefixAttestation(makeValidAttestation(), 'att')).not.toThrow();
    expect(() => validateJPrefixCertificate(makeValidCertificate(), 'cert')).not.toThrow();
  });

  test('rejects inverted scan range where scannedThroughHeight < baseHeight', () => {
    const att = makeValidAttestation();
    att.baseHeight = 100;
    att.scannedThroughHeight = 50;
    expect(() => validateJPrefixAttestation(att, 'att')).toThrow(FinancialDataCorruptionError);

    const cert = makeValidCertificate();
    cert.selected.baseHeight = 100;
    cert.selected.scannedThroughHeight = 50;
    expect(() => validateJPrefixCertificate(cert, 'cert')).toThrow(FinancialDataCorruptionError);
  });

  test('rejects sparse headers array holes in attestation', () => {
    const att = makeValidAttestation();
    const sparse: unknown[] = [];
    sparse.length = 2;
    att.headers = sparse as typeof att.headers;
    expect(() => validateJPrefixAttestation(att, 'att')).toThrow(FinancialDataCorruptionError);
  });

  test('rejects negative, fractional, or unsafe header jHeight', () => {
    for (const badHeight of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const att = makeValidAttestation();
      att.headers = [{ jHeight: badHeight, jBlockHash: '0xeee' }];
      expect(() => validateJPrefixAttestation(att, 'att')).toThrow(FinancialDataCorruptionError);
    }
  });

  test('rejects invalid certificate targetEntityHeight and baseHeight', () => {
    for (const badTarget of [0, -5, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const cert = makeValidCertificate();
      cert.targetEntityHeight = badTarget;
      expect(() => validateJPrefixCertificate(cert, 'cert')).toThrow(FinancialDataCorruptionError);
    }
    for (const badBase of [-1, 2.5, Number.MAX_SAFE_INTEGER + 1]) {
      const cert = makeValidCertificate();
      cert.baseHeight = badBase;
      expect(() => validateJPrefixCertificate(cert, 'cert')).toThrow(FinancialDataCorruptionError);
    }
  });
});
