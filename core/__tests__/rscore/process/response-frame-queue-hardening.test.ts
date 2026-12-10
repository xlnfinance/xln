import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RscoreResponseFrameQueue } from '../../../rscore/process/response-frame-queue';

const frameOf = (payload: Buffer): Buffer => {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload]);
};

describe('RscoreResponseFrameQueue security hardening', () => {
  it('reassembles fragmented valid frames and isolates output buffer', () => {
    const queue = new RscoreResponseFrameQueue({ maxFrameBytes: 32, maxBufferedBytes: 36 });
    const full = frameOf(Buffer.from('hello-rscore'));
    assert.equal(queue.push(full.subarray(0, 2)), null);
    assert.equal(queue.push(full.subarray(2, 6)), null);
    const out = queue.push(full.subarray(6));
    assert.deepEqual(out, Buffer.from('hello-rscore'));
  });

  it('snapshots limits immutably so post-construction mutation cannot bypass ceilings', () => {
    const mutableLimits = { maxFrameBytes: 8, maxBufferedBytes: 12 };
    const queue = new RscoreResponseFrameQueue(mutableLimits);
    mutableLimits.maxFrameBytes = 1024;
    mutableLimits.maxBufferedBytes = 1028;

    assert.throws(
      () => queue.push(frameOf(Buffer.alloc(16, 0xaa))),
      /RSCORE_CLIENT_BUFFER_LIMIT:20:12/,
    );
  });

  it('rejects null, array, prototype-inherited, Symbol, and null-proto limits safely', () => {
    for (const bad of [null, [], 'limits', 42, Symbol('lim'), Object.create(null)]) {
      assert.throws(
        () => new RscoreResponseFrameQueue(bad as unknown as { maxFrameBytes: number; maxBufferedBytes: number }),
        /RSCORE_CLIENT_FRAME_LIMIT_INVALID/,
      );
    }
    const inherited = Object.create({ maxFrameBytes: 16, maxBufferedBytes: 20 });
    assert.throws(
      () => new RscoreResponseFrameQueue(inherited),
      /RSCORE_CLIENT_FRAME_LIMIT_INVALID/,
    );
    assert.throws(
      () => new RscoreResponseFrameQueue({ maxFrameBytes: Symbol('f') as unknown as number, maxBufferedBytes: 20 }),
      /RSCORE_CLIENT_FRAME_LIMIT_INVALID:Symbol\(f\)/,
    );
    assert.throws(
      () => new RscoreResponseFrameQueue({ maxFrameBytes: 16, maxBufferedBytes: Object.create(null) as unknown as number }),
      /RSCORE_CLIENT_BUFFER_LIMIT_INVALID/,
    );
  });

  it('rejects non-Buffer chunks including NaN-length objects that could bypass buffer caps', () => {
    const queue = new RscoreResponseFrameQueue({ maxFrameBytes: 16, maxBufferedBytes: 20 });
    for (const bad of [null, undefined, 'hello', { length: Number.NaN }, [1, 2, 3], Symbol('c'), Object.create(null)]) {
      assert.throws(() => queue.push(bad as unknown as Buffer), /RSCORE_CLIENT_CHUNK_INVALID/);
    }
  });

  it('rejects zero-length, oversized, and trailing unsolicited frames', () => {
    const queue = new RscoreResponseFrameQueue({ maxFrameBytes: 8, maxBufferedBytes: 12 });
    assert.throws(() => queue.push(Buffer.from([0, 0, 0, 0])), /RSCORE_CLIENT_FRAME_LENGTH:0/);
    queue.reset();
    assert.throws(
      () => queue.push(Buffer.concat([frameOf(Buffer.from('ok')), Buffer.from([1])])),
      /RSCORE_CLIENT_UNEXPECTED_FRAME/,
    );
  });

  it('handles empty Buffer chunks as no-op', () => {
    const queue = new RscoreResponseFrameQueue({ maxFrameBytes: 16, maxBufferedBytes: 20 });
    assert.equal(queue.push(Buffer.alloc(0)), null);
    assert.deepEqual(queue.push(frameOf(Buffer.from('abc'))), Buffer.from('abc'));
  });
});
