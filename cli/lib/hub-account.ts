import type { RuntimeInput } from './runtime-types';
import { defaultAccountDisputeConfig } from '../../core/account/config/dispute-config';
import type { HubApiRow } from './api';
import type { CliSession } from './session';

const normalizedId = (value: unknown): string => String(value || '').trim().toLowerCase();

/** The committed profile decides if this Runtime has it, otherwise a verified gossip profile or the site's own directory. */
export const requireCliHub = (session: CliSession, hubEntityId: string, publicHub?: HubApiRow): void => {
  const hubId = normalizedId(hubEntityId);
  const committed = [...session.env.state.eReplicas.values()].find(replica => normalizedId(replica.state.entityId) === hubId);
  const isHub = committed
    ? committed.state.profile.isHub
    : session.env.gossip.getProfiles().some(profile => normalizedId(profile.entityId) === hubId && profile.metadata?.isHub === true)
      || (normalizedId(publicHub?.entityId) === hubId && publicHub?.metadata?.isHub === true
        && (publicHub.roleSource === 'verified-gossip-profile' || publicHub.roleSource === 'operator-config'));
  if (!isHub) throw new Error(`CLI_ACCOUNT_PARTY_ROLE_UNAVAILABLE:${normalizedId(session.entityId)}:${hubId}`);
};

export const buildOpenHubAccountInput = (input: {
  sourceEntityId: string;
  signerId: string;
  hubEntityId: string;
  creditAmount?: bigint;
  tokenId?: number;
}): RuntimeInput => {
  const sourceEntityId = input.sourceEntityId.toLowerCase();
  const hubEntityId = input.hubEntityId.toLowerCase();
  const signerId = input.signerId.trim();
  const tokenId = input.tokenId ?? 1;
  if (!Number.isSafeInteger(tokenId) || tokenId <= 0) throw new Error('Invalid account token ID');
  if (!sourceEntityId || !hubEntityId || !signerId) throw new Error('openAccount requires entity/signer/hub');
  if (sourceEntityId === hubEntityId) throw new Error('Cannot open account with self');
  if (input.creditAmount !== undefined && input.creditAmount <= 0n) throw new Error('creditAmount must be positive');
  return {
    runtimeTxs: [],
    entityInputs: [
      {
        entityId: sourceEntityId,
        signerId,
        entityTxs: [
          {
            type: 'openAccount',
            data: {
              targetEntityId: hubEntityId,
              disputeConfig: defaultAccountDisputeConfig(),
              ...(input.creditAmount !== undefined ? { creditAmount: input.creditAmount } : {}),
              tokenId,
            },
          },
        ],
      },
    ],
  };
};
