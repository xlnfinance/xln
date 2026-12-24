import { useNavigate } from 'react-router-dom';
import type { EntityState } from '@xln/core/entity/types';
import { switchActiveEntity } from '../../runtime/entities';
import { boardNotices } from '../../runtime/financial/boardroom-view';
import type { WalletView } from '../../runtime/views';

/** Stands above every screen, because the director whose vote is missing may be looking at another company. */
export function BoardNotice({ wallet, board }: { wallet: WalletView; board: Pick<EntityState, 'config' | 'proposals'> }) {
	const navigate = useNavigate();
	const lines = boardNotices(wallet, board);
	if (lines.length === 0) return null;
	return (
		<div role="status" data-testid="board-notice">
			{lines.map(({ entityId, text, button }) => (
				<p key={text} className="state st-inflight">
					{text}
					{button ? (
						<button type="button" className="btn quiet sm" onClick={() => { switchActiveEntity(entityId); navigate('/ownership'); }}>
							{button}
						</button>
					) : null}
				</p>
			))}
		</div>
	);
}
