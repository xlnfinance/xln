import type { AccountTx } from '../../../types/account';
import type { AccountEnvelopeUpdate } from '../../../account/envelope/entity-update';
import { decodeAccountInput } from '../../../account/validation/input-validation';
import { decodeWorkerCreditorPolicySnapshot } from '../../../account/credit-policy';
import { validateJReplicas } from '../../decode/j-schema';
import { normalizeTsWorkerAccountId } from './sharding';
import {
  requireWorkerAccount,
  requireWorkerOwnedAccountId,
  type TsAccountWorkerState,
} from './worker-state';
import {
  requireArray,
  requireBoolean,
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireString,
} from '../../../protocol/boundary-validation';
import type {
  TsAccountWorkerInboundPayload,
  TsAccountWorkerCertifiedBoard,
  TsAccountWorkerInitPayload,
  TsAccountWorkerOutboundPayload,
  TsAccountWorkerPhasePayload,
} from './protocol';

const requireRecord = requireBoundaryRecord;
const requireInteger = requireBoundaryInteger;

const requireBytes32 = (value: unknown, code: string): string => {
  const normalized = requireString(value, code).toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(normalized)) throw new Error(code);
  return normalized;
};

const requireCertifiedBoard = (
  value: unknown,
  code: string,
): TsAccountWorkerCertifiedBoard => {
  const row = requireRecord(value, code);
  return {
    entityId: normalizeTsWorkerAccountId(requireString(row['entityId'], `${code}_ENTITY`)),
    boardHash: requireBytes32(row['boardHash'], `${code}_BOARD_HASH`),
    previousBoardHash: requireBytes32(row['previousBoardHash'], `${code}_PREVIOUS_BOARD_HASH`),
    previousBoardValidUntil: requireInteger(row['previousBoardValidUntil'], `${code}_PREVIOUS_VALID_UNTIL`),
    previousBoardHash2: requireBytes32(row['previousBoardHash2'], `${code}_PREVIOUS_BOARD_HASH_2`),
    previousBoardValidUntil2: requireInteger(row['previousBoardValidUntil2'], `${code}_PREVIOUS_VALID_UNTIL_2`),
    boardEpoch: requireInteger(row['boardEpoch'], `${code}_BOARD_EPOCH`),
  };
};

const decodeCertifiedBoard = (
  value: unknown,
  code: string,
): TsAccountWorkerCertifiedBoard | undefined =>
  value === undefined ? undefined : requireCertifiedBoard(value, code);

const decodeCertifiedBoardList = (
  value: unknown,
  code: string,
): readonly TsAccountWorkerCertifiedBoard[] => {
  if (value === undefined) return [];
  return requireArray(value, code).map((entry, index) => requireCertifiedBoard(entry, `${code}_${index}`));
};

const pairs = (input: Record<string, unknown>, field: string): Array<readonly [unknown, unknown]> =>
  requireArray(input[field], `TS_ACCOUNT_WORKER_INIT_${field.toUpperCase()}`).map((entry, index) => {
    const pair = requireArray(entry, `TS_ACCOUNT_WORKER_INIT_${field.toUpperCase()}_${index}`);
    if (pair.length !== 2) throw new Error(`TS_ACCOUNT_WORKER_INIT_${field.toUpperCase()}_${index}_PAIR`);
    return [pair[0], pair[1]] as const;
  });

