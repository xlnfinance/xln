import { resolve } from 'node:path';
import { createAgentPayer } from '../../core/node/api/payments/agent-sdk';
import { safeStringify } from '../../core/protocol/serialization';
import { paymentIntentStore } from '../../cli/lib/agent-payments/intent-store';
import { connectParticipant } from '../../cli/scripts/agent-payments/connection';

const payer = await connectParticipant('H2');
const peer = await connectParticipant('H3');
const persistence = paymentIntentStore(resolve(process.env['XLN_AGENT_STORE'] ?? 'db/dev/agent-a2a.sqlite'));

try {
  const client = createAgentPayer({
    adapter: payer.adapter,
    entityId: payer.entityId,
    signerId: payer.signerId,
    intents: persistence.store,
  });

  const receipt = await client.payAgent({
    commandId: process.env['XLN_AGENT_ORDER_ID'] ?? `a2a-transfer-${Date.now()}`,
    targetEntityId: peer.entityId,
    tokenId: 1,
    amount: process.env['XLN_AGENT_AMOUNT'] ?? '1000000',
    maxDebit: process.env['XLN_AGENT_MAX_DEBIT'] ?? '1050000',
  });

  console.log(safeStringify(receipt));
} finally {
  payer.adapter.disconnect();
  peer.adapter.disconnect();
  persistence.close();
}
