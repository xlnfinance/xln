import type { RuntimeAdapter, RuntimeAdapterEntitySummary } from '../../../../core/node/api/runtime-adapter/types';
import type { RuntimeAdapterViewFrame } from '../../../../core/node/api/runtime-adapter/read/view-frame';
import type { RuntimeInput } from '../../../../core/runtime/types';
import { deriveDelta } from '../../../../core/account/utils';
import type { DerivedDelta } from '../../../../core/types/account';
import { sameJurisdictionIdentity } from '../../../../core/jurisdiction/machine/jurisdiction-runtime';
import { buildOpenHubAccountInput } from '../../../../cli/lib/account-role-evidence';

export const HUB_USAGE = [
  'xlnfinance hub plan                          Show this checklist offline.',
  'xlnfinance hub [--derive-cli]                 Start a local node, optionally create its owner.',
  'xlnfinance hub status [entityId]              Inspect the running node without starting it.',
  'xlnfinance hub connect <entityId> <hubId> <tokenId>   Open and pin a public routing account without extending credit.',
  'xlnfinance hub register <entityId> "<name>"   Publish the hub role with the default fee policy.',
  'xlnfinance hub publish <entityId> <hubId>     Pin an existing signed account in your public routing profile.',
  'Add --dev for an isolated simulation. Use the same mode and port for every command.',
  'Before registering, deposit a reserve and open an account with a hub in the same token.',
  'Use xlnfinance open (xlnfinance dev for simulation) to manage funds locally.',
  'Keep the node online. Stopping the daemon interrupts routing and payment receipt.',
].join('\n');

export function parseHubCommand(args: string[]) {
  const dev = args.includes('--dev');
  const derive = args.includes('--derive-cli');
  const [action = 'start', id, arg, token, ...rest] = args.filter(arg => arg !== '--dev' && arg !== '--derive-cli');
  const entityId = id?.toLowerCase();
  if (rest.length || (derive && action !== 'start') || (id !== undefined && !/^0x[0-9a-f]{64}$/.test(entityId ?? ''))) {
    throw new Error(HUB_USAGE);
  }
  if (action === 'connect' && entityId && arg && /^0x[0-9a-f]{64}$/i.test(arg) &&
      token && /^[1-9]\d*$/.test(token) && Number.isSafeInteger(Number(token))) {
    return { action, dev, derive, entityId, peerId: arg.toLowerCase(), tokenId: Number(token) } as const;
  }
  if (token !== undefined) throw new Error(HUB_USAGE);
  if (action === 'publish' && entityId && arg && /^0x[0-9a-f]{64}$/i.test(arg) && arg.toLowerCase() !== entityId) {
    return { action, dev, derive, entityId, peerId: arg.toLowerCase() } as const;
  }
  const hubName = arg?.trim();
  if (action === 'register' && entityId && hubName && !hubName.startsWith('-') &&
      !/[\x00-\x1f\x7f]/.test(hubName) && Buffer.byteLength(hubName) <= 128) {
    return { action, dev, derive, entityId, hubName } as const;
  }
  if ((action === 'status' && arg === undefined) || ((action === 'start' || action === 'plan') && id === undefined)) {
    return { action, dev, derive, entityId } as const;
  }
  throw new Error(HUB_USAGE);
}