export const decodeWorkerInitPayload = (value: unknown): TsAccountWorkerInitPayload => {
  const input = requireRecord(value, 'TS_ACCOUNT_WORKER_INIT_INVALID');
  const workerIndex = requireInteger(input['workerIndex'], 'TS_ACCOUNT_WORKER_INIT_INDEX');
  const workerCount = requireInteger(input['workerCount'], 'TS_ACCOUNT_WORKER_INIT_COUNT');
  if (workerCount === 0 || workerIndex >= workerCount) throw new Error('TS_ACCOUNT_WORKER_INIT_SLOT');
  return {
    workerIndex,
    workerCount,
    ownedShardIds: requireArray(
      input['ownedShardIds'],
      'TS_ACCOUNT_WORKER_INIT_OWNED_SHARDS',
    ).map((shardId, index) => requireInteger(
      shardId,
      `TS_ACCOUNT_WORKER_INIT_OWNED_SHARD_${index}`,
    )),
    ownerEntityId: normalizeTsWorkerAccountId(requireString(
      input['ownerEntityId'],
      'TS_ACCOUNT_WORKER_INIT_OWNER',
    )),
    accounts: pairs(input, 'accounts').map(([accountId, account]) => [
      normalizeTsWorkerAccountId(requireString(accountId, 'TS_ACCOUNT_WORKER_INIT_ACCOUNT_ID')),
      requireRecord(account, 'TS_ACCOUNT_WORKER_INIT_ACCOUNT'),
    ]),
    jReplicas: pairs(input, 'jReplicas').map(([key, replica], index) => {
      const decoded = validateJReplicas(
        [[requireString(key, 'TS_ACCOUNT_WORKER_INIT_J_KEY'), replica]],
        `TS_ACCOUNT_WORKER_INIT_J_REPLICA_${index}`,
      )[0];
      if (decoded === undefined) throw new Error(`TS_ACCOUNT_WORKER_INIT_J_REPLICA_${index}`);
      return decoded;
    }),
    settlementBoardAuthorities: pairs(input, 'settlementBoardAuthorities').map(([entityId, boardHash]) => [
      normalizeTsWorkerAccountId(requireString(entityId, 'TS_ACCOUNT_WORKER_INIT_BOARD_ENTITY')),
      requireString(boardHash, 'TS_ACCOUNT_WORKER_INIT_BOARD_HASH').toLowerCase(),
    ]),
  };
};

