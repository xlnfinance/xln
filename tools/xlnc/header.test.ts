import { expect, test } from 'bun:test';
import { decodeRlp, encodeRlp, toQuantity, Wallet, ZeroHash } from 'ethers';
import { jurisdictionHeaderHash } from '../../core/jurisdiction/adapter/rpc/state-anchor/rpc-header-hash';
import evidence from '../../docs/evidence/xlnc-20261219/gas-lab.json';
import { CHAIN_ID } from './network';

const header = evidence.fullBlockHeader;

test('a real full XLNC block binds all roots, the 10M gas limit and a quorum of distinct QBFT commit signatures', () => {
  expect(jurisdictionHeaderHash(header, CHAIN_ID)).toBe(header.hash);
  expect(jurisdictionHeaderHash(header, 1)).not.toBe(header.hash);
  const data = decodeRlp(header.extraData);
  if (!Array.isArray(data) || !Array.isArray(data[4])) throw new Error('Bad QBFT fixture');
  const seals = data[4];
  expect(seals.length).toBeGreaterThanOrEqual(3);
  expect(() => jurisdictionHeaderHash({ ...header, gasLimit: '0x5b8d80' }, CHAIN_ID)).toThrow('XLNC_HEADER_PROFILE');
  const hash = (round: string, signed: typeof seals) =>
    jurisdictionHeaderHash({ ...header, extraData: encodeRlp([...data.slice(0, 3), round, signed]) }, CHAIN_ID);
  expect(() => hash('0x', seals.slice(0, 2))).toThrow('QUORUM');
  expect(() => hash('0x', [...seals.slice(0, 2), ...seals.slice(0, 1)])).toThrow('SIGNER');
  expect(() => hash('0x01', seals)).toThrow();
  for (const key of ['receiptsRoot', 'stateRoot', 'transactionsRoot', 'parentHash'])
    expect(() => jurisdictionHeaderHash({ ...header, [key]: ZeroHash }, CHAIN_ID)).toThrow();
});

test('contract-mode XLNC header validates empty extraData validators, voted even gas limit, and parent quorum', () => {
  const wallets = Array.from({ length: 4 }, () => Wallet.createRandom());
  const validators = wallets.map(wallet => wallet.address.toLowerCase());
  const votedGas = toQuantity(10_500_000);
  const vanity = ZeroHash;
  const unsignedExtra = encodeRlp([vanity, [], [], '0x', []]);
  const unsignedHeader = { ...header, gasLimit: votedGas, extraData: unsignedExtra };
  const digest = jurisdictionHeaderHash(unsignedHeader, 1);
  const seals = wallets.slice(0, 3).map(wallet => wallet.signingKey.sign(digest).serialized);
  const contractExtra = encodeRlp([vanity, [], [], '0x', seals]);
  const contractHeader = { ...header, gasLimit: votedGas, extraData: contractExtra };

  expect(jurisdictionHeaderHash(contractHeader, CHAIN_ID, { contractMode: true, validators })).toBe(digest);
  expect(() =>
    jurisdictionHeaderHash({ ...contractHeader, gasLimit: toQuantity(10_500_001) }, CHAIN_ID, {
      contractMode: true,
      validators,
    }),
  ).toThrow('XLNC_HEADER_PROFILE');
  expect(() =>
    jurisdictionHeaderHash({ ...contractHeader, gasLimit: toQuantity(9_999_998) }, CHAIN_ID, {
      contractMode: true,
      validators,
    }),
  ).toThrow('XLNC_HEADER_PROFILE');
  expect(() =>
    jurisdictionHeaderHash(
      { ...contractHeader, extraData: encodeRlp([vanity, validators, [], '0x', seals]) },
      CHAIN_ID,
      { contractMode: true, validators },
    ),
  ).toThrow('XLNC_HEADER_QBFT');
  expect(() =>
    jurisdictionHeaderHash(
      { ...contractHeader, extraData: encodeRlp([vanity, [], [], '0x', seals.slice(0, 2)]) },
      CHAIN_ID,
      { contractMode: true, validators },
    ),
  ).toThrow('XLNC_HEADER_QUORUM');
  expect(() =>
    jurisdictionHeaderHash(contractHeader, CHAIN_ID, { contractMode: true, validators: validators.slice(1, 4) }),
  ).toThrow('XLNC_HEADER_SIGNER');
});
