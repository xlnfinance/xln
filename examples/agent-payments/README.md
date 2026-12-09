# Agent Payments Examples (A2A & Paid Qwen Inference)

Runnable examples built on [`core/node/api/payments/agent-sdk.ts`](../../core/node/api/payments/agent-sdk.ts), sharing the single canonical `RuntimeAdapter` and Paybook HTLC path (no separate ledger or on-chain transfer stub).

## Prerequisites

Start the local dev stand (`H2` and `H3` participants with open bilateral accounts):

```sh
bun dev
```

For paid inference, run a lightweight OpenAI-compatible Qwen backend such as local Ollama (`qwen2.5:0.5b`) or OpenRouter:

```sh
ollama serve
ollama pull qwen2.5:0.5b
```

## 1. Agent-to-Agent (A2A) Settlement

Send `1.00 USDC` (`1000000` base units) from `H2` to `H3` with durable SQLite intent deduplication:

```sh
bun examples/agent-payments/a2a-transfer.ts
```

## 2. Paid Qwen Inference (MPP & x402)

Start the merchant inference proxy (HTTP `402` challenge -> bilateral HTLC receipt verification -> Qwen completion):

```sh
QWEN_MODEL=qwen2.5:0.5b bun examples/agent-payments/qwen-paid-inference.ts --mode=server
```

Run an autonomous buyer agent against the endpoint over MPP or x402:

```sh
bun examples/agent-payments/qwen-paid-inference.ts --mode=client
bun examples/agent-payments/qwen-paid-inference.ts --mode=client --protocol=x402
```

For OpenRouter instead of local Ollama:

```sh
QWEN_BASE_URL=https://openrouter.ai/api/v1 QWEN_MODEL=qwen/qwen3-14b QWEN_API_KEY="$OPENROUTER_API_KEY" \
  bun examples/agent-payments/qwen-paid-inference.ts --mode=server
```

See [docs/agent-payments.md](../../docs/agent-payments.md) for protocol guarantees and threat boundaries.
