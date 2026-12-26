import { useMemo, useState, type ReactNode } from 'react';
import { useApp } from '../runtime/store';
import { useServedEntities } from '../runtime/entities';
import { entityRows } from '../runtime/entity-rows';
import { isNumbered } from '../runtime/financial/ownership';
import { useSwitchEntity } from '../runtime/open-forms';
import { entityChoice } from './choices';
import { EntityBalance, EntityNote } from './EntityFacts';
import { Identicon } from './Identicon';
import { NetworkMark } from './Marks';
import { Picker } from './Picker';

/**
 * Whose wallet this is, on every screen, and the way between entities.
 *
 * One runtime serves several entities — one per jurisdiction after boot, plus
 * any the user creates or is granted — and every screen renders from the active
 * one. The list stands by network, companies under the person who signs for
 * them. The trigger names it and says whether it is a hub; picking another
 * re-points the whole wallet. An account or a half-filled payment belongs to
 * the entity we left and waits there.
 */
export function EntitySwitcher({ name, status }: { name: string; status: ReactNode }) {
	const activeEntityId = useApp(s => s.activeEntityId);
	const switchTo = useSwitchEntity();
	const [open, setOpen] = useState(false);
	const entities = useServedEntities(open);
	const choices = useMemo(() => entityRows(entities, activeEntityId, isNumbered).map(row => {
		const { entityId, isHub, jurisdiction, label, height } = row.entity;
		return entityChoice({ entityId, isHub, label: row.name }, {
			noteTail: <EntityNote row={row} />,
			fact: <EntityBalance row={row} />,
			nested: row.nested,
			find: `${label} ${row.kind} ${jurisdiction}`,
			title: `${entityId} · frame #${height.toLocaleString('en-US')}`,
			group: { id: jurisdiction, name: jurisdiction || 'No Jurisdiction', mark: <NetworkMark name={jurisdiction} size={20} /> },
		});
	}), [entities, activeEntityId]);
	const active = entities.find(entity => entity.entityId === activeEntityId);

	return (
		<Picker
			label="Active entity"
			choices={choices}
			value={activeEntityId}
			onChange={switchTo}
			onOpenChange={setOpen}
			testId="entity-switcher-trigger"
			optionTestId="entity-switcher-entity"
			wide
			hint="Balances: Accounts and Reserve, without External on-chain"
			empty="You have no other entity here yet."
			className="entity-switch"
			placeholder={name}
			face={
				<>
					<Identicon id={activeEntityId ?? ''} />
					<span className="id">
						<span className="n">
							<span title={active?.label || name}>{active?.label || name}</span>
							{active?.isHub ? <span className="chip hub">hub</span> : null}
						</span>
						{status}
					</span>
				</>
			}
		/>
	);
}
