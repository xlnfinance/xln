import { useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useApp } from '../runtime/store';
import { switchActiveEntity, useServedEntities } from '../runtime/entities';
import { shortId } from '../runtime/format';
import { entityChoice } from './choices';
import { Identicon } from './Identicon';
import { Picker } from './Picker';

/**
 * The identity block on Home and Desk, and the way between entities.
 *
 * One runtime serves several entities — one per jurisdiction after boot, plus
 * any the user creates or is granted — and every screen renders from the active
 * one. The trigger names it and says whether it is a hub; picking another
 * re-points the whole wallet and returns to Home, because the flow-scoped
 * routes (an account, a half-filled payment) belong to the entity we left.
 */
export function EntitySwitcher({ name, status }: { name: string; status: ReactNode }) {
	const activeEntityId = useApp(s => s.activeEntityId);
	const navigate = useNavigate();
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
			onChange={entityId => {
				switchActiveEntity(entityId);
				navigate('/');
			}}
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
