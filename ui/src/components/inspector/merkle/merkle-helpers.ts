/** Pure navigation and formatting helpers for the Merkle Tree Explorer UI. */
import type { MerkleBreadcrumb } from '@xln/core/node/api/public/runtime-module';

export const shortMerkleHash = (value: string | null | undefined, head = 8, tail = 4): string => {
  if (!value) return '—';
  return value.length <= head + tail + 3 ? value : `${value.slice(0, head)}…${value.slice(-tail)}`;
};

export const resolveQuickJumpNodeId = (input: string): string | null => {
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (/^0x[0-9a-fA-F]{64}$/.test(trimmed)) return `entity:${trimmed.toLowerCase()}`;
  if (/^(root|entities|machine|wal:frame|replica-meta)(:|$)/.test(trimmed)) return trimmed;
  if (/^(entity|account|book):/.test(trimmed)) return trimmed;
  return null;
};

export const parentNodeIdFromBreadcrumbs = (breadcrumbs: readonly MerkleBreadcrumb[]): string | null => {
  if (breadcrumbs.length < 2) return null;
  const parent = breadcrumbs[breadcrumbs.length - 2];
  return parent ? parent.nodeId : null;
};

export const parseExplorerHeightParam = (raw: string | null): number | null => {
  if (!raw || raw === 'live') return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};
