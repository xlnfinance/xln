/**
 * Every answer of a worker reaches a test on a turn of the event loop of its own. `bunfig.toml` loads this file before the tests.
 *
 * `expect(promise).rejects` and `.resolves` run the event loop inside themselves until the promise settles. Bun 1.4.3 hands out
 * the messages of one worker in one pass and does not start a second pass inside the first. So a test that went on from an
 * answer of a worker and then expected something that needs the next answer of the same worker waited for ever. The signature
 * pool of a host with four cores has two workers for each kind of job, and the unit tests of CI stopped there for 40 minutes.
 *
 * A new channel for each answer keeps the order and costs microseconds. A timer would cost a millisecond, and `setImmediate`
 * up to a second inside such an expectation. The product has no nested loop and needs none of this.
 */
const onmessage = Object.getOwnPropertyDescriptor(Worker.prototype, 'onmessage');
const install = onmessage?.set;
if (!install) throw new Error('TEST_WORKER_ONMESSAGE_MISSING');

Object.defineProperty(Worker.prototype, 'onmessage', {
  ...onmessage,
  set(this: Worker, handler: ((event: MessageEvent) => void) | null) {
    install.call(this, handler && ((event: MessageEvent) => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => {
        port1.close();
        handler.call(this, event);
      };
      port2.postMessage(null);
    }));
  },
});
