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

<div class="cutaway-wrap" role="img" aria-label="Exploded 3-layer XLN architecture: Account, Entity, Jurisdiction">
	<svg viewBox="0 0 620 460" class="cutaway-svg" xmlns="http://www.w3.org/2000/svg">
		<!-- Subtle architectural grid lines -->
		<line x1="20" y1="95" x2="600" y2="95" stroke="#181616" stroke-opacity="0.1" stroke-dasharray="3 4" />
		<line x1="20" y1="225" x2="600" y2="225" stroke="#181616" stroke-opacity="0.1" stroke-dasharray="3 4" />
		<line x1="20" y1="355" x2="600" y2="355" stroke="#181616" stroke-opacity="0.1" stroke-dasharray="3 4" />

		<!-- LAYER 3: JURISDICTION (BOTTOM) -->
		<g
			class="slab"
			class:selected={active === 'jurisdiction'}
			role="button"
			tabindex="0"
			onclick={() => onSelect('jurisdiction')}
			onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') onSelect('jurisdiction'); }}
		>
			<polygon
				points="70,340 280,275 470,340 260,405"
				fill={active === 'jurisdiction' ? '#D5B891' : '#F6EFEA'}
				stroke="#181616"
				stroke-width="2"
			/>
			<polygon
				points="70,340 260,405 260,432 70,367"
				fill={active === 'jurisdiction' ? '#BFA077' : '#EAE7E1'}
				stroke="#181616"
				stroke-width="2"
			/>
			<polygon
				points="260,405 470,340 470,367 260,432"
				fill={active === 'jurisdiction' ? '#A78860' : '#DCD7CE'}
				stroke="#181616"
				stroke-width="2"
			/>
			<text x="270" y="344" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13" font-weight="700" fill="#181616">
				03 · JURISDICTION
			</text>
			<text x="270" y="363" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, Helvetica Neue, sans-serif" font-size="11.5" fill="#181616">
				EVM &amp; TRON · Dispute Court
			</text>
			<!-- Leader line -->
			<line x1="470" y1="348" x2="505" y2="348" stroke="#181616" stroke-width="1.2" />
			<circle cx="470" cy="348" r="3.5" fill="#FF5F23" />
			<text x="512" y="344" font-family="JetBrains Mono, monospace" font-size="11" font-weight="600" fill="#181616">
				SLEEPS UNTIL
			</text>
			<text x="512" y="360" font-family="JetBrains Mono, monospace" font-size="11" fill="#524D4A">
				DISPUTE / EXIT
			</text>
		</g>

		<!-- Vertical deterministic cascade arrows -->
		<line x1="265" y1="295" x2="265" y2="255" stroke="#181616" stroke-width="1.5" stroke-dasharray="4 3" />

		<!-- LAYER 2: ENTITY (MIDDLE) -->
		<g
			class="slab"
			class:selected={active === 'entity'}
			role="button"
			tabindex="0"
			onclick={() => onSelect('entity')}
			onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') onSelect('entity'); }}
		>
			<polygon
				points="70,215 280,150 470,215 260,280"
				fill={active === 'entity' ? '#C2AAB0' : '#F6EFEA'}
				stroke="#181616"
				stroke-width="2"
			/>
			<polygon
				points="70,215 260,280 260,305 70,240"
				fill={active === 'entity' ? '#AC9299' : '#EAE7E1'}
				stroke="#181616"
				stroke-width="2"
			/>
			<polygon
				points="260,280 470,215 470,240 260,305"
				fill={active === 'entity' ? '#957B82' : '#DCD7CE'}
				stroke="#181616"
				stroke-width="2"
			/>
			<text x="270" y="219" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13" font-weight="700" fill="#181616">
				02 · ENTITY
			</text>
			<text x="270" y="238" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, Helvetica Neue, sans-serif" font-size="11.5" fill="#181616">
				Hanko Multisig · Class A &amp; B
			</text>
			<!-- Leader line -->
			<line x1="470" y1="222" x2="505" y2="222" stroke="#181616" stroke-width="1.2" />
			<circle cx="470" cy="222" r="3.5" fill="#FF5F23" />
			<text x="512" y="218" font-family="JetBrains Mono, monospace" font-size="11" font-weight="600" fill="#181616">
				BFT QUORUM
			</text>
			<text x="512" y="234" font-family="JetBrains Mono, monospace" font-size="11" fill="#524D4A">
				NO DEPLOY FEE
			</text>
		</g>

		<line x1="265" y1="168" x2="265" y2="128" stroke="#181616" stroke-width="1.5" stroke-dasharray="4 3" />

		<!-- LAYER 1: ACCOUNT (TOP) -->
		<g
			class="slab"
			class:selected={active === 'account'}
			role="button"
			tabindex="0"
			onclick={() => onSelect('account')}
			onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') onSelect('account'); }}
		>
			<polygon
				points="70,92 280,27 470,92 260,157"
				fill={active === 'account' ? '#FF5F23' : '#F6EFEA'}
				stroke="#181616"
				stroke-width="2"
			/>
			<polygon
				points="70,92 260,157 260,180 70,115"
				fill={active === 'account' ? '#E24E17' : '#EAE7E1'}
				stroke="#181616"
				stroke-width="2"
			/>
			<polygon
				points="260,157 470,92 470,115 260,180"
				fill={active === 'account' ? '#C43E0C' : '#DCD7CE'}
				stroke="#181616"
				stroke-width="2"
			/>
			<text x="270" y="96" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13" font-weight="700" fill="#181616">
				01 · ACCOUNT
			</text>
			<text x="270" y="115" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, Helvetica Neue, sans-serif" font-size="11.5" fill="#181616">
				Signed Balance · Pay &amp; Swap
			</text>
			<!-- Leader line -->
			<line x1="470" y1="98" x2="505" y2="98" stroke="#181616" stroke-width="1.2" />
			<circle cx="470" cy="98" r="3.5" fill="#FF5F23" />
			<text x="512" y="94" font-family="JetBrains Mono, monospace" font-size="11" font-weight="600" fill="#181616">
				~50ms · $0 GAS
			</text>
			<text x="512" y="110" font-family="JetBrains Mono, monospace" font-size="11" fill="#524D4A">
				2 SIGNATURES
			</text>
		</g>
	</svg>
</div>

<style>
	.cutaway-wrap {
		background: #f6efea;
		border: 1px solid #181616;
		padding: 16px;
	}

	.cutaway-svg {
		width: 100%;
		height: auto;
		display: block;
	}

	.slab {
		cursor: pointer;
		transition: transform 160ms ease;
	}

	.slab:hover {
		transform: translateY(-4px);
	}
</style>