const decodeInboundPayload = (
  worker: TsAccountWorkerState,
  input: Record<string, unknown>,
): TsAccountWorkerInboundPayload => {
  const frameId = requireString(input['frameId'], 'TS_ACCOUNT_WORKER_INBOUND_FRAME');
  const restorePrevious = requireBoolean(
    input['restorePrevious'],
    'TS_ACCOUNT_WORKER_INBOUND_RESTORE_PREVIOUS',
  );
  const entityTimestamp = requireInteger(input['entityTimestamp'], 'TS_ACCOUNT_WORKER_INBOUND_TIMESTAMP');
  const finalizedJHeight = requireInteger(input['finalizedJHeight'], 'TS_ACCOUNT_WORKER_INBOUND_JHEIGHT');
  const batchCreatedAccounts = new Set<string>();
  const inputs = requireArray(input['inputs'], 'TS_ACCOUNT_WORKER_INBOUND_INPUTS').map((entry, index) => {
    const row = requireRecord(entry, `TS_ACCOUNT_WORKER_INBOUND_${index}`);
    const rawInitialAccount = row['initialAccount'];
    const existingAccounts = restorePrevious && worker.candidateBaseAccounts !== null
      ? worker.candidateBaseAccounts
      : worker.accounts;
    const normalizedAccountId = normalizeTsWorkerAccountId(
      requireString(row['accountId'], `TS_ACCOUNT_WORKER_INBOUND_${index}_ACCOUNT`),
    );
    const accountId = rawInitialAccount !== undefined || batchCreatedAccounts.has(normalizedAccountId)
      ? requireWorkerOwnedAccountId(worker, normalizedAccountId)
      : requireWorkerAccount(worker, normalizedAccountId, existingAccounts);
    if (rawInitialAccount !== undefined) {
      if (existingAccounts.has(accountId) || batchCreatedAccounts.has(accountId)) {
        throw new Error(`TS_ACCOUNT_WORKER_INBOUND_GENESIS_EXISTS:${accountId}`);
      }
      batchCreatedAccounts.add(accountId);
    }
    const accountInput = decodeAccountInput(row['input'], `TS_ACCOUNT_WORKER_INBOUND_${index}_INPUT`);
    if (
      accountInput.fromEntityId.toLowerCase() !== accountId
      || accountInput.toEntityId.toLowerCase() !== worker.ownerEntityId
    ) throw new Error(`TS_ACCOUNT_WORKER_INBOUND_PARTICIPANTS:${accountId}`);
    const counterpartyBoardAuthority = decodeCertifiedBoard(
      row['counterpartyBoardAuthority'],
      `TS_ACCOUNT_WORKER_INBOUND_${index}_COUNTERPARTY_BOARD`,
    );
    if (counterpartyBoardAuthority && counterpartyBoardAuthority.entityId !== accountId) {
      throw new Error(`TS_ACCOUNT_WORKER_INBOUND_${index}_COUNTERPARTY_BOARD_ENTITY`);
    }
    return {
      order: requireInteger(row['order'], `TS_ACCOUNT_WORKER_INBOUND_${index}_ORDER`),
      accountId,
      input: accountInput,
      ...(counterpartyBoardAuthority ? { counterpartyBoardAuthority } : {}),
      ...(row['refusalReason'] === undefined
        ? {}
        : { refusalReason: requireString(row['refusalReason'], `TS_ACCOUNT_WORKER_INBOUND_${index}_REFUSAL`) }),
      ...(rawInitialAccount === undefined
        ? {}
        : { initialAccount: requireRecord(rawInitialAccount, `TS_ACCOUNT_WORKER_INBOUND_${index}_GENESIS`) }),
    } as TsAccountWorkerInboundPayload['inputs'][number];
  });
  const localBoardAuthority = decodeCertifiedBoard(
    input['localBoardAuthority'],
    'TS_ACCOUNT_WORKER_INBOUND_LOCAL_BOARD',
  );
  const extraCertifiedBoards = decodeCertifiedBoardList(
    input['extraCertifiedBoards'],
    'TS_ACCOUNT_WORKER_INBOUND_EXTRA_BOARDS',
  );
  const creditorPolicySnapshot = decodeWorkerCreditorPolicySnapshot(
    input['creditorPolicySnapshot'],
    'TS_ACCOUNT_WORKER_INBOUND_CREDITOR_POLICY',
  );
  if (localBoardAuthority && localBoardAuthority.entityId !== worker.ownerEntityId) {
    throw new Error('TS_ACCOUNT_WORKER_INBOUND_LOCAL_BOARD_ENTITY');
  }
  const chainId = input['chainId'] === undefined
    ? undefined
    : requireInteger(input['chainId'], 'TS_ACCOUNT_WORKER_INBOUND_CHAIN_ID', 0);
  return {
    phase: 'inbound',
    needShardRoot: requireBoolean(
      input['needShardRoot'],
      'TS_ACCOUNT_WORKER_INBOUND_NEED_SHARD_ROOT',
    ),
    owningEntityIsHub: requireBoolean(
      input['owningEntityIsHub'],
      'TS_ACCOUNT_WORKER_INBOUND_OWNING_ENTITY_IS_HUB',
    ),
    frameId, restorePrevious, entityTimestamp, finalizedJHeight, inputs,
    ...(chainId !== undefined ? { chainId } : {}),
    ...(localBoardAuthority ? { localBoardAuthority } : {}),
    ...(extraCertifiedBoards.length > 0 ? { extraCertifiedBoards } : {}),
    ...(creditorPolicySnapshot ? { creditorPolicySnapshot } : {}),
  };
};

const collectOutboundGenesisAccountIds = (
  worker: TsAccountWorkerState,
  input: Record<string, unknown>,
): Set<string> => {
  const createdAccountIds = new Set<string>();
  const recordGenesis = (rawRows: unknown, prefix: string): void => {
    requireArray(rawRows, prefix).forEach((entry, index) => {
      const row = requireRecord(entry, `${prefix}_${index}`);
      if (row['initialAccount'] === undefined) return;
      const normalized = normalizeTsWorkerAccountId(
        requireString(row['accountId'], `${prefix}_${index}_ACCOUNT`),
      );
      const accountId = requireWorkerOwnedAccountId(worker, normalized);
      if (createdAccountIds.has(accountId)) {
        throw new Error(`TS_ACCOUNT_WORKER_OUTBOUND_GENESIS_DUPLICATE:${accountId}`);
      }
      createdAccountIds.add(accountId);
    });
  };
  recordGenesis(input['txs'], 'TS_ACCOUNT_WORKER_OUTBOUND_TXS');
  recordGenesis(input['envelopeUpdates'], 'TS_ACCOUNT_WORKER_OUTBOUND_ENVELOPE_UPDATES');
  return createdAccountIds;
};

