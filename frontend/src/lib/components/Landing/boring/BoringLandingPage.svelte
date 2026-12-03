<script lang="ts">
	import { onMount } from 'svelte';
	import { browser } from '$app/env';
	import BoringAccountDemo from './BoringAccountDemo.svelte';
	import BoringCutawayDiagram, { type LayerKey } from './BoringCutawayDiagram.svelte';
	import './boring-landing.css';

	let activeLayer = $state<LayerKey>('account');
	let livePulse = $state<{ frame: string; hubs: string; tower: string }>({
		frame: 'TESTNET LIVE',
		hubs: 'EVM + TRON MESH',
		tower: 'WATCHTOWER READY',
	});

	const LAYERS: ReadonlyArray<{
		key: LayerKey;
		num: string;
		title: string;
		desc: string;
		tag: string;
	}> = [
		{
			key: 'account',
			num: '01',
			title: 'Bilateral Account Structure',
			desc: 'Every edge between a client and a clearing bank (or between two hubs) is one bilateral balance sheet: locked on-chain collateral in the center, optional bilateral credit limits on each side, and a signed net delta cursor.',
			tag: '~50ms · $0 Gas',
		},
		{
			key: 'entity',
			num: '02',
			title: 'Banking Hub-and-Spoke Network',
			desc: 'Wallets, OTC desks, and merchants connect as sovereign spokes to competing clearing hubs (H1, H2, H3) and market makers. Payments route hop-by-hop with zero global broadcast and Hanko M-of-N authority.',
			tag: 'Hub & Spoke',
		},
		{
			key: 'jurisdiction',
			num: '03',
			title: 'Jurisdiction Court (EVM & TRON)',
			desc: 'Minimal immutable Depository vaults on EVM and native TRON. Completely silent during normal clearing — enforces latest signed proofs, Watchtower counter-disputes, and FIFO debt only on exit or dispute.',
			tag: 'Dispute Court',
		},
	];

	const SCENARIOS = [
		{
			tag: '01 · EVERYDAY PAY',
			quote: '"You pay $4.50 for coffee. Nobody pays a $2 gas fee."',
			body: 'Your wallet and hub countersign one new Account frame in 50ms. The blockchain never hears about your espresso.',
			foot: '0 on-chain txs · instant finality',
		},
		{
			tag: '02 · CROSS-CHAIN SWAP',
			quote: '"EVM USDC to native TRON USDT without a bridge honeypot."',
			body: 'XLN links two bilateral accounts with an atomic hash-ladder. There is no shared billion-dollar bridge contract for hackers to drain.',
			foot: 'Zero pooled custody · atomic fill',
		},
		{
			tag: '03 · HUB GOES OFFLINE',
			quote: '"Your hub vanishes at 3 AM. Your Watchtower still collects."',
			body: 'Even with your laptop shut, your delegated Watchtower submits your latest signed frame before the dispute deadline and unlocks your collateral.',
			foot: 'Unilateral exit · FIFO debt priority',
		},
		{
			tag: '04 · AI AGENT 402',
			quote: '"An AI agent pays $0.0005 per API call via HTTP 402."',
			body: 'Five lines of @xln/sdk turn any Fetch endpoint into a zero-gas micropayment paywall. No subscriptions, no credit-card minimums.',
			foot: '@xln/sdk · HTTP 402 native',
		},
		{
			tag: '05 · CORPORATE SHARES',
			quote: '"A rogue board cannot silently dilute voting shareholders."',
			body: 'Class A CONTROL shares vote with T-1 historical checkpoints (zero flash loans) and statutory DGCL §160(c) treasury exclusion baked into Solidity.',
			foot: 'Class A CONTROL · Class B DIVIDEND',
		},
		{
			tag: '06 · CREDIT & SAVINGS',
			quote: '"Real bilateral lending — no surprise oracle liquidations."',
			body: 'Signed bank facilities, fixed-term loans, and savings run on exact math with explicit deadlines and collateral recovery. No cascading DeFi wicks.',
			foot: 'Exact money · deterministic terms',
		},
	];

	const FLOWS = [
		{
			badge: '● INSTANT · $0 GAS',
			title: 'Pay',
			schematicTop: 'YOU ──[$25 USDC]──► MERCHANT',
			schematicBottom: '2 SIGNATURES · 48ms · $0.00 FEE',
			desc: 'Send stablecoins through your hub or directly to any entity link or QR invoice.',
			href: '/ui/pay',
			cta: 'Try Pay ->',
		},
		{
			badge: '● LIVE ORDERBOOK',
			title: 'Same-J Swap',
			schematicTop: 'WETH / USDC · SPREAD 0.04%',
			schematicBottom: 'SIGNED LIMIT & MARKET FILLS',
			desc: 'Trade against live hub orderbooks inside your account with zero MEV sandwiching.',
			href: '/ui/swap',
			cta: 'Open Swap ->',
		},
		{
			badge: '● EVM <-> TRON',
			title: 'Cross-Swap',
			schematicTop: 'EVM ACCOUNT ◄═HASH-LADDER═► TRON',
			schematicBottom: 'ATOMIC · NO SHARED BRIDGE VAULT',
			desc: 'Swap across EVM and native TRON without trusting a wrapped-token multisig bridge.',
			href: '/ui/swap',
			cta: 'Explore Cross-Swap ->',
		},
		{
			badge: '● SIGNED TERMS',
			title: 'Lending & Savings',
			schematicTop: 'FACILITY · TERM LOAN · SAVINGS',
			schematicBottom: 'NO ORACLE LIQUIDATION CASCADES',
			desc: 'Borrow or earn on bilateral signed credit lines with deterministic collateral rules.',
			href: '/ui/lend',
			cta: 'View Lending ->',
		},
	];

	onMount(() => {
		if (!browser) return;
		void (async () => {
			try {
				const [healthRes, towerRes] = await Promise.all([
					fetch('/api/health', { cache: 'no-store' }),
					fetch('/api/tower/healthz', { cache: 'no-store' }),
				]);
				if (healthRes.ok) {
					const h = (await healthRes.json()) as {
						source?: { height?: number; gitHead?: string };
						hubs?: Array<{ online?: boolean }>;
					};
					const frame = h.source?.height ? `FRAME #${h.source.height}` : 'TESTNET LIVE';
					const onlineHubs = Array.isArray(h.hubs) ? h.hubs.filter(x => x.online).length : 0;
					livePulse = {
						frame,
						hubs: onlineHubs > 0 ? `${onlineHubs} HUB CLUSTERS ONLINE` : 'EVM + TRON MESH',
						tower: towerRes.ok ? 'WATCHTOWER: ONLINE · ACTIVE' : 'WATCHTOWER: STANDBY',
					};
				}
			} catch {
				// Keep static truthful default labels if offline.
			}
		})();
	});
