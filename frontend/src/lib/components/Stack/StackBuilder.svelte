<script lang="ts">
  import {
    GWEI_DECIMALS, USD_DECIMALS, batchGas, capShareBps, extrapolated, feeOf, formatBps, limitViolations, parseCount, parseDecimal,
  } from '#lib/stack/gas-builder.ts';
  import { formatGas, gasOf, isWrite, stackData } from '#lib/stack/stack-data.ts';

  type Estimate = { gas: number; basis: string; caveats: string[] };
  type PlanItem = { id: number; label: string; gas: number };

  const model = stackData.model;
  const fit = stackData.measured.model;
  const MODEL_TARGET = 'model';
  const modelLabel = `${model.unit}.${model.functionName}`;
  const labelOf = (key: string): string => model.params.find(param => param.key === key)?.label ?? key;
  const percent = (ratio: number): string => `${(ratio * 100).toFixed(1)}%`;

  const constantTargets = stackData.units.flatMap(unit =>
    unit.functions
      .filter(fn => isWrite(fn) && !(unit.name === model.unit && fn.name === model.functionName))
      .flatMap(fn => {
        const gas = gasOf(unit, fn);
        return gas ? [{ value: `fn:${unit.name}.${fn.selector}`, unit: unit.name, label: `${unit.name}.${fn.name}`, gas }] : [];
      }));
  const deployTargets = stackData.units.flatMap(unit => {
    const gas = stackData.measured.deployGas[unit.name];
    return gas === undefined ? [] : [{ value: `deploy:${unit.name}`, label: `Deploy ${unit.name}`, gas }];
  });

  let target = $state(MODEL_TARGET);
  let chainKey = $state(stackData.chains[0]?.key ?? '');
  // One reserve transfer to an existing holder, signed by one key: the smallest useful batch.
  let counts = $state<Record<string, string>>(Object.fromEntries(model.params.map(param => [param.key, param.key === 'r2rExisting' ? '1' : ''])));
  let gasPriceText = $state('');
  let nativePriceText = $state('');
  let plan = $state<PlanItem[]>([]);
  let nextId = 1;

  const chain = $derived(stackData.chains.find(candidate => candidate.key === chainKey));
  const gasPrice = $derived(parseDecimal(gasPriceText, GWEI_DECIMALS, 'Gas price'));
  const nativePrice = $derived(parseDecimal(nativePriceText, USD_DECIMALS, 'Native token price'));

  const estimate = $derived.by((): { ok: true; value: Estimate } | { ok: false; errors: string[] } => {
    if (target !== MODEL_TARGET) {
      const constant = constantTargets.find(candidate => candidate.value === target);
      if (constant) {
        return { ok: true, value: {
          gas: constant.gas.median,
          basis: `Median of ${formatGas(constant.gas.calls)} calls in the Foundry suite; they ranged from ${formatGas(constant.gas.min)} to ${formatGas(constant.gas.max)}. This function has no size model.`,
          caveats: [],
        } };
      }
      const deployment = deployTargets.find(candidate => candidate.value === target);
      if (deployment) {
        return { ok: true, value: { gas: deployment.gas, basis: 'Receipt of the deployment transaction on a local Osaka chain.', caveats: [] } };
      }
      return { ok: false, errors: ['Pick a function.'] };
    }
    const parsed = model.params.map(param => ({ param, result: parseCount(counts[param.key] ?? '', param) }));
    const errors = parsed.flatMap(({ result }) => (result.ok ? [] : [result.error]));
    if (errors.length) return { ok: false, errors };
    const values = Object.fromEntries(parsed.flatMap(({ param, result }) => (result.ok ? [[param.key, result.value]] : [])));
    const violations = limitViolations(values, model.constraints, stackData.limits, labelOf);
    if (violations.length) return { ok: false, errors: violations.map(violation => `The contract rejects this batch. ${violation}`) };
    const beyond = extrapolated(values, fit);
    return { ok: true, value: {
      gas: batchGas(values, fit, model.oneTime),
      basis: `Linear model fitted to ${fit.points.length} measured batches; its largest error on them is ${percent(fit.maxRelativeError)}` +
        (fit.validationMaxRelativeError === null ? '.' : `, and ${percent(fit.validationMaxRelativeError)} on mixed batches it was not fitted to.`),
      caveats: beyond.map(key => `${labelOf(key)} is above the largest measured count (${fit.measuredRange[key]?.max ?? 0}): extrapolated.`),
    } };
  });

  const priceErrors = $derived([gasPrice, nativePrice].flatMap(result => (result.ok ? [] : [result.error])));
  const feeFor = (gas: number) =>
    gasPrice.ok && gasPrice.value !== null && nativePrice.ok ? feeOf(gas, gasPrice.value, nativePrice.value) : null;
  const capShare = (gas: number): string | null =>
    chain?.gasCap ? formatBps(capShareBps(gas, chain.gasCap)) : null;
  const planGas = $derived(plan.reduce((total, item) => total + item.gas, 0));
  const planFee = $derived(chain?.ethereumSchedule ? feeFor(planGas) : null);

  const targetLabel = (): string =>
    target === MODEL_TARGET
      ? modelLabel
      : [...constantTargets, ...deployTargets].find(candidate => candidate.value === target)?.label ?? target;

  function addToPlan(): void {
    if (!estimate.ok) return;
    plan = [...plan, { id: nextId++, label: targetLabel(), gas: estimate.value.gas }];
  }
</script>

