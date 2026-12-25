import type { CliSession } from '../session';
import type { WalletOperation } from '../daemon/protocol';
import { formatAccountsPanel } from '../accounts';
import { formatHistory } from './history';
import { parseAmount } from '../presentation/tokens';
import { formatHubList, listDiscoverableHubs, openHubAccount } from './open-account';
import { buildReceiveInvoice, parseDeliveryMode, sendPayment } from './pay';
import { cancelOrder, formatOrders, placeSwap } from './swap';
import { executeDispute } from './dispute';
import { executeBatch, formatBatch } from './batch';
import { executeMove } from './move';
import { executeLending, readLendingState } from './lending';

type OperationResult = { text: string; [detail: string]: unknown };

const committed = (text: string, committedHeight: number): OperationResult =>
  ({ text, accepted: 'runtime-input-committed', committedHeight });

/**
 * What a command does, whether it runs in this process, in the daemon or from a tab of the TUI. Amounts arrive as the
 * person wrote them: only the open wallet knows how many decimals the network gives a token.
 */
export const runOperation = async (session: CliSession, op: WalletOperation, color = false): Promise<OperationResult> => {
  switch (op.op) {
    case 'status': {
      const accounts = formatAccountsPanel(session, color);
      return {
        text: accounts, accounts, runtimeId: session.identity.runtimeId, entityId: session.entityId, jurisdiction: session.jurisdictionName,
      };
    }
    case 'hubs': {
      const hubs = await listDiscoverableHubs(session);
      return { text: formatHubList(hubs, session), hubs };
    }
    case 'open':
      return committed(`Opened account with ${op.hubEntityId}`,
        await openHubAccount(session, op.hubEntityId, parseAmount(session, op.creditText, op.tokenId), op.tokenId));
    case 'pay':
      return {
        text: `Payment queued → ${op.to} (${op.amountText})`,
        status: 'queued',
        evidence: 'runtime-input-committed',
        committedHeight: await sendPayment(session, {
          to: op.to,
          amount: parseAmount(session, op.amountText, op.tokenId),
          tokenId: op.tokenId,
          mode: parseDeliveryMode(op.mode),
          hub: op.hub,
          description: op.description,
        }),
      };
    case 'swap':
      return committed('Swap offer queued', await placeSwap(session, {
        hubEntityId: op.hubEntityId,
        giveTokenId: op.giveTokenId,
        wantTokenId: op.wantTokenId,
        giveAmount: parseAmount(session, op.giveAmountText, op.giveTokenId),
        wantAmount: parseAmount(session, op.wantAmountText, op.wantTokenId),
      }));
    case 'move':
      return committed(`Move ${op.kind} waits in the batch. Nothing is sent before \`xln batch sign\`.`, await executeMove(session, {
        kind: op.kind,
        amount: parseAmount(session, op.amountText, op.tokenId),
        tokenId: op.tokenId,
        counterpartyId: op.counterpartyId,
        to: op.to,
      }));
    case 'orders':
      return { text: formatOrders(session) };
    case 'cancel-order':
      return committed(`Asked the hub to withdraw order ${op.offerId}. \`xln orders\` shows it until the hub did.`, await cancelOrder(session, op.offerId));
    case 'dispute':
      return { text: await executeDispute(session, op.disputeOp, op.counterpartyId, op.confirmed === true) };
    case 'batch':
      return { text: op.batchOp === 'show' ? formatBatch(session) : await executeBatch(session, op.batchOp) };
    case 'lend':
      return committed(`Lending ${op.lendOp} queued`, await executeLending(session, {
        op: op.lendOp,
        hubEntityId: op.hubEntityId,
        tokenId: op.tokenId,
        amountText: op.amountText,
        term: op.term,
        rate: op.rate,
        loanId: op.loanId,
        savingsId: op.savingsId,
        confirmed: op.confirmed,
      }));
    case 'lend-state':
      return { text: JSON.stringify(await readLendingState(session, op.hubEntityId, op.tokenId), null, 2) };
    case 'history':
      return { text: await formatHistory(session) };
    case 'receive': {
      const invoice = buildReceiveInvoice(session);
      return { text: invoice, invoice };
    }
    default:
      throw new Error('Unknown op');
  }
};
