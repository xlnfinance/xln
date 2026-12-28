import { readChainBeforePaying } from '../../../core/jurisdiction/adapter/operations/backlog-drain';
import { buildPaymentRuntimeInput, paymentMode } from '../../../core/node/api/payments/command';
import type { CliSession } from '../session';
import { submitQueued } from '../session';
import { entityReplicaFor } from '../accounts';
import { ensureCliProfiles } from '../profile-barrier';
import { quoteHtlcPaymentRoute } from '../../../core/runtime.ts';

const DELIVERY_MODES = ['direct', 'trusted', 'instant', 'async'] as const;
export type DeliveryMode = (typeof DELIVERY_MODES)[number];

export const parseDeliveryMode = (value?: string): DeliveryMode => {
  if (value === undefined) return paymentMode(null);
  const mode = DELIVERY_MODES.find(known => known === value);
  if (!mode) throw new Error(`Unknown payment mode: ${value}. Use ${DELIVERY_MODES.join('|')}`);
  return mode;
};

type PaymentDestination = { to: string; mode: DeliveryMode; hub?: string | undefined };

/** Direct requires a bilateral Account. Trusted requires one gateway, even for a known payee. */
export const resolveSimpleRoute = (
  entityId: string,
  counterparties: Iterable<string>,
  { to, mode, hub }: PaymentDestination,
): string[] => {
  const self = entityId.toLowerCase();
  const target = to.toLowerCase();
  const accounts = Array.from(counterparties, id => id.toLowerCase());
  if (mode !== 'trusted' && accounts.includes(target)) return [self, target];
  if (mode === 'direct') throw new Error(`Direct delivery requires an account with ${target}.`);
  const gateway = hub?.toLowerCase() ?? accounts.find(id => id !== self && id !== target);
  if (!gateway) throw new Error(`No route to ${target}. Open a hub account or pass --hub.`);
  if (gateway === self || gateway === target) throw new Error('The gateway must differ from the payer and the recipient.');
  if (!accounts.includes(gateway)) throw new Error(`No account with hub ${gateway}. Run: xln open ${gateway}`);
  return [self, gateway, target];
};

export const ensureCliPaymentProfiles = async (
  session: CliSession,
  route: readonly string[],
): Promise<void> => ensureCliProfiles(session, route.slice(1), 'CLI_PAYMENT');

export const sendPayment = async (
  session: CliSession,
  args: PaymentDestination & {
    amount: bigint;
    tokenId: number;
    description?: string | undefined;
  },
): Promise<number> => {
  if (args.mode === 'instant' || args.mode === 'async') await readChainBeforePaying(session.env, session.jurisdictionName);
  const accounts = entityReplicaFor(session.env, session.entityId)?.state.accounts;
  const route = resolveSimpleRoute(session.entityId, accounts?.keys() ?? [], args);
  const paysHubs = args.mode !== 'direct';
  if (paysHubs) await ensureCliPaymentProfiles(session, route);
  const senderDebit = paysHubs
    ? quoteHtlcPaymentRoute(session.env.gossip.getProfiles(), route, args.tokenId, args.amount).senderLockAmount
    : args.amount;
  const input = buildPaymentRuntimeInput({
    entityId: session.entityId,
    signerId: session.signerId,
    targetEntityId: args.to,
    tokenId: args.tokenId,
    route: { path: route, recipientAmount: args.amount, senderAmount: senderDebit, totalFee: senderDebit - args.amount },
    deliveryMode: args.mode,
    description: args.description ?? '',
  });
  return submitQueued(session.env, input, 'payment', 30_000);
};

export const buildReceiveInvoice = (session: CliSession): string => {
  const entityId = session.entityId;
  const encoded = encodeURIComponent(entityId);
  const lines = [
    `entity: ${entityId}`,
    `xln://pay/${entityId}`,
    `${session.settings.apiBase.replace(/\/$/, '')}/ui/#pay/${encoded}`,
  ];
  return lines.join('\n');
};
