import { verifyMessage } from 'ethers';
import { requireBoundaryRecord } from '../../protocol/boundary-validation';
import { safeStringify } from '../../protocol/serialization';
import { createStructuredLogger } from '../../support/logger';
import { buildWatchtowerReceiptMessage } from '../storage/recovery/bundle/crypto';
import type { TowerAppointmentV1, TowerReceiptV1 } from '../storage/recovery/bundle/types';
import { buildTowerRequestUrl, withTowerDeadline } from '../storage/recovery/discovery/tower-http';
import { revealPortDeadline, revealPortOrderKey, type RevealPortOrder } from '../../extensions/cross-j/reveal-port';

/** Verify an exact backup or last-resort receipt against the tower signer supplied by the caller. */
export function verifyTowerReceipt(
  value: unknown,
  appointment: Pick<TowerAppointmentV1, 'lookupKey' | 'slot' | 'bundle' | 'lastResortPayload'>,
  expectedTowerSignerAddress: string | undefined,
): TowerReceiptV1 {
  if (!value || typeof value !== 'object') throw new Error('TOWER_RECEIPT_MISSING');
  const receipt = value as TowerReceiptV1;
  if (
    receipt.type !== 'tower_receipt' ||
    receipt.version !== 1 ||
    receipt.towerMode !== (appointment.lastResortPayload ? 'delayed_last_resort' : 'blind_backup') ||
    (receipt.slot ?? 0) !== (appointment.slot ?? 0) ||
    !Number.isSafeInteger(receipt.slot ?? 0) ||
    (receipt.slot ?? 0) < 0 ||
    !Number.isSafeInteger(receipt.sequence) ||
    receipt.sequence < 0 ||
    receipt.lookupKey !== appointment.lookupKey ||
    receipt.runtimeId !== appointment.bundle.runtimeId ||
    receipt.bundleHash !== appointment.bundle.bundleHash ||
    receipt.height !== appointment.bundle.height ||
    (receipt.appointmentSequence ?? null) !== (appointment.lastResortPayload?.appointmentSequence ?? null) ||
    receipt.quotaOk !== true ||
    !Number.isSafeInteger(receipt.expiresAt) ||
    Number(receipt.expiresAt) <= Date.now()
  ) {
    throw new Error('TOWER_PROTECTION_RECEIPT_MISMATCH_OR_EXPIRED');
  }
  if (!expectedTowerSignerAddress) throw new Error('TOWER_PROTECTION_RECEIPT_SIGNATURE_INVALID');
  let recovered = '';
  try {
    recovered = typeof receipt.towerSignature === 'string'
      ? verifyMessage(buildWatchtowerReceiptMessage(receipt), receipt.towerSignature).toLowerCase()
      : '';
  } catch {
    recovered = '';
  }
  if (!recovered || recovered !== expectedTowerSignerAddress.toLowerCase()) {
    throw new Error('TOWER_PROTECTION_RECEIPT_SIGNATURE_INVALID');
  }
  return receipt;
}

/** How long a tower's yes stands. A tower that lost its store or stopped sweeping loses its word within this time. */
const PORT_HELD_MS = 10 * 60_000;
const PORT_RETRY_MS = 60_000;
/** A tower takes a fixed number of writes a minute from one address, and backups need most of them. */
const PORTS_PER_ROUND = 4;

type RevealPortOffer = Readonly<{ swapId: string; key: string; order: RevealPortOrder }>;

const portLog = createStructuredLogger('watchtower.client');
/** By tower and order. Memory only: a restarted wallet asks its towers again. */
const portAnswers = new Map<string, Readonly<{ held: boolean; askAgainAt: number }>>();
const portAnswer = (towerUrl: string, key: string) =>
  portAnswers.get(`${towerUrl}|${key}`) ?? { held: false, askAgainAt: 0 };

const putRevealPort = async ({ key, order }: RevealPortOffer, towerUrl: string, pageUrl?: string): Promise<void> =>
  withTowerDeadline(undefined, async signal => {
    const response = await fetch(buildTowerRequestUrl(towerUrl, '/api/tower/reveal-port', pageUrl), {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: safeStringify(order),
      signal,
    });
    const answer = requireBoundaryRecord(await response.json(), 'TOWER_REVEAL_PORT_ANSWER_INVALID');
    if (answer['ok'] !== true || answer['orderKey'] !== key) {
      throw new Error(String(answer['error'] || `TOWER_REVEAL_PORT_ANSWER_HTTP_${response.status}`));
    }
  });

const offerToTower = async (offers: readonly RevealPortOffer[], towerUrl: string, pageUrl?: string): Promise<void> => {
  const askAgainAt = ({ key }: RevealPortOffer): number => portAnswer(towerUrl, key).askAgainAt;
  const record = ({ key }: RevealPortOffer, held: boolean, wait: number): void => {
    portAnswers.set(`${towerUrl}|${key}`, { held, askAgainAt: Date.now() + wait });
  };
  const due = offers
    .filter(offer => askAgainAt(offer) <= Date.now())
    .sort((left, right) => askAgainAt(left) - askAgainAt(right))
    .slice(0, PORTS_PER_ROUND);
  // Claimed before the first wait, so a round that overlaps this one does not send the same order.
  for (const offer of due) record(offer, portAnswer(towerUrl, offer.key).held, PORT_RETRY_MS);
  for (const offer of due) {
    try {
      await putRevealPort(offer, towerUrl, pageUrl);
      record(offer, true, PORT_HELD_MS);
    } catch (error) {
      record(offer, false, PORT_RETRY_MS);
      portLog.info('port.refused', {
        towerUrl, swapId: offer.swapId, error: error instanceof Error ? error.message : String(error),
      });
    }
  }
};

/**
 * Hand this wallet's live swaps to its towers. Returns the ids of the swaps that at least one tower now covers.
 *
 * An order gives a tower no right, so nobody is asked. A refusal is an answer and not a failure: that swap is not
 * covered, and the wallet goes on telling its user to stay online.
 */
export const offerRevealPorts = async (
  orders: ReadonlyMap<string, RevealPortOrder>, towerUrls: readonly string[], pageUrl?: string,
): Promise<ReadonlySet<string>> => {
  const offers = [...orders]
    .filter(([, order]) => revealPortDeadline(order) * 1_000 >= Date.now())
    .map(([swapId, order]) => ({ swapId, key: revealPortOrderKey(order), order }));
  for (const [id, { askAgainAt }] of portAnswers) {
    if (askAgainAt + PORT_HELD_MS < Date.now()) portAnswers.delete(id);
  }
  await Promise.all(towerUrls.map(towerUrl => offerToTower(offers, towerUrl, pageUrl)));
  return new Set(offers
    .filter(({ key }) => towerUrls.some(towerUrl => portAnswer(towerUrl, key).held))
    .map(({ swapId }) => swapId));
};
