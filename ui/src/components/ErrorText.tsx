import { walletErrorParts } from '@xln/frontend/lib/utils/ui/walletError';

/** A failure as one plain sentence, and its cause as a second one. Codes and raw answers stay one click away. */
export function ErrorText({ message, cause }: { message: string; cause?: string | undefined }) {
  const { sentence, details } = walletErrorParts(message);
  return (
    <div className="error-text">
      {cause === undefined ? sentence : <><p>{sentence}</p><p>{walletErrorParts(cause).sentence}</p></>}
      {details ? (
        <details>
          <summary>Details</summary>
          <code>{cause === undefined ? details : `${details}\n${cause}`}</code>
        </details>
      ) : null}
    </div>
  );
}
