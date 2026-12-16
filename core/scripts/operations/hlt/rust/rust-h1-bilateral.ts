/** Post-drain evidence from the real TS user Runtimes and the fsynced native H1. */
import { createHash } from 'node:crypto';
import {
  requireArray, requireBoundaryInteger, requireBoundaryRecord, requireExactBoundaryKeys,
} from '../../../../protocol/boundary-validation';
import { isValidEntityId, isValidRuntimeId } from '../../../../protocol/identity';
import { isLeftEntity } from '../../../../protocol/identity/entity-id';
import { safeStringify, serializeTaggedJson } from '../../../../protocol/serialization';
import { forEachLimited } from '../../../../support/collections/for-each-limited';
import type { LaneRuntime, LaneRuntimeHostIngress } from '../lanes/lane-runtimes';
import { fetchHostControl } from '../lanes/host-batch';
import { sameBilateralAccountHead } from '../settlement-reader';
import { fetchNativeJson, type RustH1Handle } from './rust-h1';

const PAGE_SIZE = 256;
type LaneId = Readonly<{ runtimeId: string; entityId: string }>;
type UserPage = Readonly<{ entries: readonly LaneId[]; response: unknown }>;
type RuntimeHead = Readonly<{ runtimeHeight: number; runtimeFrameHash: string; accountsRoot: string }>;
export type BilateralHeads = RuntimeHead & Readonly<{
  accounts: number;
  pages: number;
  firstRuntimeHeight: number;
  headsHash: string;
}>;

const digest = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{64}$/.test(value) || /^0x0{64}$/.test(value)) {
    throw new Error(`HLT_BILATERAL_HASH:${field}`);
  }
  return value;
};

const readHead = (raw: unknown, hub: string, user: string, runtimeId?: string) => {
  const side = runtimeId === undefined ? 'hub' : 'user';
  const code = `HLT_BILATERAL_HEAD:${side}:${user}`;
  const row = requireBoundaryRecord(raw, code);
  requireExactBoundaryKeys(row, [
    'counterpartyEntityId', 'accountKey', 'currentHeight', 'currentStateHash', 'pendingFrame',
    'pendingProposal', 'mempool', ...(side === 'user' ? ['runtimeId', 'entityId'] : []),
  ], [], code);
  const accountKey = isLeftEntity(hub, user) ? `${hub}:${user}` : `${user}:${hub}`;
  if (row['accountKey'] !== accountKey || row['counterpartyEntityId'] !== (side === 'hub' ? user : hub) ||
      (side === 'user' && (row['runtimeId'] !== runtimeId || row['entityId'] !== user))) {
    throw new Error(`${code}:IDENTITY`);
  }
  if (row['pendingFrame'] !== false || row['pendingProposal'] !== false || row['mempool'] !== 0) {
    throw new Error(`${code}:PENDING`);
  }
  return {
    accountKey,
    currentHeight: requireBoundaryInteger(row['currentHeight'], `${code}:HEIGHT`, 1),
    currentStateHash: digest(row['currentStateHash'], code),
  };
};

const userHeads = (hub: string, pages: readonly UserPage[]) => {
  const entities = new Set<string>(), runtimes = new Set<string>();
  return pages.flatMap(({ entries, response }) => {
    const page = requireBoundaryRecord(response, 'HLT_BILATERAL_USER_PAGE');
    requireExactBoundaryKeys(page, ['ok', 'accounts'], [], 'HLT_BILATERAL_USER_FIELDS');
    const rows = requireArray(page['accounts'], 'HLT_BILATERAL_USER_ACCOUNTS');
    if (page['ok'] !== true || !entries.length || entries.length !== rows.length) {
      throw new Error('HLT_BILATERAL_USER_COVERAGE');
    }
    return entries.map((lane, i) => {
      const { entityId, runtimeId } = lane;
      if (!isValidEntityId(entityId) || entityId === hub || !isValidRuntimeId(runtimeId) ||
          entities.has(entityId) || runtimes.has(runtimeId)) throw new Error(`HLT_BILATERAL_LANE:${entityId}`);
      entities.add(entityId);
      runtimes.add(runtimeId);
      return { lane, head: readHead(rows[i], hub, entityId, runtimeId) };
    });
  });
};

/** Every page must cover its exact requested prefix. A cron wake may advance
 * Runtime height while the committed Account forest stays unchanged. */
export const verifyRustBilateralHeads = (
  hub: string,
  minimumHeight: number,
  expectedAccounts: number,
  users: readonly UserPage[],
  native: readonly unknown[],
): BilateralHeads => {
  requireBoundaryInteger(minimumHeight, 'HLT_BILATERAL_MINIMUM_HEIGHT', 1);
  const heads = userHeads(hub, users);
  if (!isValidEntityId(hub) || !heads.length || heads.length !== expectedAccounts) {
    throw new Error('HLT_BILATERAL_COVERAGE');
  }
  return verifyNativePages(hub, heads.map(({ lane }) => lane.entityId), native, { kind: 'live', minimumHeight, heads });
};

