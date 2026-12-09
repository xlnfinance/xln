export type DaemonOperation =
  | { op: 'ping' }
  | { op: 'status' }
  | { op: 'hubs' }
  | {
      op: 'open';
      hubEntityId: string;
      creditAmount: string;
      tokenId?: number;
    }
  | {
      op: 'pay';
      to: string;
      amount: string;
      tokenId?: number;
      mode?: string;
      hub?: string;
      description?: string;
    }
  | {
      op: 'swap';
      hubEntityId: string;
      giveTokenId: number;
      wantTokenId: number;
      giveAmount: string;
      wantAmount: string;
    }
  | {
      op: 'move';
      kind: 'r2c' | 'r2r' | 'r2e';
      amount: string;
      tokenId?: number;
      counterpartyId?: string;
      to?: string;
    }
  | {
      op: 'lend';
      lendOp: 'offer' | 'borrow' | 'repay';
      hubEntityId: string;
      amount: string;
      tokenId?: number;
    }
  | { op: 'receive' }
  | { op: 'shutdown' };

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

const MAX_DAEMON_FRAME_BYTES = 1_048_576;

export const encodeMessage = (value: unknown): Buffer => {
  const serialized = JSON.stringify(value);
  if (typeof serialized !== 'string') throw new Error('DAEMON_FRAME_UNSERIALIZABLE');
  const body = Buffer.from(serialized, 'utf8');
  if (body.length > MAX_DAEMON_FRAME_BYTES) throw new Error(`DAEMON_FRAME_TOO_LARGE:${body.length}`);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
};

export const createFrameDecoder = () => {
  let buffer = Buffer.alloc(0);
  return {
    push(chunk: Buffer): unknown[] {
      buffer = Buffer.concat([buffer, chunk]);
      const messages: unknown[] = [];
      while (buffer.length >= 4) {
        const size = buffer.readUInt32BE(0);
        if (size === 0) {
          buffer = Buffer.alloc(0);
          throw new Error('DAEMON_FRAME_EMPTY');
        }
        if (size > MAX_DAEMON_FRAME_BYTES) {
          buffer = Buffer.alloc(0);
          throw new Error(`DAEMON_FRAME_TOO_LARGE:${size}`);
        }
        if (buffer.length < 4 + size) break;
        const body = buffer.subarray(4, 4 + size);
        const remaining = buffer.subarray(4 + size);
        buffer = remaining.length === 0 ? Buffer.alloc(0) : Buffer.from(remaining);
        messages.push(JSON.parse(body.toString('utf8')));
      }
      return messages;
    },
  };
};
