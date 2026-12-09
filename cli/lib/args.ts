export type ParsedArgs = {
  command: string | null;
  positionals: string[];
  flags: Record<string, string | boolean>;
};

const FORBIDDEN_FLAG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const hasOwn = (obj: Record<string, string | boolean>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(obj, key);

export const parseArgs = (argv: string[]): ParsedArgs => {
  const args = argv.slice(2);
  const flags: Record<string, string | boolean> = Object.create(null);
  if (args.length === 0) return { command: null, positionals: [], flags };
  const command = args[0]!.startsWith('-') ? null : args[0]!;
  const rest = command ? args.slice(1) : args;
  const positionals: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (token === '--') {
      positionals.push(...rest.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = rest[i + 1];
      const hasValue = next !== undefined && !next.startsWith('-');
      if (hasValue) i += 1;
      if (!FORBIDDEN_FLAG_KEYS.has(key)) {
        flags[key] = hasValue ? next! : true;
      }
      continue;
    }
    if (token.startsWith('-') && token.length === 2) {
      const key = token.slice(1);
      const next = rest[i + 1];
      if (next === undefined || next.startsWith('-')) flags[key] = true;
      else {
        flags[key] = next;
        i += 1;
      }
      continue;
    }
    positionals.push(token);
  }
  return { command, positionals, flags };
};

export const flagString = (flags: Record<string, string | boolean>, name: string, defaultValue?: string): string | undefined => {
  if (!hasOwn(flags, name)) return defaultValue;
  const value = flags[name];
  if (typeof value === 'string') return value;
  return defaultValue;
};

export const flagBool = (flags: Record<string, string | boolean>, name: string): boolean => {
  if (!hasOwn(flags, name)) return false;
  return flags[name] === true || flags[name] === 'true' || flags[name] === '1';
};

export const flagNumber = (flags: Record<string, string | boolean>, name: string, defaultValue: number): number => {
  if (!hasOwn(flags, name)) return defaultValue;
  const value = flags[name];
  if (typeof value !== 'string') return defaultValue;
  if (value.trim() === '') throw new Error(`Invalid --${name}: ${value}`);
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`Invalid --${name}: ${value}`);
  return n;
};
