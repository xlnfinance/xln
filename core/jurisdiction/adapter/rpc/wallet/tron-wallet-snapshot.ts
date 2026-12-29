import { ethers, type Provider } from 'ethers';
import type { JAdapterConfig, JWalletSnapshot, JWalletSnapshotRequest } from '../../types';
import { assertTronRpcHeaderBinding, parseNativeTronHeader } from '../../operations/tron-authority';
import type { ReadSecretReveals } from '../../events/dispute/revealed-secrets';
import { safeStringify } from '../../../../protocol/serialization';
import { WalletSnapshotSourceAdvancedError } from './snapshot-source';

const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('TRON_SNAPSHOT_RECORD_INVALID');
  return value as Record<string, unknown>;
};
const hexAddress = (address: string): string => `41${ethers.getAddress(address).slice(2).toLowerCase()}`;

/** Native protobuf JSON omits zero scalar fields; numeric source text prevents SUN rounding. */
export const parseTronAccountBalance = (text: string, owner: string): bigint => {
  const account = record(
    JSON.parse(text, (key: string, value: unknown, context?: { source?: string }) => {
      if (key !== 'balance') return value;
      const source = context?.source ?? (typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : '');
      if (!/^\d+$/.test(source)) throw new Error('TRON_SNAPSHOT_BALANCE_INVALID');
      return BigInt(source);
    }),
  );
  if (Object.keys(account).length === 0) return 0n; // Native getaccount: absent account has no balance.
  if (account['address'] !== hexAddress(owner)) throw new Error('TRON_SNAPSHOT_ACCOUNT_OWNER_MISMATCH');
  const balance = account['balance'] ?? 0n; // Protobuf int64 default, after account identity validation.
  if (typeof balance !== 'bigint' || balance < 0n || balance > 0x7fffffffffffffffn) {
    throw new Error('TRON_SNAPSHOT_BALANCE_INVALID');
  }
  return balance;
};

export const parseTronConstantUint = (value: unknown): bigint => {
  const response = record(value);
  const result = record(response['result']);
  const words = response['constant_result'];
  if (
    result['result'] !== true ||
    !Array.isArray(words) ||
    words.length !== 1 ||
    typeof words[0] !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(words[0])
  ) {
    throw new Error('TRON_SNAPSHOT_CONSTANT_UINT_INVALID');
  }
  return BigInt(`0x${words[0]}`);
};

