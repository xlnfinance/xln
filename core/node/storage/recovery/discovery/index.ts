import { deriveRuntimeRecoveryLookupKey } from '../bundle/crypto';
import {
  buildRuntimeRecoveryCandidate,
  extractEncryptedRecoveryBundles,
  requireRuntimeIdForSeed,
  sortRecoveryCandidatesByTip,
} from './candidates';
import { classifyRuntimeRecoveryDiscoveryFailure, recoveryFailureErrorText } from './failures';
import { verifyTowerReceipt } from '../../../watchtower/client';
import { fetchTowerRecoveryBundles, fetchTowerServerInfo, towerHasRecoveryBundle } from './tower-http';
import type {
  RecoveryTowerConfig,
  RuntimeRecoveryCandidate,
  RuntimeRecoveryCandidateSource,
  RuntimeRecoveryCryptoPort,
  RuntimeRecoveryDiscoveryFailure,
  RuntimeRecoveryDiscoveryResult,
  RuntimeRecoveryPeerSource,
} from './types';

export { parseRuntimeRecoveryCandidateFile } from './candidates';
export { classifyRuntimeRecoveryDiscoveryFailure } from './failures';
export { buildTowerRequestUrl, fetchTowerServerInfo } from './tower-http';
export * from './types';

export type RuntimeRecoveryDiscoveryOptions = {
  /** Already resolved towers. Default-tower policy belongs to the wallet shell. */
  towers: readonly RecoveryTowerConfig[];
  peers?: readonly RuntimeRecoveryPeerSource[] | undefined;
  crypto?: RuntimeRecoveryCryptoPort | undefined;
  /** Browsing context asking, when one exists; enables the local-tower proxy. */
  pageUrl?: string | undefined;
  /** Abort tower transport and prevent publication of cancelled discovery results. */
  signal?: AbortSignal | undefined;
};

type FailureRecorder = (
  source: Exclude<RuntimeRecoveryCandidateSource, 'file'>,
  sourceLabel: string,
  message: string,
) => void;

const collectTowerCandidates = async (
  towers: readonly RecoveryTowerConfig[],
  request: { seed: string; runtimeId: string; lookupKey: string; options: RuntimeRecoveryDiscoveryOptions },
  recordFailure: FailureRecorder,
): Promise<RuntimeRecoveryCandidate[]> => {
  const { signal, pageUrl, crypto } = request.options;
  type TowerResult = { tower: RecoveryTowerConfig; messages: string[]; candidate?: RuntimeRecoveryCandidate };
  const results: TowerResult[] = towers.map(tower => ({ tower, messages: [] }));
  const collect = async (result: TowerResult) => {
    const { tower, messages } = result;
    const onInvalid = (message: string) => { messages.push(message); };
    signal?.throwIfAborted();
    try {
      if (!(await towerHasRecoveryBundle(tower, request.lookupKey, pageUrl, signal))) {
        return onInvalid('TOWER_BUNDLE_NOT_FOUND');
      }
      const restore = await fetchTowerRecoveryBundles(tower, request.lookupKey, pageUrl, signal);
      if (!restore.ok) return onInvalid(restore.message);
      const encryptedBundles = extractEncryptedRecoveryBundles(restore.payload, onInvalid);
      if (!restore.payload.ok || encryptedBundles.length === 0) {
        return onInvalid(String(restore.payload.error || 'unknown'));
      }
      result.candidate = await buildRuntimeRecoveryCandidate({
        source: 'tower',
        sourceLabel: tower.url,
        towerUrl: tower.url,
        seed: request.seed,
        expectedRuntimeId: request.runtimeId,
        expectedLookupKey: request.lookupKey,
        encryptedBundles,
        crypto,
        onInvalid,
      });
      // An expired or unavailable retention proof must not hide a restorable snapshot.
      const receipt = restore.payload.receipt;
      if (receipt) {
        const bundle = result.candidate.encryptedBundles.find(item => item.bundleHash === receipt['bundleHash']);
        if (!bundle) return onInvalid('TOWER_RECEIPT_HASH_MISMATCH');
        const info = await fetchTowerServerInfo(tower.url, pageUrl, signal);
        result.candidate.receipt = verifyTowerReceipt(receipt, {
          lookupKey: request.lookupKey, bundle, slot: typeof receipt['slot'] === 'number' ? receipt['slot'] : 0,
        }, info.signerAddress);
      }
    } catch (error) {
      signal?.throwIfAborted();
      onInvalid(error instanceof Error ? error.message : String(error));
    }
  };

  // Bound simultaneous downloads and publish candidates and warnings in configuration order.
  const queue = results.values();
  const worker = async () => {
    for (const result of queue) await collect(result);
  };
  await Promise.all(Array.from({ length: Math.min(4, results.length) }, worker));
  const candidates: RuntimeRecoveryCandidate[] = [];
  for (const { tower, messages, candidate } of results) {
    for (const message of messages) recordFailure('tower', tower.url, message);
    if (candidate) candidates.push(candidate);
  }
  return candidates;
};

