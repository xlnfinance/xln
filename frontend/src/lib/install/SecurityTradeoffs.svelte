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
      <p>Use your total worth in USD as a guide. These amounts are recommendations only. xln places no balance limit on your choice. Test recovery before relying on any setup.</p>
    </div>
    <div class="choices">
      <div>
        <h3>Browser</h3>
        <p>Under $10,000 in total worth, consider the browser for everyday spending. Setup is instant. The site and browser extensions can affect your wallet.</p>
      </div>
      <div>
        <h3>Desktop</h3>
        <p>Run the same wallet locally. On Mac, hide the window to keep receiving while xln is unlocked, online and awake. A registered organization can also use a single signer (1 of 1).</p>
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
        <h2 id="security-matrix-title">Security tradeoffs</h2>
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
    width: min(1240px, calc(100% - 64px));
    margin: 0 auto;
    padding: clamp(64px, 7vw, 104px) 0 48px;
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
    color: var(--own);
    font-size: 15px;
  }

  .guide p {
    color: var(--ink-2);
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
    border: 1px solid var(--line);
    border-radius: 16px;
    background: var(--card);
  }

  .section-icon {
    display: grid;
    place-items: center;
    width: 36px;
    height: 36px;
    border-radius: 10px;
    color: var(--own);
    background: var(--press);
    border: 1px solid var(--press);
  }

  .section-kicker {
    display: block;
    margin-bottom: 6px;
    color: var(--own);
    font-weight: 600;
    font-size: 14px;
    line-height: 1.2;
  }

  .section-label-card h2 {
    margin: 0 0 8px;
    color: var(--ink);
    font-size: 20px;
    font-weight: 560;
    letter-spacing: -0.03em;
  }

  .section-label-card p {
    margin: 0;
    color: var(--ink-2);
    font-size: 14px;
    line-height: 1.5;
  }

  .tier-legend {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: auto;
    padding-top: 14px;
    border-top: 1px solid var(--line);
    color: var(--ink-2);
    font-size: 14px;
  }

  .tier-legend span {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }

  .matrix-shell {
    border: 1px solid var(--line);
    border-radius: 16px;
    background: var(--card);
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
    border-bottom: 1px solid var(--line);
    background: transparent;
    color: var(--ink-2);
    font-weight: 600;
    font-size: 14px;
    line-height: 1.2;
  }

  .matrix-line {
    border-bottom: 1px solid var(--line);
    align-items: start;
  }

  .matrix-line:last-child {
    border-bottom: 0;
  }

  .surface-col a {
    display: inline-block;
    color: var(--ink);
    font-size: 14px;
    font-weight: 580;
    text-decoration: none;
    letter-spacing: -0.015em;
  }

  .surface-col a:hover {
    color: var(--own);
  }

  .surface-col span {
    display: block;
    margin-top: 4px;
    color: var(--ink-2);
    font-weight: 500;
    font-size: 14px;
    line-height: 1.35;
  }

  .metric-cell p {
    margin: 7px 0 0;
    color: var(--ink-2);
    font-size: 14px;
    line-height: 1.45;
  }

  .tier-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 8px;
    border-radius: 999px;
    font-weight: 600;
    font-size: 14px;
    line-height: 1.2;
  }

  .tier-high {
    color: var(--own);
    background: var(--press);
    border: 1px solid var(--press);
  }

  .tier-medium {
    color: var(--ink-2);
    background: var(--press);
    border: 1px solid var(--press);
  }

  .tier-limited {
    color: var(--warn);
    background: var(--press);
    border: 1px solid var(--press);
  }

  .dot {
    display: inline-block;
    width: 6px;
    height: 6px;
    border-radius: 999px;
  }

  .dot-high {
    background: var(--own);
  }

  .dot-medium {
    background: var(--ink-3);
  }

  .dot-limited {
    background: var(--warn);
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
      width: calc(100% - 40px);
    }

    .matrix-desktop {
      display: none;
    }

    .matrix-mobile {
      display: grid;
    }

    .mobile-surface-card {
      padding: 18px;
      border-bottom: 1px solid var(--line);
    }

    .mobile-surface-card:last-child {
      border-bottom: 0;
    }

    .mobile-surface-card strong {
      display: block;
      color: var(--ink);
      font-size: 15px;
    }

    .mobile-surface-card header span {
      display: block;
      margin-top: 2px;
      color: var(--ink-2);
      font-weight: 500;
    font-size: 14px;
    line-height: 1.3;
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
      color: var(--ink-2);
      font-size: 14px;
      font-weight: 600;
    }

    .mobile-metrics dd {
      margin: 5px 0 0;
      color: var(--ink-2);
      font-size: 14px;
      line-height: 1.45;
    }
  }
</style>
