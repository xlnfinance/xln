import { strict as assert } from 'node:assert';
import { deserializeTaggedJson } from '../../../../../core/protocol/serialization';
import type { readHostedJourneyView } from '../../../../../core/api/server/hosted-wallet/journey/view';
import { api, isEndpoint, type Wallet, type openReact } from '../../../metamask-browser';
import type { startJourneyStand } from '../../stand';

export type Stand = Pick<
  Awaited<ReturnType<typeof startJourneyStand>>,
  | 'directory' | 'origin' | 'rpc' | 'wallet' | 'runId' | 'entityId' | 'evidence'
  | 'chainId' | 'targetChainId' | 'provider' | 'targetProvider' | 'upstream' | 'targetUpstream'
  | 'targetHub' | 'targetTokenAddress' | 'depositoryAddress' | 'targetDepositoryAddress'
  | 'commitHeights' | 'sepoliaLimits' | 'restart'
>;
export type ReactAudit = Awaited<ReturnType<typeof openReact>>['audit'];
export type Status = Awaited<ReturnType<typeof readHostedJourneyView>>;

export const expectedJourneyProbeFailure = (url: string, status: number) => status === 409 &&
  ['e2r/transaction', 'r2c/transaction', 'journey/terms', 'journey/authorize'].some(endpoint => isEndpoint(url, endpoint));

export async function readHost<T>(wallet: Wallet, stand: Pick<Stand, 'origin'>, route: string, data: object): Promise<T> {
  const response = await wallet.context.request.post(stand.origin + api + route, {
    headers: { origin: stand.origin },
    data,
  });
  const body = await response.text();
  assert.equal(response.status(), 200, body);
  return deserializeTaggedJson(body) as T;
}

export const readStatus = (wallet: Wallet, stand: Stand) => readHost<Status>(wallet, stand, 'journey/status', {});

export const heights = (status: Status) =>
  status.prefixes.map(view => ({
    chainId: view.chainId,
    scanned: view.scannedThroughHeight,
    certified: view.certifiedThroughHeight,
  }));

export function assertPausedDeposit(status: Status, stand: Stand, hash: string) {
  assert.equal(status.runId, stand.runId);
  assert.equal(status.runtimeId, stand.evidence.runtimeId);
  assert.equal(status.savedStep, 'deposit');
  assert(status.r2c.depositCertified);
  assert.equal(status.r2c.deposit?.hash, hash);
  assert.equal(status.r2c.reserve, 1_000_000n);
  assert.equal(status.r2c.status, 'awaitingR2C');
  assert.equal(status.r2c.receipt, null);
  assert.equal(status.r2c.wireHash, undefined);
  assert.equal(status.authorization.status, 'authorized');
}
