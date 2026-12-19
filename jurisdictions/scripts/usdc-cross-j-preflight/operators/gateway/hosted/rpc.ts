import assert from 'node:assert/strict';
import { preflightRpcError } from '../../../provider';
import { safeStringify } from '../../../../../../core/protocol/serialization';
import { readRpcProxyRequest } from '../../../../../../core/api/server/rpc/proxy-safety';
import { createHostedWriter } from './writer';
import { createRefundWriter } from './refund/writer';
import type { RefundInput } from './refund/plan';
import type { Scope } from './authority';

type Writer = Pick<Awaited<ReturnType<typeof createHostedWriter>>, 'submit' | 'digest'>;

// Only an isolated signed write is eligible. A read packet continues to
// the read-only Gateway. Never forward the original body after a write.
async function publishHostedRequest(writer: Writer, chainId: number, request: Request) {
  const packet = await readRpcProxyRequest(request);
  if (packet.calls.length === 1 && packet.calls[0]!.method === 'xln_executionAuthority') {
    const answer = { id: packet.calls[0]!.id, jsonrpc: '2.0', result: writer.digest() };
    return Response.json(packet.batch ? [answer] : answer);
  }
  assert.equal(packet.forbiddenMethod, null);
  const write = packet.calls.find(c => c.method === 'eth_sendRawTransaction');
  if (!write) return;
  assert.equal(packet.calls.length, 1, 'Isolate the signed operation from all other RPC calls');
  assert(Array.isArray(write.params) && write.params.length === 1 && typeof write.params[0] === 'string');
  const hash = await writer.submit(chainId, write.params[0]);
  const answer = { id: write.id, jsonrpc: '2.0', result: hash };
  return Response.json(packet.batch ? [answer] : answer);
}

// A trusted controller can bind one writer in the Gateway process. No CLI flag,
// RPC message or review file enables it. Other execution grants are exclusive.
export function hostedGate(otherWriters: number) {
  let connected: Writer | undefined;
  let opened = false;
  return {
    async open(scope: Scope, profile: 'sepolia' | 'anvil-backing') {
      assert(!opened && otherWriters === 0, 'Gateway already has an execution authority');
      opened = true;
      const writer = await createHostedWriter(scope, profile);
      connected = writer;
      return writer;
    },
    async openRefund(scope: Scope, input: RefundInput) {
      assert(!opened && otherWriters === 0, 'Gateway already has an execution authority');
      opened = true;
      const writer = await createRefundWriter(scope, input);
      connected = writer;
      return writer;
    },
    connected: () => Boolean(connected),
    async answer(chainId: number, url: string, payload: unknown, calls: readonly { id: unknown }[]) {
      assert(connected, 'No Hosted publisher');
      const request = new Request(url, { method: 'POST', body: safeStringify(payload) });
      try {
        const reply = await publishHostedRequest(connected, chainId, request);
        assert(reply, 'Expected a write or an execution authority query');
        return reply;
      } catch (error) {
        process.stderr.write(`USDC_HOSTED_PUBLICATION_REJECTED:${error instanceof Error ? error.name : 'unknown'}\n`);
        const refused = calls.map(({ id }) => ({ id, jsonrpc: '2.0', error: preflightRpcError(error) }));
        return Response.json(Array.isArray(payload) ? refused : refused[0]);
      }
    },
  };
}