<div class="builder" data-testid="stack-builder">
  <div class="builder-inputs">
    <label class="wide">
      <span>Transaction</span>
      <select bind:value={target} data-testid="builder-target">
        <optgroup label="Sized model">
          <option value={MODEL_TARGET}>{modelLabel} — batch of operations</option>
        </optgroup>
        {#each stackData.units as unit (unit.name)}
          {@const options = constantTargets.filter(candidate => candidate.unit === unit.name)}
          {#if options.length}
            <optgroup label="{unit.name} — measured median">
              {#each options as option (option.value)}<option value={option.value}>{option.label}</option>{/each}
            </optgroup>
          {/if}
        {/each}
        <optgroup label="Deployment">
          {#each deployTargets as option (option.value)}<option value={option.value}>{option.label}</option>{/each}
        </optgroup>
      </select>
    </label>

    {#if target === MODEL_TARGET}
      <fieldset>
        <legend>What the batch contains</legend>
        <div class="count-grid">
          {#each model.params as param (param.key)}
            {#if param.flag}
              <label class="check">
                <input
                  type="checkbox"
                  checked={counts[param.key] === '1'}
                  onchange={event => { counts[param.key] = event.currentTarget.checked ? '1' : ''; }}
                  data-testid="builder-count-{param.key}"
                />
                <span>{param.label}</span>
              </label>
            {:else}
              <label>
                <span>{param.label}</span>
                <input
                  type="text"
                  inputmode="numeric"
                  autocomplete="off"
                  placeholder={String(param.min)}
                  bind:value={counts[param.key]}
                  aria-invalid={!parseCount(counts[param.key] ?? '', param).ok}
                  data-testid="builder-count-{param.key}"
                />
              </label>
            {/if}
          {/each}
        </div>
      </fieldset>
    {/if}

    <fieldset>
      <legend>Chain and price</legend>
      <div class="count-grid">
        <label>
          <span>Chain</span>
          <select bind:value={chainKey} data-testid="builder-chain">
            {#each stackData.chains as option (option.key)}<option value={option.key}>{option.name}</option>{/each}
          </select>
        </label>
        <label>
          <span>Gas price, gwei</span>
          <input type="text" inputmode="decimal" autocomplete="off" placeholder="e.g. 0.5" bind:value={gasPriceText}
            aria-invalid={!gasPrice.ok} data-testid="builder-gas-price" />
        </label>
        <label>
          <span>{chain?.nativeSymbol ?? 'Native token'} price, USD</span>
          <input type="text" inputmode="decimal" autocomplete="off" placeholder="e.g. 3000" bind:value={nativePriceText}
            aria-invalid={!nativePrice.ok} data-testid="builder-native-price" />
        </label>
      </div>
    </fieldset>
  </div>

  <div class="builder-result" aria-live="polite">
    {#if !estimate.ok || priceErrors.length}
      <ul class="errors" role="alert" data-testid="builder-errors">
        {#each [...(estimate.ok ? [] : estimate.errors), ...priceErrors] as error (error)}<li>{error}</li>{/each}
      </ul>
    {/if}
    {#if chain && !chain.ethereumSchedule}
      <p class="result-gas" data-testid="builder-gas">Not measured on this chain</p>
      <p class="basis">
        {chain.name} prices execution differently from Ethereum, and nothing here was run under its rules, so no gas or fee is shown.
        {#if chain.gasCap}Its cap is {formatGas(chain.gasCap)} gas per {chain.capKind}.{/if}
      </p>
    {:else if estimate.ok}
      {@const fee = feeFor(estimate.value.gas)}
      {@const share = capShare(estimate.value.gas)}
      <p class="result-label">Predicted gas</p>
      <p class="result-gas" data-testid="builder-gas">{formatGas(estimate.value.gas)}</p>
      <dl>
        {#if chain?.gasCap && share}
          <div>
            <dt>Of {chain.name}'s {chain.capKind === 'block' ? 'block gas limit' : 'per-transaction cap'} ({formatGas(chain.gasCap)})</dt>
            <dd class:over={estimate.value.gas > chain.gasCap} data-testid="builder-cap-share">{share}</dd>
          </div>
        {/if}
        <div>
          <dt>Fee</dt>
          <dd data-testid="builder-fee">
            {#if fee}{fee.native} {chain?.nativeSymbol}{fee.usd ? ` · ${fee.usd}` : ''}{:else}enter a gas price{/if}
          </dd>
        </div>
      </dl>
      <p class="basis" data-testid="builder-basis">{estimate.value.basis}</p>
      {#each estimate.value.caveats as caveat (caveat)}<p class="basis warn">{caveat}</p>{/each}
      {#if chain && chain.key !== 'ethereum'}
        <p class="basis">Gas is the Ethereum-schedule measurement, shown against {chain.name}'s cap; it was not re-measured there.</p>
      {/if}
      <button type="button" class="primary" onclick={addToPlan} data-testid="builder-add">Add to plan</button>
    {:else}
      <p class="result-gas" data-testid="builder-gas">—</p>
    {/if}
  </div>

  {#if plan.length}
    <div class="plan" data-testid="builder-plan">
      <h3>Plan</h3>
      <ul>
        {#each plan as item (item.id)}
          <li>
            <span>{item.label}</span>
            <b>{formatGas(item.gas)}</b>
            <button type="button" aria-label="Remove {item.label}" onclick={() => { plan = plan.filter(other => other.id !== item.id); }}>Remove</button>
          </li>
        {/each}
      </ul>
      <p class="plan-total">
        <span>{plan.length} transactions, Ethereum-schedule gas</span>
        <b data-testid="builder-plan-gas">{formatGas(planGas)} gas</b>
        {#if planFee}<span>{planFee.native} {chain?.nativeSymbol}{planFee.usd ? ` · ${planFee.usd}` : ''}</span>{/if}
      </p>
    </div>
  {/if}
</div>
