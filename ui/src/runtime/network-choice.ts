import type { ServedEntity } from './entities';

/** `entityId` is the wallet that opens. Without one the network either has no wallet of this person or does not run yet. */
export type NetworkChoice = { name: string; state: 'wallet' | 'none' | 'closed'; entityId?: string; label?: string };

/**
 * Every network once: the ones where this person has a wallet, then the others that run, then those that are only
 * announced. On the network of the Entity on the screen that Entity stays. On another one the person's own wallet comes
 * before a company or a hub they also serve.
 */
export function networkChoices({ connected, published, entities, activeEntityId, isCompany }: {
  connected: Iterable<string>;
  published: Iterable<{ name: string; open: boolean }>;
  entities: readonly ServedEntity[];
  activeEntityId: string | null;
  isCompany: (entityId: string) => boolean;
}): NetworkChoice[] {
  const wallets = new Map<string, ServedEntity>();
  const rank = (entity: ServedEntity): number =>
    entity.entityId === activeEntityId ? 0 : entity.isHub || isCompany(entity.entityId) ? 2 : 1;
  for (const entity of entities) {
    const known = wallets.get(entity.jurisdiction);
    if (entity.jurisdiction && (!known || rank(entity) < rank(known))) wallets.set(entity.jurisdiction, entity);
  }
  const names = new Map([...published].map(({ name, open }) => [name, open]));
  for (const name of [...connected, ...wallets.keys()]) names.set(name, true);
  const order = { wallet: 0, none: 1, closed: 2 };
  return [...names]
    .map(([name, open]): NetworkChoice => {
      const wallet = wallets.get(name);
      return wallet ? { name, state: 'wallet', entityId: wallet.entityId, label: wallet.label } : { name, state: open ? 'none' : 'closed' };
    })
    .sort((left, right) => order[left.state] - order[right.state]);
}
