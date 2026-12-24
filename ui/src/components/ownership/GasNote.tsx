import { Link } from 'react-router-dom';
import { nativeGasAsset } from '../../runtime/financial/move';
import { shortId } from '../../runtime/format';

/** The signer that leads the board sends what the directors approved, and pays the network fee for it. */
export function GasNote({ signerId, balance, chainId }: { signerId: string; balance: bigint | null; chainId: number | undefined }) {
	if (balance === null || balance > 0n) return null;
	return (
		<p className="note st-dispute" role="alert" data-testid="ownership-no-gas">
			Your signer {shortId(signerId)} has no {nativeGasAsset(chainId).symbol} for the network fee. Add some in <Link to="/assets">Assets</Link>: a share release or a new board that waits for it is then sent by itself within a minute.
		</p>
	);
}
