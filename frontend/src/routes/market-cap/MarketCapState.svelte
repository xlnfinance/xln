<script lang="ts">
  export let loading: boolean;
  export let error: string;
  export let reload: () => void;
</script>

{#if loading}
  <div class="state"><div class="loader"></div><strong>Reading verified relay markets</strong><span>Combining CONTROL and DIVIDEND across every connected Hub.</span></div>
{:else if error}
  <div class="state error"><b>!</b><strong>Live valuation is unavailable</strong><span>{error}</span><button on:click={reload}>Try again</button></div>
{:else}
  <div class="state"><b>○</b><strong>No Entities match this view</strong><span>Change a filter. Missing prices are never replaced with estimates.</span></div>
{/if}

<style>
  .state{display:flex;min-height:300px;flex-direction:column;align-items:center;justify-content:center;padding:40px;text-align:center}.state strong{margin:14px 0 7px}.state span{max-width:520px;color:#77817b;font-size:12px}.state b{display:grid;place-items:center;width:38px;height:38px;border:1px solid #2b332f;border-radius:50%}.loader{width:24px;height:24px;border:2px solid #26302b;border-top-color:#55e59d;border-radius:50%;animation:spin .8s linear infinite}.state button{min-height:38px;padding:0 13px;border:1px solid #29302c;border-radius:9px;background:#111512;color:#aab2ad}@keyframes spin{to{transform:rotate(360deg)}}
</style>
