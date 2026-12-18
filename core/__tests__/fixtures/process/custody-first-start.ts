import { startCustodySupport, type StartCustodySupportOptions } from '../../../node/orchestrator/bootstrap/custody-bootstrap';

// One Custody start in its own process, for the race between first starts. Prints the code the start ended with.
const options = JSON.parse(process.argv[2]!) as StartCustodySupportOptions;
await startCustodySupport(options).then(
  () => console.log('STARTED'),
  (error: Error) => console.log(error.message.split(':')[0]),
);
