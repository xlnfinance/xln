import * as readline from 'node:readline';

export const ask = (question: string, hidden = false): Promise<string> =>
  new Promise(resolve => {
    if (!hidden || !process.stdin.isTTY) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      rl.question(question, answer => {
        rl.close();
        resolve(String(answer || '').trim());
      });
      return;
    }
    const stdout = process.stdout;
    let value = '';
    const stop = (): void => {
      process.stdin.off('data', onData);
      process.stdin.setRawMode(false);
      // An open terminal input keeps the process alive after the command is done.
      process.stdin.pause();
      stdout.write('\n');
    };
    const onData = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      for (const ch of text) {
        if (ch === '\n' || ch === '\r') {
          stop();
          resolve(value.trim());
          return;
        }
        if (ch === '\u0003') {
          stop();
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        value += ch;
      }
    };
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('data', onData);
    // Only now, when the terminal no longer shows what is typed.
    stdout.write(question);
  });
