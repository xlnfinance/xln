import type { WalletView } from '../runtime/views';
import { usdReferenceTokens } from './account';

export const owner = `0x${'a'.repeat(64)}`;
export const frame = (entityId = owner, reserves = new Map<number, bigint>()) =>
  ({
    activeEntity: { core: { entityId, height: 2, reserves, config: { validators: ['signer'], jurisdiction: { usdReferenceTokens } } } },
  }) as unknown as NonNullable<WalletView['frame']>;
export const wallet = (changes: Partial<WalletView> = {}): WalletView => ({
  frame: frame(),
  entityId: owner,
  signerId: 'signer',
  name: 'Test',
  jurisdiction: 'Testnet',
  frameHeight: 10,
  summaries: [],
  names: new Map(),
  hubs: new Set(),
  accounts: [],
  reserves: [],
  onchain: [],
  totals: [],
  usd: {
    onchain: 0,
    reserve: 0,
    pending: 0,
    receivable: 0,
    accountAvailable: 0,
    inDispute: 0,
    owedInDispute: 0,
    awaitingRepayment: 0,
    secured: 0,
    risk: 0,
    owed: 0,
    net: 0,
    sendCapacity: 0,
    receiveCapacity: 0,
    feesEarned: 0,
    mmlExposure: 0,
  },
  paybookFeesEarned: 0n,
  loading: false,
  error: null,
  refresh: () => {},
  ...changes,
});
