import { parseArgs, flagString, flagBool, flagNumber, type ParsedArgs } from '../lib/args';
import { helpText } from '../lib/presentation/format';
import { loadSettings, saveSettings, type BarStyle } from '../lib/settings';
import {
  createDemoMnemonic,
  createFromBrainVault,
  resolvePassphrase,
  saveWallet,
  walletExists,
} from '../lib/identity';
import { ask } from '../lib/prompt';
import { closeSession, openSession, logSessionBanner } from '../lib/session';
import { runOperation } from '../lib/actions/operations';
import type { WalletOperation } from '../lib/daemon/protocol';
import { parseBatchOp } from '../lib/actions/batch';
import { parseDisputeOp } from '../lib/actions/dispute';
import { parseMoveKind } from '../lib/actions/move';
import { parseLendingOp } from '../lib/actions/lending';
import { callDaemon, daemonSocketExists } from '../lib/daemon/client';
import { startDaemonServer } from '../lib/daemon/server';
import { runTui } from '../tui/app';
import { paint } from '../lib/presentation/theme';

const requirePassphrase = async (): Promise<string> => {
  const resolved = resolvePassphrase();
  if (resolved) return resolved;
  return ask('Wallet passphrase: ', true);
};

const FORBIDDEN_SECRET_ARG = /^(?:--passphrase(?:=|$)|-p(?:=|$)|--mnemonic(?:=|$)|--bv-pass(?:=|$))/;

export const assertNoSecretArgv = (argv: readonly string[]): void => {
  if (!argv.some(value => FORBIDDEN_SECRET_ARG.test(value))) return;
  throw new Error('CLI_SECRET_ARG_FORBIDDEN: use a hidden prompt or XLN_PASSPHRASE');
};

const withSession = async (
  flags: Record<string, string | boolean>,
  run: (session: Awaited<ReturnType<typeof openSession>>) => Promise<void>,
): Promise<void> => {
  const settings = await loadSettings();
  const apiFlag = flagString(flags, 'api');
  if (apiFlag) {
    settings.apiBase = apiFlag.replace(/\/$/, '');
  }
  if (!(await walletExists(settings))) {
    throw new Error('No wallet. Run: xln onboard');
  }
  if (await daemonSocketExists(settings) && !flagBool(flags, 'local')) {
    throw new Error(`The daemon has this wallet open. Stop it first, or remove ${settings.socketPath} if it no longer runs.`);
  }
  const passphrase = await requirePassphrase();
  const session = await openSession(settings, passphrase);
  logSessionBanner(session);
  let runError: unknown;
  try {
    await run(session);
  } catch (error) {
    runError = error;
  } finally {
    try {
      await closeSession(session);
    } catch (closeError) {
      if (runError) throw new AggregateError([runError, closeError], 'CLI_COMMAND_AND_CLOSE_FAILED');
      throw closeError;
    }
  }
  if (runError) throw runError;
};

/** Runs in the daemon when it has the wallet open, otherwise in this process. */
const runWallet = async (flags: Record<string, string | boolean>, op: WalletOperation): Promise<void> => {
  const settings = await loadSettings();
  const apiFlag = flagString(flags, 'api');
  if (apiFlag) settings.apiBase = apiFlag.replace(/\/$/, '');
  if (!flagBool(flags, 'local') && (await daemonSocketExists(settings))) {
    const response = await callDaemon(settings, op);
    if (!response.ok) throw new Error(response.error || 'Daemon request failed');
    const result: unknown = response.result;
    if (typeof result !== 'object' || result === null || !('text' in result) || typeof result.text !== 'string') {
      throw new Error('Daemon response missing text result');
    }
    console.log(result.text);
    return;
  }
  await withSession(flags, async session => {
    console.log((await runOperation(session, op, true)).text);
  });
};

