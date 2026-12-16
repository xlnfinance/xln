/** Explicit continuous same-J profile. The ordinary open-loop budget stays unchanged. */
import { LIMITS } from '../../../../config/constants';
import { PROBE_USERS_PER_PROCESS as usersPerProcess } from '../../../../qa/hlt/probe';
import { requireBoundaryRecord, requireExactBoundaryKeys } from '../../../../protocol/boundary-validation';
import { deserializeTaggedJson, serializeTaggedJson } from '../../../../protocol/serialization';
import type { SettlementAccountPair } from '../settlement-reader';
import { assertRustSameProbe } from '../../../../node/orchestrator/process/hlt-same-probe';
import type { WorkerArgs } from '../worker-runtime';
import { fetchHostControl, type LaneRuntimeHostIngress } from './host-batch';
import type { LaneRuntime } from './lane-runtimes';

export function readOfferBatchMs(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env['XLN_HLT_OFFER_BATCH_MS'];
  if (raw === undefined || raw === '0') return 0;
  if (!/^[1-9][0-9]{0,3}$/.test(raw) || Number(raw) > 1_000) throw new Error('HLT_OFFER_BATCH_MS_INVALID');
  const mode = env['XLN_HLT_BOUNDED_SAME'];
  if ((mode !== '1' && mode !== 'probe') || env['XLN_HLT_LANE_MIN_FRAME_DELAY_MS']) {
    throw new Error('HLT_OFFER_BATCH_REQUIRES_BOUNDED_SAME');
  }
  return Number(raw);
}

export type BoundedSamePlan = Readonly<{ rounds: number; users: number; probe?: true }>;

export function readBoundedSamePlan(
  raw: string | undefined,
  engine: 'ts' | 'rust',
  args: Pick<WorkerArgs, 'mode' | 'plan' | 'swaps' | 'lanes' | 'cadenceMs' | 'rounds'>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): BoundedSamePlan | undefined {
  if (raw === undefined || raw === '0') return undefined;
  const probe = raw === 'probe';
  if (raw !== '1' && !probe) throw new Error('HLT_BOUNDED_SAME_FLAG_INVALID');
  const plan = args.plan;
  if (!plan || engine !== 'rust' || args.mode !== 'same') throw new Error('HLT_BOUNDED_SAME_REQUIRES_RUST_SAME');
  const { users, ratePerUserPerSecond: rate, durationSeconds, hubLabels, mix, baseTokenId, quoteTokenId } = plan.economy;
  if (probe) assertRustSameProbe(env, args.mode, users, rate, durationSeconds);
  if (!Number.isSafeInteger(users) || users < 1_000 || users % usersPerProcess !== 0 ||
      users !== plan.totalUserRuntimes || hubLabels.length !== 1 || hubLabels[0] !== 'H1' ||
      baseTokenId !== 2 || quoteTokenId !== 1 ||
      mix.swap <= 0 || mix.payment !== 0 || plan.swapOrdersPerLaneRound !== 2 ||
      args.lanes !== users / 2 || args.swaps !== args.lanes || args.lanes !== plan.swapLanes ||
      !Number.isSafeInteger(rate) || rate < 1 || 1_000 % rate !== 0 || (!probe && durationSeconds !== 20) ||
      args.cadenceMs !== 1_000 / rate || args.cadenceMs !== plan.cadenceMs ||
      args.rounds !== rate * durationSeconds || args.rounds !== plan.rounds ||
      plan.offeredOrderRatePerSecond !== users * rate || plan.offeredSwapOrderRatePerSecond !== users * rate) {
    throw new Error('HLT_BOUNDED_SAME_PLAN_INVALID');
  }
  return { users, rounds: args.rounds, ...(probe ? { probe: true } : {}) };
}

type Group = {
  host: LaneRuntimeHostIngress;
  pid: number;
  entries: { runtimeId: string; entityId: string; offerIds: readonly string[] }[];
};

