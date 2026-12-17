import { expect, test } from 'bun:test';
import { decodeRlp, encodeRlp, ZeroHash } from 'ethers';
import { jurisdictionHeaderHash } from '../../core/jurisdiction/adapter/rpc/state-anchor/rpc-header-hash';
import header from '../../docs/evidence/xlnc-20261217/qbft-30-header.json';
import { CHAIN_ID } from './network';

test('real XLNC block 2 binds all roots and three distinct QBFT commit signatures', () => {
  expect(jurisdictionHeaderHash(header, CHAIN_ID)).toBe(header.hash);
  expect(jurisdictionHeaderHash(header, 1)).not.toBe(header.hash);
  const data = decodeRlp(header.extraData);
  if (!Array.isArray(data) || !Array.isArray(data[4])) throw new Error('Bad QBFT fixture');
  const seals = data[4];
  expect(seals).toHaveLength(3);
  const hash = (round: string, signed: typeof seals) =>
    jurisdictionHeaderHash({ ...header, extraData: encodeRlp([...data.slice(0, 3), round, signed]) }, CHAIN_ID);
  expect(() => hash('0x', seals.slice(0, 2))).toThrow('QUORUM');
  expect(() => hash('0x', [...seals.slice(0, 2), ...seals.slice(0, 1)])).toThrow('SIGNER');
  expect(() => hash('0x01', seals)).toThrow();
  for (const key of ['receiptsRoot', 'stateRoot', 'transactionsRoot', 'parentHash'])
    expect(() => jurisdictionHeaderHash({ ...header, [key]: ZeroHash }, CHAIN_ID)).toThrow();
});
