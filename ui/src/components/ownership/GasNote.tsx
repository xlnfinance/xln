import { Link } from 'react-router-dom';
import { nativeGasAsset } from '../../runtime/financial/move';
import { shortId } from '../../runtime/format';

/** The signer that leads the board sends what the directors approved, and pays the network fee for it. */
export function GasNote({ signerId, balance, chainId, depository }: {
	signerId: string; balance: bigint | null; chainId: number | undefined; depository: string | undefined;
}) {
	if (balance === null || balance > 0n) return null;
	return (
		<p className="note issue" role="alert" data-testid="ownership-no-gas">
			Your own address {shortId(signerId)} has no {nativeGasAsset(chainId, depository).symbol} for the Jurisdiction fee. Add some in <Link to="/assets">Assets</Link>: what the board has approved is then sent by itself within a minute.
		</p>
	);
}
