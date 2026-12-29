import { emptyDisputeReferences, rememberDisputeReference, type DisputeReferenceState } from '../../protocol/dispute/reference-state';
import { ethers } from 'ethers';
import { resolveDisputeLogReferences, type ReadDisputeReferenceLogs } from './events/dispute/log-reference';
import { attachRevealedSecrets, type SecretRegistry } from './events/dispute/revealed-secrets';
import { isJEventDeliveredByWatcher, isJEventRelevantToWatcher } from './events/event-observation';
import {
  Depository__factory,
  EntityRegistry__factory,
} from '../../../jurisdictions/typechain-types';
import type { AuthenticatedRpcLog } from '../machine/receipt-codec';
import { CANONICAL_J_EVENTS } from '../machine/event-catalog';
import {
  buildCertifiedRegistrationEvidence,
  markLocalJAuthorityRuntimeTx,
} from '../machine/registration-evidence';
import type { JReplica } from '../../types/jurisdiction-runtime';
import type { RuntimeReplica, RuntimeTx } from '../../runtime/types';
import { decodeJEventLog } from '../machine/events/log-decoder';
import {
  shouldEmitExternalWalletAllowanceDelta,
  shouldEmitExternalWalletBalanceDelta,
  type ExternalWalletTrackedOwnerCursor,
  type PreparedAuthenticatedWatcherLog,
} from './rpc-public';
import {
  normalizeEvmAddress,
  type WatchedErc20Token,
} from './rpc-watcher-inputs';
import type { JEvent, JTokenInfo } from './types';
import { buildRegisteredTokenCursorTx } from './watcher';

type WatcherLogKind = 'depository' | 'entityRegistry' | 'erc20';

type WatcherEventDecodeInput = {
  inboxEvents?: JEvent[];
  env: RuntimeReplica;
  watcherReplica: JReplica;
  logs: readonly PreparedAuthenticatedWatcherLog[];
  depositoryAddress: string;
  entityRegistryAddress: string;
  tokenByAddress: ReadonlyMap<string, WatchedErc20Token>;
  trackedOwners: ReadonlyMap<string, ExternalWalletTrackedOwnerCursor[]>;
  observedThroughHeight: number;
  observedTipBlockHash: string;
  observedHeadHeight: number;
  confirmationDepth: number;
  disputeReferences?: DisputeReferenceState;
  readDisputeReferenceLogs?: ReadDisputeReferenceLogs;
  secretRegistry?: (finalizedAt: number) => SecretRegistry;
  readTokenRegistry?: (refresh?: boolean) => Promise<JTokenInfo[]>;
};

export type WatcherEventDecodeResult = {
  disputeReferences: DisputeReferenceState;
  events: JEvent[];
  authorityTxsByBlock: Map<number, RuntimeTx[]>;
};

const entityRegistryInterface = EntityRegistry__factory.createInterface();
const depositoryInterface = Depository__factory.createInterface();

const erc20Interface = new ethers.Interface([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'event Approval(address indexed owner, address indexed spender, uint256 value)',
]);
const TRACKED_ERC20_EVENT_TOPICS = new Set([
  ethers.id('Transfer(address,address,uint256)').toLowerCase(),
  ethers.id('Approval(address,address,uint256)').toLowerCase(),
]);

/**
 * The topic alone does not make an ERC-20 log: ERC-721 indexes the third field
 * and some listed tokens index none. Such a log is no wallet evidence, and a
 * token contract must never be able to stop the watcher of every Entity.
 */
const isErc20WalletLog = (log: AuthenticatedRpcLog): boolean =>
  TRACKED_ERC20_EVENT_TOPICS.has(String(log.topics[0] ?? '').toLowerCase())
  && log.topics.length === 3
  && log.topics.slice(1).every(topic => /^0x0{24}[0-9a-f]{40}$/i.test(topic))
  && ethers.dataLength(log.data) === 32;

const requireErc20Amount = (value: unknown, eventName: string): bigint => {
  if (typeof value !== 'bigint' || value < 0n) {
    throw new Error(`J_WATCHER_ERC20_AMOUNT_INVALID:event=${eventName}:value=${String(value)}`);
  }
  return value;
};

const classifyWatcherLog = (
  log: AuthenticatedRpcLog,
  input: Pick<WatcherEventDecodeInput, 'depositoryAddress' | 'entityRegistryAddress'>,
): WatcherLogKind => {
  const address = log.address.toLowerCase();
  if (address === input.depositoryAddress) return 'depository';
  if (address === input.entityRegistryAddress) return 'entityRegistry';
  return 'erc20';
};

