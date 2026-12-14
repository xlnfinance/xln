import {
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
} from '../../../../../../core/protocol/boundary-validation';
import type { Block, Network } from './store';

type Target = Block & { id: number; network: Network };
export type Request = Target & ({ method: 'lookup' } | { method: 'put'; receipts: unknown[] });
type Usage = { peakRssBytes: number; compressedBytes: Record<Network, number> };
type Disk = { diskBytes: number; allocatedBytes: number };
export type Reply =
  | { kind: 'ready'; usage: Usage & Disk; openMs: number; envKeys: string[] }
  | { kind: 'stopped'; usage: Usage & Disk }
  | { kind: 'lookup'; id: number; receipts: unknown[] | null; usage: Usage }
  | { kind: 'put'; id: number; stored: boolean; evictions: number; usage: Usage & Partial<Disk> }
  | { kind: 'outage' | 'integrity'; id: number; reason: string };

const invalid = 'USDC_RECEIPT_CACHE_IPC_INVALID';

export const decodeRequest = (value: unknown): Request => {
  const request = requireBoundaryRecord(value, invalid);
  const { network, height, blockHash, method, receipts } = request;
  const keys = ['id', 'network', 'height', 'blockHash', 'method'];
  requireExactBoundaryKeys(request, method === 'put' ? [...keys, 'receipts'] : keys, [], invalid);
  if (network !== 11155111 && network !== 421614) throw new Error(invalid);
  if (typeof blockHash !== 'string' || !/^0x[0-9a-f]{64}$/.test(blockHash)) throw new Error(invalid);
  const id = requireBoundaryInteger(request['id'], invalid, 1);
  const target = { height: requireBoundaryInteger(height, invalid, 1), blockHash };
  if (method === 'lookup') return { method, id, network, ...target };
  if (method === 'put' && Array.isArray(receipts)) return { method, id, network, ...target, receipts };
  throw new Error(invalid);
};

const decodeUsage = (value: unknown, disk = false): Usage => {
  const info = requireBoundaryRecord(value, invalid);
  const keys = ['peakRssBytes', 'compressedBytes'];
  requireExactBoundaryKeys(info, disk ? [...keys, 'diskBytes', 'allocatedBytes'] : keys, [], invalid);
  const compressed = requireBoundaryRecord(info['compressedBytes'], invalid);
  requireExactBoundaryKeys(compressed, ['11155111', '421614'], [], invalid);
  return {
    peakRssBytes: requireBoundaryInteger(info['peakRssBytes'], invalid),
    compressedBytes: {
      11155111: requireBoundaryInteger(compressed['11155111'], invalid),
      421614: requireBoundaryInteger(compressed['421614'], invalid),
    },
  };
};

const decodeDisk = (value: unknown): Disk => {
  const info = requireBoundaryRecord(value, invalid);
  return {
    diskBytes: requireBoundaryInteger(info['diskBytes'], invalid),
    allocatedBytes: requireBoundaryInteger(info['allocatedBytes'], invalid),
  };
};

export const decodeReply = (value: unknown): Reply => {
  const reply = requireBoundaryRecord(value, invalid);
  const { kind, envKeys, reason, receipts, stored, usage } = reply;
  if (kind === 'ready' || kind === 'stopped') {
    const keys = kind === 'ready' ? ['kind', 'usage', 'openMs', 'envKeys'] : ['kind', 'usage'];
    requireExactBoundaryKeys(reply, keys, [], invalid);
    const stats = { ...decodeUsage(usage, true), ...decodeDisk(usage) };
    if (kind === 'stopped') return { kind, usage: stats };
    if (!Array.isArray(envKeys) || !envKeys.every(key => typeof key === 'string')) throw new Error(invalid);
    return { kind, usage: stats, openMs: requireBoundaryInteger(reply['openMs'], invalid), envKeys };
  }
  const id = requireBoundaryInteger(reply['id'], invalid);
  if ((kind === 'outage' || kind === 'integrity') && typeof reason === 'string') {
    requireExactBoundaryKeys(reply, ['kind', 'id', 'reason'], [], invalid);
    return { kind, id, reason };
  }
  if (kind === 'lookup' && (receipts === null || Array.isArray(receipts))) {
    requireExactBoundaryKeys(reply, ['kind', 'id', 'receipts', 'usage'], [], invalid);
    return { kind, id, receipts, usage: decodeUsage(usage) };
  }
  if (kind !== 'put' || typeof stored !== 'boolean') throw new Error(invalid);
  requireExactBoundaryKeys(reply, ['kind', 'id', 'stored', 'evictions', 'usage'], [], invalid);
  const sampled = Object.hasOwn(requireBoundaryRecord(usage, invalid), 'diskBytes');
  const stats = decodeUsage(usage, sampled);
  const disk = sampled ? decodeDisk(usage) : {};
  return {
    kind,
    id,
    stored,
    evictions: requireBoundaryInteger(reply['evictions'], invalid),
    usage: { ...stats, ...disk },
  };
};