const collectPeerCandidates = async (
  peers: readonly RuntimeRecoveryPeerSource[],
  request: { seed: string; runtimeId: string; lookupKey: string; options: RuntimeRecoveryDiscoveryOptions },
  recordFailure: FailureRecorder,
): Promise<RuntimeRecoveryCandidate[]> => {
  const candidates: RuntimeRecoveryCandidate[] = [];
  for (const peer of peers) {
    request.options.signal?.throwIfAborted();
    const sourceLabel = String(peer.label || peer.id || 'Peer').trim() || 'Peer';
    try {
      const payload = await peer.fetchBundles({ runtimeId: request.runtimeId, lookupKey: request.lookupKey });
      const encryptedBundles = extractEncryptedRecoveryBundles(payload);
      if (encryptedBundles.length === 0) {
        recordFailure('peer', sourceLabel, 'PEER_RECOVERY_BUNDLE_EMPTY');
        continue;
      }
      candidates.push(
        await buildRuntimeRecoveryCandidate({
          source: 'peer',
          sourceLabel,
          peerId: peer.id,
          seed: request.seed,
          expectedRuntimeId: request.runtimeId,
          expectedLookupKey: request.lookupKey,
          encryptedBundles,
          crypto: request.options.crypto,
        }),
      );
    } catch (error) {
      request.options.signal?.throwIfAborted();
      recordFailure('peer', sourceLabel, error instanceof Error ? error.message : String(error));
    }
  }
  return candidates;
};

/**
 * Ask every configured tower and peer what they hold for this seed, open it,
 * and return the candidates newest-first. Nothing is applied here: choosing and
 * installing a candidate stays with the wallet, which owns the live Runtime.
 */
export async function discoverRuntimeRecoveryCandidates(
  seed: string,
  options: RuntimeRecoveryDiscoveryOptions,
): Promise<RuntimeRecoveryDiscoveryResult> {
  options.signal?.throwIfAborted();
  const runtimeId = requireRuntimeIdForSeed(seed);
  const deriveLookupKey = options.crypto?.deriveRuntimeRecoveryLookupKey ?? deriveRuntimeRecoveryLookupKey;
  const lookupKey = deriveLookupKey(runtimeId, seed);
  const errors: string[] = [];
  const failures: RuntimeRecoveryDiscoveryFailure[] = [];
  const recordFailure: FailureRecorder = (source, sourceLabel, message) => {
    const failure = classifyRuntimeRecoveryDiscoveryFailure({ source, sourceLabel, message });
    failures.push(failure);
    if (failure.category !== 'ExpectedEmpty') errors.push(recoveryFailureErrorText(failure));
  };

  const peers = options.peers || [];
  const request = { seed, runtimeId, lookupKey, options };
  const candidates = [
    ...(await collectTowerCandidates(options.towers, request, recordFailure)),
    ...(await collectPeerCandidates(peers, request, recordFailure)),
  ];

  // Discovery is read-only. Cancellation must never look like missing or invalid
  // evidence, nor allow a late result to start wallet recovery after Cancel.
  options.signal?.throwIfAborted();
  candidates.sort(sortRecoveryCandidatesByTip);
  return {
    runtimeId,
    lookupKey,
    candidates,
    errors,
    failures,
    checkedTowers: options.towers.length,
    checkedPeers: peers.length,
  };
}
