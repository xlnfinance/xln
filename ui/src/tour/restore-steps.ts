import { formatUsd } from '../runtime/format';
import { WORK_PRESETS, workLabel } from '../runtime/brainvault';
import { empty, wayTo, type Guidance, type TourContext, type TourStep } from './step';
import { cameBack, keptUsd } from './wallet-note';

const byPassphrase = (ctx: TourContext): boolean => (ctx.note?.kind ?? ctx.vault?.kind) === 'brainvault';
const secret = (ctx: TourContext): string => byPassphrase(ctx) ? 'name, passphrase and level' : 'recovery phrase';
const accounts = (count: number): string => `${count} ${count === 1 ? 'Account' : 'Accounts'}`;

function details(ctx: TourContext): Guidance {
  if (ctx.dom.has('reveal-words')) return { target: 'reveal-words', text: 'Write these words down on paper now. Whoever has them has your money. Go on with Next only when they are on paper.' };
  if (ctx.dom.has('reveal-confirm')) return { target: 'reveal-confirm', text: 'Make sure that nobody looks at your screen. Then show the words yourself.', waiting: 'Waiting for the words' };
  if (ctx.dom.has('reveal-secret')) return empty(ctx, 'reveal-secret')
    ? { target: 'reveal-secret', text: 'Type your password.', waiting: 'Waiting for your password' }
    : { target: 'reveal-submit', text: 'Now show the words yourself with this button.', waiting: 'Waiting for the words' };
  const way = wayTo(ctx, '/settings');
  if (way) return { ...way, waiting: 'Waiting for you to open Settings' };
  return byPassphrase(ctx)
    ? { target: 'vault-level', text: 'This wallet opens with three things: your name, your passphrase and this level. Go on with Next only if you know all three.' }
    : { target: 'vault-reveal', text: 'This wallet opens with its recovery phrase. This button shows the words. Go on with Next only if you have them on paper.' };
}

function tower(ctx: TourContext): Guidance {
  const waiting = 'Waiting for the watchtower to confirm your newest state';
  const way = wayTo(ctx, '/sovereignty');
  if (way) return { ...way, text: `A watchtower keeps a locked copy of your wallet. ${way.text}`, waiting };
  if (ctx.vault?.towers === 0) {
    if (ctx.dom.has('watchtower-error')) return { target: 'watchtower-url', text: 'This address did not work. The wallet says below why. Correct it, then press Add yourself.', waiting };
    if (!empty(ctx, 'watchtower-url')) return ctx.dom.ready('watchtower-add')
      ? { target: 'watchtower-add', text: 'Check the address and press Add yourself. Then your wallet sends its first copy there.', waiting }
      : { target: '', text: 'Your wallet talks to the watchtower. This takes a few seconds.', waiting };
    return ctx.dom.has('watchtower-default')
      ? { target: 'watchtower-default', text: 'This button of the wallet enters the watchtower of this site. You can also type another address above.', waiting }
      : { target: 'watchtower-url', text: 'Type the address of your watchtower.', waiting };
  }
  if (ctx.dom.has('watchtower-error')) return { target: 'watchtower-error', text: 'The watchtower did not take the copy. The wallet says here why.', waiting, look: true };
  if (!ctx.vault?.backsUp) return { target: 'watchtower-mode-tower', text: 'Choose this option yourself, so that your wallet sends its copy to the watchtower.', waiting };
  return { target: 'watchtower-state', text: 'Your wallet sends its newest state. This takes a few seconds.', waiting, look: true };
}

function wipe(ctx: TourContext): Guidance {
  const waiting = 'Waiting for you to forget the wallet';
  if (ctx.dom.has('vault-forget-confirm')) return { target: 'vault-forget-confirm', text: `This device will forget the wallet. If you have your ${secret(ctx)}, confirm it yourself.`, waiting };
  return { ...(wayTo(ctx, '/settings') ?? { target: 'vault-forget', text: 'Forget deletes the wallet from this device only. Your money stays in your Accounts. If you want to try it, press Forget yourself.' }), waiting };
}