const decodeOutboundEnvelopeUpdates = (
  worker: TsAccountWorkerState,
  input: Record<string, unknown>,
  createdAccountIds: ReadonlySet<string>,
): TsAccountWorkerOutboundPayload['envelopeUpdates'] => {
  const envelopeUpdates = requireArray(
    input['envelopeUpdates'],
    'TS_ACCOUNT_WORKER_OUTBOUND_ENVELOPE_UPDATES',
  ).map((entry, index) => {
    const row = requireRecord(entry, `TS_ACCOUNT_WORKER_OUTBOUND_ENVELOPE_${index}`);
    const rawInitialAccount = row['initialAccount'];
    const normalizedAccountId = normalizeTsWorkerAccountId(
      requireString(row['accountId'], `TS_ACCOUNT_WORKER_OUTBOUND_ENVELOPE_${index}_ACCOUNT`),
    );
    const accountId = createdAccountIds.has(normalizedAccountId)
      ? requireWorkerOwnedAccountId(worker, normalizedAccountId)
      : requireWorkerAccount(worker, normalizedAccountId);
    const update = requireRecord(
      row['update'],
      `TS_ACCOUNT_WORKER_OUTBOUND_ENVELOPE_${index}_UPDATE`,
    );
    const type = requireString(
      update['type'],
      `TS_ACCOUNT_WORKER_OUTBOUND_ENVELOPE_${index}_TYPE`,
    );
    if (![
      'pinPublicAccount',
      'clearRebalanceActiveQuote',
      'setRebalancePolicy',
      'setRebalanceSubmittedAt',
      'replaceBoardHankoRefreshMigration',
      'adoptPostSettlementProof',
      'dropStaleSettlementHankos',
      'recordObservedSettledNonce',
      'replaceDisputeLifecycle',
      'applyDisputeStarted',
      'applyDisputeFinality',
      'confirmDisputeBookRemoval',
    ].includes(type)) {
      throw new Error(`TS_ACCOUNT_WORKER_OUTBOUND_ENVELOPE_${index}_TYPE_UNKNOWN:${type}`);
    }
    if (type === 'recordObservedSettledNonce') {
      requireInteger(update['nonce'], `TS_ACCOUNT_WORKER_OUTBOUND_ENVELOPE_${index}_NONCE`);
    }
    const causalOrder = row['causalOrder'] === undefined
      ? undefined
      : requireInteger(row['causalOrder'], `TS_ACCOUNT_WORKER_OUTBOUND_ENVELOPE_${index}_CAUSAL_ORDER`);
    return {
      accountId,
      update: update as AccountEnvelopeUpdate,
      ...(causalOrder === undefined ? {} : { causalOrder }),
      ...(rawInitialAccount === undefined
        ? {}
        : { initialAccount: requireRecord(rawInitialAccount, `TS_ACCOUNT_WORKER_OUTBOUND_ENVELOPE_${index}_GENESIS`) }),
    };
  });
  return envelopeUpdates;
};

