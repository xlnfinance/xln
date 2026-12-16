import { walletErrorParts } from '@xln/frontend/lib/utils/ui/walletError';

/** A failure as one plain sentence; codes and raw answers stay one click away. */
export function ErrorText({ message }: { message: string }) {
  const { sentence, details } = walletErrorParts(message);
  return (
    <div className="error-text">
      {sentence}
      {details ? (
        <details>
          <summary>Details</summary>
          <code>{details}</code>
        </details>
      ) : null}
    </div>
  );
}
