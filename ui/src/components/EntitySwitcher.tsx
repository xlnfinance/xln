import { useState, type ReactNode } from 'react';
import { useApp } from '../runtime/store';
import { shortId } from '../runtime/format';
import { useServedEntities } from '../runtime/entities';
import { useSwitchEntity } from '../runtime/open-forms';
import { entityChoice } from './choices';
import { Identicon } from './Identicon';
import { Picker } from './Picker';

/**
 * Whose wallet this is, on every screen, and the way between entities.
 *
 * One runtime serves several entities — one per jurisdiction after boot, plus
 * any the user creates or is granted — and every screen renders from the active
 * one. The trigger names it and says whether it is a hub; picking another
 * re-points the whole wallet. An account or a half-filled payment belongs to
 * the entity we left and waits there.
 */
export function EntitySwitcher({ name, status }: { name: string; status: ReactNode }) {
	const activeEntityId = useApp(s => s.activeEntityId);
	const switchTo = useSwitchEntity();
	const [open, setOpen] = useState(false);
	const entities = useServedEntities(open);
	const active = entities.find(entity => entity.entityId === activeEntityId);

	return (
		<Picker
			label="Active entity"
			choices={entities.map(entity => entityChoice(entity, {
				fact: entity.jurisdiction,
				note: `${shortId(entity.entityId)} · frame #${entity.height.toLocaleString('en-US')}`,
			}))}
			value={activeEntityId}
			onChange={switchTo}
			onOpenChange={setOpen}
			testId="entity-switcher-trigger"
			optionTestId="entity-switcher-entity"
			empty="You have no other entity here yet."
			className="entity-switch"
			placeholder={name}
			face={
				<>
					<Identicon id={activeEntityId ?? ''} />
					<span className="id">
						<span className="n">
							{active?.label || name}
							{active?.isHub ? <span className="chip hub">hub</span> : null}
						</span>
						{status}
					</span>
				</>
			}
		/>
	);
}
