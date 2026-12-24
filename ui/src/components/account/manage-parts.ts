import type { AccountView } from '../../runtime/views';

export type ManageTab = 'extend' | 'credit' | 'limits' | 'collateral' | 'token' | 'clauses' | 'dispute' | 'load-testing';

/** The parts of Manage under one set of names: the Account page and the search read them here. */
export const manageParts = ({ label }: Pick<AccountView, 'label'>): Array<{ id: ManageTab; label: string; title: string; words: string }> => [
  { id: 'extend', label: `Credit you give ${label}`, title: `Credit you give ${label}`, words: 'extend credit line limit lend raise lower' },
  { id: 'credit', label: `Credit ${label} gives you`, title: `Credit ${label} gives you`, words: 'request ask credit line limit borrow' },
  { id: 'limits', label: 'Your limits and fee', title: `Your limits and fee · ${label}`, words: 'credit limit cap automatic collateral' },
  { id: 'collateral', label: 'Collateral', title: `Collateral · ${label}`, words: 'cover secure unsecured at risk' },
  { id: 'token', label: 'Add token', title: `Add token · ${label}`, words: 'currency asset' },
  { id: 'clauses', label: 'Clauses', title: `Clauses · ${label}`, words: 'contract subcontract' },
  { id: 'dispute', label: 'Dispute', title: `Dispute · ${label}`, words: 'close account exit leave' },
];

/** Where a part of Manage opens. "all" shows the list of the parts and opens none. */
export const manageHref = (counterpartyId: string, part: ManageTab | 'all', tokenId?: number): string =>
  `/accounts/${counterpartyId}?manage=${part}${tokenId === undefined ? '' : `&token=${tokenId}`}`;
