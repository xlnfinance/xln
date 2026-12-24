import type { ServedEntity } from './entities';

export type EntityKind = 'Hub' | 'Company' | 'Personal';
export type EntityRow = {
  entity: ServedEntity;
  /** The label without the network, which stands in the heading of the group. */
  name: string;
  kind: EntityKind;
  /** The signer of the personal Entity above it signs for this company too. */
  nested: boolean;
  /** Other networks where the same wallet has its personal Entity. */
  also: string[];
};

/** A wallet names its Entity on every network "<wallet> <network>". */
const ownName = ({ label, jurisdiction }: ServedEntity): string => {
  const end = ` ${jurisdiction}`;
  return jurisdiction && label.endsWith(end) && label.length > end.length ? label.slice(0, -end.length) : label;
};

/**
 * The Entities of this wallet by network: the network of the active one first, and inside a network each company under
 * the personal Entity whose signer is on its board. The order of the given list is kept otherwise.
 */
export function entityRows(
  entities: readonly ServedEntity[],
  activeEntityId: string | null,
  isNumbered: (entityId: string) => boolean,
): EntityRow[] {
  const rows = entities.map(entity => ({
    entity,
    name: ownName(entity),
    kind: entity.isHub ? 'Hub' as const : isNumbered(entity.entityId) ? 'Company' as const : 'Personal' as const,
  }));
  const networksOf = new Map<string, string[]>();
  for (const { entity, name, kind } of rows) {
    if (kind === 'Personal' && name !== entity.label) networksOf.set(name, [...(networksOf.get(name) ?? []), entity.jurisdiction]);
  }
  const current = entities.find(entity => entity.entityId === activeEntityId)?.jurisdiction;
  const networks = [...new Set(entities.map(entity => entity.jurisdiction))]
    .sort((left, right) => Number(right === current) - Number(left === current) || left.localeCompare(right, undefined, { numeric: true }));
  return networks.flatMap(network => {
    const here = rows.filter(row => row.entity.jurisdiction === network);
    const companies = new Map<string, typeof here>();
    for (const row of here) {
      if (row.kind === 'Company') companies.set(row.entity.signerId, [...(companies.get(row.entity.signerId) ?? []), row]);
    }
    const placed: EntityRow[] = [];
    for (const row of here) {
      if (row.kind === 'Company') continue;
      const also = row.kind === 'Personal' && row.name !== row.entity.label
        ? [...new Set(networksOf.get(row.name))].filter(name => name !== network)
        : [];
      placed.push({ ...row, nested: false, also });
      if (row.kind !== 'Personal') continue;
      for (const company of companies.get(row.entity.signerId) ?? []) placed.push({ ...company, nested: true, also: [] });
      companies.delete(row.entity.signerId);
    }
    for (const rest of companies.values()) for (const company of rest) placed.push({ ...company, nested: false, also: [] });
    return placed;
  });
}

/** "2 of 3 must sign". Null: one signer decides alone, or the seats weigh differently and a count would mislead. */
export function boardRule(board: { threshold: bigint; validators: readonly string[]; shares: Readonly<Record<string, bigint>> }): string | null {
  const [weight, ...others] = board.validators.map(validator => board.shares[validator] ?? 0n);
  if (!weight || others.length === 0 || others.some(share => share !== weight)) return null;
  return `${(board.threshold + weight - 1n) / weight} of ${board.validators.length} must sign`;
}
