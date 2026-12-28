import { RuntimeAdapterError } from '../../api/runtime-adapter/errors';
import type { RuntimeAdapter } from '../../api/runtime-adapter/types';
import { CreditLedger } from './ledger';
import { creditDifficulty, creditUsd, scoreCredit } from './policy';
import { creditDay, decodeCreditRequest, proofDigest, validCreditProof, type CreditRequest } from './proof';
import { readCreditEvidence } from './runtime';

/** Longer than the 15 seconds that the adapter waits for one answer, so a command without an answer is sent again. */
const COMMAND_WAIT_MS = 20_000;
const COMMAND_RETRY_MS = 250;
/** With this wait before it, even a command that was sent twice is answered while the proxy still listens. */
const TURN_WAIT_MS = 15_000;

/** A Hub refuses a command while the one before it is not on disk yet, and an answer can get lost. The Hub takes the
 * same command only once, so send it again. Without that, all later commands would carry a number already used. */
const sendInTurn = async (send: () => Promise<unknown>): Promise<void> => {
  const deadline = Date.now() + COMMAND_WAIT_MS;
  for (;;) {
    try {
      await send();
      return;
    } catch (error) {
      if (!(error instanceof RuntimeAdapterError) || !error.retryable || Date.now() >= deadline) throw error;
      await Bun.sleep(COMMAND_RETRY_MS);
    }
  }
};

export class CreditOfficer {
  /** The last request of each Hub. Requests wait for each other: every decision needs the one before it. */
  private turns = new Map<RuntimeAdapter, Promise<unknown>>();
  constructor(
    private ledger: CreditLedger,
    private adapters: ReadonlyMap<string, RuntimeAdapter>,
  ) {}

  async decide(value: unknown) {
    const now = Date.now();
    // Anyone can send a request without work. It leaves a log line of the HTTP handler, never a stored row.
    const { request, usd, adapter } = this.admit(value, now);
    try {
      return await this.takeTurn(request, usd, adapter, now);
    } catch (cause) {
      this.ledger.audit({
        creditOfficer: 'denied',
        request,
        now,
        error: cause instanceof Error ? cause.message : String(cause),
      });
      throw cause;
    }
  }

  private admit(value: unknown, now: number) {
    const request = decodeCreditRequest(value);
    const adapter = this.adapters.get(request.hubEntityId);
    if (!adapter) throw new Error('WRONG_HUB');
    const usd = creditUsd(request.tokenId, BigInt(request.amount));
    if (!validCreditProof(request, request.hubEntityId, now, creditDifficulty(usd))) throw new Error('INVALID_PROOF');
    return { request, usd, adapter };
  }

  private takeTurn(request: CreditRequest, usd: bigint, adapter: RuntimeAdapter, now: number) {
    const before = this.turns.get(adapter) ?? Promise.resolve();
    const turn = before.then(() => this.approve(request, usd, adapter, now));
    // The failure goes to the person who asked. The next request takes its turn all the same.
    this.turns.set(adapter, turn.then(() => undefined, () => undefined));
    return turn;
  }

  private async approve(request: CreditRequest, usd: bigint, adapter: RuntimeAdapter, askedAt: number) {
    const now = Date.now();
    // Nobody hears an answer after the proxy gave up, and an approval ends with the day of its proof.
    if (now - askedAt > TURN_WAIT_MS || request.day !== creditDay(now)) throw new Error('OFFICER_BUSY');
    // Fail before reading or recording when the Hub cannot accept commands, so quota and PoW nonce are never burned.
    if (!adapter.commandReady || adapter.nextCommandSequence === null) throw new Error('HUB_COMMAND_UNAVAILABLE');
    const evidence = await readCreditEvidence(adapter, request, now, this.ledger);
    const decidedAt = Date.now();
    if (decidedAt - askedAt > TURN_WAIT_MS || request.day !== creditDay(decidedAt)) throw new Error('OFFICER_BUSY');
    if (evidence.terms.expiresAt <= decidedAt) throw new Error('BANK_TERMS_UNAVAILABLE');
    const commandSequence = adapter.nextCommandSequence;
    if (!adapter.commandReady || commandSequence === null) throw new Error('HUB_COMMAND_UNAVAILABLE');
    const { spentUsd } = evidence;
    const hubSpentUsd = this.ledger.hubSpent(request);
    const score = scoreCredit(request, evidence.facts, spentUsd, hubSpentUsd);
    const audit = { request, now: decidedAt, ...evidence, hubSpentUsd, score };
    const facilityUsd = creditUsd(request.tokenId, evidence.maxPrincipal);
    this.ledger.record(request, { approved: score.approved, usd, facilityUsd, spentUsd, hubSpentUsd }, audit);
    this.ledger.audit({ creditOfficer: 'decision', ...audit });
    if (!score.approved) return { success: true, approved: false, reason: score.reason };
    const expiresAt = Math.min(evidence.terms.expiresAt, Date.parse(`${request.day}T00:00:00Z`) + 86_400_000);
    const data = {
      borrowerEntityId: request.borrowerEntityId,
      tokenId: request.tokenId,
      termId: request.termId,
      maxPrincipal: evidence.maxPrincipal,
      expiresAt,
      expectedJNonce: evidence.jNonce,
    };
    const commandId = `credit-${Buffer.from(proofDigest(request)).toString('hex')}`;
    await sendInTurn(() =>
      adapter.send(
        {
          runtimeTxs: [],
          entityInputs: [
            {
              entityId: request.hubEntityId,
              signerId: evidence.signerId,
              entityTxs: [{ type: 'lendingApprove', data }],
            },
          ],
        },
        { commandId, commandSequence },
      ),
    );
    this.ledger.audit({ creditOfficer: 'submitted', request, commandId, expiresAt });
    return { success: true, approved: true, reason: 'APPROVAL_SUBMITTED', expiresAt, commandId };
  }
}
