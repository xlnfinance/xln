import { shortId } from '../runtime/format';
import { useApp } from '../runtime/store';
import { getTokenMeta, type TokenCatalogEntry, type TokenMeta } from '../runtime/token-meta';
import type { AccountView } from '../runtime/views';
import { EntityMark, TokenMark } from './Marks';
import type { Choice } from './Picker';

const MARK = 28;

/** The tokens of one network as rows of a picker. Without a catalog it is the network of the active Entity. */
export const tokenChoices = (
  ids: readonly number[],
  catalog?: readonly TokenCatalogEntry[],
  more?: (tokenId: number, meta: TokenMeta) => Pick<Choice<number>, 'fact' | 'refused'>,
): Choice<number>[] => {
  const { externalWallet, tokenCatalog } = useApp.getState();
  const addresses = !catalog || catalog === tokenCatalog ? externalWallet?.rows : undefined;
  return ids.map(tokenId => {
    const meta = getTokenMeta(tokenId, catalog);
    return {
      id: tokenId,
      mark: <TokenMark tokenId={tokenId} catalog={catalog} size={MARK} />,
      name: meta.verified ? meta.symbol : `Token #${tokenId}`,
      note: meta.verified ? meta.name : 'Not confirmed by the network yet',
      find: addresses?.find(row => row.tokenId === tokenId)?.address,
      ...more?.(tokenId, meta),
    };
  });
};

/** Entities as rows of a picker: hubs, people, companies. The search finds each by its full Entity id. */
export const entityChoice = (
  entity: { entityId: string; label: string; isHub?: boolean | undefined; jurisdiction?: string | undefined },
  more?: Pick<Choice<string>, 'note' | 'fact' | 'refused'>,
): Choice<string> => ({
  id: entity.entityId,
  mark: <EntityMark id={entity.entityId} hub={entity.isHub} network={entity.jurisdiction} />,
  name: entity.label,
  note: shortId(entity.entityId),
  ...more,
});

/** The Accounts of this wallet, by who stands on the other side. */
export const accountChoices = (
  accounts: readonly AccountView[],
  more?: (account: AccountView) => Pick<Choice<string>, 'note' | 'fact' | 'refused'>,
): Choice<string>[] =>
  accounts.map(account => entityChoice({ entityId: account.counterpartyId, label: account.label, isHub: account.isHub }, {
    ...(account.disputed ? { note: `In dispute · ${shortId(account.counterpartyId)}` } : {}),
    ...more?.(account),
  }));