</script>

<div class="bl-root">
	<!-- 1. Vermilion Announcement Bar -->
	<div class="bl-announce">
		<a href="/ui/">
			<span>LIVE ON EVM &amp; NATIVE TRON TESTNET — CLAIM $100 TEST USDC IN 10 SECONDS</span>
			<span aria-hidden="true">-&gt;</span>
		</a>
	</div>

	<!-- 2. Sticky Editorial Header -->
	<header class="bl-header">
		<div class="bl-wrap bl-header-inner">
			<nav class="bl-nav" aria-label="Landing sections">
				<a href="#architecture">How it works</a>
				<a href="#scenarios">Scenarios</a>
				<a href="#flows">Flows</a>
				<a href="#guarantees">Guarantees</a>
				<a href="#compare">Compare</a>
				<a href="/status">Status</a>
			</nav>
			<a href="/boring" class="bl-wordmark header-mark" aria-label="XLN Home">XLN</a>
			<div class="bl-header-actions">
				<a href="/" class="bl-link-subtle">Classic /</a>
				<a href="/ui/" class="bl-btn primary sm">Open Wallet -&gt;</a>
			</div>
		</div>
	</header>

	<!-- 3. Asymmetric Hero -->
	<section class="bl-hero">
		<div class="bl-wrap bl-hero-grid">
			<div>
				<p class="bl-eyebrow"><span class="bl-dot"></span>BILATERAL CLEARING NETWORK · EVM &amp; TRON</p>
				<h1 class="bl-h1">Instant payments, zero gas, and your money stays yours.</h1>
				<p class="bl-lead">
					No waiting for blocks. No pooled bridge honeypots. Just two sides signing one balance sheet —
					backed by an immutable on-chain court if anyone ever disappears.
				</p>
				<div class="bl-cta-row">
					<a href="/ui/" class="bl-btn primary" data-testid="boring-hero-cta">Try a test wallet -&gt;</a>
					<a href="#architecture" class="bl-btn outline">See the 3-layer cutaway</a>
				</div>
				<p class="bl-hero-micro">
					Open in 10 seconds · Free $100 test USDC · Same canonical engine on React /ui/ and Svelte /app
				</p>
			</div>

			<div class="bl-hero-stage">
				<div class="bl-hero-card-slot">
					<BoringAccountDemo />
				</div>
				<div class="bl-hero-giant-mark" aria-hidden="true">XLN</div>
			</div>
		</div>
	</section>

	<!-- 4. Exploded 3-Layer Architecture Cutaway (White Band) -->
	<section id="architecture" class="bl-band white">
		<div class="bl-wrap">
			<div class="bl-arch-grid">
				<div>
					<p class="bl-eyebrow"><span class="bl-dot"></span>BANKING HUB-AND-SPOKE + BILATERAL ACCOUNTS</p>
					<h2 class="bl-h2">Correspondent banking math, cryptographically enforced.</h2>
					<p class="bl-lead">
						Instead of broadcasting every coffee or OTC fill to a global blockchain, XLN routes payments
						through bilateral accounts between sovereign spokes and clearing hubs — with an on-chain court
						that wakes only on exit or dispute.
					</p>
					<div class="bl-cta-row">
						<a href="/ui/" class="bl-btn primary">Launch Flagship Wallet -&gt;</a>
						<a href="/docs" class="bl-btn outline">Read protocol spec</a>
					</div>

					<div class="bl-spec-list">
						{#each LAYERS as layer (layer.key)}
							<button
								type="button"
								class="bl-spec-row"
								class:active={activeLayer === layer.key}
								onclick={() => { activeLayer = layer.key; }}
							>
								<span class="bl-spec-num">{layer.num}</span>
								<span>
									<span class="bl-spec-title">{layer.title}</span>
									<span class="bl-spec-desc">{layer.desc}</span>
								</span>
								<span class="bl-spec-tag">{layer.tag}</span>
							</button>
						{/each}
					</div>
				</div>

				<BoringCutawayDiagram active={activeLayer} onSelect={(k) => { activeLayer = k; }} />
			</div>

			<!-- 4-column Benefit Strip -->
			<div class="bl-four-strip">
				<div class="bl-benefit">
					<div class="bl-benefit-icon">01</div>
					<h4>Moves at chat speed</h4>
					<p>Two signatures, done. No mempool auctions, no stuck nonce anxiety, no gas spikes.</p>
				</div>
				<div class="bl-benefit">
					<div class="bl-benefit-icon">02</div>
					<h4>Zero bridge honeypots</h4>
					<p>Cross-chain EVM &lt;-&gt; TRON swaps settle through bilateral hash-ladders — never a pooled vault.</p>
				</div>
				<div class="bl-benefit">
					<div class="bl-benefit-icon">03</div>
					<h4>Offline-safe exit</h4>
					<p>Delegate a Watchtower to answer disputes with your latest signed state while you sleep.</p>
				</div>
				<div class="bl-benefit">
					<div class="bl-benefit-icon">04</div>
					<h4>Real corporate equity</h4>
					<p>Dual-class CONTROL &amp; DIVIDEND shares with T-1 anti-flash-loan checkpoints and anti-dilution.</p>
				</div>
			</div>
		</div>
	</section>

	<!-- 5. Plainspoken Real-World Scenarios Rail (Cream Band) -->
	<section id="scenarios" class="bl-band cream">
		<div class="bl-wrap">
			<div class="bl-rail-head">
				<div>
					<p class="bl-eyebrow"><span class="bl-dot"></span>DON'T READ A WHITE PAPER FIRST</p>
					<h2 class="bl-h2">What actually happens when you use it.</h2>
				</div>
				<span class="bl-link-subtle">Scroll sideways -&gt;</span>
			</div>

			<div class="bl-rail" aria-label="XLN real-world scenarios">
				{#each SCENARIOS as item (item.tag)}
					<article class="bl-story-card">
						<div>
							<span class="bl-story-tag">{item.tag}</span>
							<p class="bl-story-quote">{item.quote}</p>
							<p class="bl-story-body">{item.body}</p>
						</div>
						<div class="bl-story-foot">{item.foot}</div>
					</article>
				{/each}
			</div>
		</div>
	</section>

	<!-- 6. Four Financial Flows Lineup (White Band) -->
	<section id="flows" class="bl-band white">
		<div class="bl-wrap">
			<p class="bl-eyebrow"><span class="bl-dot"></span>DESIGNED TO MAKE CLEARING SIMPLER</p>
			<h2 class="bl-h2">Four financial flows. One deterministic engine.</h2>
			<p class="bl-lead">
				Every flow runs through the exact same pure TypeScript Runtime — open the React flagship at /ui/
				or compare the Svelte shell at /app side-by-side.
			</p>

			<div class="bl-lineup-grid">
				{#each FLOWS as flow (flow.title)}
					<div class="bl-flow-card">
						<span class="bl-story-tag">{flow.badge}</span>
						<h3 class="bl-h3">{flow.title}</h3>
						<div class="bl-flow-mat">
							<strong>{flow.schematicTop}</strong>
							<span>{flow.schematicBottom}</span>
						</div>
						<p class="bl-story-body">{flow.desc}</p>
						<a href={flow.href} class="bl-flow-link">{flow.cta}</a>
					</div>
				{/each}
			</div>
		</div>
	</section>

	<!-- 7. Guarantees Spread — Mauve & Sand Twin Cards (Cream Band) -->
	<section id="guarantees" class="bl-band cream">
		<div class="bl-wrap">
			<p class="bl-eyebrow"><span class="bl-dot"></span>HARD MATHEMATICAL GUARANTEES</p>
			<h2 class="bl-h2">
				Built to be <span class="bl-wordmark inline-mark">XLN</span>-level boring.
			</h2>
			<p class="bl-lead">
				Financial plumbing should never give you an adrenaline rush. Here is what stays true even when
				a counterparty misbehaves.
			</p>

			<div class="bl-guarantees-grid">
				<div class="bl-guarantee-card mauve">
					<div>
						<div class="bl-guarantee-top">
							<h3 class="bl-h3" style="font-size: clamp(2rem, 3.2vw, 3rem);">100% Unilateral Exit</h3>
							<span class="bl-guarantee-badge">CUSTODY</span>
						</div>
						<p style="margin: 8px 0 20px;">
							Your hub can vanish tomorrow. Your latest countersigned frame still settles directly on EVM or TRON.
						</p>
						<ul class="bl-mono-bullets">
							<li><span class="bl-dot"></span>DEPOSITORY RELEASES LOCKED COLLATERAL ATOMICALLY</li>
							<li><span class="bl-dot"></span>UNPAID CREDIT BECOMES SENIOR O(1) FIFO DEBT</li>
							<li><span class="bl-dot"></span>WATCHTOWER DEFENDS YOUR FRAME WHILE OFFLINE</li>
						</ul>
					</div>
					<a href="/status" class="bl-flow-link">Inspect live Watchtower -&gt;</a>
				</div>

				<div class="bl-guarantee-card sand">
					<div>
						<div class="bl-guarantee-top">
							<h3 class="bl-h3" style="font-size: clamp(2rem, 3.2vw, 3rem);">176/176 Proven Invariants</h3>
							<span class="bl-guarantee-badge">AUDITED</span>
						</div>
						<p style="margin: 8px 0 20px;">
							Continuous 7-pillar audit gate, stateful fuzzing, and cross-model verification on every commit.
						</p>
						<ul class="bl-mono-bullets">
							<li><span class="bl-dot"></span>22 FOUNDRY + 81 HARDHAT GOVERNANCE SUITES</li>
							<li><span class="bl-dot"></span>ZERO FLASH-LOAN VOTING (T-1 CHECKPOINTS)</li>
							<li><span class="bl-dot"></span>ONE CANONICAL PATH · PURE DETERMINISTIC REPLAY</li>
						</ul>
					</div>
					<a href="/roadmap" class="bl-flow-link">Read live mainnet roadmap -&gt;</a>
				</div>
			</div>
		</div>
	</section>

	<!-- 8. Honest Competitive Comparison Table (Warm Stone Band) -->
	<section id="compare" class="bl-band stone">
		<div class="bl-wrap">
			<p class="bl-eyebrow"><span class="bl-dot"></span>NO FAKE TPS BENCHMARKS</p>
			<h2 class="bl-h2">How XLN stacks up.</h2>

			<div class="bl-table-wrap">
				<table class="bl-table">
					<thead>
						<tr>
							<th>System</th>
							<th>Settlement speed</th>
							<th>Gas per payment</th>
							<th>Cross-chain risk</th>
							<th>If a hub goes down</th>
							<th>Governance</th>
						</tr>
					</thead>
					<tbody>
						<tr class="xln-row">
							<td><span class="bl-wordmark" style="font-size: 20px;">XLN</span></td>
							<td>~50 ms (countersigned)</td>
							<td>$0.00</td>
							<td>Bilateral hash-ladder (no pool)</td>
							<td>Unilateral court exit + Watchtower</td>
							<td>Class A CONTROL + Class B DIVIDEND</td>
						</tr>
						<tr>
							<td>L1 / L2 Rollups</td>
							<td>2 – 12 seconds</td>
							<td>$0.01 – $5.00</td>
							<td>Pooled bridge (hack magnet)</td>
							<td>Sequencer halt / L1 escape hatch</td>
							<td>Flash-loanable token polls</td>
						</tr>
						<tr>
							<td>Banks / SWIFT / CEX</td>
							<td>1 – 3 business days</td>
							<td>1.5% – 3.5% + wire fee</td>
							<td>Correspondent lockups</td>
							<td>"Please hold for support"</td>
							<td>Closed ledger — you hold an IOU</td>
						</tr>
					</tbody>
				</table>
			</div>

			<div class="bl-cta-row">
				<a href="/ui/" class="bl-btn primary">Try an XLN Wallet -&gt;</a>
				<a href="/app" class="bl-btn outline">Compare Svelte /app shell</a>
			</div>
		</div>
	</section>

	<!-- 9. Live Network Heartbeat + Closing Conversion Hero (Cream Band) -->
	<section class="bl-band cream">
		<div class="bl-wrap">
			<div class="bl-pulse-bar" data-testid="boring-live-pulse">
				<span><span class="bl-dot" style="margin-right: 8px;"></span>{livePulse.frame}</span>
				<span>{livePulse.hubs}</span>
				<span>{livePulse.tower}</span>
				<a href="/status" class="bl-flow-link">Full Telemetry -&gt;</a>
			</div>

			<div class="bl-closing-grid">
				<div>
					<h2 class="bl-h1" style="margin-bottom: 18px;">
						Try an <span class="bl-wordmark inline-mark">XLN</span> Account risk-free on Testnet.
					</h2>
					<div class="bl-cta-row">
						<a href="/ui/" class="bl-btn primary">Open Flagship Wallet -&gt;</a>
						<a href="/install" class="bl-btn outline">Desktop &amp; SDK</a>
					</div>
					<p class="bl-closing-tagline">Escape Crypto Plumbing Hell.</p>
				</div>
				<div style="border: 1px solid #181616; background: #ffffff; padding: 28px;">
					<p class="bl-eyebrow" style="margin-bottom: 12px;"><span class="bl-dot"></span>5-LINE AI AGENT SDK</p>
					<pre style="margin: 0; font-family: var(--bl-mono); font-size: 12px; line-height: 1.55; overflow-x: auto;"><code>{`import { withXlnHttp402 } from '@xln/sdk';

export default withXlnHttp402({
  recipientEntityId: '0x...',
  tokenId: 1, // USDC
  pricePerCall: '0.0005',
  verifyReceipt,
}, handler);`}</code></pre>
				</div>
			</div>
		</div>
	</section>

	<!-- 10. Full-Bleed Vermilion Orange Footer -->
	<footer class="bl-footer">
		<div class="bl-wrap">
			<div class="bl-footer-top">
				<span class="bl-wordmark bl-footer-mark">XLN</span>
				<span style="font-family: var(--bl-mono); font-size: 12px; text-transform: uppercase;">
					FINTECH-GRADE DETERMINISTIC CLEARING · EVM &amp; TRON
				</span>
			</div>

			<div class="bl-footer-cols">
				<div>
					<h5>Wallets</h5>
					<ul>
						<li><a href="/ui/">Flagship React Wallet (/ui/)</a></li>
						<li><a href="/app">Svelte Wallet Shell (/app)</a></li>
						<li><a href="/install">Desktop &amp; CLI Install</a></li>
					</ul>
				</div>
				<div>
					<h5>Protocol</h5>
					<ul>
						<li><a href="#architecture">3-Layer Architecture</a></li>
						<li><a href="/rcpan">RCPAN Credit Math</a></li>
						<li><a href="/docs">Documentation</a></li>
						<li><a href="/roadmap">Mainnet Roadmap</a></li>
					</ul>
				</div>
				<div>
					<h5>Proof &amp; Live Ops</h5>
					<ul>
						<li><a href="/status">Live Network Telemetry</a></li>
						<li><a href="/releases">Releases &amp; Artifacts</a></li>
						<li><a href="/market-cap">Network Metrics</a></li>
					</ul>
				</div>
				<div>
					<h5>Compare</h5>
					<ul>
						<li><a href="/">Classic Landing (/)</a></li>
						<li><a href="/boring">Boring Editorial (/boring)</a></li>
						<li><a href="https://github.com/xlnfinance/xln" target="_blank" rel="noreferrer">GitHub Source</a></li>
					</ul>
				</div>
			</div>

			<div class="bl-footer-bottom">
				<span>XLN TESTNET · NON-CUSTODIAL BILATERAL ACCOUNTS · NO POOLED BRIDGES</span>
				<span>ONE CANONICAL PATH · PURE DETERMINISTIC TRANSITIONS</span>
			</div>
		</div>
	</footer>
</div>
