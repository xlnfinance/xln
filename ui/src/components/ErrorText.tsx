import { walletErrorParts } from '@xln/frontend/lib/utils/ui/walletError';

/** Normalize legacy Svelte error copy to React wallet Hub/Jurisdiction terminology without modifying frontend/. */
export const normalizeWalletErrorSentence = (text: string): string =>
  text
    .replace(/\bThe bank\b/g, 'The hub')
    .replace(/\bthe bank\b/g, 'the hub')
    .replace(/\bThis bank\b/g, 'This hub')
    .replace(/\bthis bank\b/g, 'this hub')
    .replace(/\ba bank\b/g, 'a hub')
    .replace(/\bThe network\b/g, 'The Jurisdiction')
    .replace(/\bthe network\b/g, 'the Jurisdiction')
    .replace(/\bon the network\b/g, 'on the Jurisdiction')
    .replace(/\bthis network\b/g, 'this Jurisdiction');

export const reactWalletErrorParts = (message: string): { sentence: string; details: string | null } => {
  const parts = walletErrorParts(message);
  return { sentence: normalizeWalletErrorSentence(parts.sentence), details: parts.details };
};

/** A failure as one plain sentence, and its cause as a second one. Codes and raw answers stay one click away. */
export function ErrorText({ message, cause }: { message: string; cause?: string | undefined }) {
  const { sentence, details } = reactWalletErrorParts(message);
  return (
    <div className="error-text">
      {cause === undefined ? sentence : <><p>{sentence}</p><p>{reactWalletErrorParts(cause).sentence}</p></>}
      {details ? (
        <details>
          <summary>Details</summary>
          <code>{cause === undefined ? details : `${details}\n${cause}`}</code>
        </details>
      ) : null}
    </div>
  );
}
