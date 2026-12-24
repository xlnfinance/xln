import { expect, test } from 'bun:test';
import { decodeRuntimeAdapterMessage, encodeRuntimeAdapterMessage } from '../../../core/node/api/runtime-adapter/codec';
import { signRuntimeAdapterServerIdentity } from '../../../core/node/api/runtime-adapter/security/server-identity-signer';
import { XLN_PROTOCOL_VERSION } from '../../../core/protocol/version';
import type { RuntimeReplica } from '../../../core/runtime/types';
import { validateRemoteRuntimeEntry } from '../../../frontend/src/lib/utils/onboarding/remoteRuntimeValidation';

type Request = Readonly<{ id: string; op: string; challenge?: string; path?: string }>;

test('a new node opens without an owner only for the link that creates the owner', async () => {
  const env = { runtimeSeed: 'seed' } as RuntimeReplica;
  const answer = (request: Request): unknown => request.op === 'auth'
    ? {
        authLevel: 'admin', commandLaneKind: 'capability', currentHeight: 0, nextCommandSequence: 1,
        commandReady: true, commandReadyReason: null, ...signRuntimeAdapterServerIdentity(env, request.challenge ?? ''),
      }
    : request.path === 'entities' ? [] : { latestHeight: 0 };
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request, self) => self.upgrade(request) ? undefined : new Response(null, { status: 400 }),
    websocket: {
      message(socket, raw) {
        const request = decodeRuntimeAdapterMessage(raw) as unknown as Request;
        socket.send(encodeRuntimeAdapterMessage({ v: XLN_PROTOCOL_VERSION, inReplyTo: request.id, ok: true, payload: answer(request) }));
      },
    },
  });
  const entry = {
    label: 'Local xln', access: 'admin' as const, wsUrl: `ws://127.0.0.1:${server.port}/rpc`,
    token: `xlnra1.full.${Date.now() + 3_600_000}.aud.kid.jti.sig`,
  };
  try {
    await expect(validateRemoteRuntimeEntry(entry)).rejects.toThrow('REMOTE_RUNTIME_EMPTY');
    expect((await validateRemoteRuntimeEntry(entry, { awaitsOwner: true })).entityCount).toBe(0);
  } finally {
    await server.stop(true);
  }
});
