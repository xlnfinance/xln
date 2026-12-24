import { readPersistedRuntimeActivityPage } from '../../../core/runtime.ts';
import { shortId } from '../presentation/format';
import type { CliSession } from '../session';
import { formatAmount } from '../presentation/tokens';

const SHOWN = 20;

/** The newest committed events of this wallet, newest first, with the reason of every refusal. */
export const formatHistory = async (session: CliSession): Promise<string> => {
  const { env, entityId } = session;
  const page = await readPersistedRuntimeActivityPage(env, { entityId, limit: SHOWN, scanLimit: 1_000 });
  return [
    `runtimeHeight=${env.state.height}`,
    ...page.events.map(event => [
      new Date(event.timestamp).toISOString(), event.status, event.title,
      ...(event.amount !== undefined && event.tokenId !== undefined ? [formatAmount(session, BigInt(event.amount), event.tokenId)] : []),
      ...(event.quoteAmount !== undefined && event.quoteTokenId !== undefined ? [`for ${formatAmount(session, BigInt(event.quoteAmount), event.quoteTokenId)}`] : []),
      ...(event.counterpartyId ? [shortId(event.counterpartyId, 10, 6)] : []),
      ...(event.reason ? [event.reason] : []),
    ].join('  ')),
    ...(page.events.length === 0 ? ['No activity yet.'] : []),
  ].join('\n');
};
