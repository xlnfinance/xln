<script lang="ts">
	// Interactive bilateral credit-collateral account demo: proves zero-gas off-chain clearing
	// and unilateral Depository court exit without jargon.
	const COLLATERAL = 100;
	const CREDIT_LIMIT = 150;
	const TOTAL_CAPACITY = COLLATERAL + CREDIT_LIMIT;

	let transferred = $state(45);
	let courtMode = $state(false);
	let frameNum = $state(14);

	let collateralClaim = $derived(Math.min(transferred, COLLATERAL));
	let creditDebt = $derived(Math.max(0, transferred - COLLATERAL));
	let remainingCapacity = $derived(TOTAL_CAPACITY - transferred);
	let collateralPct = $derived((COLLATERAL / TOTAL_CAPACITY) * 100);
	let markerPct = $derived((transferred / TOTAL_CAPACITY) * 100);

	function setAmount(next: number) {
		courtMode = false;
		transferred = Math.max(0, Math.min(TOTAL_CAPACITY, next));
		frameNum += 1;
	}

	function triggerCourtExit() {
		if (transferred === 0) transferred = 160;
		courtMode = !courtMode;
	}
</script>

<div class="demo-card" data-testid="boring-account-demo">
	<div class="demo-head">
		<span class="demo-tag">● LIVE ACCOUNT SIMULATOR · YOU &lt;-&gt; H1 HUB</span>
		<span class="demo-frame">FRAME #{frameNum}</span>
	</div>

	<div class="demo-metrics">
		<div>
			<span class="demo-k">YOU SENT</span>
			<strong class="demo-v">${transferred}.00</strong>
		</div>
		<div>
			<span class="demo-k">GAS PAID</span>
			<strong class="demo-v">{courtMode ? '$0.42 (COURT)' : '$0.00'}</strong>
		</div>
		<div>
			<span class="demo-k">FINALITY</span>
			<strong class="demo-v">{courtMode ? 'ON-CHAIN EXIT' : '48 ms'}</strong>
		</div>
	</div>

	<div class="demo-bar-label">
		<span>COLLATERAL LOCKED ON-CHAIN (${COLLATERAL})</span>
		<span>BILATERAL CREDIT (${CREDIT_LIMIT})</span>
	</div>

	<div class="demo-bar" aria-label="Bilateral collateral and credit bar">
		<div class="demo-zone coll" style="width: {collateralPct}%"></div>
		<div class="demo-zone cred" style="width: {100 - collateralPct}%"></div>
		<div class="demo-fill" style="width: {markerPct}%"></div>
		<div class="demo-needle" style="left: {markerPct}%"></div>
	</div>

	<label class="demo-slider-wrap">
		<span class="demo-slider-hint">Drag signed balance delta (${transferred} of ${TOTAL_CAPACITY} capacity):</span>
		<input
			type="range"
			min="0"
			max={TOTAL_CAPACITY}
			step="5"
			bind:value={transferred}
			style="--xln-slider-progress: {markerPct}%"
			oninput={() => { courtMode = false; frameNum += 1; }}
			aria-label="Simulated bilateral payment amount in USD"
		/>
	</label>

	<div class="demo-presets">
		<button type="button" class="demo-pill" onclick={() => setAmount(25)}>Pay $25</button>
		<button type="button" class="demo-pill" onclick={() => setAmount(100)}>Fill Collateral ($100)</button>
		<button type="button" class="demo-pill" onclick={() => setAmount(185)}>Use Credit ($185)</button>
		<button type="button" class="demo-pill danger" class:active={courtMode} onclick={triggerCourtExit}>
			{courtMode ? 'Back to Off-Chain' : 'Hub disappears!'}
		</button>
	</div>

	<div class="demo-verdict" class:court={courtMode}>
		{#if courtMode}
			<strong>UNILATERAL DEPOSITORY SETTLEMENT:</strong> You (or your Watchtower) submit signed Frame #{frameNum} on-chain.
			Depository immediately pays you <strong>${collateralClaim}.00</strong> from locked collateral{#if creditDebt > 0},
			and books <strong>${creditDebt}.00</strong> as senior FIFO debt against H1's future reserves{/if}.
		{:else}
			<strong>SIGNED OFF-CHAIN · 0 BLOCKCHAIN TXS:</strong> Both parties signed Frame #{frameNum}.
			<strong>${collateralClaim}.00</strong> backed by locked collateral + <strong>${creditDebt}.00</strong> bilateral credit
			(${remainingCapacity}.00 send capacity remaining).
		{/if}
	</div>
</div>

<style>
	.demo-card {
		background: #ffffff;
		border: 1px solid #0f1720;
		padding: 24px;
		display: grid;
		gap: 16px;
		color: #0f1720;
	}

	.demo-head {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 8px;
		font-family: var(--bl-mono);
		font-size: 11px;
		font-weight: 600;
		letter-spacing: 0.05em;
		padding-bottom: 12px;
		border-bottom: 1px solid #0f1720;
	}

	.demo-tag {
		color: #0c5c3e;
	}

	.demo-metrics {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 12px;
	}

	.demo-k {
		display: block;
		font-family: var(--bl-mono);
		font-size: 10px;
		letter-spacing: 0.05em;
		color: #4b5563;
		margin-bottom: 3px;
	}

	.demo-v {
		font-family: var(--bl-serif);
		font-weight: 400;
		font-size: 28px;
		line-height: 1;
	}

	.demo-bar-label {
		display: flex;
		justify-content: space-between;
		font-family: var(--bl-mono);
		font-size: 10px;
		letter-spacing: 0.04em;
		color: #4b5563;
	}

	.demo-bar {
		position: relative;
		height: 24px;
		border: 1px solid #0f1720;
		display: flex;
		overflow: hidden;
	}

	.demo-zone.coll {
		background: #cce7db;
		border-right: 1px dashed #0f1720;
	}

	.demo-zone.cred {
		background: #dce6f2;
	}

	.demo-fill {
		position: absolute;
		inset: 0 auto 0 0;
		background: rgba(15, 23, 32, 0.16);
		pointer-events: none;
	}

	.demo-needle {
		position: absolute;
		top: 0;
		bottom: 0;
		width: 4px;
		background: #0c5c3e;
		transform: translateX(-2px);
		pointer-events: none;
	}

	.demo-slider-wrap {
		display: grid;
		gap: 6px;
	}

	.demo-slider-hint {
		font-family: var(--bl-mono);
		font-size: 11px;
		color: #4b5563;
	}

	.demo-slider-wrap input[type='range'] {
		--xln-slider-accent: #0c5c3e;
		--xln-slider-track: #cbd5e1;
		--xln-slider-fill: #0c5c3e;
		--xln-slider-track-height: 4px;
		--xln-slider-thumb-size: 15px;
		width: 100%;
		accent-color: #0c5c3e;
		cursor: pointer;
	}

	.demo-presets {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}

	.demo-pill {
		background: #f5f6f3;
		color: #0f1720;
		border: 1px solid #0f1720;
		padding: 7px 11px;
		font-family: var(--bl-mono);
		font-size: 11px;
		font-weight: 600;
		cursor: pointer;
	}

	.demo-pill:hover {
		background: #0f1720;
		color: #f5f6f3;
	}

	.demo-pill.danger {
		background: #ffffff;
		border-color: #8c1d2c;
		color: #8c1d2c;
	}

	.demo-pill.danger:hover,
	.demo-pill.danger.active {
		background: #8c1d2c;
		color: #ffffff;
		border-color: #0f1720;
	}

	.demo-verdict {
		background: #edf4f0;
		border-left: 3px solid #0c5c3e;
		padding: 12px 14px;
		font-size: 13px;
		line-height: 1.45;
	}

	.demo-verdict.court {
		background: #f8eaec;
		border-left-color: #8c1d2c;
	}
</style>
