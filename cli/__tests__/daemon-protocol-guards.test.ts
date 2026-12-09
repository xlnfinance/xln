import { describe, expect, test } from 'bun:test';
import { createFrameDecoder, encodeMessage } from '../lib/daemon/protocol';

describe('daemon protocol frame validation and buffer hygiene', () => {
  test('encodeMessage rejects unserializable values with structured error', () => {
    expect(() => encodeMessage(undefined)).toThrow('DAEMON_FRAME_UNSERIALIZABLE');
    expect(() => encodeMessage(() => {})).toThrow('DAEMON_FRAME_UNSERIALIZABLE');
    expect(() => encodeMessage(Symbol('x'))).toThrow('DAEMON_FRAME_UNSERIALIZABLE');
  });

  test('createFrameDecoder rejects zero-length frames with DAEMON_FRAME_EMPTY and recovers', () => {
    const decoder = createFrameDecoder();
    const zeroHeader = Buffer.alloc(4);
    zeroHeader.writeUInt32BE(0, 0);
    expect(() => decoder.push(zeroHeader)).toThrow('DAEMON_FRAME_EMPTY');
    expect(decoder.push(encodeMessage({ op: 'ping' }))).toEqual([{ op: 'ping' }]);
  });

  test('createFrameDecoder clears poisoned buffer after DAEMON_FRAME_TOO_LARGE', () => {
    const decoder = createFrameDecoder();
    const oversized = Buffer.alloc(8);
    oversized.writeUInt32BE(2_000_000, 0);
    expect(() => decoder.push(oversized)).toThrow('DAEMON_FRAME_TOO_LARGE:2000000');
    // Subsequent valid frame must decode cleanly instead of re-throwing on stale buffer bytes.
    expect(decoder.push(encodeMessage({ id: '1', ok: true }))).toEqual([{ id: '1', ok: true }]);
  });
});
