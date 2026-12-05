import { verifyAccountSignature } from '../../../account/crypto';
import { hashEntityCommand, normalizeSignedEntityCommand } from '../../../entity/command/command-codec';
import { compareStableText } from '../../../protocol/serialization';
import { encodeCanonicalConsensusBytes } from '../../../protocol/serialization/binary-codec';
import type { SignedEntityCommandV1 } from '../../../types/entity-tx';

type MailboxSignerEnv = Parameters<typeof verifyAccountSignature>[0];

const MAX_MAILBOX_COMMAND_BYTES = 64 * 1024;
const MAX_MAILBOX_COMMANDS_PER_AUTHOR = 16;
const MAX_MAILBOX_COMMANDS_PER_ENTITY = 256;
const DEFAULT_MAILBOX_TTL_MS = 7 * 24 * 60 * 60 * 1000;

type EntityCommandMailboxEntry = Readonly<{
  command: SignedEntityCommandV1;
  commandHash: string;
  receivedAt: number;
  expiresAt: number;
  bytes: number;
}>;

export type EntityCommandMailbox = {
  byEntity: Map<string, Map<string, Map<string, EntityCommandMailboxEntry>>>;
};

type PutMailboxCommandResult =
  | Readonly<{ ok: true; status: 'stored' | 'duplicate'; commandHash: string }>
  | Readonly<{ ok: false; code: string; reason: string }>;

export const createEntityCommandMailbox = (): EntityCommandMailbox => ({
  byEntity: new Map(),
});

const totalEntityEntries = (
  byAuthor: ReadonlyMap<string, ReadonlyMap<string, EntityCommandMailboxEntry>>,
): number => {
  let count = 0;
  for (const entries of byAuthor.values()) count += entries.size;
  return count;
};

const pruneExpiredEntries = (
  mailbox: EntityCommandMailbox,
  entityId: string,
  nowMs: number,
  expectedBoard?: Readonly<{ boardHash: string; boardEpoch: number }>,
): Map<string, Map<string, EntityCommandMailboxEntry>> | undefined => {
  const byAuthor = mailbox.byEntity.get(entityId);
  if (!byAuthor) return undefined;
  for (const [authorId, byNonce] of byAuthor) {
    for (const [nonceKey, entry] of byNonce) {
      const expired = entry.expiresAt <= nowMs;
      const staleBoard = expectedBoard
        ? entry.command.boardHash !== expectedBoard.boardHash ||
          entry.command.boardEpoch !== expectedBoard.boardEpoch
        : false;
      if (expired || staleBoard) byNonce.delete(nonceKey);
    }
    if (byNonce.size === 0) byAuthor.delete(authorId);
  }
  if (byAuthor.size === 0) {
    mailbox.byEntity.delete(entityId);
    return undefined;
  }
  return byAuthor;
};

