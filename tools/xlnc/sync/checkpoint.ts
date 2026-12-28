import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { decodeRlp, isHexString, toQuantity, ZeroHash } from 'ethers';
import { isRecord } from '../../../core/support/boundary-guards';
import { RpcTransportUnavailableError } from '../../../core/protocol/errors/j-adapter-failure';
import { safeParse } from '../../../core/protocol/serialization';
import {
  jurisdictionHeaderHash,
  readHashBoundHeaderRoots,
} from '../../../core/jurisdiction/adapter/rpc/state-anchor/rpc-header-hash';
import {
  CHAIN_ID,
  enodeSigner,
  localRpc,
  OBSERVER,
  QUORUM,
  readGenesis,
  rpcPort,
  VALIDATOR_COUNT,
  VALIDATOR_INDEXES,
  XLNC,
  type Network,
} from '../network';
import { fields, header, quantity, requireFact } from './catch-up-proof';

export type Checkpoint = Readonly<{
  number: number;
  hash: string;
  stateRoot: string;
  totalDifficulty: string;
  genesisHash: string;
}>;

function requireLocalNetwork(network: Network) {
  requireFact(
    network.chainId === CHAIN_ID && network.validators === VALIDATOR_COUNT && network.rpcPort === XLNC.rpcPort &&
      Number.isSafeInteger(network.blockPeriodSeconds) && network.blockPeriodSeconds > 0,
    'CHECKPOINT_NETWORK',
  );
}

/** In header mode the core checks seals against the addresses in the block. Pin those addresses to our genesis. */
export function checkpointHeader(raw: unknown, validators: readonly string[]) {
  const block = fields(raw);
  const head = header(block);
  requireFact(jurisdictionHeaderHash(block, CHAIN_ID) === head.hash, 'CHECKPOINT_HASH');
  const extra = decodeRlp(String(block['extraData']));
  const members = Array.isArray(extra) ? extra[1] : undefined;
  requireFact(
    Array.isArray(members) && new Set(validators).size === VALIDATOR_COUNT && members.length === validators.length &&
      validators.every(address => members.includes(address)),
    'CHECKPOINT_VALIDATORS',
  );
  // QBFT on this chain contributes one unit per block, including genesis. TD itself is outside the signed header.
  const totalDifficulty = block['totalDifficulty'];
  requireFact(
    block['difficulty'] === '0x1' && typeof totalDifficulty === 'string' &&
      totalDifficulty === toQuantity(BigInt(head.number) + 1n),
    'CHECKPOINT_DIFFICULTY',
  );
  return { ...head, totalDifficulty };
}

type Tip = {
  signer: string;
  port: number;
  genesisHash: string;
  number: number;
  timestamp: number;
  receivedMs: number;
};
type Vote = { signer: string; checkpoint: Checkpoint };

/** Discard a stale endpoint before choosing the third-highest head, even if its block number looks useful. */
export function checkpointTarget(tips: readonly Tip[], lag: number, period: number) {
  requireFact(Number.isSafeInteger(lag) && lag >= 0, 'CHECKPOINT_LAG');
  const fresh = tips.filter(t => {
    // A fourth, offline RPC may take longer than two one-second smoke slots to time out.
    const age = t.receivedMs / 1000 - t.timestamp;
    return age >= 0 && age <= 2 * period;
  });
  if (fresh.length < QUORUM && tips.length >= QUORUM &&
      new Set(tips.map(t => t.genesisHash)).size === 1 && new Set(tips.map(t => t.signer)).size === tips.length) {
    throw new RpcTransportUnavailableError('XLNC_CHECKPOINT_NO_FRESH_GENESIS_QUORUM');
  }
  const genesis = fresh.find(t => fresh.filter(other => other.genesisHash === t.genesisHash).length >= QUORUM);
  requireFact(genesis, 'CHECKPOINT_NO_FRESH_GENESIS_QUORUM');
  const voters = fresh.filter(t => t.genesisHash === genesis.genesisHash).sort((a, b) => b.number - a.number);
  requireFact(new Set(voters.map(t => t.signer)).size === voters.length, 'CHECKPOINT_DUPLICATE_VALIDATOR');
  const quorumTip = voters[QUORUM - 1];
  requireFact(quorumTip && quorumTip.number - lag > VALIDATOR_COUNT, 'CHECKPOINT_TOO_EARLY');
  const number = quorumTip.number - lag;
  return { number, voters: voters.filter(t => t.number >= number) };
}

export function agreedCheckpoint(votes: readonly Vote[]): Checkpoint {
  const winner = votes.find(({ checkpoint: a }) => {
    const matching = votes.filter(({ checkpoint: b }) =>
      a.number === b.number && a.genesisHash === b.genesisHash && a.hash === b.hash &&
      a.stateRoot === b.stateRoot && a.totalDifficulty === b.totalDifficulty);
    return new Set(matching.map(v => v.signer)).size >= QUORUM;
  });
  requireFact(winner, 'CHECKPOINT_NO_QUORUM');
  return winner.checkpoint;
}

const socketErrors = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET',
  'ConnectionRefused', 'ConnectionClosed', 'FailedToOpenSocket',
]);

