# Networking Map

This folder owns runtime-to-runtime transport and gossip.

## What it does

- direct WS transport between runtimes
- relay-authenticated messaging
- gossip/profile exchange
- runtime hello auth and encryption handling

## Main files

- `p2p.ts`
  High-level lifecycle, endpoint selection, reconnect policy, and direct/relay decisions.
- `ws-client.ts`
  Client transport handling.
- `direct-runtime-bun.ts`
  Direct runtime WS server path.
- `gossip.ts`
  Gossip storage and sync behavior.
- `hello-auth.ts`
  Runtime hello signature validation.
- `p2p-crypto.ts`
  Transport encryption helpers.

## Reconnect

A client that signed in once never dials again, because Account bytes may have been in flight when its
socket closed. `p2p.ts` retires it. When its socket is closed, a new client opens a new session after a
pause that grows from 1 to 30 seconds and has a random part. The new session announces the local profiles
and reports each peer as reachable. That edge repeats the open Account proposal or the last answer, and
the board messages, from the committed state. A duplicate is idempotent on the other side.

A server keeps the first session of a Runtime and refuses a second one. At a refusal it pings the first
one and ends it when no answer comes, so the next try of a wallet that woke up or changed its network is
accepted.

## Non-goal

These modules do not define financial validity. They only deliver or reject
messages before `runtime.ts` and consensus code see them.
