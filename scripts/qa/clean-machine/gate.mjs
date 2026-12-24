/** The only way out of a rehearsal machine: the stand, and the registry that the console line downloads from. */
import { createServer as createHttpServer } from 'node:http';
import { connect, createServer } from 'node:net';

const [host, port] = process.argv[2].split(':');
const join = (from, to) => {
  from.pipe(to).pipe(from);
  // An end that breaks or closes takes its pair with it, not the gate.
  for (const [end, far] of [[from, to], [to, from]]) end.on('error', () => far.destroy()).on('close', () => far.destroy());
};
createServer(person => join(person, connect(Number(port), host))).listen('/gate/stand');
// The hubs of the stand name their own ports, and the node goes to them directly.
for (const hub of process.argv.slice(3)) createServer(person => join(person, connect(Number(hub), host))).listen(`/gate/hub-${hub}`);
createHttpServer((request, response) => {
  console.log(`refused ${request.url}`);
  response.writeHead(403).end();
}).on('connect', (request, person) => {
  if (request.url !== 'registry.npmjs.org:443') {
    console.log(`refused ${request.url}`);
    return person.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  }
  const registry = connect(443, 'registry.npmjs.org', () => person.write('HTTP/1.1 200 OK\r\n\r\n'));
  join(person, registry);
}).listen('/gate/registry');
