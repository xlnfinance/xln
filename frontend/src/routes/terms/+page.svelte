<script lang="ts">
  import SiteFooter from '#lib/components/Landing/SiteFooter.svelte';
  import SiteHeader from '#lib/components/Landing/SiteHeader.svelte';
  import type { SiteTheme } from '#lib/components/Landing/theme.ts';

  let theme = $state<SiteTheme>('light');
</script>

<svelte:head>
  <title>xln · Terms and rules</title>
  <meta
    name="description"
    content="Self-custody, passphrase responsibility, 24-hour dispute liveness, watchtowers, hub credit risk, local screen lock, and testnet notice for xln."
  />
</svelte:head>

<div class="site terms" lang="en">
  <SiteHeader bind:theme />
  <main id="content">
    <section class="site-wide">
      <h1>Terms and rules</h1>
      <p class="lede">
        Read these rules before creating or funding an xln wallet. Nobody can override them or reverse a settled dispute.
      </p>

      <div class="rules">
        <article class="site-card">
          <h2>1. Self-custody and your password</h2>
          <p>
            Only you hold your wallet keys. Nobody — not this site, not a hub, and not a watchtower — can reset, unlock,
            or recover your wallet for you.
          </p>
          <p>
            Never forget your wallet name, passphrase, security level, or 12/24-word recovery phrase. Keep an encrypted
            backup of your wallet state alongside your recovery details.
          </p>
        </article>

        <article class="site-card">
          <h2>2. 24-hour liveness for disputes and watchtowers</h2>
          <p>
            If a counterparty submits an outdated balance on-chain, your wallet must come online at least once within
            the dispute window (24 hours) to publish the newer signed balance.
          </p>
          <p>
            If you cannot guarantee staying online every 24 hours, enable independent watchtowers. While your wallet is
            online it sends encrypted updates to your watchtowers automatically so they can answer outdated disputes
            while your device is asleep or offline.
          </p>
        </article>

        <article class="site-card">
          <h2>3. Hub credit and locked collateral</h2>
          <p>
            Any balance a hub owes you above locked collateral is the hub’s credit promise. If the hub fails or stops
            responding, unsecured balances above collateral are at risk.
          </p>
          <p>
            Use automatic collateral protection or lock collateral manually for larger balances. Collateral locked in the
            jurisdiction contract stays protected by your signed proofs.
          </p>
        </article>

        <article class="site-card">
          <h2>4. Local session and screen lock</h2>
          <p>
            By default, your wallet stays signed in on this device so it can continue receiving payments and updating
            proofs in the background without logging you out.
          </p>
          <p>
            In Settings you can enable an inactivity screen lock. Locking hides your wallet and requires your password
            to view balances or send payments, while keeping your wallet connected to receive incoming payments. On a
            shared computer, use Sign out to close the session completely and stop receiving payments.
          </p>
        </article>

        <article class="site-card">
          <h2>5. Testnet and open-source notice</h2>
          <p>
            Test Jurisdictions use test funds with no real monetary value and may be reset or upgraded at any time.
            Always double-check whether you are using a test Jurisdiction before accepting value.
          </p>
          <p>
            xln is open-source software (AGPL-3.0) provided as-is, without warranties. You are responsible for securing
            your device, passwords, backups, and watchtower configuration.
          </p>
        </article>
      </div>

      <p class="back"><a href="/install">Join xln</a> · <a href="/ui/">Open wallet</a></p>
    </section>
  </main>
  <SiteFooter />
</div>

<style>
  section {
    padding-top: clamp(28px, 4.5vw, 60px);
    padding-bottom: clamp(48px, 6vw, 88px);
  }

  .lede {
    max-width: 68ch;
    margin: 14px 0 32px;
    color: var(--ink-2);
    font-size: 17px;
    line-height: 1.55;
  }

  .rules {
    display: grid;
    gap: 16px;
    max-width: 78ch;
  }

  article {
    display: grid;
    gap: 10px;
    padding: 24px;
  }

  h2 {
    margin: 0;
    font-size: 20px;
  }

  article p {
    margin: 0;
    color: var(--ink-2);
    font-size: 15px;
    line-height: 1.6;
  }

  .back {
    margin-top: 28px;
    color: var(--ink-2);
    font-size: 15px;
  }

  .back a {
    text-decoration: underline;
    text-underline-offset: 3px;
  }
</style>
