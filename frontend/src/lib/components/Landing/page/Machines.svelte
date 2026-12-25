<script lang="ts">
  const MACHINES = [
    { name: 'Jurisdiction', text: 'Holds reserves and enforces what was signed. A central bank’s settlement system is one. A public chain such as Ethereum or TRON is one.' },
    { name: 'Entity', text: 'Anybody who can hold money and sign: a person, a company with a board, a bank, a hub.' },
    { name: 'Account', text: 'What two entities owe each other: balance, credit, collateral and the terms of what is still open.' },
  ] as const;
</script>

<section class="block site-wide machines" aria-labelledby="machines-title">
  <div class="head">
    <h2 id="machines-title">Three machines, all of finance</h2>
    <p>Every financial system is built from the same three parts. xln writes each of them down as a program with exact rules.</p>
  </div>

  <div class="stage" role="img" aria-label="A Jurisdiction above, two Entities below it, and the Account between them">
    <div class="field"></div>
    <b class="above">Jurisdiction</b>
    <span class="reserve">Reserve</span><span class="reserve right">Reserve</span>
    <i class="way"></i><i class="way right"></i>
    <i class="entity"></i><i class="entity right"></i>
    <i class="account"></i>
    <b class="under">Entity</b><b class="under middle">Account</b><b class="under right">Entity</b>
  </div>

  <dl>
    {#each MACHINES as machine}<div><dt>{machine.name}</dt><dd>{machine.text}</dd></div>{/each}
  </dl>
  <p class="close">Banks, exchanges, brokers, funds and companies are all built from these three. That is why one system can run them.</p>
</section>

<style>
  .head {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 20px 72px;
  }

  .head p {
    color: var(--ink-2);
    font-size: 18px;
  }

  /* The surface of the Jurisdiction is the surface of the contract in the dispute below. */
  .stage {
    --edge: clamp(28px, 12%, 150px);
    --dot: 44px;
    position: relative;
    height: 278px;
    margin-top: clamp(36px, 4vw, 52px);
    color: var(--ink);
    font-size: 17px;
    line-height: 24px;
  }

  .stage > * {
    position: absolute;
  }

  .stage b {
    font-weight: 600;
  }

  .field {
    top: 0;
    left: 50%;
    width: 100vw;
    height: 112px;
    margin-left: -50vw;
    border-block: 1px solid var(--line);
    background: var(--card);
  }

  .above {
    top: 14px;
    left: 0;
  }

  /* What each Entity holds in the Jurisdiction. */
  .reserve {
    --long: 88px;
    top: 60px;
    left: calc(var(--edge) + var(--dot) / 2 - var(--long) / 2);
    padding-left: calc(var(--long) + 12px);
    color: var(--ink-2);
    font-size: 15px;
  }

  .reserve::before {
    content: '';
    position: absolute;
    top: 4px;
    left: 0;
    width: var(--long);
    height: 16px;
    border-radius: 5px;
    background: var(--display);
  }

  .reserve.right {
    right: calc(var(--edge) + var(--dot) / 2 - var(--long) / 2);
    left: auto;
    padding: 0 calc(var(--long) + 12px) 0 0;
  }

  .reserve.right::before {
    right: 0;
    left: auto;
  }

  .way {
    top: 76px;
    left: calc(var(--edge) + var(--dot) / 2 - 0.75px);
    width: 1.5px;
    height: 112px;
    background: var(--display);
  }

  .way.right {
    right: calc(var(--edge) + var(--dot) / 2 - 0.75px);
    left: auto;
  }

  .entity {
    top: 188px;
    left: var(--edge);
    width: var(--dot);
    height: var(--dot);
    border-radius: 50%;
    background: var(--display);
  }

  .entity.right {
    right: var(--edge);
    left: auto;
  }

  /* The ruler of the wallet without a colour: this is any Account, not a good or a bad one. */
  .account {
    top: 192px;
    right: calc(var(--edge) + var(--dot) + 14px);
    left: calc(var(--edge) + var(--dot) + 14px);
    height: 36px;
    border-radius: 7px;
    background:
      repeating-linear-gradient(90deg, transparent 0 98px, var(--tick) 98px 100px) bottom / 100% 18px no-repeat,
      repeating-linear-gradient(90deg, transparent 0 9px, var(--tick) 9px 10px) bottom / 100% 8px no-repeat,
      var(--ink-3);
  }

  .under {
    top: 244px;
    left: calc(var(--edge) + var(--dot) / 2);
    transform: translateX(-50%);
  }

  .under.middle {
    left: 50%;
  }

  .under.right {
    right: calc(var(--edge) + var(--dot) / 2);
    left: auto;
    transform: translateX(50%);
  }

  dl {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 28px 56px;
    margin: 44px 0 0;
  }

  dt {
    color: var(--display);
    font-size: 24px;
    font-weight: 600;
    letter-spacing: -0.025em;
  }

  dd {
    margin: 8px 0 0;
    color: var(--ink-2);
    font-size: 17px;
  }

  .close {
    max-width: 760px;
    margin-top: 24px;
    color: var(--display);
    font-size: 20px;
    font-weight: 550;
    line-height: 1.4;
    text-wrap: pretty;
  }

  @media (max-width: 900px) {
    .head,
    dl {
      grid-template-columns: minmax(0, 1fr);
    }
  }

  @media (max-width: 640px) {
    .stage {
      --edge: 22px;
      --dot: 36px;
      height: 256px;
      font-size: 15px;
    }

    .reserve {
      --long: 64px;
    }

    .account {
      top: 190px;
      height: 32px;
    }

    .under {
      top: 232px;
    }
  }
</style>
