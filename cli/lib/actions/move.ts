import type { RuntimeInput } from '../runtime-types';
import type { EntityTx } from '../../../core/types/entity-tx';
import type { CliSession } from '../session';
import { submitAndWait } from '../session';

export type MoveKind = 'r2c' | 'r2r' | 'r2e';

export const buildMoveInput = (input: {
  entityId: string;
  signerId: string;
  kind: MoveKind;
  tokenId: number;
  amount: bigint;
  counterpartyId?: string;
  toEntityId?: string;
  receivingEntity?: string;
}): RuntimeInput => {
  if (input.amount <= 0n) throw new Error('Move amount must be positive');
  let entityTx: EntityTx;
  if (input.kind === 'r2c') {
    if (!input.counterpartyId) throw new Error('r2c requires --counterparty');
    entityTx = {
      type: 'r2c',
      data: {
        counterpartyId: input.counterpartyId.toLowerCase(),
        tokenId: input.tokenId,
        amount: input.amount,
      },
    };
  } else if (input.kind === 'r2r') {
    if (!input.toEntityId) throw new Error('r2r requires --to');
    entityTx = {
      type: 'r2r',
      data: {
        toEntityId: input.toEntityId.toLowerCase(),
        tokenId: input.tokenId,
        amount: input.amount,
      },
    };
  } else {
    if (!input.receivingEntity) throw new Error('r2e requires --to');
    entityTx = {
      type: 'r2e',
      data: {
        receivingEntity: input.receivingEntity.toLowerCase(),
        tokenId: input.tokenId,
        amount: input.amount,
      },
    };
  }
  return {
    runtimeTxs: [],
    entityInputs: [
      {
        entityId: input.entityId.toLowerCase(),
        signerId: input.signerId,
        entityTxs: [entityTx],
      },
    ],
  };
};

export const executeMove = async (
  session: CliSession,
  args: {
    kind: MoveKind;
    tokenId: number;
    amount: bigint;
    counterpartyId?: string;
    to?: string;
  },
): Promise<number> => {
  const input = buildMoveInput({
    entityId: session.entityId,
    signerId: session.signerId,
    kind: args.kind,
    tokenId: args.tokenId,
    amount: args.amount,
    ...(args.counterpartyId ? { counterpartyId: args.counterpartyId } : {}),
    ...(args.kind === 'r2r' && args.to ? { toEntityId: args.to } : {}),
    ...(args.kind === 'r2e' && args.to ? { receivingEntity: args.to } : {}),
  });
  return submitAndWait(session.env, input, () => true, `move:${args.kind}`, 45_000);
};
