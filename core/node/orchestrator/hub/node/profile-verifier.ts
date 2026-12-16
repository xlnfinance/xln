import { deriveSignerAddressSync } from '../../../../account/crypto';
import { deriveRuntimeAdapterCapabilityToken } from '../../../api/runtime-adapter/security/auth';
import type { Profile } from '../../../../entity/profile';
import type { ProfileVerifyResult } from '../../../../entity/profile/profile-signing';
import { DaemonControlClient } from '../../daemon-control';
import { ProfileAuthorityUnavailableError } from '../../../network/relay/profile-authority-error';
import type { HubChild } from '../../orchestrator-types';

type AuthorityCandidate = Pick<HubChild, 'engine' | 'lastHealth'> & {
  proc: Pick<NonNullable<HubChild['proc']>, 'exitCode' | 'signalCode'> | null;
};

/** Only managed TS hubs expose the authenticated committed-registry verifier.
 * Mesh readiness itself depends on discovering verified profiles, so a live
 * verifier must be eligible during bootstrap, before mesh health turns green.
 */
export const selectManagedProfileAuthority = <T extends AuthorityCandidate>(hubs: readonly T[]): T => {
  const eligible = hubs.filter(hub => hub.engine === 'typescript' && hub.proc !== null &&
    hub.proc.exitCode === null && hub.proc.signalCode === null && hub.lastHealth?.runtime?.halted !== true);
  const authority = eligible.find(hub => hub.lastHealth?.ok === true) ?? eligible[0];
  if (!authority) {
    throw new ProfileAuthorityUnavailableError('managed-hubs', 'ECONNREFUSED', new Error('NO_LIVE_TYPESCRIPT_HUB'));
  }
  return authority;
};

export const verifyManagedHubProfile = (
  hub: HubChild,
  host: string,
  profile: Profile,
): Promise<ProfileVerifyResult> => {
  // The orchestrator owns this process, endpoint and credential. The announced
  // profile cannot choose its authority server. The managed hub's committed
  // registry rejects unknown stacks and stale boards.
  const runtimeId = deriveSignerAddressSync(hub.seed, '1').toLowerCase();
  const authKey = deriveRuntimeAdapterCapabilityToken(hub.authSeed, 'full', Date.now() + 60_000, {
    audience: runtimeId,
    keyId: hub.name.toLowerCase(),
  });
  return new DaemonControlClient({
    baseUrl: `http://${host}:${hub.apiPort}`,
    authKey,
    timeoutMs: 10_000,
  }).verifyProfile(profile);
};
