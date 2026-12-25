# xlnfinance

## Run a node

Install the verified `xlnfinance-<version>.tgz` from a release in an empty
directory with `bun add ./xlnfinance-<version>.tgz`. Run the installed version
from that directory.

```sh
bunx --no-install --bun xlnfinance
```

The default command starts a persistent local daemon and opens its paired wallet.
Use `daemon` for a headless node, `open` to pair a browser, `status` to check it
and `stop` to exit. Closing a browser leaves the node running. Stopping the
daemon interrupts payment receipt.

After a restart of the computer start the node again: nothing starts it for you.
When a newer version is installed, the next start replaces the running older one.
The old node first ends with a checkpoint. If the new one cannot start, it says why,
deletes nothing and names the last version that worked with the store.

The public testnet is sometimes started anew. The node then says that its store
belongs to an old testnet. `set-aside-testnet` renames this store, so that the next
start begins with an empty one. It deletes nothing, keeps your keys in use and
refuses to touch any other store.

The launcher targets the public XLN testnet. It reads the deployment from
`https://xln.finance/api/jurisdictions` and connects to `wss://xln.finance/relay`.
A temporary outage can reuse the previously validated configuration. For an
isolated simulation, run `daemon --dev` or `dev`. Inside the source checkout
`dev` runs the workspace development script. Use an empty project for the
packaged launcher.

The daemon only binds to loopback. The default port is 8080. Set
`XLNFINANCE_PORT` before the first command to use a separate port and state
directory. Keep that setting for all commands on the same node. A different
port or a different mode opens a different store. Protect and back up the
owner's recovery material before funding an account.

## Host a hub

Run these commands on the machine that will stay online. They use the
installed launcher from the same project.

```sh
bunx --no-install --bun xlnfinance hub plan
bunx --no-install --bun xlnfinance hub
bunx --no-install --bun xlnfinance hub status
```

1. `plan` works offline. `hub` starts the daemon and displays local state.
   On a new node use `hub --derive-cli` to set up an owner in the terminal,
   or `open` to set up through the paired wallet on the same machine.
   Starting or inspecting a node never registers it as a hub.
2. Use the wallet to deposit a reserve. Verify the asset, jurisdiction and
   signed amount there. Inspect `hub status` for your entity ID, positive
   committed reserve balances in atomic units, and hub IDs on the same
   contract stack. Funds pending settlement do not count.
3. Open a bilateral account. Replace the IDs below with the exact IDs from
   status. The token must have a positive reserve. `hub connect` pins the
   account for public routing on the opening side and grants no credit.
   The signed dispute windows use the parties' roles at account
   opening and persist after a change of role.
4. After both parties sign the account, explicitly publish the hub role.
   This uses the runtime's default hub policy. It does not move funds.

```sh
bunx --no-install --bun xlnfinance hub connect <entityId> <hubId> <tokenId>
bunx --no-install --bun xlnfinance hub register <entityId> "My hub"
bunx --no-install --bun xlnfinance hub status <entityId>
```

The first hub of an own network has no other hub to connect to. Add `--first` to
`hub register` for that one hub; it still needs a reserve, and the command
refuses once the network already has a hub.

Registration waits for the committed local hub role. Verify discovery from
a separate relay before announcing service. A signed account alone guarantees
no spendable routing capacity. Fund collateral or agree credit separately in
the wallet. Keep the node online and monitor available liquidity and disputes.
After a timeout check the wallet and `hub status` before repeating any command.

### Confirm an incoming hub connection

The receiving operator can opt in once both hubs have signed an active
account on the same contract stack. On the receiving node, verify the
counterparty ID and `local pin off` in `hub status` before publishing.

```sh
bunx --no-install --bun xlnfinance hub publish <yourEntityId> <otherHubId>
```

This allows your signed profile to identify the peer and advertise rounded
capacity when liquidity is available. A single public pin can support
routing. The directory requires corroboration for a recommendation.
`hub status` shows local inbound and outbound capacity including credit in
atomic units. The public profile rounds down to multiples of 1,000.

## Local verification

From a prepared source checkout with dependencies, compiled contracts and
`frontend/build` available, run the short BrowserVM test and build the archive.

```sh
bun test cli/__tests__/node/hub-launcher.test.ts
bun scripts/release/build-xlnfinance-package.ts --skip-build --pack
```

The test uses an isolated BrowserVM, signed accounts, authenticated local RPC
and the durable runtime. It checks missing reserves, the counterparty role,
zero credit, dispute windows, duplicate requests and the new hub’s signed
profile on a separate loopback relay. To smoke test the archive with cached
dependencies, start in the
repository root and use an unused port.

```sh
archive="$PWD/packages/npm/xlnfinance/xlnfinance-$(cat VERSION).tgz"
work="$(mktemp -d)"
cd "$work"
echo '{"private":true}' > package.json
bun add --offline "$archive"
export XLNFINANCE_STATE_DIR="$work/state"
export XLNFINANCE_PORT=54081
bunx --no-install --bun xlnfinance daemon --dev
bunx --no-install --bun xlnfinance hub status --dev
bunx --no-install --bun xlnfinance stop
bunx --no-install --bun xlnfinance hub --dev
bunx --no-install --bun xlnfinance stop
```

## Desktop builds with a bundled node

First launch installs the same CLI as `~/.local/bin/xln` or
`%LOCALAPPDATA%\Xln Wallet\bin\xln.cmd`. The app leaves existing commands and
shell profiles untouched. Use Wallet → Show CLI location to find the executable.
Run `xln app` for the desktop wallet, `xln daemon` for a node without a window,
or `xln open` for the node and its browser controls. The Mac installer accepts
`--browser` when the downloaded app includes the node.

The desktop wallet and the node share the packaged frontend. Their stores are
separate. Only accounts hosted by the node stay online when the browser closes.
The first launch opens the registration of the wallet at `/ui/`, and the node makes the keys. For an existing owner, `xln open`
pairs the React wallet at `/ui/` using a one-time link. Run it again after
a reload. The login capability is kept in memory.