const decodeOutboundTransactions = (
  worker: TsAccountWorkerState,
  input: Record<string, unknown>,
  createdAccountIds: ReadonlySet<string>,
): TsAccountWorkerOutboundPayload['txs'] => {
  const txs = requireArray(input['txs'], 'TS_ACCOUNT_WORKER_OUTBOUND_TXS').map((entry, index) => {
    const row = requireRecord(entry, `TS_ACCOUNT_WORKER_OUTBOUND_TXS_${index}`);
    const rawInitialAccount = row['initialAccount'];
    const accountIdInput = requireString(
      row['accountId'],
      `TS_ACCOUNT_WORKER_OUTBOUND_TXS_${index}_ACCOUNT`,
    );
    const normalizedAccountId = normalizeTsWorkerAccountId(accountIdInput);
    const accountId = createdAccountIds.has(normalizedAccountId)
      ? requireWorkerOwnedAccountId(worker, normalizedAccountId)
      : requireWorkerAccount(worker, normalizedAccountId);
    const counterpartyBoardAuthority = decodeCertifiedBoard(
      row['counterpartyBoardAuthority'],
      `TS_ACCOUNT_WORKER_OUTBOUND_TXS_${index}_COUNTERPARTY_BOARD`,
    );
    if (counterpartyBoardAuthority && counterpartyBoardAuthority.entityId !== accountId) {
      throw new Error(`TS_ACCOUNT_WORKER_OUTBOUND_TXS_${index}_COUNTERPARTY_BOARD_ENTITY`);
    }
    const causalOrder = row['causalOrder'] === undefined
      ? undefined
      : requireInteger(row['causalOrder'], `TS_ACCOUNT_WORKER_OUTBOUND_TXS_${index}_CAUSAL_ORDER`);
    return {
      order: requireInteger(row['order'], `TS_ACCOUNT_WORKER_OUTBOUND_TXS_${index}_ORDER`),
      accountId,
      // These are already-typed Entity-owned Account transactions crossing an
      // internal isolate boundary, not a new protocol admission boundary.
      // Preserve the sequential path exactly: enqueue first, then let the one
      // canonical Account transition accept or reject the candidate frame.
      txs: requireArray(
        row['txs'],
        `TS_ACCOUNT_WORKER_OUTBOUND_TXS_${index}_VALUE`,
      ) as AccountTx[],
      ...(causalOrder === undefined ? {} : { causalOrder }),
      ...(rawInitialAccount === undefined
        ? {}
        : { initialAccount: requireRecord(rawInitialAccount, `TS_ACCOUNT_WORKER_OUTBOUND_TXS_${index}_GENESIS`) }),
      ...(counterpartyBoardAuthority ? { counterpartyBoardAuthority } : {}),
    };
  });
  return txs;
};

