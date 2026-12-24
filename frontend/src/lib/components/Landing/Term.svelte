<script lang="ts">
  /** The two words for what an Account rests on, the same as in the wallet. The meaning opens on hover, on focus and on tap. */
  const TERMS = {
    collateralized: { word: 'Collateralized', mark: 'var(--own)', meaning: 'Locked in the contract for this one Account. You can take it out without the other side.' },
    unsecured: { word: 'Unsecured', mark: 'var(--promise)', meaning: 'The other side owes it to you and has signed for it. Nothing is locked for it. You set how much you accept.' },
  } as const;
  let { of }: { of: keyof typeof TERMS } = $props();
  const id = $props.id();
  const term = $derived(TERMS[of]);
</script>

<span class="term">
  <button type="button" aria-describedby={id} onclick={event => event.currentTarget.focus()}><i style:background={term.mark}></i>{term.word}</button>
  <span role="tooltip" {id}>{term.meaning}</span>
</span>

<style>
  .term {
    position: relative;
    display: inline-block;
  }

  button {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 4px 0;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    text-decoration: underline dotted var(--ink-3);
    text-underline-offset: 4px;
    cursor: help;
  }

  i {
    width: 11px;
    height: 11px;
    border-radius: 3px;
  }

  [role='tooltip'] {
    position: absolute;
    bottom: calc(100% + 6px);
    left: 0;
    z-index: 5;
    visibility: hidden;
    width: 250px;
    padding: 12px 14px;
    border-radius: 10px;
    background: var(--display);
    color: var(--bg);
    font-size: 14px;
    line-height: 1.4;
    opacity: 0;
    transition: opacity 0.15s;
  }

  .term:hover [role='tooltip'],
  button:focus + [role='tooltip'] {
    visibility: visible;
    opacity: 1;
  }

  @media (max-width: 640px) {
    [role='tooltip'] {
      width: 200px;
    }
  }
</style>
