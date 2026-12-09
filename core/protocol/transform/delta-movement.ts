/** Canonical signed Account delta movement: LEFT pays negative, RIGHT pays positive. */
export function deriveTransferOffdeltaChange(senderIsLeft: boolean, amount: bigint): bigint {
  if (typeof senderIsLeft !== 'boolean') {
    throw new Error(`TRANSFER_SENDER_SIDE_INVALID:${typeof senderIsLeft}`);
  }
  if (typeof amount !== 'bigint') {
    throw new Error(`TRANSFER_AMOUNT_INVALID:${typeof amount}`);
  }
  if (amount < 0n) throw new Error(`TRANSFER_AMOUNT_NEGATIVE:${amount}`);
  return senderIsLeft ? -amount : amount;
}
