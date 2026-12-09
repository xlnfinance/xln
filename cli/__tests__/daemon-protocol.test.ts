import { describe, expect, test } from 'bun:test';
import { createFrameDecoder, encodeMessage } from '../lib/daemon/protocol';

describe('daemon frame codec (#167)', () => {
  test('encodeMessage throws DAEMON_FRAME_UNSERIALIZABLE for unserializable values', () => {
    expect(() => encodeMessage(undefined)).toThrow('DAEMON_FRAME_UNSERIALIZABLE');
    expect(() => encodeMessage(() => {})).toThrow('DAEMON_FRAME_UNSERIALIZABLE');
    expect(() => encodeMessage(Symbol('x'))).toThrow('DAEMON_FRAME_UNSERIALIZABLE');
  });

  test('createFrameDecoder rejects empty and oversized frames and resets buffer cleanly', () => {
    const decoder = createFrameDecoder();
    const zeroHeader = Buffer.alloc(4);
    zeroHeader.writeUInt32BE(0, 0);
    expect(() => decoder.push(zeroHeader)).toThrow('DAEMON_FRAME_EMPTY');

    const bigHeader = Buffer.alloc(4);
    bigHeader.writeUInt32BE(1_048_577, 0);
    expect(() => decoder.push(bigHeader)).toThrow('DAEMON_FRAME_TOO_LARGE:1048577');

    // Subsequent valid frame decodes cleanly after buffer reset
    const valid = encodeMessage({ op: 'ping' });
    expect(decoder.push(valid)).toEqual([{ op: 'ping' }]);
  });
});
