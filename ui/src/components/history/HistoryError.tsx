import { ErrorText } from '../ErrorText';

export function HistoryError({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div role="alert" className="note">
      <ErrorText message={message} />
      <button type="button" className="btn quiet sm" onClick={retry}>Retry loading history</button>
    </div>
  );
}
