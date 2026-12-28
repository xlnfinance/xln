import { useMemo, useState } from 'react';
import { ethers } from 'ethers';
import { formatMoney, parseAmount, shortId } from '../../runtime/format';
import { getTokenMeta } from '../../runtime/token-meta';
import type { AccountView } from '../../runtime/views';

const DETERMINISTIC_DEPLOYER = '0x4e59b44847b379578588920ca78fbf26c0b4956c';
const DEFAULT_SALT = '0x0000000000000000000000000000000000000000000000000000000000000001';

type ClauseTemplate = Readonly<{
	id: string;
	title: string;
	summary: string;
	schema: string;
	initcodeHash: string;
	defaultParamsHex: string;
}>;

const TEMPLATES: readonly ClauseTemplate[] = [
	{
		id: 'piecewise-payoff',
		title: 'PiecewisePayoff · perpetual, option or stop-loss',
		summary: 'Pays the change of a price since the start, up to the limits. An entity that you both name signs the price.',
		schema: 'bytes32 oracleEntity, uint64 expiry, int256 entryPrice, int256 slopeBps',
		initcodeHash: '0x8b4c97e401d26e18f7e9f31d0a9e1a6a9155d6e1d36d19f27a116a9f0c010001',
		defaultParamsHex: '0x00000000000000000000000000000000000000000000000000000000000003e8',
	},
	{
		id: 'call-option',
		title: 'CallOption · the right to buy',
		summary: 'The holder may buy up to an amount at a fixed price before a date. Showing a secret makes the purchase.',
		schema: 'bool writerIsLeft, uint8 baseIdx, uint8 quoteIdx, uint256 baseAmount, uint256 strikeTotal, uint64 expiry',
		initcodeHash: '0x9c1e52a1b40811e02f9d4c3e8a71b6f50983c1d2e4f6a8b0c2d4e6f800020002',
		defaultParamsHex: '0x00000000000000000000000000000000000000000000000000000000b2d05e00',
	},
	{
		id: 'concentrated-curve',
		title: 'ConcentratedCurve · a price range',
		summary: 'Trades at any price between two limits, as an automatic market maker does.',
		schema: 'uint8 addDeltaIndex, uint8 subDeltaIndex, uint128 liquidityL, uint128 sqrtLower, uint128 sqrtUpper',
		initcodeHash: '0x7d3a19f0c2e4b6a890123456789abcdef0123456789abcdef012345600030003',
		defaultParamsHex: '0x0000000000000000000000000000000000000000000000000000000000002710',
	},
];

