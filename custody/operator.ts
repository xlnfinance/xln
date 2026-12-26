import { Database } from 'bun:sqlite';
import { bridgeConfig, type BridgeConfig } from './bridge/bridge-config';
import { Listing } from './bridge/listing';
import { ASSETS, MARKETS } from './bridge/markets';
import { Rails, readUnmatched } from './bridge/rails';
import { assertPinnedCustodyLedger } from './identity/claim';
import { CUSTODY_ENTITY_PIN_KEY } from './identity/pin';
import { CustodyStore } from './store';

const USAGE = `Usage, next to the running service and with its environment:
  show [SUBJECT]                                   rules in force and the next scheduled change
  set SUBJECT key=value... --by NAME --note WHY [--at ISO_TIME]
  unmatched                                        final payments without an owner
  assign DEPOSIT_ID USER_ID                        credit one of them
SUBJECT is an asset (BTC) or a market (BTC-USDC). Phases: transfer, post, limit, full, cancel, delisted.`;

/** Booleans and the price band are typed in the rules. Amounts stay decimal strings. */
function parseValue(key: string, value: string) {
  if (value === 'true' || value === 'false') return value === 'true';
  return key === 'bandBps' ? Number(value) : value;
}

function takeFlag(args: string[], name: string) {
  const at = args.indexOf('--' + name);
  return at < 0 ? undefined : args.splice(at, 2)[1];
}

function showRules(listing: Listing, subject?: string) {
  const all = [
    ...ASSETS.map(asset => ({ subject: asset.symbol, rule: listing.asset(asset) })),
    ...MARKETS.map(market => ({ subject: market.id, rule: listing.market(market) })),
  ];
  return all
    .filter(row => !subject || row.subject === subject)
    .map(row => ({ ...row, upcoming: listing.upcoming(row.subject) }));
}

function openReadOnlyLedger(dbPath: string): Database {
  let db: Database;
  try {
    db = new Database(dbPath, { readwrite: true, strict: true });
  } catch (error) {
    if ((error as { code?: unknown }).code === 'SQLITE_CANTOPEN') {
      throw new Error(`CUSTODY_LEDGER_MISSING:path=${dbPath}: the orchestrator creates and pins the ledger`, { cause: error });
    }
    throw error;
  }
  db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;');
  return db;
}

export function operate(rails: Rails, input: readonly string[]): unknown {
  const { listing } = rails;
  const args = [...input];
  const [actor, note, at] = [takeFlag(args, 'by'), takeFlag(args, 'note'), takeFlag(args, 'at')];
  const [command, subject, ...rest] = args;
  switch (command) {
    case 'show':
      return showRules(listing, subject);
    case 'set': {
      const starts = at === undefined ? undefined : Date.parse(at);
      if (!subject || !rest.length || !actor || !note || Number.isNaN(starts)) throw new Error(USAGE);
      const pairs = rest.map((pair): [string, string] => {
        const eq = pair.indexOf('=');
        if (eq <= 0) throw new Error(USAGE);
        return [pair.slice(0, eq), pair.slice(eq + 1)];
      });
      const patch = Object.fromEntries(pairs.map(([key, value]) => [key, parseValue(key, value)]));
      return listing.change(subject, patch, { actor, note, ...(starts === undefined ? {} : { starts }) });
    }
    case 'unmatched':
      return rails.unmatched();
    case 'assign': {
      const owner = rest[0];
      if (!subject || !owner) throw new Error(USAGE);
      rails.assign(subject, owner);
      return { assigned: subject, owner };
    }
    default:
      throw new Error(USAGE);
  }
}

export function operateCli(config: BridgeConfig, input: readonly string[]): unknown {
  const args = [...input];
  takeFlag(args, 'by');
  takeFlag(args, 'note');
  takeFlag(args, 'at');
  const [command, subject] = args;
  if (command !== 'show' && command !== 'unmatched' && command !== 'set' && command !== 'assign') {
    throw new Error(USAGE);
  }
  if (config.mode === 'custody') assertPinnedCustodyLedger(config.dbPath);
  if (command === 'show' || command === 'unmatched') {
    const db = openReadOnlyLedger(config.dbPath);
    try {
      const mode = db.query<{ value: string }, []>("SELECT value FROM service_state WHERE key='bridge_mode'").get()?.value;
      if (mode !== undefined && mode !== config.mode) throw new Error('BRIDGE_DATABASE_MODE_MISMATCH');
      return command === 'show' ? showRules(new Listing(db, config.mode === 'simulation'), subject) : readUnmatched(db);
    } finally {
      db.close();
    }
  }
  const store = new CustodyStore(config.dbPath, {
    create: false,
    requireReserveCutover: config.mode === 'custody',
  });
  try {
    if (config.mode === 'custody') store.requireBound(CUSTODY_ENTITY_PIN_KEY);
    return operate(new Rails(store, config), input);
  } finally {
    store.close();
  }
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(operateCli(bridgeConfig(), process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
