import { compileCustomContract } from '../../../runtime/clause-lab/compiler';

type CompileWorkerRequest = Readonly<{
  source: string;
  contractName: string;
}>;

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<CompileWorkerRequest>) => void) | null;
  postMessage: (message: unknown) => void;
};

workerScope.onmessage = async (event: MessageEvent<CompileWorkerRequest>) => {
  try {
    const artifact = await compileCustomContract(event.data.source, event.data.contractName);
    workerScope.postMessage({ ok: true, artifact });
  } catch (error) {
    workerScope.postMessage({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