const solidityReader = (config: JAdapterConfig) => {
  if (config.mode !== 'tron') throw new Error('TRON_SNAPSHOT_NATIVE_POLICY_REQUIRED');
  const host = String(config.tronSolidityHost || config.tronFullHost || config.rpcUrl)
    .replace(/\/jsonrpc\/?$/i, '')
    .replace(/\/$/, '');
  const apiKey = config.tronApiKey || (typeof process !== 'undefined' ? (process.env['TRONGRID_API_KEY'] || process.env['TRON_PRO_API_KEY']) : undefined);
  return async (method: string, body: unknown): Promise<string> => {
    const response = await fetch(`${host}/walletsolidity/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(apiKey ? { 'TRON-PRO-API-KEY': apiKey } : {}) },
      body: safeStringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`TRON_SNAPSHOT_HTTP:${method}:${response.status}`);
    return response.text();
  };
};

export const assertTronSnapshotRequestedHeight = (requested: number | string | undefined, height: number): void => {
  if (requested === undefined || requested === 'latest' || BigInt(requested) === BigInt(height)) return;
  const previous = BigInt(requested);
  if (previous >= 1n && previous < BigInt(height))
    throw new WalletSnapshotSourceAdvancedError(Number(previous), height);
  throw new Error('TRON_SNAPSHOT_SOURCE_CHANGED');
};

export const assertTronSnapshotSourceUnchanged = (
  before: ReturnType<typeof parseNativeTronHeader>,
  after: ReturnType<typeof parseNativeTronHeader>,
): void => {
  if (
    after.blockNumber === before.blockNumber &&
    after.blockHash === before.blockHash &&
    after.timestamp === before.timestamp
  )
    return;
  // Every changed source still rejects all balances. Only observed forward
  // height/time movement is a read invalidation; equal-height identity changes
  // and regressions remain errors, never a successful or stale snapshot.
  if (after.blockNumber > before.blockNumber && after.timestamp > before.timestamp) {
    throw new WalletSnapshotSourceAdvancedError(before.blockNumber, after.blockNumber);
  }
  throw new Error('TRON_SNAPSHOT_SOURCE_CHANGED');
};

/**
 * A number that the Depository holds in the solidified state, and the block of that state. The full node answers a call
 * from its pending state, where anybody can show a reveal that no block will ever hold.
 */
const solidDepositoryView = (read: ReturnType<typeof solidityReader>, depository: () => string) =>
  async (selector: string, parameter: string) => {
    const answer = JSON.parse(await read('triggerconstantcontract', {
      owner_address: hexAddress(depository()), contract_address: hexAddress(depository()),
      function_selector: selector, parameter, visible: false,
    }));
    // The node builds the call as a transaction, and the block that this transaction refers to was measured to be the one
    // whose state it read.
    const { ref_block_bytes: height, ref_block_hash: hash } = answer.transaction?.raw_data ?? {};
    const refBlock = `${height}${hash}`;
    return { value: Number(parseTronConstantUint(answer)), refBlock: /^[0-9a-f]{20}$/.test(refBlock) ? refBlock : undefined };
  };

/** A slot of the hash-ladder registry as the solidified state has it. */
export const createTronRevealSlotReader = (config: JAdapterConfig, depository: () => string) => {
  const view = solidDepositoryView(solidityReader(config), depository);
  return async (ladderHash: string) => {
    const ladder = ladderHash.slice(2);
    const { value: ratio, refBlock } = await view('hashLadderReveals(bytes32,uint256)', ladder + 'f'.repeat(64));
    const raise = await view('hashLadderRevealBlock(bytes32)', ladder);
    return { ratio, block: raise.value, refBlock: raise.refBlock === refBlock ? refBlock : undefined };
  };
};

/**
 * The payment secrets that the solidified state knows. TRON serves no storage proof, but each answer names its block with
 * 16 bits of the height and 8 bytes of the hash. The height alone would let a node that is a day behind pass for a new one.
 */
export const createTronSecretReveals = (config: JAdapterConfig, depository: () => string): ReadSecretReveals => {
  const read = solidityReader(config);
  const view = solidDepositoryView(read, depository);
  const shortHash = async (height: number): Promise<string> => {
    const block = parseNativeTronHeader(JSON.parse(await read('getblockbynum', { num: height })));
    if (block.blockNumber !== height) throw new Error(`TRON_SECRET_REVEAL_BLOCK_MISMATCH:${height}`);
    return block.blockHash.slice(18, 34);
  };
  return async (hashes, tip) => {
    const { blockNumber } = parseNativeTronHeader(JSON.parse(await read('getnowblock', {})));
    const reveals = new Map<string, bigint>();
    const blocks = new Map<number, string>();
    // One call after another: a public TRON node limits the calls in one second.
    for (const hash of hashes) {
      const { value, refBlock } = await view('secretReveals(bytes32)', hash.slice(2));
      if (!refBlock) throw new Error('TRON_SECRET_REVEAL_WITHOUT_BLOCK');
      // The answer carries the last 16 bits of its height, so the height near the head is known.
      const ahead = (parseInt(refBlock.slice(0, 4), 16) - blockNumber) & 0xffff;
      const height = blockNumber + (ahead < 0x8000 ? ahead : ahead - 0x10000);
      if (height < tip.height) throw new Error(`J_SECRET_REGISTRY_BEHIND:${height}:${tip.height}`);
      const known = blocks.get(height) ?? await shortHash(height);
      blocks.set(height, known);
      if (known !== refBlock.slice(4)) throw new Error(`TRON_SECRET_REVEAL_BLOCK_UNKNOWN:${height}`);
      reveals.set(hash, BigInt(value));
    }
    return reveals;
  };
};

/** Current SOLIDITY cursor only: prove it stayed at the requested pinned source for the complete read. */
export const readNativeTronWalletSnapshot = async (
  config: JAdapterConfig,
  provider: Provider,
  request: JWalletSnapshotRequest,
): Promise<JWalletSnapshot> => {
  const read = solidityReader(config);
  const before = parseNativeTronHeader(JSON.parse(await read('getnowblock', {})));
  assertTronSnapshotRequestedHeight(request.blockTag, before.blockNumber);
  if (!(provider instanceof ethers.JsonRpcProvider)) throw new Error('TRON_SNAPSHOT_JSON_RPC_PROVIDER_REQUIRED');
  const block = await provider.send('eth_getBlockByNumber', [ethers.toQuantity(before.blockNumber), false]);
  assertTronRpcHeaderBinding(before, block);
  const owner = hexAddress(request.owner);
  const abi = ethers.AbiCoder.defaultAbiCoder();
  const view = async (token: string, selector: string, addresses: string[]) =>
    parseTronConstantUint(
      JSON.parse(
        await read('triggerconstantcontract', {
          owner_address: owner,
          contract_address: hexAddress(token),
          function_selector: selector,
          parameter: abi
            .encode(
              addresses.map(() => 'address'),
              addresses,
            )
            .slice(2),
          visible: false,
        }),
      ),
    );
  const tokenErrors: NonNullable<JWalletSnapshot['tokenErrors']> = [];
  const allowanceErrors: NonNullable<JWalletSnapshot['allowanceErrors']> = [];
  const [nativeBalance, tokenBalances, allowances] = await Promise.all([
    request.includeNativeBalance === false
      ? Promise.resolve(null)
      : read('getaccount', { address: owner, visible: false }).then(text =>
          parseTronAccountBalance(text, request.owner),
        ),
    Promise.all(
      request.tokenAddresses.map(async tokenAddress => {
        try {
          return await view(tokenAddress, 'balanceOf(address)', [request.owner]);
        } catch (error) {
          tokenErrors.push({ tokenAddress, error: String(error) });
          return 0n;
        }
      }),
    ),
    Promise.all(
      (request.allowances ?? []).map(async entry => {
        try {
          return await view(entry.tokenAddress, 'allowance(address,address)', [request.owner, entry.spender]);
        } catch (error) {
          allowanceErrors.push({ ...entry, error: String(error) });
          return 0n;
        }
      }),
    ),
  ]);
  const after = parseNativeTronHeader(JSON.parse(await read('getnowblock', {})));
  assertTronSnapshotSourceUnchanged(before, after);
  return {
    nativeBalance,
    tokenBalances,
    allowances,
    ...(tokenErrors.length ? { tokenErrors } : {}),
    ...(allowanceErrors.length ? { allowanceErrors } : {}),
  };
};