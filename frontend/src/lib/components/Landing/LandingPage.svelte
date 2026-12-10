<script lang="ts">
  import './landing-page.css';
  import { WALLET_RUNTIME_BRIDGE, WALLET_SHELLS, type WalletShellId } from '#lib/wallet-shells/registry.ts';

  export let onUnlock: (shell?: WalletShellId) => void;

  const integrationSource = 'https://github.com/xlnfinance/xln/blob/main/docs/agent-payments.md';
  const example = `import { Mppx } from 'mppx/client';
import { xlnMppClient } from './core/node/api/payments/mpp-client';

const client = Mppx.create({
  methods: [xlnMppClient(payerOptions)],
  polyfill: false,
});

const response = await client.fetch(invoiceUrl);`;
</script>

<div class="agent-landing" lang="en">
  <div class="landing-shell">
    <section class="agent-hero" aria-labelledby="agent-title">
      <div class="hero-copy">
        <p class="eyebrow"><span class="status-dot"></span> Cross-Local Network · EVM &amp; Native TRON</p>
        <h1 id="agent-title">Move 51% of world value.<br /><span>Instant. Signed. Enforceable.</span></h1>
        <p class="hero-description">
        Bilateral accounts with cryptographically signed state for instant payments,
        same-chain and cross-chain swaps, and lending — without an on-chain transaction
        for every move.
        </p>
        <div class="landing-actions">
          <button type="button" class="landing-button primary" data-testid="landing-open-react" on:click={() => onUnlock('react')}>
            Open Flagship Wallet (React) <span aria-hidden="true">↗</span>
          </button>
          <button type="button" class="landing-button secondary" data-testid="landing-open-svelte" on:click={() => onUnlock('svelte')}>
            Classic Shell (Svelte) <span aria-hidden="true">↗</span>
          </button>
          <a class="landing-button secondary" href="#integrate">Build with XLN <span aria-hidden="true">↓</span></a>
        </div>
        <p class="hero-note">Open source · Shared canonical Runtime &amp; Watcher · Competing wallet UX shells</p>
      </div>
      <div class="payment-preview" aria-label="Shared runtime and competing wallet shells">
        <div class="preview-header">
          <span>SHARED RUNTIME BRIDGE v{WALLET_RUNTIME_BRIDGE.version}</span>
          <span class="example-label">{WALLET_RUNTIME_BRIDGE.runtimeBundlePath}</span>
        </div>
        <div class="preview-route">
          <span class="endpoint-icon" aria-hidden="true">⚡</span>
          <span class="route-line"></span>
          <span class="xln-node">xln</span>
          <span class="route-line"></span>
          <span class="endpoint-icon" aria-hidden="true">🛡</span>
        </div>
        <ol class="payment-steps">
          {#each WALLET_SHELLS as shell, index}
            <li class="shell-choice-row">
              <span class="step-number">0{index + 1}</span>
              <div>
                <strong>{shell.name} ({shell.framework})</strong>
                <p>{shell.summary}</p>
              </div>
              <button
                type="button"
                class="protocol-code receipt-code shell-launch-btn"
                on:click={() => onUnlock(shell.id)}
              >
                {shell.path} ↗
              </button>
            </li>
          {/each}
          <li>
            <span class="step-number">0{WALLET_SHELLS.length + 1}</span>
            <div>
              <strong>One Runtime · One Watcher · One Storage</strong>
              <p>Switch shells anytime without migrating keys, balances, or Watchtower coverage.</p>
            </div>
            <span class="protocol-code">LIVE</span>
          </li>
        </ol>
        <div class="preview-footer">
          <span class="status-dot"></span> Pay · Same-J Swap · Cross-Swap · Lending · Watchtower Exit
        </div>
      </div>
    </section>
    <section class="account-section" aria-labelledby="account-title">
      <div class="section-heading">
        <p class="eyebrow">Four launch financial flows</p><h2 id="account-title">One bilateral account. Full financial stack.</h2>
      </div>
      <div class="capability-grid capability-grid-4">
        <article>
          <span class="capability-number">01 / PAY</span><h3>Instant routed payments.</h3><p>Sub-second HTLC payments across hubs with deterministic signed state and exact receipt finality.</p><span class="capability-detail">Bilateral &amp; hub-routed</span>
        </article>
        <article>
          <span class="capability-number">02 / SWAP</span><h3>Same-chain &amp; cross-chain swaps.</h3><p>Trade assets inside one jurisdiction or atomically across EVM and native TRON via hash-ladder pulls.</p><span class="capability-detail">EVM ↔ TRON</span>
        </article>
        <article>
          <span class="capability-number">03 / LEND</span><h3>Signed lending &amp; savings.</h3><p>Open credit lines, term loans, and hub savings covenants with exact balances, deadlines, and dispute enforcement.</p><span class="capability-detail">Exact covenants</span>
        </article>
        <article>
          <span class="capability-number">04 / EXIT</span><h3>Watchtower-backed finality.</h3><p>Signed states settle cooperatively or enforce on-chain via Depository &amp; Watchtower counter-disputes.</p><span class="capability-detail">Collateral-secured exit</span>
        </article>
      </div>
    </section>
    <section class="integration-section" id="integrate" aria-labelledby="integrate-title">
      <div class="integration-copy">
        <p class="eyebrow">Meet agents where they already work</p>
        <h2 id="integrate-title">Your API.<br />An XLN payment method.</h2>
        <p>Keep the HTTP request. Add a payment method to an existing SDK. XLN handles the bilateral payment underneath.</p>
        <div class="integration-status">
          <span>MPP / mppx</span><span class="status-tag">Experimental adapter</span>
        </div>
        <p class="integration-note">The <code>xln/charge</code> method lives in the repository. Both payer and service must enable it.</p>
        <a class="text-link" href={integrationSource} target="_blank" rel="noopener noreferrer">Read the integration guide <span aria-hidden="true">↗</span></a>
      </div>
      <div class="code-panel">
        <div class="code-header">
          <span>MPP CLIENT</span><span>TypeScript · repository example</span>
        </div>
        <pre><code>{example}</code></pre><p><code>payerOptions</code> connects a trusted runtime, merchant and asset pins, a debit limit, and durable intent storage. See the guide for setup.</p>
      </div>
    </section>
    <section class="control-section" aria-labelledby="control-title">
      <div class="section-heading">
        <p class="eyebrow">Autonomy with explicit authority</p><h2 id="control-title">Give the agent a task.<br />Keep control of the money.</h2>
      </div>
      <div class="control-grid">
        <div>
          <span class="control-symbol" aria-hidden="true">↗</span><h3>Authorize the destination.</h3><p>Pin the merchant, asset and maximum debit in a trusted runner. Keep signing keys outside the model context.</p>
        </div>
        <div>
          <span class="control-symbol" aria-hidden="true">↻</span><h3>Resume the same intent.</h3><p>Save the payment before sending. Reuse it after a lost response instead of creating another payment.</p>
        </div>
        <div>
          <span class="control-symbol" aria-hidden="true">≡</span><h3>Verify what happened.</h3><p>The merchant checks its own committed receipt. A submitted command alone is not proof of payment.</p>
        </div>
      </div>
      <p class="scope-note">A per-payment debit limit is not a delegated spending budget. The host remains responsible for authorization.</p>
    </section>
    <section class="landing-faq" aria-labelledby="faq-title">
      <div>
        <p class="eyebrow">Before you build</p><h2 id="faq-title">Clear terms.<br />Fewer surprises.</h2>
      </div>
      <div class="faq-items">
        <details>
          <summary>What can I try today?</summary><p>The test wallet and experimental MPP adapter. Agent integration work starts with Ethereum accounts in one jurisdiction. Mainnet readiness is a separate release gate.</p>
        </details>
        <details>
          <summary>Does this work with any MPP or x402 service?</summary><p>A service must accept XLN explicitly. The MPP adapter is experimental; x402 and MCP connections are in development. XLN does not automatically pay services that only accept other payment methods.</p>
        </details>
        <details>
          <summary>Does a dispute guarantee a refund?</summary><p>A state dispute enforces the signed Account state. It does not judge the quality of an API response. Only collateral secures recovery; unsecured claims depend on the counterparty's solvency.</p>
        </details>
      </div>
    </section>
    <section class="closing-section">
      <p class="eyebrow">Competing UIs · One Sovereign Runtime</p><h2>Choose your shell. Keep your money.</h2>
      <div class="landing-actions">
        <button type="button" class="landing-button primary" on:click={() => onUnlock('react')}>Open Flagship Wallet (React) <span aria-hidden="true">↗</span></button>
        <button type="button" class="landing-button secondary" on:click={() => onUnlock('svelte')}>Open Classic Shell (Svelte) <span aria-hidden="true">↗</span></button>
        <a class="landing-button secondary" href={integrationSource} target="_blank" rel="noopener noreferrer">Explore the integration <span aria-hidden="true">↗</span></a>
      </div>
    </section>
    <footer class="landing-footer">
      <a class="footer-wordmark" href="/" aria-label="XLN home">xln<span>Cross-Local Network</span></a>
      <nav aria-label="Project links">
        <a href="/docs">Documentation</a><a href="https://github.com/xlnfinance/xln" target="_blank" rel="noopener noreferrer">GitHub</a><a href="https://x.com/xlnfinance" target="_blank" rel="noopener noreferrer">Updates</a>
      </nav>
    </footer>
  </div>
</div>