// localRpc reports HTTP failures separately from malformed JSON-RPC responses.
export function retryObserverRead(error: unknown): boolean {
  if (error instanceof RpcTransportUnavailableError) return true;
  if (!(error instanceof Error)) return false;
  if (error.name === 'TimeoutError' || error.name === 'AbortError' || error.message.startsWith('XLNC_HTTP_')) return true;
  return [error, error.cause].some(value => isRecord(value) &&
    typeof value['code'] === 'string' && socketErrors.has(value['code']));
}

export async function collectValidatorReads<T>(reads: Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(reads);
  const accepted: T[] = [];
  for (const result of results) {
    if (result.status === 'fulfilled') accepted.push(result.value);
    else console.error('XLNC_CHECKPOINT_VALIDATOR_UNAVAILABLE', result.reason);
  }
  if (accepted.length < QUORUM && reads.length >= QUORUM &&
      results.every(result => result.status === 'fulfilled' || retryObserverRead(result.reason))) {
    throw new RpcTransportUnavailableError('XLNC_CHECKPOINT_INSUFFICIENT_VALIDATORS');
  }
  requireFact(accepted.length >= QUORUM, 'CHECKPOINT_INSUFFICIENT_VALIDATORS');
  return accepted;
}

const blockAt = (port: number, tag: string) => localRpc(port, 'eth_getBlockByNumber', [tag, false]);

// deployOnce validates the allocation on all four nodes while block zero is still available.
// BONSAI retains its header after pruning that world state. Compare against both deployment records.
export async function deployedOrigin(root: string, network: Network) {
  const pinned = await readFile(join(root, 'deployment.started'), 'utf8');
  const deployed = fields(safeParse(await readFile(join(root, 'deployment.json'), 'utf8')));
  requireFact(isHexString(pinned, 32) && pinned !== ZeroHash &&
    deployed['network'] === network.name && deployed['genesisHash'] === pinned, 'CHECKPOINT_DEPLOYMENT');
  return pinned;
}

export async function latestCheckpoint(root: string, network: Network, lag = 12): Promise<Checkpoint> {
  requireLocalNetwork(network);
  const genesis = await readGenesis(root, network);
  const pinned = await deployedOrigin(root, network);
  const tips = await collectValidatorReads(VALIDATOR_INDEXES.map(async index => {
    const port = rpcPort(network, index);
    const [chain, info, first, latest] = await Promise.all([
      localRpc(port, 'eth_chainId'),
      localRpc(port, 'admin_nodeInfo'),
      blockAt(port, '0x0'),
      blockAt(port, 'latest').then(raw => ({ raw, receivedMs: Date.now() })),
    ]);
    requireFact(quantity(chain) === CHAIN_ID, 'CHECKPOINT_CHAIN_ID');
    const signer = enodeSigner(String(fields(info)['enode']));
    requireFact(genesis.validators.includes(signer), 'CHECKPOINT_UNKNOWN_VALIDATOR');
    const origin = checkpointHeader(first, genesis.validators);
    requireFact(
      origin.number === 0 && origin.timestamp === 0 && fields(first)['extraData'] === genesis.extraData &&
        origin.hash === pinned,
      'CHECKPOINT_GENESIS',
    );
    const { number, timestamp } = checkpointHeader(latest.raw, genesis.validators);
    return { signer, port, genesisHash: origin.hash, number, timestamp, receivedMs: latest.receivedMs };
  }));
  const { number, voters } = checkpointTarget(tips, lag, network.blockPeriodSeconds);
  const votes = await collectValidatorReads(voters.map(async ({ signer, port, genesisHash, number: tip, timestamp }) => {
    const block = checkpointHeader(await blockAt(port, toQuantity(number)), genesis.validators);
    requireFact(block.number === number, 'CHECKPOINT_HEIGHT');
    requireFact(timestamp - block.timestamp >= (tip - number) * network.blockPeriodSeconds, 'CHECKPOINT_TIME');
    const { hash, stateRoot, totalDifficulty } = block;
    return { signer, checkpoint: { number, hash, stateRoot, totalDifficulty, genesisHash } };
  }));
  return agreedCheckpoint(votes);
}

export async function verifyLocalCheckpoint(network: Network, checkpoint: Checkpoint): Promise<void> {
  requireLocalNetwork(network);
  requireFact(Number.isSafeInteger(checkpoint.number) && checkpoint.number > VALIDATOR_COUNT, 'CHECKPOINT_HEIGHT');
  const port = rpcPort(network, OBSERVER);
  const send = (method: string, params: unknown[]) => localRpc(port, method, params);
  requireFact(quantity(await localRpc(port, 'eth_chainId')) === CHAIN_ID, 'CHECKPOINT_CHAIN_ID');
  await readHashBoundHeaderRoots(send, 0, checkpoint.genesisHash, CHAIN_ID);
  const roots = await readHashBoundHeaderRoots(send, checkpoint.number, checkpoint.hash, CHAIN_ID);
  requireFact(roots.stateRoot === checkpoint.stateRoot, 'CHECKPOINT_LOCAL_STATE_ROOT');
}