const appendAuthorityTx = (
  byBlock: Map<number, RuntimeTx[]>,
  blockNumber: number,
  tx: RuntimeTx,
): void => {
  byBlock.set(blockNumber, [...(byBlock.get(blockNumber) ?? []), tx]);
};

const decodeExternalWalletEvents = (
  log: AuthenticatedRpcLog,
  parsed: ethers.LogDescription,
  token: WatchedErc20Token,
  trackedOwners: ReadonlyMap<string, ExternalWalletTrackedOwnerCursor[]>,
): JEvent[] => {
  const tokenAddress = normalizeEvmAddress(log.address);
  if (!tokenAddress) return [];
  if (parsed.name === 'Transfer') {
    const from = normalizeEvmAddress(parsed.args[0]);
    const to = normalizeEvmAddress(parsed.args[1]);
    if (from && to && from === to) return [];
    const amount = requireErc20Amount(parsed.args[2], parsed.name);
    const deltas = [
      ...(from && from !== ethers.ZeroAddress
        ? [{ owner: from, balanceDelta: `-${amount.toString()}` }]
        : []),
      ...(to && to !== ethers.ZeroAddress
        ? [{ owner: to, balanceDelta: amount.toString() }]
        : []),
    ];
    return deltas.flatMap(delta =>
      (trackedOwners.get(delta.owner) ?? []).flatMap(tracked =>
        shouldEmitExternalWalletBalanceDelta(tracked, tokenAddress, log.blockNumber)
          ? [{
              name: 'ExternalWalletDelta' as const,
              args: {
                entityId: tracked.entityId,
                owner: delta.owner,
                tokenAddress,
                tokenId: token.tokenId,
                balanceDelta: delta.balanceDelta,
              },
              blockNumber: log.blockNumber,
              blockHash: log.blockHash,
              transactionHash: log.transactionHash,
              logIndex: log.index,
            }]
          : [],
      ),
    );
  }
  if (parsed.name !== 'Approval') return [];
  const owner = normalizeEvmAddress(parsed.args[0]);
  const spender = normalizeEvmAddress(parsed.args[1]);
  if (!owner || !spender) return [];
  const allowance = requireErc20Amount(parsed.args[2], parsed.name).toString();
  return (trackedOwners.get(owner) ?? []).flatMap(tracked =>
    shouldEmitExternalWalletAllowanceDelta(
      tracked,
      tokenAddress,
      spender,
      log.blockNumber,
    )
      ? [{
          name: 'ExternalWalletDelta' as const,
          args: {
            entityId: tracked.entityId,
            owner,
            tokenAddress,
            tokenId: token.tokenId,
            spender,
            allowance,
          },
          blockNumber: log.blockNumber,
          blockHash: log.blockHash,
          transactionHash: log.transactionHash,
          logIndex: log.index,
        }]
      : [],
  );
};

const decodeDepositoryOrEpEvent = (
  log: PreparedAuthenticatedWatcherLog,
  carrierInterface: ethers.Interface,
): JEvent =>
  decodeJEventLog(
    log,
    carrierInterface,
    {
      blockNumber: log.blockNumber,
      blockHash: log.blockHash,
      transactionHash: log.transactionHash,
      logIndex: log.index,
    },
    'J_WATCHER_CANONICAL_EVENT_DECODE_FAILED',
  );

