# Agentic dashboard

The only page source is [index.html](../frontend/static/agentic/index.html). The public
testnet serves it at `/agentic/`. It requests health every 30 seconds and GitHub main,
its push workflow and SHA-pinned checklist every five minutes. A failed read clears
the affected result. Health expires after 90 seconds, GitHub after six minutes.
Activity counts only the latest 30 commits returned by GitHub, using committer times.
The dashboard reads no transcripts and grants no release authority.

## Optional public receipt

Use a clean checkout of the reviewed commit and a dedicated directory containing
a completed `gate.json` from `gate:core` or `gate:mainnet` and/or individual review
receipts. A core run establishes only core evidence. Each advisory receipt
(`opus.out`, `grok.out`, `neon.out`, `astra.out`) must be a separate four-line record
produced from that seat's explicit decision on this commit.

```text
SHA: <full lowercase git commit>
SEAT: <lowercase seat>
AT: <UTC ISO timestamp with milliseconds>
VERDICT: <AGREE or AMEND>
```

Run `bun tools/agentic-dashboard/publish.ts <receipt-directory>`. The command
prepares a content-addressed public summary in `.logs/agentic-dashboard/<commit>/`.
Keep the original evidence private. Inspect the summary and archive it outside
the build. The digest detects corruption. The operator is responsible for
authenticating the source records. Never turn a patch recommendation into a vote
on the release or reuse a prior verdict with a new date.

Follow [deployment order](deployment/deployment.md). With publication authority,
serialize with web installation, back up the current receipt outside the build,
and atomically rename the complete reviewed summary in the same directory to
`frontend/build/agentic/evidence-v1.json`. Use a single writer. Restore the prior
file on failed verification. A normal web artifact install carries that public
file forward. A clean build without a receipt serves an empty envelope.
The page accepts only its own schema, exact commit and tree and evidence under
24 hours old. Its live readings work independently of that file. Retire any
old HTML and `data.json` upload jobs before switching the site.

## Verification

Run `bun test tools/agentic-dashboard`. Script and style changes require updating
the corresponding CSP SHA-256 digests over the exact inline bytes. After building
both hosted shells, run `bun test scripts/deployment/web-artifacts.test.ts`.
Check the rendered page on desktop and mobile, compare GitHub and health with
the linked sources and verify that going offline clears current results.

## Evidence invariants

No matching snapshot or no recorded votes means an unknown review outcome.
Count approvals only when at least one valid decision is recorded. Preserve
the four-seat denominator. Reject ambiguous, misdated and foreign votes before
writing. A stale gate or invalid timestamp must fail preparation. An expired
gate on a previously published snapshot cannot erase still-current reviews.
An expired review cannot erase a current gate. Client clocks may trail the
publisher by up to 30 seconds. Producer timestamps must be canonical UTC.
The orchestrator's clean code hash equals its full git head. Keep the dirty suffix
visible and flag a contradictory dirty hash even when the dirty bit is false.
