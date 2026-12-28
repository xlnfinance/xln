import { expect, test } from 'bun:test';
import { decodeRlp, encodeRlp, toBeHex, toQuantity, Wallet, ZeroHash } from 'ethers';
import { XLNC_NETWORK_IDS } from '../../../core/jurisdiction/adapter/chain-ids';
import {
  ethereumHeaderHash,
  jurisdictionHeaderHash,
} from '../../../core/jurisdiction/adapter/rpc/state-anchor/rpc-header-hash';
import evidence from '../../../docs/evidence/xlnc-20261219/gas-lab.json';
import { CHAIN_ID } from '../network';

const header = evidence.fullBlockHeader;
const OWN_ID = XLNC_NETWORK_IDS.first + 7;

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

// Seals over a real header of our testnet client, by any number of authorities and with or without a vote.
function sealed(count: number, signatures: number, vote: string[] = []) {
  const wallets = Array.from({ length: count }, () => Wallet.createRandom());
  const addresses = wallets.map(wallet => wallet.address.toLowerCase());
  const extra = (seals: string[]) => encodeRlp([ZeroHash, addresses, vote, '0x', seals]);
  const digest = ethereumHeaderHash({ ...header, extraData: extra([]) });
  const seals = wallets.slice(0, signatures).map(wallet => wallet.signingKey.sign(digest).serialized);
  return { digest, header: { ...header, extraData: extra(seals) } };
}

test('a wallet checks blocks of an own network by its quorum, also while a new authority is voted in', () => {
  const vote = [toBeHex(5, 20), '0xff'];
  for (const [count, quorum] of [
    [1, 1],
    [4, 3],
    [5, 4],
    [31, 21],
  ] as const) {
    for (const cast of [[], vote]) {
      const block = sealed(count, quorum, cast);
      expect(jurisdictionHeaderHash(block.header, OWN_ID)).toBe(block.digest);
      expect(() => jurisdictionHeaderHash(sealed(count, quorum - 1, cast).header, OWN_ID)).toThrow(
        'XLNC_HEADER_QUORUM',
      );
    }
  }
  expect(() => jurisdictionHeaderHash(sealed(32, 22).header, OWN_ID)).toThrow('XLNC_HEADER');
  for (const bad of [['0x01', '0xff'], [toBeHex(5, 20), '0x01'], [toBeHex(5, 20)]])
    expect(() => jurisdictionHeaderHash(sealed(4, 3, bad).header, OWN_ID)).toThrow('XLNC_HEADER_QBFT');
});

test('XLNC itself keeps its four pinned authorities, and an id outside the kind keeps the Ethereum rule', () => {
  expect(() => jurisdictionHeaderHash(sealed(5, 4).header, CHAIN_ID)).toThrow('XLNC_HEADER_QBFT');
  expect(() => jurisdictionHeaderHash(sealed(4, 3, [toBeHex(5, 20), '0xff']).header, CHAIN_ID)).toThrow(
    'XLNC_HEADER_QBFT',
  );
  const block = sealed(4, 3);
  for (const id of [1, 11_155_111, XLNC_NETWORK_IDS.first - 1, XLNC_NETWORK_IDS.last + 1])
    expect(jurisdictionHeaderHash(block.header, id)).toBe(ethereumHeaderHash(block.header));
});
