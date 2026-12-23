<!-- A board replacement that the Jurisdiction has accepted: who, how many votes, when, and the button that completes it. -->
<script lang="ts">
  import { seatsThatCanSign, type PendingBoard } from './ownership-flow';

  export let pending: PendingBoard;
  export let currentValidators: readonly string[];
  export let signerId: string;
  export let disabled: boolean;
  export let onComplete: () => void | Promise<void>;

  $: board = pending.board;
  $: due = pending.now >= pending.readyAt;
  $: signing = board ? seatsThatCanSign(board, currentValidators) : null;
  $: totalVotes = board?.validators.reduce((sum, seat) => sum + (board?.shares[seat] ?? 0n), 0n) ?? 0n;
</script>

<section class="pending" data-testid="pending-board">
  <strong>A new board has been chosen</strong>
  {#if board}
    {#each board.validators as seat}
      <div data-testid="pending-board-seat">
        <span title={seat}>{seat.slice(0, 10)}…{seat.slice(-6)}{seat === signerId.toLowerCase() ? ' (you)' : ''}</span>
        <span>votes {(board.shares[seat] ?? 0n).toString()}</span>
        {#if signing?.waiting.includes(seat)}<p>New director: this person’s device cannot take part yet.</p>{/if}
      </div>
    {/each}
    <p>A decision needs {board.threshold.toString()} of {totalVotes.toString()} votes.</p>
  {:else}
    <p>Somebody on this board is not an ordinary signer, so no wallet can run it. If it takes effect, the company stops until another board replaces it.</p>
  {/if}
  <p>It can take effect {due ? 'now' : `on ${new Date(Number(pending.readyAt) * 1000).toLocaleString()}`}.</p>
  {#if signing && !signing.enough}
    <p>The directors who can take part do not have enough votes on this board, so completing the replacement would stop the company.</p>
  {/if}
  <button data-testid="pending-board-complete" disabled={disabled || !due || !signing?.enough} on:click={onComplete}>Complete the replacement</button>
</section>

<style>
  .pending { display: grid; gap: 8px; padding: 16px; border: 1px solid var(--theme-border, #2b2b30); border-radius: 14px; font-size: 12px; }
  .pending div { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 12px; }
  p { width: 100%; margin: 0; color: var(--theme-text-muted, #8b8b94); line-height: 1.5; }
  button { justify-self: start; min-height: 36px; padding: 8px 12px; border: 1px solid color-mix(in srgb, var(--theme-accent, #fbbf24) 45%, transparent); border-radius: 9px; color: var(--theme-accent, #fbbf24); background: color-mix(in srgb, var(--theme-accent, #fbbf24) 10%, transparent); cursor: pointer; }
  button:disabled { opacity: .4; cursor: not-allowed; }
</style>