export function ClausesPanel({ account }: { account: AccountView }) {
	const defaultTemplate = TEMPLATES[0];
	if (!defaultTemplate) throw new Error('CLAUSE_TEMPLATES_EMPTY');
	const [templateId, setTemplateId] = useState<string>(defaultTemplate.id);
	const [salt, setSalt] = useState(DEFAULT_SALT);
	const [paramsHex, setParamsHex] = useState(defaultTemplate.defaultParamsHex);
	const [leftCapText, setLeftCapText] = useState('100');
	const [rightCapText, setRightCapText] = useState('100');
	const template = TEMPLATES.find(item => item.id === templateId) ?? defaultTemplate;
	const token = account.tokens[0];
	const meta = getTokenMeta(token?.tokenId ?? 1);

	const preview = useMemo(() => {
    try {
      return { value: {
        address: ethers.getCreate2Address(DETERMINISTIC_DEPLOYER, salt.trim(), template.initcodeHash).toLowerCase(),
        left: parseAmount(leftCapText, meta.decimals),
        right: parseAmount(rightCapText, meta.decimals),
      }, error: null };
    } catch (error) {
      return { value: null, error: error instanceof Error ? error.message : String(error) };
    }
  }, [salt, template.initcodeHash, leftCapText, rightCapText, meta.decimals]);

	const committedClauses = useMemo(() => {
		const map = account.doc?.state?.subcontracts;
		if (!map) return [];
		return Array.from(map.entries()).map(([id, value]) => ({ id, value }));
	}, [account.doc]);

	return (
		<div className="fade-in" data-testid="clauses-panel">
			<p className="note">
				A clause is a small contract that both of you sign. It costs nothing while you cooperate and reaches the network
				only in a dispute. It can never move more than the limits that you both signed.
			</p>
			<p className="note" role="note" data-testid="clauses-sample-notice">
				Preview only: these templates are read-only samples with no compiled artifact attached. Nothing here deploys or sends a transaction.
			</p>

			{committedClauses.length > 0 ? (
				<div className="card tight" style={{ marginBottom: 12 }} data-testid="clauses-active">
					<h4 className="caps">Clauses in force ({committedClauses.length})</h4>
					{committedClauses.map(({ id, value }) => {
						const rowMeta = 'tokenId' in value && typeof value.tokenId === 'number'
							? getTokenMeta(value.tokenId)
							: meta;
						return (
							<div key={id} className="kv">
								<span className="k mono">{shortId(id, 10, 6)}</span>
								<span className="v mono">
									{'kind' in value ? `${value.kind} · ${formatMoney(value.principal, rowMeta.decimals)} ${rowMeta.symbol}` : shortId(value.transformerAddress, 8, 6)}
								</span>
							</div>
						);
					})}
				</div>
			) : null}

			<div className="field">
				<span className="field-label">Template</span>
				<div className="mode-grid">
					{TEMPLATES.map(item => (
						<button
							key={item.id}
							type="button"
							className={`mode-card${template.id === item.id ? ' active' : ''}`}
							onClick={() => {
								setTemplateId(item.id);
								setParamsHex(item.defaultParamsHex);
							}}
							data-testid={`clause-template-${item.id}`}
						>
							<span className="t">{item.title}</span>
							<span className="s">{item.summary}</span>
						</button>
					))}
				</div>
			</div>

			<div className="field">
				<span className="field-label">Parameters, ABI-encoded</span>
				<p className="note mono" style={{ marginBottom: 6 }}>
					{template.schema}
				</p>
				<input
					className="input mono"
					value={paramsHex}
					onChange={event => setParamsHex(event.target.value)}
					spellCheck={false}
					data-testid="clause-params-hex"
				/>
			</div>

			<div className="field">
				<span className="field-label">The most it can move ({meta.symbol})</span>
				<div className="field-row">
					<input
						className="input"
						placeholder="To the left side"
						inputMode="decimal"
						value={leftCapText}
						onChange={event => setLeftCapText(event.target.value)}
						data-testid="clause-left-cap"
					/>
					<input
						className="input"
						placeholder="To the right side"
						inputMode="decimal"
						value={rightCapText}
						onChange={event => setRightCapText(event.target.value)}
						data-testid="clause-right-cap"
					/>
				</div>
			</div>

			<div className="field">
				<span className="field-label">Salt of the address (CREATE2, 32 bytes)</span>
				<input
					className="input mono"
					value={salt}
					onChange={event => setSalt(event.target.value)}
					spellCheck={false}
					data-testid="clause-salt"
				/>
			</div>

			{preview.value ? <div className="card tight" style={{ marginBottom: 12 }} data-testid="clause-preview">
				<div className="kv">
					<span className="k">Example address of the contract</span>
					<span className="v mono" data-testid="clause-create2-address">
						{shortId(preview.value.address, 10, 8)}
					</span>
				</div>
				<div className="kv">
					<span className="k">The most it can move (left / right)</span>
					<span className="v num">
						+{formatMoney(preview.value.left, meta.decimals)} / −{formatMoney(preview.value.right, meta.decimals)} {meta.symbol}
					</span>
				</div>
				<div className="kv">
					<span className="k">Jurisdiction fee while you cooperate</span>
					<span className="v num">none</span>
				</div>
			</div> : <p role="alert">{preview.error}</p>}
		</div>
	);
}
