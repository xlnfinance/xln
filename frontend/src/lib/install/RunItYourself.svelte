<script lang="ts">
  import { TerminalSquare } from 'lucide-svelte';
  import { hubLines, JURISDICTION_LINES, WATCHTOWER_LINES } from './platforms.ts';

  /** The address of the node package. Before it is published nobody can start a hub with it. */
  let { launcherUrl }: { launcherUrl: string | undefined } = $props();
</script>

{#snippet lines(commands: readonly string[], works: boolean)}
  <!-- A long command moves inside its own box, and a keyboard must reach it too. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <pre class:later={!works} tabindex="0" aria-label={works ? 'Commands' : 'Commands of a later release'}>{commands.join('\n')}</pre>
{/snippet}

<article class="site-card" id="run-it-yourself" data-testid="install-run-it-yourself">
  <TerminalSquare size={22} />
  <h3>Run it yourself</h3>
  <p>xln needs no permission from us. Each part runs on a computer of yours that stays on.</p>

  <section data-testid="run-hub">
    <h4>Start a hub {#if !launcherUrl}<small>soon</small>{/if}</h4>
    <p>A hub passes on payments between its customers. {launcherUrl ? 'Needs Bun 1.3 or newer.' : 'These commands work from the next testnet release.'}</p>
    {@render lines(hubLines(launcherUrl), Boolean(launcherUrl))}
    <p><code>--derive-cli</code> creates your keys in the console, outside the browser. <code>status</code> shows the IDs for the lines below it. Put test money into your reserve before you connect.</p>
    <p>Your customers can pay each other at once. Payments to customers of another hub need the agreement of that hub: connect to it, and its owner types <code>xln hub publish &lt;their ID&gt; &lt;your ID&gt;</code>. The money that you move into your Account with that hub is what your customers can pay there.</p>
  </section>

  <section data-testid="run-watchtower">
    <h4>Run your own watchtower</h4>
    <p>It keeps an encrypted copy of your wallet. While you are offline, it answers a dispute that uses an old state. It cannot start a dispute, and it takes no part in swaps between two networks. Needs Git and Bun 1.4.</p>
    {@render lines(WATCHTOWER_LINES, true)}
    <p>The second line makes the tower’s own key. The last one shows its address: send it a little test ETH for network fees. Put HTTPS in front of port 9100, and enter that address when you create a wallet.</p>
  </section>

  <section data-testid="run-jurisdiction">
    <h4>Start your own jurisdiction <small>soon</small></h4>
    <p>A network of your own with four authorities and the xln contracts. These commands come with a later release.</p>
    {@render lines(JURISDICTION_LINES, false)}
    <p>It will print the entry that a hub or a wallet needs to use your network.</p>
  </section>

  <p class="sums">You look after the computer yourself. <a href="/releases">Signed releases</a></p>
</article>

<style>
  article {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
    padding: 24px;
    scroll-margin-top: 84px;
  }

  h3 {
    margin-top: 6px;
  }

  section {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 8px;
    margin-top: 10px;
    padding-top: 18px;
    border-top: 1px solid var(--line);
  }

  h4 {
    margin: 0;
    font-size: 16px;
    font-weight: 600;
  }

  small {
    margin-left: 4px;
    color: var(--ink-3);
    font-size: 14px;
    font-weight: 400;
  }

  p {
    color: var(--ink-2);
    font-size: 15px;
  }

  pre {
    margin: 0;
    padding: 12px 14px;
    overflow-x: auto;
    border-radius: 10px;
    background: var(--well);
    color: var(--ink);
    font: 14px/1.7 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }

  pre.later {
    border: 1px dashed var(--line);
    background: transparent;
    color: var(--ink-3);
    user-select: none;
  }

  .sums {
    margin-top: 8px;
    font-size: 14px;
  }

  .sums a {
    text-decoration: underline;
    text-underline-offset: 3px;
  }
</style>
