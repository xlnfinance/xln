import { expect, test } from 'bun:test';

/** `XLN_PASSPHRASE` skips the prompt, so only a real terminal shows whether a command ends after a person typed. */
test('a command ends after a person typed a hidden answer in a terminal', async () => {
  let shown = '';
  const command = Bun.spawn(['bun', '-e', "const { ask } = await import('./cli/lib/prompt.ts'); console.log('length ' + (await ask('Secret: ', true)).length);"], {
    terminal: {
      data(terminal, bytes) {
        const before = shown;
        shown += new TextDecoder().decode(bytes);
        if (!before.includes('Secret: ') && shown.includes('Secret: ')) terminal.write('words\r');
      },
    },
  });
  const ended = await Promise.race([command.exited, Bun.sleep(5_000).then(() => 'still running')]);
  command.kill('SIGKILL');
  await Bun.sleep(100);
  expect(ended).toBe(0);
  expect(shown).toContain('length 5');
  expect(shown).not.toContain('words');
}, 10_000);
