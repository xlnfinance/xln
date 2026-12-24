import { useState } from 'react';
import { clearWalletState } from '../../../../frontend/src/lib/utils/control/resetBrowserData';
import { ErrorText } from '../ErrorText';

/**
 * Why a wallet did not open. Data that cannot be read also refuses every restore of its wallet, and only its owner can
 * say that it may go.
 */
export function OpenFailure({ message }: { message: string }) {
  const vaultId = /WALLET_DATA_UNREADABLE:(0x[0-9a-f]{40})/.exec(message)?.[1];
  const [step, setStep] = useState<'offer' | 'sure' | 'busy' | 'done'>('offer');
  const [failure, setFailure] = useState('');
  const erase = async (id: string): Promise<void> => {
    setStep('busy');
    setFailure('');
    try {
      await clearWalletState(id);
      setStep('done');
    } catch (cause) {
      setFailure(cause instanceof Error ? cause.message : String(cause));
      setStep('sure');
    }
  };
  if (!vaultId) return <ErrorText message={message} />;
  if (step === 'done') return <p>The data is deleted. Enter your keys again and restore your backup.</p>;
  return (
    <>
      <ErrorText message={message} />
      {step === 'offer' ? (
        <button type="button" className="btn sm" onClick={() => setStep('sure')} data-testid="unreadable-data">Delete this data</button>
      ) : (
        <>
          <p>This deletes the data of this wallet in this browser. Changes that are in no backup are lost. Your keys stay.</p>
          {failure && <ErrorText message={failure} />}
          <button type="button" className="btn danger sm" disabled={step === 'busy'} onClick={() => void erase(vaultId)}
            data-testid="unreadable-data-delete">
            {step === 'busy' ? 'Deleting…' : 'Delete it, I have a backup'}
          </button>
          <button type="button" className="btn quiet sm" disabled={step === 'busy'} onClick={() => setStep('offer')}>Keep it</button>
        </>
      )}
    </>
  );
}