export const lendingOperation = ({ positionals, flags }: ParsedArgs): Extract<WalletOperation, { op: 'lend' | 'lend-state' }> => {
  const [command, hub, amount] = positionals;
  const lendOp = command === 'state' ? command : parseLendingOp(command ?? '');
  const hubEntityId = flagString(flags, 'hub') || hub;
  if (!hubEntityId) throw new Error('lend requires --hub');
  const tokenId = flagNumber(flags, 'token', 1);
  if (lendOp === 'state') return { op: 'lend-state', hubEntityId, tokenId };
  const amountText = flagString(flags, 'amount') || amount;
  if (!amountText && (lendOp === 'offer' || lendOp === 'borrow')) throw new Error(`lend ${lendOp} requires --amount`);
  return {
    op: 'lend', lendOp, hubEntityId, tokenId, amountText,
    term: flagString(flags, 'term'),
    rate: flagString(flags, 'rate'),
    loanId: flagString(flags, 'loan'),
    savingsId: flagString(flags, 'savings'),
    confirmed: flagBool(flags, 'yes'),
  };
};

export const runCli = async (argv: string[]): Promise<number> => {
  assertNoSecretArgv(argv);
  const { command, positionals, flags } = parseArgs(argv);
  if (flagBool(flags, 'help') || flagBool(flags, 'h') || command === 'help' || command === '--help' || command === '-h') {
    console.log(helpText());
    return 0;
  }
  if (flagBool(flags, 'version') || flagBool(flags, 'v') || command === 'version' || command === '-v' || command === '--version') {
    console.log('xln-cli 0.1.0');
    return 0;
  }

  if (!command) {
    if (!(await walletExists(await loadSettings()))) {
      console.log(paint('warn', 'No wallet found. Starting onboard…'));
      await runOnboard(flags);
    }
    await withSession(flags, runTui);
    return 0;
  }

  switch (command) {
    case 'onboard':
      await runOnboard(flags);
      return 0;
    case 'status':
    case 'hubs':
    case 'receive':
    case 'history':
    case 'orders':
      await runWallet(flags, { op: command });
      return 0;
    case 'open': {
      const hub = positionals[0] || flagString(flags, 'hub');
      if (!hub) throw new Error('Usage: xln open <hubEntityId> [--credit 100] [--token 1]');
      await runWallet(flags, {
        op: 'open', hubEntityId: hub, creditText: flagString(flags, 'credit') || '100', tokenId: flagNumber(flags, 'token', 1),
      });
      return 0;
    }
    case 'pay': {
      const to = positionals[0] || flagString(flags, 'to');
      const amountText = positionals[1] || flagString(flags, 'amount');
      if (!to || !amountText || flags['hub'] === true) throw new Error('Usage: xln pay <to> <amount> [--token 1] [--mode instant] [--hub <id>]');
      await runWallet(flags, {
        op: 'pay',
        to,
        amountText,
        tokenId: flagNumber(flags, 'token', 1),
        mode: flagString(flags, 'mode'),
        hub: flagString(flags, 'hub'),
        description: flagString(flags, 'description') || flagString(flags, 'memo'),
      });
      return 0;
    }
    case 'swap': {
      const hubEntityId = flagString(flags, 'hub') || positionals[0];
      const giveTokenId = flagNumber(flags, 'give', NaN);
      const wantTokenId = flagNumber(flags, 'want', NaN);
      const giveAmountText = flagString(flags, 'amount') || positionals[1];
      const wantAmountText = flagString(flags, 'want-amount') || positionals[2];
      if (!hubEntityId || !Number.isFinite(giveTokenId) || !Number.isFinite(wantTokenId) || !giveAmountText || !wantAmountText) {
        throw new Error('Usage: xln swap --hub <id> --give <tokenId> --want <tokenId> --amount <give> --want-amount <want>');
      }
      await runWallet(flags, { op: 'swap', hubEntityId, giveTokenId, wantTokenId, giveAmountText, wantAmountText });
      return 0;
    }
    case 'move': {
      const kind = parseMoveKind(positionals[0] || '');
      const amountText = flagString(flags, 'amount') || positionals[1];
      if (!amountText) throw new Error('move requires --amount');
      await runWallet(flags, {
        op: 'move',
        kind,
        amountText,
        tokenId: flagNumber(flags, 'token', 1),
        counterpartyId: flagString(flags, 'counterparty'),
        to: flagString(flags, 'to'),
      });
      return 0;
    }
    case 'cancel': {
      const [offerId] = positionals;
      if (!offerId) throw new Error('Usage: xln cancel <orderId>. `xln orders` shows the ids.');
      await runWallet(flags, { op: 'cancel-order', offerId });
      return 0;
    }
    case 'dispute': {
      const disputeOp = parseDisputeOp(positionals[0] || '');
      const counterpartyId = positionals[1] || flagString(flags, 'counterparty');
      if (!counterpartyId) throw new Error('Usage: xln dispute show|start|finish <entityId>');
      await runWallet(flags, { op: 'dispute', disputeOp, counterpartyId, confirmed: flagBool(flags, 'yes') });
      return 0;
    }
    case 'batch':
      await runWallet(flags, { op: 'batch', batchOp: parseBatchOp(positionals[0] || 'show') });
      return 0;
    case 'lend':
    case 'lending':
      await runWallet(flags, lendingOperation({ command, positionals, flags }));
      return 0;
    case 'settings': {
      const settings = await loadSettings();
      const bars = flagString(flags, 'bars') as BarStyle | undefined;
      if (bars === 'closed' || bars === 'twin') settings.barStyle = bars;
      const api = flagString(flags, 'api');
      if (api) settings.apiBase = api.replace(/\/$/, '');
      await saveSettings(settings);
      console.log(JSON.stringify(settings, null, 2));
      return 0;
    }
    case 'daemon': {
      const settings = await loadSettings();
      if (!(await walletExists(settings))) throw new Error('No wallet. Run: xln onboard');
      const passphrase = await requirePassphrase();
      const session = await openSession(settings, passphrase);
      const server = await startDaemonServer(session);
      const shutdown = () => void server.close();
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
      try {
        await server.closed;
      } finally {
        process.off('SIGINT', shutdown);
        process.off('SIGTERM', shutdown);
        await server.close();
        await closeSession(session);
      }
      return 0;
    }
    case 'wallet':
      await withSession(flags, runTui);
      return 0;
    default:
      throw new Error(`Unknown command: ${command}\n\n${helpText()}`);
  }
};

