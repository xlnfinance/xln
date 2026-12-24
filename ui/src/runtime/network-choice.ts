import type { ServedEntity } from './entities';

/** `entityId` is the wallet that opens. Without one the network either has no wallet of this person or does not run yet. */
export type NetworkChoice = { name: string; state: 'wallet' | 'none' | 'closed'; entityId?: string; label?: string };

/**
 * Every network once: those that run first, then those that are only announced. On the network of the Entity on the
 * screen that Entity stays. On another one the person's own wallet comes before a company or a hub they also serve.
 */
export function networkChoices({ connected, published, entities, activeEntityId, isCompany }: {
  connected: readonly string[];
  published: readonly { name: string; open: boolean }[];
  entities: readonly ServedEntity[];
  activeEntityId: string | null;
  isCompany: (entityId: string) => boolean;
}): NetworkChoice[] {
  const held = entities.map(entity => entity.jurisdiction).filter(Boolean);
  const running = [...new Set([...published.filter(network => network.open).map(network => network.name), ...connected, ...held])];
  const closed = published.filter(network => !network.open && !running.includes(network.name));
  return [
    ...running.map((name): NetworkChoice => {
      const here = entities.filter(entity => entity.jurisdiction === name);
      const wallet = here.find(entity => entity.entityId === activeEntityId)
        ?? here.find(entity => !entity.isHub && !isCompany(entity.entityId)) ?? here[0];
      return wallet ? { name, state: 'wallet', entityId: wallet.entityId, label: wallet.label } : { name, state: 'none' };
    }),
    ...closed.map(({ name }): NetworkChoice => ({ name, state: 'closed' })),
  ];
}