/** Bind every scheduled ID to the Runtime that must submit it, before the economic clock starts. */
export async function armBoundedSame(
  plan: BoundedSamePlan, hubEntityId: string, lanes: readonly LaneRuntime[], pairs: readonly SettlementAccountPair[],
): Promise<void> {
  if (lanes.length !== plan.users || pairs.length !== plan.users) throw new Error('HLT_BOUNDED_SAME_POPULATION');
  const hosts = new Map<string, Group>();
  const processes = new Map<number, number>();
  const traders = new Set<string>();
  const runtimes = new Set<string>();
  const ids = new Set<string>();
  for (const [index, lane] of lanes.entries()) {
    const pid = lane.child.proc.pid;
    const pair = pairs[index];
    const { hostIngress: host, runtimeId, identity: { entityId } } = lane;
    if (!pid || !pair || pair.hubEntityId !== hubEntityId || pair.loadEntityId !== entityId ||
        lane.hostedEntityIds[0] !== entityId || pair.offerIds.length !== plan.rounds ||
        traders.has(entityId) || runtimes.has(runtimeId)) throw new Error('HLT_BOUNDED_SAME_LANE');
    traders.add(entityId);
    runtimes.add(runtimeId);
    for (const id of pair.offerIds) {
      if (!id || ids.has(id)) throw new Error('HLT_BOUNDED_SAME_DUPLICATE_ORDER');
      ids.add(id);
    }
    processes.set(pid, (processes.get(pid) ?? 0) + 1);
    const group: Group = hosts.get(host.id) ?? { host, pid, entries: [] };
    if (group.pid !== pid) throw new Error('HLT_BOUNDED_SAME_HOST_PID');
    group.entries.push({ runtimeId, entityId, offerIds: pair.offerIds });
    hosts.set(host.id, group);
  }
  if ([...processes.values()].some(count => count !== usersPerProcess)) throw new Error('HLT_BOUNDED_SAME_DENSITY');
  await Promise.all([...hosts.values()].map(async ({ host, pid, entries }) => {
    const body = serializeTaggedJson({ hubEntityId, rounds: plan.rounds, entries });
    if (Buffer.byteLength(body) > LIMITS.MAX_HLT_HOST_BATCH_BODY_BYTES) throw new Error('HLT_BOUNDED_SAME_BODY_LIMIT');
    const response = await fetchHostControl(host, { route: 'bounded-same', body, signal: AbortSignal.timeout(20_000) });
    const result = requireBoundaryRecord(deserializeTaggedJson(await response.text()), 'HLT_BOUNDED_SAME_RESPONSE');
    if (!response.ok) throw new Error(`HLT_BOUNDED_SAME_REJECTED:${host.id}:${String(result['error'])}`);
    requireExactBoundaryKeys(result, ['ok', 'pid', 'users', 'rounds', 'nextWave', 'offerBatchMs'], [], 'HLT_BOUNDED_SAME_FIELDS');
    if (result['ok'] !== true || result['pid'] !== pid || result['users'] !== entries.length ||
        result['offerBatchMs'] !== readOfferBatchMs(process.env) ||
        result['rounds'] !== plan.rounds || result['nextWave'] !== host.sequence.nextWave) {
      throw new Error(`HLT_BOUNDED_SAME_ACK_MISMATCH:${host.id}`);
    }
  }));
  console.log(`[load] bounded same users=${plan.users} rounds=${plan.rounds} offerBatchMs=${readOfferBatchMs(process.env)} cap=${LIMITS.MAX_ACCOUNT_SAME_J_SWAP_OFFERS}`);
}

export async function verifyBoundedSameComplete(
  plan: BoundedSamePlan, hubEntityId: string, lanes: readonly LaneRuntime[],
): Promise<void> {
  if (lanes.length !== plan.users) throw new Error('HLT_BOUNDED_SAME_POPULATION');
  const hosts = new Map<string, { host: LaneRuntimeHostIngress; pid: number; users: number }>();
  const processes = new Map<number, number>();
  for (const lane of lanes) {
    const pid = lane.child.proc.pid;
    if (!pid) throw new Error('HLT_BOUNDED_SAME_PID_MISSING');
    processes.set(pid, (processes.get(pid) ?? 0) + 1);
    const group = hosts.get(lane.hostIngress.id);
    if (group) {
      if (group.pid !== pid) throw new Error('HLT_BOUNDED_SAME_HOST_PID');
      group.users += 1;
    } else {
      hosts.set(lane.hostIngress.id, { host: lane.hostIngress, pid, users: 1 });
    }
  }
  if ([...processes.values()].some(count => count !== usersPerProcess)) throw new Error('HLT_BOUNDED_SAME_DENSITY');
  await Promise.all([...hosts.values()].map(async ({ host, pid, users }) => {
    const response = await fetchHostControl(host, {
      route: 'bounded-same-complete', body: serializeTaggedJson({ hubEntityId }), signal: AbortSignal.timeout(10_000),
    });
    const result = requireBoundaryRecord(deserializeTaggedJson(await response.text()), 'HLT_BOUNDED_SAME_COMPLETE_RESP');
    if (!response.ok) throw new Error(`HLT_BOUNDED_SAME_COMPLETE_REJECTED:${host.id}:${String(result['error'])}`);
    requireExactBoundaryKeys(result, ['ok', 'pid', 'users', 'rounds'], [], 'HLT_BOUNDED_SAME_COMPLETE_FIELDS');
    if (result['ok'] !== true || result['pid'] !== pid || result['users'] !== users ||
        result['rounds'] !== plan.rounds) {
      throw new Error(`HLT_BOUNDED_SAME_COMPLETE_MISMATCH:${host.id}`);
    }
  }));
}
