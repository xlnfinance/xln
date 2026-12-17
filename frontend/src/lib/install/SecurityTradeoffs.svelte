<script lang="ts">
  import { ShieldCheck } from 'lucide-svelte';
  import { SECURITY_TRADEOFF_SURFACES, type TradeoffMetric } from './platforms.ts';

  const AXES = [
    { key: 'codeIntegrity', label: 'Code Integrity' },
    { key: 'keyCustody', label: 'Key Custody' },
    { key: 'liveness', label: 'Watchtower Liveness' },
    { key: 'verification', label: 'Release Attestation' },
  ] as const;

  const getMetric = (
    row: (typeof SECURITY_TRADEOFF_SURFACES)[number],
    key: (typeof AXES)[number]['key'],
  ): TradeoffMetric => row[key];
</script>

<section class="tradeoffs" aria-labelledby="security-matrix-title" data-testid="install-security-matrix">
  <div id="wallet-guide" class="section-label-card guide">
    <div>
      <span class="section-kicker">Testnet · Test funds only</span>
      <h2>Choose how you approve payments</h2>
      <p>Use your total worth in USD as a guide. These amounts are recommendations only. XLN places no balance limit on your choice. Test recovery before relying on any setup.</p>
    </div>
    <div class="choices">
      <div>
        <h3>Browser</h3>
        <p>Under $10,000 in total worth, consider the browser for everyday spending. Setup is instant. The site and browser extensions can affect your wallet.</p>
      </div>
      <div>
        <h3>Desktop</h3>
        <p>Run the same wallet locally. On Mac, hide the window to keep receiving while XLN is unlocked, online and awake. A registered organization can also use a single signer (1 of 1).</p>
      </div>
      <div>
        <h3>Two devices</h3>
        <p>At $500,000 or more, consider a 2-of-2 entity. Use independent BrainVaults on a phone and a MacBook. Both keys are required. Testnet currently supports board registration only.</p>
      </div>
      <div>
        <h3>Organization</h3>
        <p>For a shared treasury, separate payment requests from approvals. Plan independent signers, monitored servers and a recovery drill. Someone must maintain them.</p>
      </div>
    </div>
  </div>
  <div class="bento-row matrix-row">
    <aside class="section-label-card">
      <div class="section-icon"><ShieldCheck size={18} /></div>
      <div>
        <span class="section-kicker">Compare</span>
        <h2 id="security-matrix-title">Security Tradeoffs</h2>
        <p>
          Compare where the code runs, who holds the keys and what stays online.
        </p>
      </div>
      <div class="tier-legend" aria-label="Security tier legend">
        <span><i class="dot dot-high"></i>Best</span>
        <span><i class="dot dot-medium"></i>Moderate</span>
        <span><i class="dot dot-limited"></i>Preview only</span>
      </div>
    </aside>

    <div class="matrix-shell">
      <div class="matrix-desktop">
        <div class="matrix-header">
          <div>Surface</div>
          {#each AXES as axis}
            <div>{axis.label}</div>
          {/each}
        </div>
        {#each SECURITY_TRADEOFF_SURFACES as surface}
          <div class="matrix-line" data-testid={`security-row-${surface.id}`}>
            <div class="surface-col">
              <a
                href={surface.href}
                target={surface.href.startsWith('http') ? '_blank' : undefined}
                rel="noreferrer"
              >
                {surface.name}
              </a>
              <span>{surface.subtitle}</span>
            </div>
            {#each AXES as axis}
              {@const metric = getMetric(surface, axis.key)}
              <div class="metric-cell">
                <span class={`tier-pill tier-${metric.tier}`}>
                  <i class={`dot dot-${metric.tier}`}></i>
                  {metric.badge}
                </span>
                <p>{metric.detail}</p>
              </div>
            {/each}
          </div>
        {/each}
      </div>

      <div class="matrix-mobile">
        {#each SECURITY_TRADEOFF_SURFACES as surface}
          <article class="mobile-surface-card">
            <header>
              <div>
                <strong>{surface.name}</strong>
                <span>{surface.subtitle}</span>
              </div>
            </header>
            <dl class="mobile-metrics">
              {#each AXES as axis}
                {@const metric = getMetric(surface, axis.key)}
                <div>
                  <dt>
                    <span>{axis.label}</span>
                    <span class={`tier-pill tier-${metric.tier}`}>
                      <i class={`dot dot-${metric.tier}`}></i>
                      {metric.badge}
                    </span>
                  </dt>
                  <dd>{metric.detail}</dd>
                </div>
              {/each}
            </dl>
          </article>
        {/each}
      </div>
    </div>
  </div>
</section>

<style>
  .tradeoffs {
    width: min(1240px, calc(100% - 48px));
    margin: 0 auto 28px;
  }

  .guide {
    margin-bottom: 10px;
    scroll-margin-top: 84px;
  }

  .choices {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(235px, 100%), 1fr));
    gap: 20px;
  }

  .choices h3 {
    margin: 0 0 6px;
    color: #a3e635;
    font-size: 15px;
  }

  .guide p {
    color: #c0c0c5;
  }

  .matrix-row {
    display: grid;
    grid-template-columns: 236px minmax(0, 1fr);
    gap: 10px;
    align-items: stretch;
  }

  .section-label-card {
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 24px;
    border: 1px solid rgba(255, 255, 255, 0.065);
    border-radius: 16px;
    background: #141414;
  }

  .section-icon {
    display: grid;
    place-items: center;
    width: 36px;
    height: 36px;
    border-radius: 10px;
    color: #a3e635;
    background: rgba(163, 230, 53, 0.1);
    border: 1px solid rgba(163, 230, 53, 0.22);
  }

  .section-kicker {
    display: block;
    margin-bottom: 6px;
    color: #a3e635;
    font: 600 11px/1.2 ui-monospace, monospace;
    letter-spacing: 0.12em;
    text-transform: uppercase;
  }

  .section-label-card h2 {
    margin: 0 0 8px;
    color: #f5f5f5;
    font-size: 20px;
    font-weight: 560;
    letter-spacing: -0.03em;
  }

  .section-label-card p {
    margin: 0;
    color: #8e8e93;
    font-size: 13px;
    line-height: 1.5;
  }

  .tier-legend {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: auto;
    padding-top: 14px;
    border-top: 1px solid rgba(255, 255, 255, 0.06);
    color: #a1a1aa;
    font-size: 11px;
  }

  .tier-legend span {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }

  .matrix-shell {
    border: 1px solid rgba(255, 255, 255, 0.065);
    border-radius: 16px;
    background: #141414;
    overflow: hidden;
  }

  .matrix-header,
  .matrix-line {
    display: grid;
    grid-template-columns: minmax(175px, 1.15fr) repeat(4, minmax(0, 1fr));
    gap: 14px;
    padding: 16px 20px;
  }

  .matrix-header {
    border-bottom: 1px solid rgba(255, 255, 255, 0.07);
    background: rgba(255, 255, 255, 0.02);
    color: #71717a;
    font: 600 10px/1.2 ui-monospace, monospace;
    letter-spacing: 0.1em;
    text-transform: uppercase;
  }

  .matrix-line {
    border-bottom: 1px solid rgba(255, 255, 255, 0.05);
    align-items: start;
  }

  .matrix-line:last-child {
    border-bottom: 0;
  }

  .surface-col a {
    display: inline-block;
    color: #f5f5f5;
    font-size: 14px;
    font-weight: 580;
    text-decoration: none;
    letter-spacing: -0.015em;
  }

  .surface-col a:hover {
    color: #a3e635;
  }

  .surface-col span {
    display: block;
    margin-top: 4px;
    color: #71717a;
    font: 500 11px/1.35 ui-monospace, monospace;
  }

  .metric-cell p {
    margin: 7px 0 0;
    color: #8e8e93;
    font-size: 12px;
    line-height: 1.45;
  }

  .tier-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 8px;
    border-radius: 999px;
    font: 600 10px/1.2 ui-monospace, monospace;
    letter-spacing: 0.02em;
  }

  .tier-high {
    color: #bef264;
    background: rgba(163, 230, 53, 0.12);
    border: 1px solid rgba(163, 230, 53, 0.25);
  }

  .tier-medium {
    color: #fcd34d;
    background: rgba(251, 191, 36, 0.11);
    border: 1px solid rgba(251, 191, 36, 0.24);
  }

  .tier-limited {
    color: #fda4af;
    background: rgba(251, 113, 133, 0.11);
    border: 1px solid rgba(251, 113, 133, 0.24);
  }

  .dot {
    display: inline-block;
    width: 6px;
    height: 6px;
    border-radius: 999px;
  }

  .dot-high {
    background: #a3e635;
  }

  .dot-medium {
    background: #fbbf24;
  }

  .dot-limited {
    background: #fb7185;
  }

  .matrix-mobile {
    display: none;
  }

  @media (max-width: 1020px) {
    .matrix-row {
      grid-template-columns: 1fr;
    }

    .tier-legend {
      flex-direction: row;
      flex-wrap: wrap;
      gap: 14px;
    }
  }

  @media (max-width: 780px) {
    .tradeoffs {
      width: min(100% - 24px, 1240px);
    }

    .matrix-desktop {
      display: none;
    }

    .matrix-mobile {
      display: grid;
    }

    .mobile-surface-card {
      padding: 18px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.06);
    }

    .mobile-surface-card:last-child {
      border-bottom: 0;
    }

    .mobile-surface-card strong {
      display: block;
      color: #f5f5f5;
      font-size: 15px;
    }

    .mobile-surface-card header span {
      display: block;
      margin-top: 2px;
      color: #71717a;
      font: 500 11px/1.3 ui-monospace, monospace;
    }

    .mobile-metrics {
      display: grid;
      gap: 12px;
      margin: 14px 0 0;
    }

    .mobile-metrics dt {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      color: #a1a1aa;
      font-size: 11px;
      font-weight: 600;
    }

    .mobile-metrics dd {
      margin: 5px 0 0;
      color: #8e8e93;
      font-size: 12px;
      line-height: 1.45;
    }
  }
</style>
