<script lang="ts">
	export type LayerKey = 'account' | 'entity' | 'jurisdiction';

	let {
		active = 'account',
		onSelect = (_layer: LayerKey) => {},
	}: {
		active?: LayerKey;
		onSelect?: (layer: LayerKey) => void;
	} = $props();
</script>

<div
	class="cutaway-wrap"
	role="img"
	aria-label="XLN Banking Hub-and-Spoke topology, Bilateral Account structure, and sleeping Jurisdiction settlement court"
>
	<svg viewBox="0 0 700 540" class="cutaway-svg" xmlns="http://www.w3.org/2000/svg">
		<defs>
			<marker id="bl-arrow-emerald" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
				<path d="M 1 1 L 9 5 L 1 9 z" fill="#0c5c3e" />
			</marker>
			<marker id="bl-arrow-ink" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
				<path d="M 1 1 L 9 5 L 1 9 z" fill="#4b5563" />
			</marker>
		</defs>

		<!-- =========================================================
		     ZONE 1 (TOP): BANKING HUB-AND-SPOKE CLEARING TOPOLOGY
		     ========================================================= -->
		<g
			class="zone"
			class:selected={active === 'entity'}
			role="button"
			tabindex="0"
			onclick={() => onSelect('entity')}
			onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') onSelect('entity'); }}
		>
			<rect
				x="16"
				y="16"
				width="668"
				height="208"
				fill={active === 'entity' ? '#edf4f0' : '#ffffff'}
				stroke={active === 'entity' ? '#0c5c3e' : '#0f1720'}
				stroke-width={active === 'entity' ? '2' : '1.25'}
			/>
			<!-- Zone Header Bar -->
			<rect x="16" y="16" width="668" height="28" fill={active === 'entity' ? '#0c5c3e' : '#0f1720'} />
			<text x="28" y="34" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11" font-weight="700" letter-spacing="0.06em" fill="#f5f6f3">
				02 · BANKING HUB-AND-SPOKE NETWORK (ENTITIES)
			</text>
			<text x="672" y="34" text-anchor="end" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="10" fill="#cbd5e1">
				NO GLOBAL BROADCAST · BILATERAL HOPS ONLY
			</text>

			<!-- Spoke edges (Left Clients -> Hub 1) -->
			<line x1="126" y1="86" x2="240" y2="128" stroke="#0c5c3e" stroke-width="2.5" marker-end="url(#bl-arrow-emerald)" />
			<line x1="126" y1="138" x2="238" y2="138" stroke="#64748b" stroke-width="1.3" stroke-dasharray="4 3" />
			<line x1="126" y1="186" x2="240" y2="148" stroke="#64748b" stroke-width="1.3" stroke-dasharray="4 3" />

			<!-- Interbank Hub-to-Hub bilateral trunk (Hub 1 <-> Hub 2) -->
			<line x1="336" y1="138" x2="432" y2="138" stroke="#0c5c3e" stroke-width="3" marker-end="url(#bl-arrow-emerald)" />
			<rect x="352" y="114" width="66" height="17" fill="#ffffff" stroke="#0c5c3e" stroke-width="1" />
			<text x="385" y="126" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="9" font-weight="700" fill="#0c5c3e">
				INTERBANK
			</text>

			<!-- Market Maker bilateral liquidity edge (MM <-> Hubs) -->
			<line x1="364" y1="86" x2="310" y2="112" stroke="#1c3557" stroke-width="1.4" stroke-dasharray="3 3" />
			<line x1="406" y1="86" x2="462" y2="112" stroke="#1c3557" stroke-width="1.4" stroke-dasharray="3 3" />

			<!-- Spoke edges (Hub 2 -> Right Clients) -->
			<line x1="534" y1="128" x2="574" y2="96" stroke="#0c5c3e" stroke-width="2.5" marker-end="url(#bl-arrow-emerald)" />
			<line x1="534" y1="148" x2="574" y2="180" stroke="#64748b" stroke-width="1.3" stroke-dasharray="4 3" />

			<!-- Left Spoke Nodes -->
			<rect x="32" y="68" width="94" height="32" fill="#ffffff" stroke="#0c5c3e" stroke-width="1.75" />
			<text x="79" y="83" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="10.5" font-weight="700" fill="#0f1720">ALICE</text>
			<text x="79" y="95" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="8.5" fill="#0c5c3e">SPOKE · PAYER</text>

			<rect x="32" y="122" width="94" height="30" fill="#f8faf9" stroke="#64748b" stroke-width="1" />
			<text x="79" y="136" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="10" font-weight="600" fill="#334155">OTC DESK</text>
			<text x="79" y="147" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="8" fill="#64748b">SPOKE · ENTITY</text>

			<rect x="32" y="170" width="94" height="30" fill="#f8faf9" stroke="#64748b" stroke-width="1" />
			<text x="79" y="184" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="10" font-weight="600" fill="#334155">MERCHANT</text>
			<text x="79" y="195" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="8" fill="#64748b">SPOKE · ENTITY</text>

			<!-- Market Maker Node -->
			<rect x="334" y="56" width="102" height="30" fill="#e8eef5" stroke="#1c3557" stroke-width="1.25" />
			<text x="385" y="70" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="9.5" font-weight="700" fill="#1c3557">MARKET MAKER</text>
			<text x="385" y="81" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="8" fill="#334155">SWAP / FX LIQUIDITY</text>

			<!-- Hub 1 (Bank A) -->
			<rect x="242" y="110" width="94" height="56" fill="#0f1720" stroke="#0c5c3e" stroke-width="2" />
			<text x="289" y="131" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11.5" font-weight="700" fill="#ffffff">HUB 1</text>
			<text x="289" y="146" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="8.5" fill="#86efac">CLEARING BANK</text>
			<text x="289" y="159" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="8" fill="#94a3b8">HANKO QUORUM</text>

			<!-- Hub 2 (Bank B) -->
			<rect x="438" y="110" width="96" height="56" fill="#0f1720" stroke="#0c5c3e" stroke-width="2" />
			<text x="486" y="131" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11.5" font-weight="700" fill="#ffffff">HUB 2</text>
			<text x="486" y="146" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="8.5" fill="#86efac">CLEARING BANK</text>
			<text x="486" y="159" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="8" fill="#94a3b8">EVM + TRON</text>

			<!-- Right Spoke Nodes -->
			<rect x="578" y="76" width="92" height="34" fill="#ffffff" stroke="#0c5c3e" stroke-width="1.75" />
			<text x="624" y="92" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="10.5" font-weight="700" fill="#0f1720">BOB</text>
			<text x="624" y="104" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="8.5" fill="#0c5c3e">SPOKE · PAYEE</text>

			<rect x="578" y="166" width="92" height="32" fill="#f8faf9" stroke="#64748b" stroke-width="1" />
			<text x="624" y="181" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="9.5" font-weight="600" fill="#334155">PAYOUT DESK</text>
			<text x="624" y="192" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="8" fill="#64748b">SPOKE · ENTITY</text>

			<!-- Highlighted spoke callout badge -->
			<circle cx="182" cy="107" r="6" fill="#0c5c3e" stroke="#ffffff" stroke-width="2" />
			<text x="385" y="212" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="9.5" fill="#4b5563">
				Route: Alice → Hub 1 → Hub 2 → Bob · Every link is a private bilateral Account (2 signatures, $0 gas)
			</text>
		</g>

		<!-- Zoom connector from Alice–Hub 1 spoke into Zone 2 Account Anatomy -->
		<path d="M 182 113 L 182 224 L 40 248" fill="none" stroke="#0c5c3e" stroke-width="1.25" stroke-dasharray="3 3" />
		<path d="M 182 224 L 660 248" fill="none" stroke="#0c5c3e" stroke-width="1.25" stroke-dasharray="3 3" />
		<rect x="242" y="227" width="216" height="17" fill="#0c5c3e" />
		<text x="350" y="239" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="9" font-weight="700" letter-spacing="0.06em" fill="#ffffff">
			ZOOM: INSIDE ONE BILATERAL ACCOUNT
		</text>

		<!-- =========================================================
		     ZONE 2 (MIDDLE): BILATERAL ACCOUNT LEDGER STRUCTURE
		     ========================================================= -->
		<g
			class="zone"
			class:selected={active === 'account'}
			role="button"
			tabindex="0"
			onclick={() => onSelect('account')}
			onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') onSelect('account'); }}
		>
			<rect
				x="16"
				y="248"
				width="668"
				height="168"
				fill={active === 'account' ? '#edf4f0' : '#ffffff'}
				stroke={active === 'account' ? '#0c5c3e' : '#0f1720'}
				stroke-width={active === 'account' ? '2' : '1.25'}
			/>
			<rect x="16" y="248" width="668" height="28" fill={active === 'account' ? '#0c5c3e' : '#1c3557'} />
			<text x="28" y="266" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11" font-weight="700" letter-spacing="0.06em" fill="#ffffff">
				01 · BILATERAL ACCOUNT STRUCTURE (ALICE ↔ HUB 1 · USDC)
			</text>
			<text x="672" y="266" text-anchor="end" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="10" fill="#dbeafe">
				NONCE #412 · 2-OF-2 HANKO · ~50ms · $0 GAS
			</text>

			<!-- Ledger bar top labels -->
			<text x="34" y="294" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="9.5" font-weight="700" fill="#1c3557">
				← ALICE CREDIT LIMIT ($5k)
			</text>
			<text x="350" y="294" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="9.5" font-weight="700" fill="#0c5c3e">
				ON-CHAIN COLLATERAL ($10k LOCKED)
			</text>
			<text x="666" y="294" text-anchor="end" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="9.5" font-weight="700" fill="#475569">
				HUB CREDIT LIMIT ($5k) →
			</text>

			<!-- The 3-zone XLN Account Capacity Bar -->
			<!-- Zone A: Left Unsecured Credit -->
			<rect x="34" y="302" width="166" height="36" fill="#dce6f2" stroke="#0f1720" stroke-width="1.25" />
			<text x="117" y="324" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="10" font-weight="600" fill="#1c3557">
				leftCreditLimit
			</text>

			<!-- Zone B: On-Chain Collateral (Zero Counterparty Risk) -->
			<rect x="200" y="302" width="300" height="36" fill="#cce7db" stroke="#0f1720" stroke-width="1.25" />
			<text x="350" y="324" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="10.5" font-weight="700" fill="#084730">
				collateral (Depository Vault)
			</text>

			<!-- Zone C: Right Unsecured Credit -->
			<rect x="500" y="302" width="166" height="36" fill="#e5e7eb" stroke="#0f1720" stroke-width="1.25" />
			<text x="583" y="324" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="10" font-weight="600" fill="#334155">
				rightCreditLimit
			</text>

			<!-- Current Net Delta Cursor -->
			<line x1="395" y1="296" x2="395" y2="348" stroke="#0f1720" stroke-width="3" />
			<polygon points="395,346 389,356 401,356" fill="#0f1720" />
			<rect x="315" y="358" width="160" height="20" fill="#0f1720" />
			<text x="395" y="372" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="9.5" font-weight="700" fill="#ffffff">
				NET DELTA Δ = +$6,500
			</text>

			<!-- Capacity brackets under bar -->
			<text x="34" y="370" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="9" fill="#0c5c3e" font-weight="600">
				OUT-CAPACITY: $11,500
			</text>
			<text x="666" y="370" text-anchor="end" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="9" fill="#1c3557" font-weight="600">
				IN-CAPACITY: $8,500
			</text>

			<!-- Account fields footer strip -->
			<line x1="34" y1="388" x2="666" y2="388" stroke="#cbd5e1" stroke-width="1" />
			<text x="34" y="405" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="9.5" fill="#4b5563">
				State: delta = ondelta + offdelta · HTLC locks · Swap orders · TermLoans · Signed frame hash
			</text>
		</g>

		<!-- Vertical settlement / court escalation connectors (only active on deposit/exit/dispute) -->
		<line x1="250" y1="416" x2="250" y2="446" stroke="#4b5563" stroke-width="1.3" stroke-dasharray="4 3" marker-end="url(#bl-arrow-ink)" />
		<line x1="450" y1="416" x2="450" y2="446" stroke="#4b5563" stroke-width="1.3" stroke-dasharray="4 3" marker-end="url(#bl-arrow-ink)" />
		<text x="242" y="435" text-anchor="end" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="8.5" fill="#4b5563">
			DEPOSIT / COOP EXIT
		</text>
		<text x="458" y="435" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="8.5" fill="#8c1d2c" font-weight="600">
			DISPUTE / WATCHTOWER PROOF
		</text>

		<!-- =========================================================
		     ZONE 3 (BOTTOM): SLEEPING JURISDICTION COURT
		     ========================================================= -->
		<g
			class="zone"
			class:selected={active === 'jurisdiction'}
			role="button"
			tabindex="0"
			onclick={() => onSelect('jurisdiction')}
			onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') onSelect('jurisdiction'); }}
		>
			<rect
				x="16"
				y="448"
				width="668"
				height="76"
				fill={active === 'jurisdiction' ? '#edf4f0' : '#f8faf9'}
				stroke={active === 'jurisdiction' ? '#0c5c3e' : '#0f1720'}
				stroke-width={active === 'jurisdiction' ? '2' : '1.25'}
			/>
			<rect x="16" y="448" width="668" height="24" fill={active === 'jurisdiction' ? '#0c5c3e' : '#334155'} />
			<text x="28" y="464" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="10.5" font-weight="700" letter-spacing="0.06em" fill="#ffffff">
				03 · JURISDICTION COURT (EVM &amp; NATIVE TRON DEPOSITORY)
			</text>
			<text x="672" y="464" text-anchor="end" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="9.5" fill="#e2e8f0">
				SLEEPS UNTIL DEPOSIT, EXIT OR DISPUTE
			</text>

			<text x="34" y="492" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="10" font-weight="700" fill="#0f1720">
				Depository Vaults
			</text>
			<text x="34" y="508" font-family="-apple-system, BlinkMacSystemFont, Helvetica Neue, sans-serif" font-size="11" fill="#4b5563">
				Holds locked collateral only
			</text>

			<line x1="230" y1="480" x2="230" y2="514" stroke="#cbd5e1" stroke-width="1" />

			<text x="248" y="492" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="10" font-weight="700" fill="#0f1720">
				DeltaTransformer Court
			</text>
			<text x="248" y="508" font-family="-apple-system, BlinkMacSystemFont, Helvetica Neue, sans-serif" font-size="11" fill="#4b5563">
				Resolves latest signed proof + FIFO debt
			</text>

			<line x1="482" y1="480" x2="482" y2="514" stroke="#cbd5e1" stroke-width="1" />

			<text x="500" y="492" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="10" font-weight="700" fill="#0c5c3e">
				Watchtower Guard
			</text>
			<text x="500" y="508" font-family="-apple-system, BlinkMacSystemFont, Helvetica Neue, sans-serif" font-size="11" fill="#4b5563">
				Counters stale disputes while offline
			</text>
		</g>
	</svg>
</div>

<style>
	.cutaway-wrap {
		background: #f5f6f3;
		border: 1px solid #0f1720;
		padding: 12px;
	}

	.cutaway-svg {
		width: 100%;
		height: auto;
		display: block;
	}

	.zone {
		cursor: pointer;
		transition: opacity 150ms ease;
	}

	.zone:hover {
		opacity: 0.96;
	}
</style>
