import {
  FinancialDataCorruptionError,
  validateMapInstance,
} from '../../protocol/boundary/validation-primitives';
import { UINT256_MAX } from '../../protocol/boundary/integer-ranges';
import { isTokenId } from '../../protocol/units';
import { isExternalRecipient } from '../../jurisdiction/machine/batch';
import { PersistentEntityAccountMap } from '../state/persistent-account-map';
import { PersistentEntityCollectionMap } from '../state/persistent-collection-map';

const ENTITY_ID_PATTERN = /^0x[0-9a-f]{64}$/;
const ZERO_ENTITY_ID = `0x${'00'.repeat(32)}`;
const MAX_CONTINUATION_ACTIONS = 1;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** Who receives each action; only an R2C may also name the funded side. */
const ACTION_RECIPIENTS: Readonly<Record<string, readonly [recipient: string, optional?: string]>> = {
  r2r: ['toEntityId'],
  r2e: ['receivingEntity'],
  r2c: ['counterpartyId', 'receivingEntityId'],
};

const continuationActionIssue = (value: unknown, executor?: string): string | null => {
  const action = asRecord(value);
  const type = action?.['type'];
  const recipients = typeof type === 'string' && Object.hasOwn(ACTION_RECIPIENTS, type) ? ACTION_RECIPIENTS[type] : null;
  if (!action || !recipients) return 'ACTION_INVALID';
  const allowed = ['type', 'tokenId', 'amount', ...recipients];
  if (Object.keys(action).some(key => !allowed.includes(key))) return 'ACTION_INVALID';
  if (action['tokenId'] === 0 || !isTokenId(action['tokenId'])) return 'TOKEN_INVALID';
  const amount = action['amount'];
  if (typeof amount !== 'bigint' || amount <= 0n || amount > UINT256_MAX) return 'AMOUNT_INVALID';
  const isEntityId = (id: unknown): boolean => typeof id === 'string' && ENTITY_ID_PATTERN.test(id);
  const [recipient, optional] = recipients;
  const recipientId = action[recipient];
  if (typeof recipientId !== 'string' || !ENTITY_ID_PATTERN.test(recipientId)) return 'ENTITY_INVALID';
  // The Depository refuses an R2R to Entity 0 and an R2E past an address, so a signed continuation must not hold them.
  if (type === 'r2r' && recipientId === ZERO_ENTITY_ID) return 'ENTITY_INVALID';
  if (type === 'r2e' && !isExternalRecipient(recipientId)) return 'ENTITY_INVALID';
  if (optional && action[optional] !== undefined && !isEntityId(action[optional])) return 'ENTITY_INVALID';
  if (optional && (action[optional] ?? executor) === action[recipient]) return 'ENTITY_INVALID';
  return null;
};

/** Why a continuation cannot run later. Rust `validate_continuation` names the same reasons in the same order. */
export const settlementContinuationIssue = (value: unknown, executor?: string): string | null => {
  const continuation = asRecord(value);
  if (!continuation) return 'SETTLEMENT_CONTINUATION_FIELDS_INVALID';
  const actions = continuation['actions'];
  if (!Array.isArray(actions)) return 'SETTLEMENT_CONTINUATION_ACTIONS_INVALID';
  if (actions.length > MAX_CONTINUATION_ACTIONS) return `SETTLEMENT_CONTINUATION_ACTION_LIMIT_EXCEEDED:${actions.length}`;
  if (typeof continuation['broadcast'] !== 'boolean') return 'SETTLEMENT_CONTINUATION_BROADCAST_INVALID';
  if (Object.keys(continuation).length !== 2) return 'SETTLEMENT_CONTINUATION_FIELDS_INVALID';
  for (const [index, action] of actions.entries()) {
    const issue = continuationActionIssue(action, executor);
    if (issue) return `SETTLEMENT_CONTINUATION_${issue}:${index}`;
  }
  return null;
};

/** The stored continuation is the proposed one next to the hash of its workspace. */
export const validateSettlementContinuationValue = (value: unknown, context: string, executor?: string): void => {
  const { workspaceHash, ...proposed } = asRecord(value) ?? {};
  if (typeof workspaceHash !== 'string' || !ENTITY_ID_PATTERN.test(workspaceHash)) {
    throw new FinancialDataCorruptionError(`${context} workspace hash invalid`);
  }
  const issue = settlementContinuationIssue(proposed, executor);
  if (issue) throw new FinancialDataCorruptionError(`${context} ${issue}`);
};

export const validateEntityAccountMetadata = (
  entity: Record<string, unknown>,
  context: string,
): void => {
  // Hydrated live state uses the canonical persistent Patricia view. Keep the
  // boundary strict: only that class or an actual decoded Map is accepted.
  const rawAccounts = entity['accounts'];
  const accounts: ReadonlyMap<unknown, unknown> = rawAccounts instanceof PersistentEntityAccountMap
    ? rawAccounts
    : validateMapInstance(rawAccounts, `${context}.accounts`);
  const validateCollectionMap = (
    value: unknown,
    field: string,
  ): ReadonlyMap<unknown, unknown> => value instanceof PersistentEntityCollectionMap
    ? value
    : validateMapInstance(value, `${context}.${field}`);
  const validateAccountKey = (rawAccountId: unknown, field: string): string => {
    const accountId = String(rawAccountId ?? '');
    if (!/^0x[0-9a-f]{64}$/.test(accountId) || accountId !== rawAccountId) {
      throw new FinancialDataCorruptionError(
        `${context}.${field} account invalid`,
      );
    }
    if (!accounts.has(accountId)) {
      throw new FinancialDataCorruptionError(
        `${context}.${field} account missing`,
      );
    }
    return accountId;
  };

  if (entity['deferredAccountProposals'] !== undefined) {
    const deferred = validateCollectionMap(
      entity['deferredAccountProposals'],
      'deferredAccountProposals',
    );
    for (const [rawAccountId, rawWorkspaceHash] of deferred) {
      validateAccountKey(rawAccountId, 'deferredAccountProposals');
      const workspaceHash = String(rawWorkspaceHash ?? '');
      if (
        !/^0x[0-9a-f]{64}$/.test(workspaceHash) ||
        workspaceHash !== rawWorkspaceHash
      ) {
        throw new FinancialDataCorruptionError(
          `${context}.deferredAccountProposals workspace hash invalid`,
        );
      }
    }
  }

  if (entity['settlementContinuations'] === undefined) return;
  const continuations = validateCollectionMap(
    entity['settlementContinuations'],
    'settlementContinuations',
  );
  for (const [rawAccountId, rawContinuation] of continuations) {
    validateAccountKey(rawAccountId, 'settlementContinuations');
    validateSettlementContinuationValue(
      rawContinuation,
      `${context}.settlementContinuations`,
      typeof entity['entityId'] === 'string' ? entity['entityId'] : undefined,
    );
  }
};