type RestartHead = Readonly<{ height: number; runtimeFrameHash: string; accountsRoot: string }>;
type NativeCheck =
  | { kind: 'live'; minimumHeight: number; heads: ReturnType<typeof userHeads> }
  | { kind: 'restored'; anchor: RestartHead; headsHash: string };

const verifyNativePages = (
  hub: string, ids: readonly string[], native: readonly unknown[], check: NativeCheck,
): BilateralHeads => {
  if (native.length !== Math.ceil(ids.length / PAGE_SIZE)) throw new Error('HLT_BILATERAL_COVERAGE');
  const minimumHeight = check.kind === 'live' ? check.minimumHeight :
    requireBoundaryInteger(check.anchor.height, 'HLT_BILATERAL_RESTART_HEIGHT', 1);
  const hash = createHash('sha256').update('xln.hlt.bilateral-heads.v1\0');
  let last: RuntimeHead | undefined;
  let firstRuntimeHeight = 0;
  for (const [index, raw] of native.entries()) {
    const page = requireBoundaryRecord(raw, 'HLT_BILATERAL_HUB_PAGE');
    requireExactBoundaryKeys(page, [
      'ok', 'hubEntityId', 'runtimeHeight', 'runtimeFrameHash', 'accountsRoot', 'accounts',
    ], [], 'HLT_BILATERAL_HUB_FIELDS');
    const rows = requireArray(page['accounts'], 'HLT_BILATERAL_HUB_ACCOUNTS');
    const start = index * PAGE_SIZE;
    if (page['ok'] !== true || page['hubEntityId'] !== hub || rows.length !== Math.min(PAGE_SIZE, ids.length - start)) {
      throw new Error(`HLT_BILATERAL_HUB_COVERAGE:${index}`);
    }
    const runtimeHeight = requireBoundaryInteger(page['runtimeHeight'], 'HLT_BILATERAL_HUB_HEIGHT', 1);
    const runtimeFrameHash = digest(page['runtimeFrameHash'], 'runtimeFrameHash');
    const accountsRoot = digest(page['accountsRoot'], 'accountsRoot');
    if (check.kind === 'restored' && (runtimeHeight !== check.anchor.height ||
        runtimeFrameHash !== check.anchor.runtimeFrameHash || accountsRoot !== check.anchor.accountsRoot)) {
      throw new Error(`HLT_BILATERAL_RESTART_ANCHOR:${index}`);
    }
    if (runtimeHeight < minimumHeight || (last && (runtimeHeight < last.runtimeHeight ||
        (runtimeHeight === last.runtimeHeight && runtimeFrameHash !== last.runtimeFrameHash) ||
        accountsRoot !== last.accountsRoot))) throw new Error(`HLT_BILATERAL_HUB_SNAPSHOT:${index}`);
    if (!last) firstRuntimeHeight = runtimeHeight;
    last = { runtimeHeight, runtimeFrameHash, accountsRoot };
    for (const [offset, row] of rows.entries()) {
      const id = ids[start + offset];
      if (!id) throw new Error('HLT_BILATERAL_UNEXPECTED_ACCOUNT');
      const peer = readHead(row, hub, id);
      if (check.kind === 'live') {
        const user = check.heads[start + offset];
        if (!user || !sameBilateralAccountHead(peer, user.head)) {
          throw new Error(`HLT_BILATERAL_MISMATCH:${safeStringify({ hub: peer, user: user?.head })}`);
        }
      }
      hash.update(safeStringify([peer.accountKey, peer.currentHeight, peer.currentStateHash]));
    }
  }
  if (!last) throw new Error('HLT_BILATERAL_HUB_EMPTY');
  const headsHash = `0x${hash.digest('hex')}`;
  if (check.kind === 'restored' && headsHash !== check.headsHash) throw new Error('HLT_BILATERAL_RESTART_DIGEST');
  return { ...last, firstRuntimeHeight, accounts: ids.length, pages: native.length, headsHash };
};

const groupLanes = (lanes: readonly LaneRuntime[]) => {
  const workers = new Map<LaneRuntimeHostIngress, LaneId[]>();
  for (const lane of lanes) {
    const entries = workers.get(lane.hostIngress) ?? [];
    entries.push({ runtimeId: lane.runtimeId, entityId: lane.identity.entityId });
    workers.set(lane.hostIngress, entries);
  }
  return workers;
};

