import { fetchHubs, type HubApiRow } from '../api';
import type { CliSession } from '../session';
import { submitAndWait } from '../session';
import { findAccount } from '../accounts';
import { paint } from '../presentation/theme';
import { shortId } from '../presentation/format';
import { buildOpenHubAccountInput, resolveCliHubPartyRoles } from '../account-role-evidence';
import { ensureCliProfiles } from '../profile-barrier';

export const listDiscoverableHubs = async (session: CliSession): Promise<HubApiRow[]> => {
  const remote = await fetchHubs(session.settings).catch(() => [] as HubApiRow[]);
  const local: HubApiRow[] = [];
  for (const profile of session.env.gossip?.getHubs?.() || []) {
    local.push({
      entityId: String(profile.entityId),
      runtimeId: profile.runtimeId || null,
      name: profile.name,
      metadata: profile.metadata,
      lastUpdated: profile.lastUpdated,
      online: true,
    });
  }
  const byId = new Map<string, HubApiRow>();
  for (const hub of [...local, ...remote]) {
    const id = String(hub.entityId || '').toLowerCase();
    if (!id) continue;
    if (!byId.has(id)) byId.set(id, hub);
  }
  return [...byId.values()].sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
};

export const formatHubList = (hubs: HubApiRow[], session: CliSession): string => {
  if (hubs.length === 0) return paint('muted', 'No hubs discovered. Check XLN_API_BASE / network.');
  return hubs
    .map((hub, i) => {
      const id = String(hub.entityId).toLowerCase();
      const connected = Boolean(findAccount(session.env, session.entityId, id));
      const flag = connected ? paint('ok', 'connected') : paint('muted', 'available');
      const online = hub.online ? paint('ok', 'online') : paint('muted', 'offline');
      return `${String(i + 1).padStart(2)}  ${String(hub.name || 'hub').padEnd(20)} ${shortId(id, 10, 6)}  ${flag}  ${online}`;
    })
    .join('\n');
};

export const openHubAccount = async (
  session: CliSession,
  hubEntityId: string,
  creditAmount: bigint,
  tokenId = 1,
): Promise<number> => {
  const publicHubs = await fetchHubs(session.settings);
  const publicHub = publicHubs.find(hub => String(hub.entityId).toLowerCase() === hubEntityId.toLowerCase());
  const partyRoles = resolveCliHubPartyRoles(session, hubEntityId, publicHub);
  await ensureCliProfiles(session, [hubEntityId], 'CLI_OPEN_ACCOUNT');
  const input = buildOpenHubAccountInput({
    sourceEntityId: session.entityId,
    signerId: session.signerId,
    hubEntityId,
    creditAmount,
    tokenId,
    sourceRoleEvidence: partyRoles.entityRoleEvidence,
    hubRoleEvidence: partyRoles.hubRoleEvidence,
    committedRoles: partyRoles.committedRoles,
  });
  return submitAndWait(
    session.env,
    input,
    () => Boolean(findAccount(session.env, session.entityId, hubEntityId)),
    `openAccount(${hubEntityId.slice(0, 12)})`,
    60_000,
  );
};
