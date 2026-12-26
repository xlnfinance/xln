import { beforeAll, describe, expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { safeStringify } from '../../../protocol/serialization';
import { TRON_MAX_FEE_LIMIT_SUN } from '../../../protocol/wire/tron-transaction';
import { ensureNativeContractArtifacts } from '../../fixtures/jurisdiction/native-contract-artifacts';
import { ethers } from 'ethers';
import { TronWeb } from 'tronweb';

const require = createRequire(import.meta.url);
beforeAll(ensureNativeContractArtifacts, 180_000);

type Prepared = Awaited<ReturnType<TronWeb['transactionBuilder']['createSmartContract']>>;
type Header = Pick<Prepared['raw_data'], 'ref_block_bytes' | 'ref_block_hash' | 'timestamp' | 'expiration'>;
const { prepareTronContract } = require('../../../../jurisdictions/scripts/deploy-chain-matrix.cjs') as {
  prepareTronContract(
    client: TronWeb,
    name: string,
    parameters: string[],
    libraries: Record<string, { evm: string }>,
    header: Header,
  ): Promise<Prepared>;
};
const { resolveInitialFoundationBoard } = require('../../../../jurisdictions/scripts/foundation-hanko.cjs') as {
  resolveInitialFoundationBoard(ethersLib: typeof ethers, defaultRecipient: string): string;
};
const owner = 'TSbKEPV1778MRVRuJdRfgW79H6ABB2KVbC';
const ownerEvm = `0x${TronWeb.address.toHex(owner).slice(2)}`;
const initialFoundationBoard = resolveInitialFoundationBoard(ethers, ownerEvm);
const header: Header = {
  ref_block_bytes: '0001',
  ref_block_hash: '1122334455667788',
  timestamp: 1_792_471_000_000,
  expiration: 1_792_471_060_000,
};
const creation = (tx: Prepared) => {
  const [entry] = tx.raw_data.contract;
  if (!entry) throw new Error('TEST_CREATE_CONTRACT_MISSING');
  return entry;
};
const publicClient = () => {
  // An unreachable endpoint proves that an explicit header needs no RPC or key.
  const client = new TronWeb({ fullHost: 'http://127.0.0.1:1' });
  client.setAddress(owner);
  return client;
};

describe('canonical unsigned TRON deployment', () => {
  test('builds reproducible deployment bytes with only the public owner and explicit TAPOS', async () => {
    const client = publicClient();
    expect(client.defaultPrivateKey).toBe(false);
    const first = await prepareTronContract(client, 'Court', [], {}, header);
    const second = await prepareTronContract(client, 'Court', [], {}, header);
    expect(first).toEqual(second);
    expect(first).not.toHaveProperty('signature');
    expect(creation(first).parameter.value.owner_address).toBe(TronWeb.address.toHex(owner));
    expect(String(creation(first).type)).toBe('CreateSmartContract');
    expect(first.raw_data.expiration).toBe(header.expiration);
    expect(first.txID).toMatch(/^[0-9a-f]{64}$/);
    expect(first.contract_address).toMatch(/^41[0-9a-f]{40}$/);
    const changed = await prepareTronContract(
      client,
      'Court',
      [],
      {},
      { ...header, expiration: header.expiration + 1 },
    );
    expect(changed.txID).not.toBe(first.txID);
    expect(changed.contract_address).not.toBe(first.contract_address);
  });

  test('refuses a fee limit above the maximum of the signer before anything is built', async () => {
    const previous = process.env['TRON_FEE_LIMIT'];
    process.env['TRON_FEE_LIMIT'] = '20000000000';
    try {
      await expect(prepareTronContract(publicClient(), 'Court', [], {}, header))
        .rejects.toThrow(`TRON_FEE_LIMIT_INVALID:20000000000:max=${TRON_MAX_FEE_LIMIT_SUN}`);
    } finally {
      if (previous === undefined) delete process.env['TRON_FEE_LIMIT'];
      else process.env['TRON_FEE_LIMIT'] = previous;
    }
  });

  test('links the predicted library and encodes the Foundation owner without signing', async () => {
    const client = publicClient();
    const library = await prepareTronContract(client, 'HankoVerifier', [], {}, header);
    const registryOps = await prepareTronContract(client, 'EntityRegistryOps', [], {}, header);
    const evm = `0x${library.contract_address.slice(2)}`;
    const opsEvm = `0x${registryOps.contract_address.slice(2)}`;
    const transaction = await prepareTronContract(
      client,
      'EntityRegistry',
      [owner, initialFoundationBoard],
      { HankoVerifier: { evm }, EntityRegistryOps: { evm: opsEvm } },
      header,
    );
    const code = creation(transaction).parameter.value.new_contract.bytecode;
    const encodedArgs = ethers.AbiCoder.defaultAbiCoder()
      .encode(['address', 'bytes'], [ownerEvm, initialFoundationBoard])
      .slice(2)
      .toLowerCase();
    expect(code).toMatch(/^[0-9a-f]+$/i);
    expect(code.toLowerCase()).toContain(evm.slice(2));
    expect(code.toLowerCase().endsWith(encodedArgs)).toBe(true);
    expect(transaction).not.toHaveProperty('signature');
  });

  test('rejects missing links and constructor arguments before any deployment exists', async () => {
    const client = publicClient();
    await expect(
      prepareTronContract(client, 'EntityRegistry', [owner, initialFoundationBoard], {}, header),
    ).rejects.toThrow(
      'unresolved library link placeholders',
    );
    const library = await prepareTronContract(client, 'HankoVerifier', [], {}, header);
    const registryOps = await prepareTronContract(client, 'EntityRegistryOps', [], {}, header);
    await expect(
      prepareTronContract(
        client,
        'EntityRegistry',
        [],
        {
          HankoVerifier: { evm: `0x${library.contract_address.slice(2)}` },
          EntityRegistryOps: { evm: `0x${registryOps.contract_address.slice(2)}` },
        },
        header,
      ),
    ).rejects.toThrow('constructor needs 2 but 0 provided');
  });
});

const root = resolve(import.meta.dir, '../../../..');
const blockId = '0000000000012345' + '1122334455667788' + 'ab'.repeat(16);
const time = header.timestamp;
const publicInput = {
  chainId: '0xcd8690dc', deployer: owner,
  nativeBlock: { blockID: blockId, block_header: { raw_data: { number: 0x12345, timestamp: time } } },
  rpcBlock: { hash: '0x' + blockId, number: '0x12345', timestamp: ethers.toQuantity(Math.floor(time / 1000)) },
  expiration: time + 240_000,
  resources: { feeLimit: 3_400_000_000, userFeePercentage: 80, originEnergyLimit: 123_456 },
};
type Draft = { contract: string; hex41: string; evm: string; initCodeKeccak256: string; transaction: Prepared };
type Packet = {
  scope: string; inputSha256: string; network: string; chainId: number; drafts: Draft[]; blockHeader: Header;
  genesis: { boardHash: string }; remaining: string[]; activation: string;
};
const prepareViaCli = (input: object, flags: string[] = []): Packet => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-tron-offline-'));
  try {
    const file = join(dir, 'public.json');
    writeFileSync(file, safeStringify(input));
    return JSON.parse(execFileSync(process.execPath, [
      join(root, 'jurisdictions/scripts/deploy-chain-matrix.cjs'), '--profile=testnet', '--chain=tron', '--prepare-tron=' + file, ...flags,
    ], { cwd: dir, env: { TRON_FEE_LIMIT: '1', XLN_FOUNDATION_BOARD_JSON: 'invalid ambient board' },
      maxBuffer: 4_000_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe('native graph operator CLI', () => {
  test('reconstructs all seven protobuf IDs, contract addresses, linked bytecodes and genesis constructor', () => {
    const board = { entityIds: [ownerEvm, '0x3000000000000000000000000000000000000003'], votingPowers: [2, 1],
      votingThreshold: 3, boardChangeDelay: 5, controlChangeDelay: 8, dividendChangeDelay: 13 };
    const input = { ...publicInput, board };
    const packet = prepareViaCli(input);
    expect(prepareViaCli(input)).toEqual(packet);
    expect(packet.scope).toBe('eight_unsigned_native_creates');
    expect(packet.inputSha256).toBe(ethers.sha256(ethers.toUtf8Bytes(safeStringify(input))).slice(2));
    expect(packet.network).toBe('tron-nile');
    expect(packet.chainId).toBe(3448148188);
    expect(packet.activation).toBe('not_started');
    expect(packet.remaining).toEqual(['confirm_create_receipts_and_runtime', 'bind_share_depository', 'list_USDT_with_foundation_hankos']);
    expect(packet.blockHeader).toEqual({ ...header, ref_block_bytes: '2345', expiration: input.expiration });
    expect(packet.drafts.map(d => d.contract)).toEqual([
      'Court', 'DepositoryOps', 'HashLadderRegistry', 'ClauseEvaluator', 'HankoVerifier', 'EntityRegistryOps', 'EntityRegistry', 'Depository',
    ]);
    const coder = ethers.AbiCoder.defaultAbiCoder();
    const boardBytes = coder.encode(['tuple(uint16,bytes32[],uint16[],uint32,uint32,uint32)'], [[
      3, board.entityIds.map(id => ethers.zeroPadValue(id, 32)), [2, 1], 5, 8, 13,
    ]]);
    expect(packet.genesis.boardHash).toBe(ethers.keccak256(boardBytes));
    const previous = new Map<string, string>();
    for (const draft of packet.drafts) {
      const tx = draft.transaction;
      const id = ethers.sha256('0x' + tx.raw_data_hex);
      expect(id.slice(2)).toBe(tx.txID);
      expect(tx).not.toHaveProperty('signature');
      const address = ethers.dataSlice(ethers.keccak256(ethers.concat([id, '0x' + TronWeb.address.toHex(owner)])), 12);
      expect(draft.evm).toBe(address);
      expect(tx.contract_address).toBe('41' + address.slice(2));
      expect(draft.hex41).toBe('0x' + tx.contract_address);
      expect(tx.raw_data).toMatchObject({ ...packet.blockHeader, fee_limit: input.resources.feeLimit });
      expect(tx.raw_data.contract).toHaveLength(1);
      const { type, parameter } = creation(tx);
      expect(String(type)).toBe('CreateSmartContract');
      expect(parameter.value.owner_address).toBe(TronWeb.address.toHex(owner));
      const create = parameter.value.new_contract;
      expect(create.origin_address).toBe(parameter.value.owner_address);
      expect(create.consume_user_resource_percent).toBe(80);
      expect(create.origin_energy_limit).toBe(123_456);
      const artifact: { bytecode: string; linkReferences: Record<string, Record<string, { start: number; length: number }[]>> } =
        JSON.parse(readFileSync(join(root, 'jurisdictions/build-tron/contracts', draft.contract + '.json'), 'utf8'));
      let init = artifact.bytecode.slice(2);
      for (const references of Object.values(artifact.linkReferences)) {
        for (const [library, slots] of Object.entries(references)) {
          const linked = previous.get(library);
          if (!linked) throw new Error('TEST_REQUIRES_PREVIOUS_CREATE:' + library);
          for (const { start, length } of slots) {
            expect(length).toBe(20);
            init = init.slice(0, start * 2) + linked.slice(2) + init.slice((start + length) * 2);
          }
        }
      }
      if (draft.contract === 'EntityRegistry') init += coder.encode(['address', 'bytes'], [ownerEvm, boardBytes]).slice(2);
      if (draft.contract === 'Depository') init += coder.encode(['address', 'address'], [previous.get('EntityRegistry'), previous.get('ClauseEvaluator')]).slice(2);
      expect(create.bytecode).toBe(init);
      expect(draft.initCodeKeccak256).toBe(ethers.keccak256('0x' + init));
      previous.set(draft.contract, address);
    }
    const nextHeader = prepareViaCli({ ...input, expiration: input.expiration + 1 });
    for (const [i, draft] of nextHeader.drafts.entries()) expect(draft.evm).not.toBe(packet.drafts[i]?.evm);
    const defaultBoard = prepareViaCli(publicInput);
    expect(defaultBoard.genesis.boardHash).toBe(ethers.keccak256(initialFoundationBoard));
    expect(defaultBoard.drafts.slice(0, 6)).toEqual(packet.drafts.slice(0, 6));
    expect(defaultBoard.drafts[6]?.evm).not.toBe(packet.drafts[6]?.evm);
    expect(defaultBoard.drafts[7]?.evm).not.toBe(packet.drafts[7]?.evm);
  });

  for (const [label, input, error] of [
    ['chainId mismatch', { ...publicInput, chainId: 728126428 }, 'TRON_OFFLINE_CHAIN_ID_MISMATCH'],
    ['RPC header mismatch', { ...publicInput, rpcBlock: { ...publicInput.rpcBlock, number: '0x7' } }, 'TRON_NATIVE_RPC_HEADER_MISMATCH'],
    ['invalid authority header', { ...publicInput, nativeBlock: { ...publicInput.nativeBlock, blockID: '0'.repeat(64) } }, 'TRON_AUTHORITY_HEADER_INVALID'],
    ['non-future expiration', { ...publicInput, expiration: time }, 'TRON_OFFLINE_INVALID:expiration'],
    ['excessive expiration window', { ...publicInput, expiration: time + 86_400_001 }, 'TRON_OFFLINE_INVALID:expiration'],
    ['excessive feeLimit', { ...publicInput, resources: { ...publicInput.resources, feeLimit: 15_000_000_001 } }, 'TRON_OFFLINE_INVALID:feeLimit'],
    ['zero originEnergyLimit', { ...publicInput, resources: { ...publicInput.resources, originEnergyLimit: 0 } }, 'TRON_OFFLINE_INVALID:originEnergyLimit'],
    ['non-base58 deployer', { ...publicInput, deployer: '41' + '0'.repeat(40) }, 'TRON_OFFLINE_DEPLOYER_INVALID'],
  ] as const) {
    test(`rejects offline input with ${label}`, () => {
      expect(() => prepareViaCli(input)).toThrow(error);
    });
  }

  for (const flag of ['--yes', '--dry-run', '--replace', '--write-jurisdictions', '--chain=all'] as const) {
    test(`rejects mixed deployment flag ${flag} in offline mode`, () => {
      expect(() => prepareViaCli(publicInput, [flag])).toThrow('TRON_OFFLINE_MODE_REQUIRES_ONLY_PROFILE_CHAIN_AND_INPUT');
    });
  }
});