const readNativePages = async (
  apiBaseUrl: string, hubEntityId: string, ids: readonly string[], snapshot: 'live' | 'restored',
) => {
  const route = snapshot === 'live' ? 'account-heads' : 'restored-account-heads';
  const native: unknown[] = [];
  for (let start = 0; start < ids.length; start += PAGE_SIZE) {
    native.push(await fetchNativeJson(`${apiBaseUrl}/api/control/runtime/${route}`, {
      method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
      body: safeStringify({ hubEntityId, counterpartyEntityIds: ids.slice(start, start + PAGE_SIZE) }),
    }));
  }
  return native;
};

export const readRustBilateralHeads = async (
  rust: RustH1Handle,
  lanes: readonly LaneRuntime[],
  minimumHeight: number,
): Promise<BilateralHeads> => {
  const hubEntityId = rust.ready.entityId;
  const workers = groupLanes(lanes);
  const users: UserPage[] = [];
  await forEachLimited([...workers], 8, async ([host, entries], index) => {
    const result = await fetchHostControl(host, {
      route: 'account-heads', signal: AbortSignal.timeout(5_000),
      body: serializeTaggedJson({ hubEntityId, entries }),
    });
    if (!result.ok) throw new Error(`HLT_BILATERAL_USER_HTTP:${host.id}:${result.status}`);
    const response: unknown = await result.json();
    users[index] = { entries, response };
  });
  const ids = users.flatMap(page => page.entries.map(lane => lane.entityId));
  const native = await readNativePages(rust.apiBaseUrl, hubEntityId, ids, 'live');
  return verifyRustBilateralHeads(hubEntityId, minimumHeight, lanes.length, users, native);
};

type RestartPlan = Readonly<{
  hubEntityId: string;
  counterpartyEntityIds: readonly string[];
  headsHash: string;
}>;

/** The restart process needs only public identities in their original scan
 * order and the digest already verified against every independent user. */
export const decodeRustBilateralRestartPlan = (raw: unknown): RestartPlan => {
  const code = 'HLT_BILATERAL_RESTART_PLAN';
  const plan = requireBoundaryRecord(raw, code);
  requireExactBoundaryKeys(plan, ['hubEntityId', 'counterpartyEntityIds', 'headsHash'], [], code);
  const hubEntityId = plan['hubEntityId'];
  const ids = requireArray(plan['counterpartyEntityIds'], code);
  if (typeof hubEntityId !== 'string' || !isValidEntityId(hubEntityId) || !ids.length) throw new Error(code);
  const seen = new Set<string>();
  const counterpartyEntityIds = ids.map((id, index) => {
    if (typeof id !== 'string' || !isValidEntityId(id) || id === hubEntityId || seen.has(id)) {
      throw new Error(`${code}:ID:${index}`);
    }
    seen.add(id);
    return id;
  });
  return { hubEntityId, counterpartyEntityIds, headsHash: digest(plan['headsHash'], 'headsHash') };
};

export const createRustBilateralRestartPlan = (
  hubEntityId: string, lanes: readonly LaneRuntime[], heads: BilateralHeads,
): RestartPlan => {
  if (heads.accounts !== lanes.length) throw new Error('HLT_BILATERAL_RESTART_POPULATION');
  const counterpartyEntityIds = [...groupLanes(lanes).values()].flatMap(group => group.map(lane => lane.entityId));
  return decodeRustBilateralRestartPlan({ hubEntityId, counterpartyEntityIds, headsHash: heads.headsHash });
};

export const verifyRestoredRustBilateralHeads = (
  plan: RestartPlan, anchor: RestartHead, pages: readonly unknown[],
): BilateralHeads => verifyNativePages(plan.hubEntityId, plan.counterpartyEntityIds, pages, {
  kind: 'restored', anchor, headsHash: plan.headsHash,
});

export const readRestoredRustBilateralHeads = async (
  apiBaseUrl: string, rawPlan: unknown, anchor: RestartHead,
): Promise<BilateralHeads> => {
  const plan = decodeRustBilateralRestartPlan(rawPlan);
  const pages = await readNativePages(apiBaseUrl, plan.hubEntityId, plan.counterpartyEntityIds, 'restored');
  return verifyRestoredRustBilateralHeads(plan, anchor, pages);
};

export const assertRestartMatchesLive = (restored: BilateralHeads, raw: unknown, users: number): void => {
  const code = 'HLT_BILATERAL_RESTART_LIVE';
  const live = requireBoundaryRecord(raw, code);
  const heads = requireBoundaryRecord(live['bilateralHeads'], code);
  if (live['users'] !== users || heads['accounts'] !== users || restored.accounts !== users ||
      heads['headsHash'] !== restored.headsHash || heads['accountsRoot'] !== restored.accountsRoot) {
    throw new Error(code);
  }
};