const decodeOutboundPayload = (
  worker: TsAccountWorkerState,
  input: Record<string, unknown>,
): TsAccountWorkerOutboundPayload => {
  const captureOutboundBase = input['captureOutboundBase'] === true;
  const restoreOutboundBase = input['restoreOutboundBase'] === true;
  const createdAccountIds = collectOutboundGenesisAccountIds(worker, input);
  const txs = decodeOutboundTransactions(worker, input, createdAccountIds);
  const envelopeUpdates = decodeOutboundEnvelopeUpdates(worker, input, createdAccountIds);
  const proposals = requireArray(input['proposals'], 'TS_ACCOUNT_WORKER_OUTBOUND_PROPOSALS')
    .map((entry, index) => {
      const row = requireRecord(entry, `TS_ACCOUNT_WORKER_OUTBOUND_PROPOSAL_${index}`);
      const accountIdInput = requireString(
        row['accountId'],
        `TS_ACCOUNT_WORKER_OUTBOUND_PROPOSAL_${index}_ACCOUNT`,
      );
      const normalizedAccountId = normalizeTsWorkerAccountId(accountIdInput);
      const accountId = createdAccountIds.has(normalizedAccountId)
        ? requireWorkerOwnedAccountId(worker, normalizedAccountId)
        : requireWorkerAccount(worker, normalizedAccountId);
      const counterpartyBoardAuthority = decodeCertifiedBoard(
        row['counterpartyBoardAuthority'],
        `TS_ACCOUNT_WORKER_OUTBOUND_PROPOSAL_${index}_COUNTERPARTY_BOARD`,
      );
      if (counterpartyBoardAuthority && counterpartyBoardAuthority.entityId !== accountId) {
        throw new Error(`TS_ACCOUNT_WORKER_OUTBOUND_PROPOSAL_${index}_COUNTERPARTY_BOARD_ENTITY`);
      }
      const selection = row['selectedMempoolPositions'];
      const selectedMempoolPositions = selection === undefined ? undefined : requireArray(
        selection, `TS_ACCOUNT_WORKER_OUTBOUND_PROPOSAL_${index}_SELECTION`,
      ).map(position => requireInteger(position, `TS_ACCOUNT_WORKER_OUTBOUND_PROPOSAL_${index}_POSITION`));
      if (selectedMempoolPositions !== undefined && (selectedMempoolPositions.length === 0
        || selectedMempoolPositions.some((position, index) => index > 0
          && position <= (selectedMempoolPositions[index - 1] ?? -1)))) {
        throw new Error(`TS_ACCOUNT_WORKER_OUTBOUND_PROPOSAL_${index}_SELECTION_ORDER`);
      }
      return {
        order: requireInteger(row['order'], `TS_ACCOUNT_WORKER_OUTBOUND_PROPOSAL_${index}_ORDER`),
        accountId,
        ...(selectedMempoolPositions === undefined ? {} : { selectedMempoolPositions }),
        ...(counterpartyBoardAuthority ? { counterpartyBoardAuthority } : {}),
      };
    });
  if (new Set(proposals.map(proposal => proposal.accountId)).size !== proposals.length) {
    throw new Error('TS_ACCOUNT_WORKER_OUTBOUND_PROPOSAL_DUPLICATE');
  }
  const localBoardAuthority = decodeCertifiedBoard(
    input['localBoardAuthority'],
    'TS_ACCOUNT_WORKER_OUTBOUND_LOCAL_BOARD',
  );
  const extraCertifiedBoards = decodeCertifiedBoardList(
    input['extraCertifiedBoards'],
    'TS_ACCOUNT_WORKER_OUTBOUND_EXTRA_BOARDS',
  );
  const creditorPolicySnapshot = decodeWorkerCreditorPolicySnapshot(
    input['creditorPolicySnapshot'],
    'TS_ACCOUNT_WORKER_OUTBOUND_CREDITOR_POLICY',
  );
  if (localBoardAuthority && localBoardAuthority.entityId !== worker.ownerEntityId) {
    throw new Error('TS_ACCOUNT_WORKER_OUTBOUND_LOCAL_BOARD_ENTITY');
  }
  return {
    phase: 'outbound',
    needShardRoot: requireBoolean(
      input['needShardRoot'],
      'TS_ACCOUNT_WORKER_OUTBOUND_NEED_SHARD_ROOT',
    ),
    prepareAttempt: requireBoolean(
      input['prepareAttempt'],
      'TS_ACCOUNT_WORKER_OUTBOUND_PREPARE_ATTEMPT',
    ),
    ...(captureOutboundBase ? { captureOutboundBase: true } : {}),
    ...(restoreOutboundBase ? { restoreOutboundBase: true } : {}),
    frameId: requireString(input['frameId'], 'TS_ACCOUNT_WORKER_OUTBOUND_FRAME'),
    timestamp: requireInteger(input['timestamp'], 'TS_ACCOUNT_WORKER_OUTBOUND_TIMESTAMP'),
    jHeight: requireInteger(input['jHeight'], 'TS_ACCOUNT_WORKER_OUTBOUND_JHEIGHT'),
    ...(localBoardAuthority ? { localBoardAuthority } : {}),
    ...(extraCertifiedBoards.length > 0 ? { extraCertifiedBoards } : {}),
    ...(creditorPolicySnapshot ? { creditorPolicySnapshot } : {}),
    envelopeUpdates,
    txs,
    proposals,
  };
};

export const decodeWorkerPhasePayload = (
  worker: TsAccountWorkerState,
  value: unknown,
): TsAccountWorkerPhasePayload => {
  const input = requireRecord(value, 'TS_ACCOUNT_WORKER_PHASE_INVALID');
  const phase = requireString(input['phase'], 'TS_ACCOUNT_WORKER_PHASE_KIND');
  if (phase === 'inbound') return decodeInboundPayload(worker, input);
  if (phase === 'outbound') return decodeOutboundPayload(worker, input);
  throw new Error(`TS_ACCOUNT_WORKER_PHASE_UNKNOWN:${phase}`);
};
