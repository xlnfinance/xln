<script lang="ts">
  let lang = $state<'ru' | 'en'>('ru');

  const plates = [
    {
      num: '1',
      href: '/lab/three-machines.html',
      enTitle: 'Jurisdiction, Entity, Account',
      enSub: 'Top-50 GDP economies (5 sovereign registries + local official logos), 9 independent L1 J-machines, Entity & Account spectrums.',
      ruTitle: 'Юрисдикция, Сущность, Счёт',
      ruSub: 'Топ-50 стран по ВВП (5 реестров + реальные логотипы), 9 самостоятельных L1 J-машин, спектры Entity и Account.',
    },
    {
      num: '2',
      href: '/lab/the-pipe.html',
      enTitle: 'Keep the pipe. Fix the joints.',
      enSub: 'Vertical engineering section: four cumulative emerald rings seal every leak along the 0–100% collateral spectrum.',
      ruTitle: 'Труба та же. Чиним стыки.',
      ruSub: 'Инженерный разрез: четыре накопительных изумрудных кольца закрывают все утечки на спектре 0–100%.',
    },
    {
      num: '3',
      href: '/lab/one-hundred-dollars.html',
      enTitle: 'What stands behind $100?',
      enSub: 'True-scale comparison: shared deposit insurance fund vs your own Account.',
      ruTitle: 'Что стоит за каждой сотней?',
      ruSub: 'Сравнение в реальном масштабе: общий фонд страхования вкладов против вашего личного счёта.',
    },
  ];

  const companions = [
    {
      href: '/lab/pipe-visual.html',
      enTitle: 'Pipe Upgrades — Animated Edition',
      enSub: 'Live red-leaking pipes overlaid with Proofs, Collateral, Watchtowers, Clauses, and bankruptcy scenarios.',
      ruTitle: 'Апгрейд труб — анимированная версия',
      ruSub: 'Протекающие трубы с послойным наложением пруфов, залога, сторожевых башен, клауз и сценария банкротства.',
    },
    {
      href: '/lab/rcpan-visual.html',
      enTitle: 'RCPAN vs Deposit Insurance — Simulator',
      enSub: 'Interactive bank-run, moral hazard, and unilateral exit simulator.',
      ruTitle: 'RCPAN против страхования вкладов — симулятор',
      ruSub: 'Интерактивный симулятор банк-рана, морального риска и одностороннего выхода.',
    },
  ];
</script>

<svelte:head>
  <meta name="robots" content="noindex, nofollow" />
  <title>XLN Lab</title>
</svelte:head>

<div class="lab-sheet">
  <header class="lab-top">
    <span class="lab-brand">XLN Lab</span>
    <div class="lab-lang" role="group" aria-label="Language">
      <button type="button" class:active={lang === 'ru'} onclick={() => (lang = 'ru')}>RU</button>
      <button type="button" class:active={lang === 'en'} onclick={() => (lang = 'en')}>EN</button>
    </div>
  </header>

  <section class="lab-main">
    <h1>{lang === 'ru' ? 'Три пластины.' : 'Three plates.'}</h1>
    <p class="lab-lead">
      {lang === 'ru'
        ? 'XLN — это вся линия. Всё остальное — лишь её отрезки.'
        : 'XLN is the line. Everything else is a segment of it.'}
    </p>

    <ul class="lab-list">
      {#each plates as p (p.href)}
        <li>
          <a href={`${p.href}?lang=${lang}`}>
            <span class="lab-num">{p.num}</span>
            <span class="lab-copy">
              <strong>{lang === 'ru' ? p.ruTitle : p.enTitle}</strong>
              <span>{lang === 'ru' ? p.ruSub : p.enSub}</span>
            </span>
          </a>
        </li>
      {/each}
    </ul>

    <div class="lab-divider"></div>
    <p class="lab-kicker">{lang === 'ru' ? 'Визуальные версии' : 'Animated companions'}</p>
    <ul class="lab-list compact">
      {#each companions as c (c.href)}
        <li>
          <a href={`${c.href}?lang=${lang}`}>
            <span class="lab-copy">
              <strong>{lang === 'ru' ? c.ruTitle : c.enTitle}</strong>
              <span>{lang === 'ru' ? c.ruSub : c.enSub}</span>
            </span>
          </a>
        </li>
      {/each}
    </ul>
  </section>
</div>

<style>
  .lab-sheet {
    min-height: 100vh;
    background: #ffffff;
    color: #151517;
    font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Helvetica Neue', system-ui, sans-serif;
    padding: 0 32px 64px;
  }

  .lab-top,
  .lab-main {
    width: min(100%, 920px);
    margin: 0 auto;
  }

  .lab-top {
    height: 56px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 13px;
  }

  .lab-brand { font-weight: 500; }

  .lab-lang { display: flex; gap: 16px; }
  .lab-lang button {
    appearance: none;
    background: transparent;
    border: 0;
    padding: 0;
    font: inherit;
    font-size: 13px;
    color: #6b6b70;
    cursor: pointer;
  }
  .lab-lang button.active { color: #151517; font-weight: 500; }

  .lab-main { padding-top: 48px; }
  h1 {
    margin: 0;
    font-size: 34px;
    line-height: 40px;
    font-weight: 500;
    letter-spacing: -0.022em;
  }
  .lab-lead {
    margin: 8px 0 40px;
    font-size: 16px;
    line-height: 24px;
    color: #545459;
  }

  .lab-list {
    list-style: none;
    margin: 0;
    padding: 0;
    border-top: 1px solid #d9d9dc;
  }
  .lab-list li { border-bottom: 1px solid #d9d9dc; }
  .lab-list a {
    display: flex;
    align-items: baseline;
    gap: 24px;
    padding: 20px 0;
    color: #151517;
    text-decoration: none;
  }
  .lab-list a:hover strong { border-bottom-color: #151517; }

  .lab-num {
    width: 24px;
    font-size: 21px;
    font-weight: 500;
    color: #6b6b70;
    font-variant-numeric: tabular-nums;
  }

  .lab-copy { display: flex; flex-direction: column; gap: 4px; }
  .lab-copy strong {
    font-size: 21px;
    line-height: 28px;
    font-weight: 500;
    letter-spacing: -0.012em;
    border-bottom: 1px solid transparent;
    align-self: flex-start;
  }
  .lab-copy span {
    font-size: 16px;
    line-height: 24px;
    color: #545459;
  }

  .lab-divider { height: 48px; }
  .lab-kicker {
    margin: 0 0 8px;
    font-size: 13px;
    color: #6b6b70;
  }
  .lab-list.compact .lab-copy strong { font-size: 16px; line-height: 24px; }
  .lab-list.compact .lab-copy span { font-size: 13px; line-height: 20px; }

  @media (max-width: 600px) {
    .lab-sheet { padding: 0 16px 48px; }
    .lab-main { padding-top: 24px; }
  }
</style>
