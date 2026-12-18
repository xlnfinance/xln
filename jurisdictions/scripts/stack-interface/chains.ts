/**
 * Gas caps of the chains the stack targets, shown next to predictions measured on the
 * Ethereum (Osaka) schedule. A chain whose gas schedule differs gets no prediction:
 * the page says "not measured on this chain" instead of applying a formula.
 */
import { TRANSACTION_GAS_CAPS, XLNC_GAS_LIMIT } from '../../../core/jurisdiction/adapter/chain-ids';

export type ChainGasCap = {
  key: string;
  name: string;
  nativeSymbol: string;
  /** `transaction`: protocol cap on one transaction. `block`: the whole block's gas limit. */
  capKind: 'transaction' | 'block' | null;
  gasCap: number | null;
  /** True when the Ethereum-schedule measurements are shown against this chain's cap. */
  ethereumSchedule: boolean;
  sourceUrl: string | null;
};

/** Ethereum, Base (Azul) and BNB Smart Chain (BEP-652) enforce the same EIP-7825 cap. */
const ethereumCap = TRANSACTION_GAS_CAPS.get(1);
if (ethereumCap === undefined || ethereumCap <= 0n || ethereumCap > BigInt(Number.MAX_SAFE_INTEGER)) {
  throw new Error(`STACK_INTERFACE_ETHEREUM_CAP_INVALID:${String(ethereumCap)}`);
}
const EIP_7825_CAP = Number(ethereumCap);

export const chainGasCaps = (repositoryBlobUrl: (path: string) => string): ChainGasCap[] => [
  {
    key: 'ethereum', name: 'Ethereum', nativeSymbol: 'ETH', capKind: 'transaction',
    gasCap: EIP_7825_CAP, ethereumSchedule: true,
    sourceUrl: 'https://eips.ethereum.org/EIPS/eip-7825',
  },
  {
    key: 'base', name: 'Base', nativeSymbol: 'ETH', capKind: 'transaction',
    gasCap: EIP_7825_CAP, ethereumSchedule: true,
    sourceUrl: 'https://docs.base.org/base-chain/network-information/throughput-and-limits',
  },
  {
    key: 'bnb', name: 'BNB Smart Chain', nativeSymbol: 'BNB', capKind: 'transaction',
    gasCap: EIP_7825_CAP, ethereumSchedule: true,
    sourceUrl: 'https://docs.bnbchain.org/announce/mendel-bsc/',
  },
  {
    key: 'xlnc', name: 'XLNC', nativeSymbol: 'XLNC', capKind: 'block',
    gasCap: XLNC_GAS_LIMIT, ethereumSchedule: true,
    sourceUrl: repositoryBlobUrl('core/jurisdiction/adapter/chain-ids.ts'),
  },
  {
    key: 'tempo', name: 'Tempo', nativeSymbol: 'USD', capKind: 'transaction',
    gasCap: 30_000_000, ethereumSchedule: false,
    sourceUrl: 'https://docs.tempo.xyz/protocol/tips/tip-1010',
  },
  {
    key: 'tron', name: 'TRON', nativeSymbol: 'TRX', capKind: null,
    gasCap: null, ethereumSchedule: false, sourceUrl: null,
  },
];