const decodeWatcherLog = async (
  input: WatcherEventDecodeInput,
  log: PreparedAuthenticatedWatcherLog,
  result: WatcherEventDecodeResult,
  readRegistryOnce: (refresh: boolean) => Promise<JTokenInfo[]>,
): Promise<void> => {
  const kind = classifyWatcherLog(log, input);
  if (kind === 'erc20') {
    if (!isErc20WalletLog(log)) return;
    const parsed = erc20Interface.parseLog({
      topics: [...log.topics],
      data: log.data,
    });
    if (!parsed) {
      throw new Error(
        `unrecognized erc20 log at block=${log.blockNumber} index=${log.index}`,
      );
    }
    const token = input.tokenByAddress.get(normalizeEvmAddress(log.address));
    if (token) {
      const events = decodeExternalWalletEvents(log, parsed, token, input.trackedOwners);
      result.events.push(...events);
      input.inboxEvents?.push(...events);
    }
    return;
  }

  const event = decodeDepositoryOrEpEvent(
    log,
    kind === 'depository' ? depositoryInterface : entityRegistryInterface,
  );
  input.inboxEvents?.push(event);
  if (kind === 'depository' && event.name === 'TokenRegistered' && input.readTokenRegistry) {
    const chainId = Number(input.watcherReplica.chainId);
    if (!Number.isSafeInteger(chainId) || chainId <= 0) {
      throw new Error(`J_WATCHER_CHAIN_ID_MISSING:token-registered:${String(input.watcherReplica.chainId)}`);
    }
    const buildCursorTx = async (refresh: boolean): Promise<RuntimeTx> =>
      buildRegisteredTokenCursorTx(event.args, input.depositoryAddress, chainId, await readRegistryOnce(refresh));
    // The adapter caches rows it read at the chain tip, where a reorg may have
    // replaced them. Only a mismatch with a fresh read contradicts our contract.
    const cursorTx = await buildCursorTx(false).catch(() => buildCursorTx(true));
    appendAuthorityTx(result.authorityTxsByBlock, log.blockNumber, cursorTx);
    return;
  }
  if (!CANONICAL_J_EVENTS.some(name => name === event.name)) return;
  if (
    kind === 'entityRegistry' &&
    (event.name === 'EntityRegistered' || event.name === 'FoundationBootstrapped')
  ) {
    const evidence = buildCertifiedRegistrationEvidence(
      input.env,
      input.watcherReplica,
      event.name,
      log,
      {
        observedThroughHeight: input.observedThroughHeight,
        observedTipBlockHash: input.observedTipBlockHash,
        observedHeadHeight: input.observedHeadHeight,
        confirmationDepth: input.confirmationDepth,
      },
    );
    appendAuthorityTx(
      result.authorityTxsByBlock,
      log.blockNumber,
      markLocalJAuthorityRuntimeTx({
        type: 'recordAuthenticatedJAuthority',
        data: evidence,
      }),
    );
  }
  // Receipt-wide Hanko nonces must survive until dispute enrichment, even when
  // only the sender's counterparty is served. Gate only dispute evidence I/O.
  if ((event.name === 'DisputeStarted' || event.name === 'CounterDisputeRegistered'
    || event.name === 'DisputeFinalized')
    && !isJEventRelevantToWatcher(input.env, event, input.watcherReplica)) return;
  rememberDisputeReference(result.disputeReferences, event);
  // A crash or signer import can replay finalized evidence. Remember its bytes,
  // but never fetch missing references for an event no Entity can still accept.
  if ((event.name === 'DisputeStarted' || event.name === 'CounterDisputeRegistered'
    || event.name === 'DisputeFinalized')
    && !isJEventDeliveredByWatcher(input.env, event, input.watcherReplica)) return;
  const resolved = await resolveDisputeLogReferences(event, input.readDisputeReferenceLogs ?? (async () => {
    throw new Error('J_DISPUTE_EVENT_REFERENCE_READER_MISSING');
  }), result.disputeReferences, input.watcherReplica.entityRegistryDeploymentBlock);
  if (resolved.name !== 'DisputeFinalized') {
    result.events.push(resolved);
    return;
  }
  if (!input.secretRegistry) throw new Error('J_SECRET_REGISTRY_READER_MISSING');
  result.events.push(await attachRevealedSecrets(
    resolved, input.watcherReplica.contracts?.clauseEvaluator, input.secretRegistry(event.blockNumber),
  ));
};

export const decodeAuthenticatedWatcherEvents = async (
  input: WatcherEventDecodeInput,
): Promise<WatcherEventDecodeResult> => {
  const result: WatcherEventDecodeResult = {
    disputeReferences: structuredClone(input.disputeReferences ?? input.watcherReplica.disputeReferences ?? emptyDisputeReferences()),
    events: [],
    authorityTxsByBlock: new Map(),
  };
  let registryPromise: Promise<JTokenInfo[]> | null = null;
  const readRegistryOnce = (refresh: boolean): Promise<JTokenInfo[]> => {
    if (!input.readTokenRegistry) throw new Error('J_WATCHER_TOKEN_REGISTRY_READER_MISSING');
    if (refresh || !registryPromise) registryPromise = input.readTokenRegistry(refresh);
    return registryPromise;
  };
  for (const log of input.logs) {
    try {
      await decodeWatcherLog(input, log, result, readRegistryOnce);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `J_EVENT_LOG_DECODE_FAILED:block=${log.blockNumber} ` +
          `tx=${log.transactionHash || 'unknown'} index=${log.index}: ${message}`,
        { cause: error },
      );
    }
  }
  return result;
};