function restore(ctx: TourContext): Guidance {
  const { note } = ctx;
  if (!note) throw new Error('TUTORIAL_NOTE_MISSING');
  const waiting = 'Waiting for your wallet to come back';
  if (ctx.vault) return {
    target: '', waiting,
    text: `Your wallet is open. The tutorial compares it with the one before: ${accounts(Object.keys(note.accounts).length)} and ${formatUsd(note.usd)} then, ${accounts(ctx.wallet.accounts.length)} and ${formatUsd(keptUsd(ctx.wallet))} now.`,
  };
  const at = (target: string, text: string): Guidance => ({ target, text, waiting });
  if (ctx.dom.has('gate-restore')) return at('gate-restore', 'Now open Restore a wallet.');
  if (ctx.dom.has('gate-advanced')) return at('gate-advanced', 'The wallet is gone from this device. Open More.');
  if (ctx.dom.has('gate-busy')) return at('', 'The watchtower sends the locked copy. Your device opens it and checks it. This can take a minute.');
  if (ctx.dom.has('wallet-password')) {
    if (empty(ctx, 'wallet-password')) return at('wallet-password', 'Type a password of at least 8 characters. It protects the wallet on this device.');
    return ctx.dom.ready('password-submit') ? at('password-submit', 'Now press Save and open yourself.') : at('', 'The wallet opens. This can take a minute.');
  }
  if (ctx.dom.has('copy-choice')) return { ...at('copy-choice', 'More than one copy exists. Restore the newest one.'), look: true };
  if (ctx.dom.has('gate-error')) return { ...at('gate-error', 'It says here what is wrong. Correct it below, then press Restore wallet again.'), look: true };
  const words = !byPassphrase(ctx);
  if (words !== ctx.dom.has('gate-phrase')) return at(words ? 'gate-by-words' : 'gate-by-passphrase', `Your wallet opens with its ${secret(ctx)}. Choose it here.`);
  if (words) {
    if (empty(ctx, 'gate-phrase')) return at('gate-phrase', 'Type your recovery phrase.');
  } else {
    if (empty(ctx, 'gate-name')) return at('gate-name', 'Type your name, exactly as before.');
    if (empty(ctx, 'gate-passphrase')) return at('gate-passphrase', 'Type your passphrase.');
    const { level } = note;
    if (level && !ctx.dom.text('create-level').includes(workLabel(level))) {
      const onSlider = level.multiplier === 1 && WORK_PRESETS.some(preset => preset.shardCount === level.shardCount);
      return at(onSlider ? 'create-level-slider' : 'create-advanced', `Set the level that you had: ${workLabel(level)}.`);
    }
  }
  if (!ctx.dom.has('restore-tower-url')) return at(ctx.dom.has('restore-source') ? 'restore-source' : 'restore-from-tower', 'Choose here that a backup tower has your copy.');
  if (ctx.dom.value('restore-tower-url').trim() !== note.tower) return at('restore-tower-url', `Your copy is at another address. Type ${note.tower}`);
  return at('gate-submit', 'Check what you typed. Then press Restore wallet yourself.');
}

const newestIsSafe = (ctx: TourContext): boolean => Boolean(ctx.vault?.safeAt);

export const RESTORE_STEPS: TourStep[] = [
  {
    id: 'details', chapter: 'Lose nothing', title: 'Your way back in', guide: details, group: 'restore',
    more: () => 'This last chapter is optional. You delete your wallet from this device and bring it back. Your keys are made from these details, and nobody else has them. Without them no one can help you.',
    hurdle: ctx => ctx.vault && (ctx.vault.kind === 'remote' || ctx.vault.kind === 'sandbox') ? 'This wallet does not keep its key on this device, so there is nothing to restore here. Press Skip.' : '',
  },
  {
    id: 'tower', chapter: 'Lose nothing', title: 'A copy outside this device', guide: tower, group: 'restore',
    more: () => 'The copy holds every Account and is locked with a key that only you have. The watchtower can keep it but cannot read it. After each change the wallet sends a new one.',
    done: newestIsSafe,
    result: () => 'The watchtower has your newest state.',
  },
  {
    id: 'wipe', chapter: 'Lose nothing', title: 'Forget the wallet', guide: wipe, group: 'restore', keepsNote: true,
    more: () => 'The key and the data go from this device. The hub still has the balance that you both signed, the network has your Reserve, and the watchtower has your copy. The tutorial keeps the sums to compare them later, but no key.',
    done: ctx => ctx.vault === null && !ctx.wallet.frame,
    result: () => 'This device knows nothing about your wallet now.',
    hurdle: ctx => {
      if (ctx.vault === null) return '';
      if (!ctx.passed('details')) return 'Do not delete anything yet. First make sure that you can open the wallet again: go back to Your way back in.';
      return newestIsSafe(ctx) ? '' : 'Do not delete anything yet. The watchtower has not confirmed your newest state. That takes a few seconds. If it takes longer, go back one step.';
    },
  },
  {
    id: 'restore', chapter: 'Lose nothing', title: 'Bring it back', guide: restore, group: 'restore',
    more: ctx => `Your ${secret(ctx)} make the same key again. The key opens the copy, and the wallet goes on with the hub from the last balance that you both signed.`,
    done: ctx => Boolean(ctx.vault && ctx.note && cameBack(ctx.note, ctx.wallet)),
    result: ctx => `Your wallet is back: ${accounts(ctx.wallet.accounts.length)} and ${formatUsd(keptUsd(ctx.wallet))}, checked against the state before. Nothing is lost.`,
    hurdle: ctx => ctx.note ? '' : 'You have not forgotten your wallet, so there is nothing to bring back. Go back one step.',
  },
];
