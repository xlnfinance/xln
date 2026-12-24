/** Answers as https://xln.finance inside the machine: ends TLS as the proxy of the site does, and hands on to the gate. */
import { readdirSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect, createServer } from 'node:net';

const [, , key, cert] = process.argv;
// The relay signs for the address that the person used, so it has to know that the way here was encrypted.
const ask = incoming => request({
  socketPath: '/gate/stand', method: incoming.method, path: incoming.url,
  headers: { ...incoming.headers, 'x-forwarded-proto': 'https', 'x-forwarded-host': incoming.headers.host },
});
const pair = (one, other) => {
  one.pipe(other).pipe(one);
  // A closed tab and a closed answer end their pair, not this server. Both ends hear of it: a hub that still sees the
  // old session refuses the new one of the same wallet for two minutes.
  for (const [end, far] of [[one, other], [other, one]]) end.on('error', () => far.destroy()).on('close', () => far.destroy());
};
createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (incoming, answer) => {
  const asked = ask(incoming);
  asked.on('response', given => { answer.writeHead(given.statusCode, given.headers); given.pipe(answer); });
  asked.on('error', () => answer.destroy());
  incoming.pipe(asked);
}).on('upgrade', (incoming, person, first) => {
  const asked = ask(incoming);
  asked.on('upgrade', (given, stand, rest) => {
    const headers = given.rawHeaders.flatMap((name, index) => index % 2 ? [] : [`${name}: ${given.rawHeaders[index + 1]}`]);
    person.write(`HTTP/1.1 101 Switching Protocols\r\n${headers.join('\r\n')}\r\n\r\n`);
    person.write(rest);
    stand.write(first);
    pair(person, stand);
  });
  asked.on('response', () => person.destroy());
  asked.on('error', () => person.destroy());
  asked.end();
}).listen(443, '127.0.0.1');
createServer(person => pair(person, connect('/gate/registry'))).listen(3128, '127.0.0.1');
// SIGUSR2 takes the hubs away, or brings them back, while the site stays.
let away = false;
const calls = new Set();
process.on('SIGUSR2', () => {
  away = !away;
  if (away) for (const call of calls) call.destroy();
});
for (const name of readdirSync('/gate').filter(file => file.startsWith('hub-'))) {
  createServer(person => {
    if (away) return person.destroy();
    calls.add(person.on('close', () => calls.delete(person)));
    pair(person, connect(`/gate/${name}`));
  }).listen(Number(name.slice(4)), '127.0.0.1');
}
