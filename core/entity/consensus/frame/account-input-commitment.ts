/** Compact Entity-layer commitment to one exact AccountInput. */

import { encodeCanonicalConsensusBytes } from '../../../protocol/serialization/binary-codec';
import { isValidEntityId } from '../../../protocol/identity';
import { computeIntegrityDigest } from '../../../support/bytes/integrity-checksum';
import type { EntityTx } from '../../../types/entity-tx';

const DOMAIN = 'xln:account-input-commitment:v1';
const DOMAIN_BYTES = new TextEncoder().encode(DOMAIN);

export const canonicalAccountInputCommitment = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('ACCOUNT_INPUT_COMMITMENT_OBJECT_REQUIRED');
  }
  const inputBytes = encodeCanonicalConsensusBytes(value);
  const preimage = new Uint8Array(DOMAIN_BYTES.byteLength + inputBytes.byteLength);
  preimage.set(DOMAIN_BYTES, 0);
  preimage.set(inputBytes, DOMAIN_BYTES.byteLength);
  return { domain: DOMAIN, inputDigest: computeIntegrityDigest(preimage) };
};

export const findInvalidInboundAccountParticipantTxs = (
  ownerEntityId: string,
  entityTxs: readonly EntityTx[],
): Array<Readonly<{ tx: Extract<EntityTx, { type: 'accountInput' }>; reason: string }>> => {
  const expectedOwner = ownerEntityId.trim().toLowerCase();
  const ownerIsCanonical = isValidEntityId(expectedOwner);
  const invalid: Array<Readonly<{ tx: Extract<EntityTx, { type: 'accountInput' }>; reason: string }>> = [];
  for (const tx of entityTxs) {
    if (tx.type !== 'accountInput') continue;
    const rawTo = typeof tx.data.toEntityId === 'string' ? tx.data.toEntityId.trim().toLowerCase() : '';
    const rawFrom = typeof tx.data.fromEntityId === 'string' ? tx.data.fromEntityId.trim().toLowerCase() : '';
    if (rawTo !== expectedOwner) {
      invalid.push({ tx, reason: 'ACCOUNT_INPUT_RECIPIENT_MISMATCH' });
    } else if (rawFrom.length === 0 || (ownerIsCanonical && !isValidEntityId(rawFrom))) {
      invalid.push({ tx, reason: 'ACCOUNT_INPUT_PARTY_INVALID' });
    } else if (rawFrom === expectedOwner) {
      invalid.push({ tx, reason: 'ACCOUNT_INPUT_SELF_SENDER' });
    }
  }
  return invalid;
};

export const getInboundAccountParticipantError = (
  ownerEntityId: string,
  entityTxs: readonly EntityTx[],
): string | null => findInvalidInboundAccountParticipantTxs(ownerEntityId, entityTxs)[0]?.reason ?? null;
