/** Amounts are text as the person wrote it: `12.5` in whole tokens, `12500000n` in base units. */
export type WalletOperation =
  | { op: 'status' }
  | { op: 'hubs' }
  | { op: 'receive' }
  | { op: 'history' }
  | { op: 'open'; hubEntityId: string; creditText: string; tokenId: number }
  | {
      op: 'pay';
      to: string;
      amountText: string;
      tokenId: number;
      /** Absent: what the web wallet uses. */
      mode?: string | undefined;
      hub?: string | undefined;
      description?: string | undefined;
    }
  | {
      op: 'swap';
      hubEntityId: string;
      giveTokenId: number;
      wantTokenId: number;
      giveAmountText: string;
      wantAmountText: string;
    }
  | {
      op: 'move';
      kind: 'r2c' | 'r2r' | 'r2e';
      amountText: string;
      tokenId: number;
      counterpartyId?: string | undefined;
      to?: string | undefined;
    }
  | { op: 'orders' }
  | { op: 'cancel-order'; offerId: string }
  | { op: 'dispute'; disputeOp: 'show' | 'start' | 'finish'; counterpartyId: string; confirmed?: boolean | undefined }
  | { op: 'batch'; batchOp: 'show' | 'sign' | 'clear' }
  | {
      op: 'lend';
      lendOp: 'offer' | 'borrow' | 'repay' | 'close';
      hubEntityId: string;
      tokenId: number;
      amountText?: string | undefined;
      term?: string | undefined;
      rate?: string | undefined;
      loanId?: string | undefined;
      savingsId?: string | undefined;
      confirmed?: boolean | undefined;
    }
  | { op: 'lend-state'; hubEntityId: string; tokenId: number };

export type DaemonOperation = WalletOperation | { op: 'ping' } | { op: 'shutdown' };

export type DaemonRequest = DaemonOperation & {
  id: string;
  authToken: string;
  expectedApiBase: string;
};

export type DaemonResponse = {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
};

export const encodeMessage = (value: unknown): Buffer => {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  if (body.length > 1_048_576) throw new Error(`DAEMON_FRAME_TOO_LARGE:${body.length}`);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
};

export const createFrameDecoder = () => {
  let buffer = Buffer.alloc(0);
  return {
    /** A socket hands out text only after setEncoding, and a cut character would break the frame. */
    push(chunk: Buffer | string): unknown[] {
      if (typeof chunk === 'string') throw new Error('DAEMON_FRAME_NOT_BYTES');
      buffer = Buffer.concat([buffer, chunk]);
      const messages: unknown[] = [];
      while (buffer.length >= 4) {
        const size = buffer.readUInt32BE(0);
        if (size > 1_048_576) throw new Error(`DAEMON_FRAME_TOO_LARGE:${size}`);
        if (buffer.length < 4 + size) break;
        const body = buffer.subarray(4, 4 + size);
        buffer = buffer.subarray(4 + size);
        messages.push(JSON.parse(body.toString('utf8')));
      }
      return messages;
    },
  };
};