/** Only the local Entity's committed role and reserves count. Peer roles are discovery evidence. */
function inspectHub(frame: RuntimeAdapterViewFrame, entityId: string, runtimeId: string) {
  const owner = frame.activeEntity;
  if (!owner || frame.activeEntityId !== entityId || owner.core.entityId !== entityId ||
      owner.summary.runtimeId !== runtimeId || !owner.core.signerId || !owner.core.isProposer) {
    throw new Error('HUB_LOCAL_PROPOSER_REQUIRED');
  }
  const { core, accounts } = owner;
  const reserves = new Map<number, bigint>();
  for (const [token, balance] of core.reserves) {
    if (!Number.isSafeInteger(token) || token <= 0 || typeof balance !== 'bigint' || balance < 0n) {
      throw new Error('HUB_RESERVE_INVALID');
    }
    if (balance > 0n) reserves.set(token, balance);
  }
  const hubs = new Map(frame.entities.filter(peer => peer.isHub === true && peer.entityId !== entityId &&
    sameJurisdictionIdentity(core.config.jurisdiction, peer.jurisdiction)).map(peer => [peer.entityId, peer]));
  const peers = new Map<string, { pinned: boolean; tokens: Map<number, DerivedDelta> }>();
  let hasReservePair = false;
  for (const account of accounts.items) {
    if (account.status !== 'active' || account.activeDispute || account.disputePrepare ||
        !account.currentFrameHanko || !account.counterpartyFrameHanko ||
        !Number.isSafeInteger(account.currentHeight) || account.currentHeight < 1) continue;
    const { leftEntity, rightEntity, deltas } = account.state;
    const peer = leftEntity === entityId ? rightEntity : rightEntity === entityId ? leftEntity : null;
    if (!peer || !hubs.has(peer) || !sameJurisdictionIdentity(core.config.jurisdiction, account.state.domain)) continue;
    const tokens = new Map<number, DerivedDelta>();
    for (const [token, delta] of deltas) {
      tokens.set(token, deriveDelta(delta, leftEntity === entityId));
      if (reserves.has(token)) hasReservePair = true;
    }
    peers.set(peer, { pinned: account.publicPinned === true, tokens });
  }
  return {
    entityId, signerId: owner.core.signerId, height: frame.height, reserves, peers, hubs, hasReservePair,
    role: core.profile.isHub, name: core.hubRebalanceConfig?.hubName,
    partial: Boolean(accounts.nextCursor), hasAccount: accounts.items.length > 0,
  };
}

type HubState = ReturnType<typeof inspectHub>;

function hubConnectionInput(state: HubState, peerId: string, tokenId: number): RuntimeInput {
  const peer = state.hubs.get(peerId);
  if (!peer) throw new Error('HUB_PEER_REQUIRED: choose a verified hub on the same contract stack');
  if (!state.reserves.has(tokenId)) throw new Error(`HUB_RESERVE_REQUIRED: deposit token #${tokenId} first`);
  if (state.hasAccount) throw new Error('HUB_ACCOUNT_EXISTS: check the account in your wallet');
  const committed = new Map([[state.entityId, state.role]]);
  if (peer.signerId) committed.set(peerId, true);
  return buildOpenHubAccountInput({
    sourceEntityId: state.entityId, signerId: state.signerId, hubEntityId: peerId, tokenId,
    sourceRoleEvidence: { entityId: state.entityId, isHub: state.role, source: 'committed-profile' },
    hubRoleEvidence: { entityId: peerId, isHub: true, source: peer.signerId ? 'committed-profile' : 'verified-gossip-profile' },
    committedRoles: committed,
  });
}

function hubRegistrationInput(state: HubState, hubName: string): RuntimeInput {
  if (state.role !== false) throw new Error('HUB_ROLE_ALREADY_ACTIVE_OR_UNKNOWN');
  if (!state.reserves.size) throw new Error('HUB_RESERVE_REQUIRED: deposit a reserve first');
  if (!state.hasReservePair) throw new Error(state.partial ? 'HUB_ACCOUNT_PAGE_INCOMPLETE' :
    'HUB_PEER_REQUIRED: open a funded-token account with another hub first');
  return {
    runtimeTxs: [],
    entityInputs: [{
      entityId: state.entityId, signerId: state.signerId,
      entityTxs: [{ type: 'setHubConfig', data: { hubName } }],
    }],
  };
}

function hubPublicationInput(state: HubState, peerId: string): RuntimeInput {
  if (state.role !== true) throw new Error('HUB_ROLE_REQUIRED');
  const peer = state.peers.get(peerId);
  if (!peer) throw new Error('HUB_PEER_REQUIRED: select a signed active account with a hub on this contract stack');
  if (peer.pinned) throw new Error('HUB_ACCOUNT_ALREADY_PINNED');
  return {
    runtimeTxs: [],
    entityInputs: [{
      entityId: state.entityId, signerId: state.signerId,
      entityTxs: [{ type: 'profile-update', data: { profile: { entityId: state.entityId }, pinPublicAccount: peerId } }],
    }],
  };
}