/** Verify signature/shape before storing; exact retries are idempotent and same-slot rewrites reject loudly. */
export const putSignedEntityCommand = (
  mailbox: EntityCommandMailbox,
  rawCommand: unknown,
  nowMs: number,
  options: Readonly<{ env?: MailboxSignerEnv; ttlMs?: number }> = {},
): PutMailboxCommandResult => {
  let command: SignedEntityCommandV1;
  let bytes: number;
  try {
    command = normalizeSignedEntityCommand(rawCommand);
    bytes = encodeCanonicalConsensusBytes(command).byteLength;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, code: 'MAILBOX_COMMAND_INVALID', reason: message };
  }
  if (bytes > MAX_MAILBOX_COMMAND_BYTES) {
    return {
      ok: false,
      code: 'MAILBOX_COMMAND_TOO_LARGE',
      reason: `${bytes}>${MAX_MAILBOX_COMMAND_BYTES}`,
    };
  }
  const commandHash = hashEntityCommand(command);
  if (!verifyAccountSignature(options.env ?? {}, command.authorSigner, commandHash, command.signature)) {
    return {
      ok: false,
      code: 'MAILBOX_COMMAND_SIGNATURE_INVALID',
      reason: `${command.authorSignerId}:${command.authorSigner}`,
    };
  }
  pruneExpiredEntries(mailbox, command.entityId, nowMs);
  const byAuthor = mailbox.byEntity.get(command.entityId) ?? new Map();
  const byNonce = byAuthor.get(command.authorSignerId) ?? new Map();
  const nonceKey = command.nonce.toString();
  const existing = byNonce.get(nonceKey);
  if (existing) {
    if (existing.commandHash === commandHash) {
      return { ok: true, status: 'duplicate', commandHash };
    }
    return {
      ok: false,
      code: 'MAILBOX_COMMAND_EQUIVOCATION',
      reason: `${command.authorSignerId}:${nonceKey}`,
    };
  }
  if (byNonce.size >= MAX_MAILBOX_COMMANDS_PER_AUTHOR) {
    return {
      ok: false,
      code: 'MAILBOX_AUTHOR_QUOTA_EXCEEDED',
      reason: `${byNonce.size}>=${MAX_MAILBOX_COMMANDS_PER_AUTHOR}`,
    };
  }
  if (totalEntityEntries(byAuthor) >= MAX_MAILBOX_COMMANDS_PER_ENTITY) {
    return {
      ok: false,
      code: 'MAILBOX_ENTITY_QUOTA_EXCEEDED',
      reason: `${MAX_MAILBOX_COMMANDS_PER_ENTITY}`,
    };
  }
  const ttlMs = options.ttlMs ?? DEFAULT_MAILBOX_TTL_MS;
  byNonce.set(nonceKey, {
    command,
    commandHash,
    receivedAt: nowMs,
    expiresAt: nowMs + Math.max(1, ttlMs),
    bytes,
  });
  byAuthor.set(command.authorSignerId, byNonce);
  mailbox.byEntity.set(command.entityId, byAuthor);
  return { ok: true, status: 'stored', commandHash };
};

const isProposeCommand = (command: SignedEntityCommandV1): boolean =>
  command.txs.some(tx => tx.type === 'propose');

/** Drain valid pending commands for the active board, ordering proposals before dependent votes. */
export const drainEntityCommandsForBoard = (
  mailbox: EntityCommandMailbox,
  rawEntityId: string,
  rawBoardHash: string,
  boardEpoch: number,
  nowMs: number,
): SignedEntityCommandV1[] => {
  const entityId = rawEntityId.trim().toLowerCase();
  const boardHash = rawBoardHash.trim().toLowerCase();
  const byAuthor = pruneExpiredEntries(mailbox, entityId, nowMs, { boardHash, boardEpoch });
  if (!byAuthor) return [];
  const entries: EntityCommandMailboxEntry[] = [];
  for (const byNonce of byAuthor.values()) {
    for (const entry of byNonce.values()) entries.push(entry);
  }
  entries.sort((left, right) => {
    const leftPropose = isProposeCommand(left.command) ? 0 : 1;
    const rightPropose = isProposeCommand(right.command) ? 0 : 1;
    if (leftPropose !== rightPropose) return leftPropose - rightPropose;
    if (left.command.authorSignerId === right.command.authorSignerId) {
      if (left.command.nonce < right.command.nonce) return -1;
      if (left.command.nonce > right.command.nonce) return 1;
      return 0;
    }
    if (left.receivedAt !== right.receivedAt) return left.receivedAt - right.receivedAt;
    return compareStableText(left.command.authorSignerId, right.command.authorSignerId);
  });
  return entries.map(entry => entry.command);
};

/** Remove all mailbox commands whose nonce has been committed by the Entity state transition. */
export const ackCommittedEntityCommands = (
  mailbox: EntityCommandMailbox,
  rawEntityId: string,
  committedNoncesByAuthor: ReadonlyMap<string, bigint>,
): number => {
  const entityId = rawEntityId.trim().toLowerCase();
  const byAuthor = mailbox.byEntity.get(entityId);
  if (!byAuthor) return 0;
  let removed = 0;
  for (const [rawAuthorId, committedNonce] of committedNoncesByAuthor) {
    const authorId = rawAuthorId.trim().toLowerCase();
    const byNonce = byAuthor.get(authorId);
    if (!byNonce) continue;
    for (const [nonceKey, entry] of byNonce) {
      if (entry.command.nonce <= committedNonce) {
        byNonce.delete(nonceKey);
        removed += 1;
      }
    }
    if (byNonce.size === 0) byAuthor.delete(authorId);
  }
  if (byAuthor.size === 0) mailbox.byEntity.delete(entityId);
  return removed;
};
