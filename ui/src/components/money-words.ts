/**
 * The names of the two parts of a balance in an Account, and what each one means. Every screen takes them from here.
 * Checked against `_applyAccountDelta` and `_settleShortfall` in Depository.sol: a dispute pays the collateral first,
 * then the free Reserve of the side that owes, and records the rest as its debt.
 */
export const MONEY_WORDS = { collateralized: 'Collateralized', unsecured: 'Unsecured', network: 'Secured on the network' } as const;

export type MoneyWord = keyof typeof MONEY_WORDS;

/** The other side of the balance. Without it the balance covers several Accounts. */
export type OtherSide = { label: string; isHub: boolean; disputed?: boolean };

export function moneyMeaning(word: MoneyWord, other?: OtherSide): string {
  const who = other?.label ?? 'the other side';
  if (word === 'network') {
    return 'Your External on-chain money, your Reserve and the collateralized part of your Accounts. It does not depend on a promise of anybody.';
  }
  if (word === 'collateralized') {
    return `Locked in the contract for ${other ? 'this Account' : 'your Accounts'}. A dispute pays it to your Reserve by the last balance you both signed, even if ${who} stops answering.`;
  }
  return [
    other ? `${who} owes you this, and both of you signed it.` : 'The other sides of your Accounts owe you this, and both sides signed it.',
    other?.disputed ? 'The Account is frozen by a dispute.'
      : `You can spend it, except savings, through ${other ? `the Account while ${who} is online` : 'an Account while its other side is online'}.`,
    `${other?.disputed ? 'At its end the' : `Only if ${who} stops paying: you open a dispute, the`} contract pays from what ${who} has free in Reserve, and what is missing stays ${other ? `the debt of ${who}` : 'their debt'} to you.`,
    ...(other && (!other.isHub || other.disputed) ? [] : [other ? 'Ask for collateral to secure it.' : 'You can ask a hub for collateral to secure it.']),
  ].join(' ');
}
