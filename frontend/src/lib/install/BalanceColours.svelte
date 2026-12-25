<section class="site-wide bars" aria-labelledby="bars-title">
  <div>
    <h2 id="bars-title">Every balance shows what it rests on</h2>
    <p>The bar beside an amount is drawn to one ruler on the whole screen. Its colour says what happens to the money if the hub disappears.</p>
  </div>
  <div class="site-card">
    <div class="bar" aria-hidden="true"><i></i><i></i><i></i></div>
    <dl>
      <div><dt>Collateralized</dt><dd>Locked in the contract for this Account. You can take it out without the hub.</dd></div>
      <div><dt>Unsecured</dt><dd>The hub owes it to you, and nothing is locked for it. You decide how much you trust it with.</dd></div>
      <div><dt>You owe</dt><dd>What you have borrowed from the other side.</dd></div>
    </dl>
  </div>
</section>

<style>
  section {
    padding-top: clamp(64px, 7vw, 104px);
  }

  .bars {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.6fr);
    gap: 32px 64px;
    align-items: center;
  }

  .bars p {
    margin-top: 16px;
    color: var(--ink-2);
    font-size: 17px;
  }

  .bars > .site-card {
    padding: 32px;
  }

  /* The value bar of the wallet: a tick for every small step, a long one for every tenth. */
  .bar {
    position: relative;
    display: grid;
    grid-template-columns: 62fr 25fr 13fr;
    height: 44px;
    overflow: hidden;
    border-radius: 6px;
  }

  .bar i:nth-child(1) { background: var(--own); }
  .bar i:nth-child(2) { background: var(--promise); }
  .bar i:nth-child(3) { background: var(--owe); }

  .bar::after {
    content: '';
    position: absolute;
    inset: 0;
    background:
      repeating-linear-gradient(90deg, transparent 0 118px, var(--tick) 118px 120px) bottom / 100% 24px no-repeat,
      repeating-linear-gradient(90deg, transparent 0 11px, var(--tick) 11px 12px) bottom / 100% 10px no-repeat;
  }

  .bars dl {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 24px;
    margin: 24px 0 0;
  }

  .bars dt {
    display: flex;
    align-items: center;
    gap: 8px;
    font-weight: 600;
  }

  .bars dt::before {
    content: '';
    width: 12px;
    height: 12px;
    border-radius: 3px;
    background: var(--own);
  }

  .bars div:nth-child(2) > dt::before { background: var(--promise); }
  .bars div:nth-child(3) > dt::before { background: var(--owe); }

  .bars dd {
    margin: 6px 0 0;
    color: var(--ink-2);
    font-size: 15px;
  }

  @media (max-width: 900px) {
    .bars {
      grid-template-columns: minmax(0, 1fr);
    }
  }

  @media (max-width: 640px) {
    .bars > .site-card {
      padding: 20px;
    }

    .bars dl {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