const runOnboard = async (flags: Record<string, string | boolean>): Promise<void> => {
  const settings = await loadSettings();
  if (await walletExists(settings) && !flagBool(flags, 'force')) {
    throw new Error('Wallet already exists. Pass --force to replace (destructive).');
  }
  console.log(paint('bold', 'xln onboard'));
  console.log('1) demo mnemonic  2) import mnemonic  3) brainvault');
  const mode = flagString(flags, 'mode') || (await ask('Choice [1/2/3]: '));
  let mnemonic = '';
  let label = flagString(flags, 'name') || 'cli-wallet';
  if (mode === '1' || mode === 'demo') {
    mnemonic = createDemoMnemonic();
    console.log(paint('warn', 'Write this mnemonic down — shown once:'));
    console.log(mnemonic);
  } else if (mode === '2' || mode === 'import') {
    mnemonic = await ask('Mnemonic: ', true);
  } else if (mode === '3' || mode === 'brainvault' || mode === 'bv') {
    const name = flagString(flags, 'bv-name') || (await ask('BrainVault name: '));
    const bvPass = await ask('BrainVault passphrase: ', true);
    const shardInput = flagNumber(flags, 'factor', 1);
    console.log(paint('muted', 'Deriving BrainVault (Argon2)…'));
    mnemonic = await createFromBrainVault({ name, passphrase: bvPass, shardInput });
    label = name;
  } else {
    throw new Error('Invalid onboard mode');
  }
  const configuredPassphrase = resolvePassphrase();
  const passphrase = configuredPassphrase || await ask('Encrypt wallet with passphrase: ', true);
  if (!configuredPassphrase) {
    const confirm = await ask('Confirm passphrase: ', true);
    if (passphrase !== confirm) throw new Error('Passphrase mismatch');
  }
  await saveWallet(settings, { mnemonic, passphrase, label });
  console.log(paint('ok', `Wallet saved under ${settings.homeDir}`));
  console.log(paint('muted', 'Bootstrapping runtime (importJ + entity)…'));
  const session = await openSession(settings, passphrase);
  try {
    logSessionBanner(session);
    console.log(paint('ok', 'Ready. Run `xln` for the wallet TUI.'));
  } finally {
    await closeSession(session);
  }
};
