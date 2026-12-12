# Institutional Review Committee (`bun run review:committee`)

**[← Index](readme.md)** | **[Kaizen Engine](kaizen.md)** | **[Owner Profile](owner-profile.md)**

**Role:** Automated live-browser and 5-persona institutional quality gate for public documentation, web reading surfaces, and architectural explainers.

---

## 1. Purpose and Target Audience

`xln` does not optimize public documentation or product surfaces for retail hype. Every public page (`/` and `/docs`) is evaluated through the lens of the **five institutional decision-makers** who govern monetary policy, banking infrastructure, payment networks, regulated custody, and cryptographic protocol standards:

| Seat | Institutional Archetype | Primary Evaluation Lens | Model Family |
|---|---|---|---|
| **1** | **Central Bank Deputy Governor / Policymaker** (BIS / ECB `T2` / Fed) | Systemic stability, PFMI Principles 8/12/13 finality, honest Diamond–Dybvig risk boundaries, regulatory legibility | `claude-opus-5-5` |
| **2** | **Tier-1 Commercial Bank Chief Architect** (JPMorgan / Citi Treasury) | Correspondent credit efficiency, `BatchScratch` netting velocity, `Board / Control / Dividend` corporate governance | `claude-fable-5-2` |
| **3** | **Global FinTech & Payments Principal** (Stripe / Adyen / Wise) | 60-second executive comprehension, rendered web typography/math/diagrams, inbound capacity UX, fee predictability | `claude-fable-5-2` |
| **4** | **Regulated Exchange & Custody CTO** (Coinbase / Anchorage) | Provable bilateral accounts vs. CEX database screenshots, EVM + native TRON custody, `Hanko` grace & Watchtower safety | `gpt-6.2-astra` |
| **5** | **Frontier Mechanism-Design Partner** (Paradigm / Formal Verification) | `Int512`/`Int768` bounds, `Unilateral Exit Theorem`, `Swap` option game theory, `HashLadder` cross-`J` preconditions | `claude-opus-5-5` |

---

## 2. Two-Stage Execution Pipeline

Running `bun run review:committee` executes two sequential stages without touching working-tree files:

1. **Headless Browser Site Walk (Playwright Chromium — Desktop `1440×900` + Mobile `390×844`):**
   - Walks `/`, `/docs?doc=readme`, `/docs?doc=intro`, `/docs?doc=core%2Fuft`, `/docs?doc=core%2Fjea-machines`, `/docs?doc=core%2Finvariant`, `/docs?doc=core%2Fclauses-and-books`, and `/docs?doc=glossary`.
   - Captures full-page PNG screenshots and verifies **monochrome surface hygiene** (`rgb(255, 255, 255)` paper canvas, `0` green/neon elements, `0` personal author attributions), **zero console errors**, **zero HTTP `4xx/5xx` asset failures**, **zero unrendered LaTeX/Mermaid/footnote leaks**, and **zero horizontal viewport overflow**.
2. **Parallel 3-Family Subscription Panel (`Opus 5.5` + `Fable 5.2` + `Astra 6.2`):**
   - Inspects the live browser telemetry alongside the Markdown and Svelte/UI sources in strictly read-only mode.
   - Records each seat's `/1000` sub-scores, **First-30-Second Gut Impression**, **What Convinces Me**, and **Top Polish Lever** into `<outDir>/committee-report.md`.

```bash
# Fast browser-only visual/DOM telemetry + screenshots (~8s)
bun run review:committee --browser-only --out /tmp/xln-committee-smoke

# Full 5-seat Institutional Review Committee (~90s, $0 local subscriptions)
bun run review:committee --out /tmp/xln-committee-latest
```