export async function runHubCommand(adapter: RuntimeAdapter, command: ReturnType<typeof parseHubCommand>) {
  const entities = await adapter.read<RuntimeAdapterEntitySummary[]>('entities');
  const local = entities.filter(entity => entity.signerId && entity.runtimeId === adapter.runtimeId);
  const modeFlag = command.dev ? ' --dev' : '';
  if (!command.entityId && !local.length) return `No local owner. Create one with xlnfinance hub --derive-cli${modeFlag}.`;
  if (!command.entityId && local.length > 1) return 'Choose a local entity with hub status <entityId>:\n' +
    local.map(owner => owner.entityId).join('\n');
  const entityId = command.entityId ?? local[0]?.entityId;
  if (!entityId || !local.some(entity => entity.entityId === entityId)) throw new Error('HUB_ENTITY_NOT_LOCAL');
  const read = async () => inspectHub(await adapter.read<RuntimeAdapterViewFrame>(
    'view-frame', { entityId, accountsLimit: 100, booksLimit: 1,
      ...('peerId' in command ? { accountId: command.peerId } : {}) },
  ), entityId, adapter.runtimeId);
  let state = await read();
  if (command.action === 'register' || command.action === 'connect' || command.action === 'publish') {
    const input = command.action === 'connect' ? hubConnectionInput(state, command.peerId, command.tokenId)
      : command.action === 'publish' ? hubPublicationInput(state, command.peerId)
      : hubRegistrationInput(state, command.hubName);
    const commandSequence = adapter.nextCommandSequence;
    if (!commandSequence) throw new Error('HUB_COMMAND_SEQUENCE_REQUIRED');
    const commandId = `hub-${command.action}:${crypto.randomUUID()}`;
    await adapter.send(input, { commandSequence, commandId });
    const until = Date.now() + 5_000;
    do {
      state = await read();
      if (command.action === 'connect') {
        if (state.peers.get(command.peerId)?.tokens.has(command.tokenId)) {
          return `Bilateral hub account confirmed · ${command.peerId} · token #${command.tokenId} · no credit granted.`;
        }
      } else if (command.action === 'publish') {
        if (state.peers.get(command.peerId)?.pinned) {
          return `Public pin committed locally · ${command.peerId}. Verify the signed profile on a separate relay.`;
        }
      } else if (state.role === true && state.name === command.hubName) break;
      if (Date.now() >= until) throw new Error(`HUB_COMMAND_UNCONFIRMED:${commandId} Check hub status before retrying.`);
      await Bun.sleep(100);
    } while (true);
  }
  const reserveText = Array.from(state.reserves, ([token, balance]) => `token #${token} = ${balance}`).join(', ');
  return [
    `Entity ${entityId} · frame ${state.height}`,
    `Reserve (atomic units) · ${reserveText || 'none'}`,
    `Signed hub accounts · ${state.peers.size}${state.partial ? ' (first page only)' : ''}`,
    ...Array.from(state.hubs.keys(), peerId => {
      const peer = state.peers.get(peerId);
      if (!peer) return `discovered · ${peerId}`;
      const limits = Array.from(peer.tokens, ([token, cap]) => `token #${token} out=${cap.outCapacity} in=${cap.inCapacity}`);
      return `connected · ${peerId} · local pin ${peer.pinned ? 'on' : 'off'} · local capacity incl. credit (atomic units) · ${limits.join(', ')}`;
    }),
    state.role ? `Hub role committed locally · ${JSON.stringify(state.name)}. Check visibility on a separate relay.`
      : !state.reserves.size ? 'Deposit funds into the reserve in your wallet.'
      : !state.hubs.size ? 'Waiting for a hub profile on this contract stack.'
      : !state.hasReservePair ? `Next: xlnfinance hub connect ${entityId} <hubId> <tokenId>${modeFlag}`
      : `Ready for explicit registration: xlnfinance hub register ${entityId} "<name>"${modeFlag}`,
  ].join('\n');
}
