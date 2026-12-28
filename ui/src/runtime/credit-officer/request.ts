import { decodeCreditRequest, type CreditRequest } from '@xln/core/node/orchestrator/credit-officer/proof';

function solve(request: CreditRequest, bits: number): Promise<CreditRequest> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./proof.worker.ts', import.meta.url), { type: 'module' });
    const timer = setTimeout(() => {
      worker.terminate();
      reject(new Error('Credit proof timed out'));
    }, 60_000);
    const finish = () => {
      clearTimeout(timer);
      worker.terminate();
    };
    worker.onerror = event => {
      finish();
      reject(new Error(event.message));
    };
    worker.onmessage = (event: MessageEvent<{ request?: unknown; error?: string }>) => {
      finish();
      try {
        if (event.data.error) throw new Error(event.data.error);
        resolve(decodeCreditRequest(event.data.request));
      } catch (cause) {
        reject(cause);
      }
    };
    worker.postMessage({ request, bits });
  });
}

/** Disabled officers leave manual bank governance available. Enabled but
 * unreachable officers fail visibly; a failed proof never submits a draw. */
export async function requestCreditFacility(
  input: {
    hubEntityId: string;
    borrowerEntityId: string;
    tokenId: number;
    amount: bigint;
    termId: '1h' | '1d' | '1m';
  },
  notice: (text: string) => void,
  transport: {
    getJson: (path: string, params: Record<string, string>) => Promise<Record<string, unknown>>;
    postJson: (path: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>;
    assertCurrent?: (() => void) | undefined;
    solveProof?: ((request: CreditRequest, bits: number) => Promise<CreditRequest>) | undefined;
  },
): Promise<boolean> {
  const status = await transport.getJson('/api/credit-officer/status', {});
  transport.assertCurrent?.();
  if (status['enabled'] === false) return false;
  const params = { ...input, amount: input.amount.toString(), tokenId: String(input.tokenId) };
  const challenge = await transport.getJson('/api/credit-officer/challenge', params);
  transport.assertCurrent?.();
  if (typeof challenge['day'] !== 'string' || typeof challenge['bits'] !== 'number')
    throw new Error('Invalid credit challenge');
  notice('Computing proof of work for this borrowing request…');
  const proof = await (transport.solveProof ?? solve)(
    decodeCreditRequest({ ...input, amount: input.amount.toString(), day: challenge['day'], nonce: '0' }),
    challenge['bits'],
  );
  transport.assertCurrent?.();
  notice('Credit officer is checking committed account history…');
  const decision = await transport.postJson('/api/credit-officer/approve', proof);
  transport.assertCurrent?.();
  // The signed request still goes to the bank for a person to decide. No automatic grant will arrive.
  if (decision['success'] === true && decision['approved'] === false && decision['reason'] === 'FACILITY_REVOKED') return false;
  if (decision['approved'] !== true) throw new Error(`Credit officer denied: ${String(decision['reason'])}`);
  notice('Credit officer submitted approval. Waiting for hub commitment…');
  return true;
}
