import { useCallback, useState, useSyncExternalStore } from 'react';
import type { BoardApproval, FormationForm } from '../../runtime/financial/formation';
import { useApp } from '../../runtime/store';

const savedForm = () => useApp.getState().formationDraft;
type Edit = Partial<Pick<FormationForm, 'name' | 'directors' | 'quorum'>>;

/** An open editor follows the shared draft, including a refusal that arrives after returning.
 * Only the page that sent the request keeps its own copy for the disabled form and receipt. */
export function useFormationDraft(network: string, signerId: string) {
  const saved = useSyncExternalStore(useApp.subscribe, savedForm, savedForm);
  const draft = saved?.network === network && saved.signerId === signerId ? saved : null;
  const [submitted, setSubmitted] = useState<FormationForm | null>(null);
  const form = submitted ?? draft ?? {
    network, signerId, name: '', directors: [{ address: signerId, weight: '1' }], quorum: '1', approval: null,
  };

  function edit(change: Edit) {
    if (submitted) return;
    const { name, directors, quorum } = { ...form, ...change };
    const empty = !name && directors.length === 1 && directors[0]?.weight === '1' && quorum === '1';
    useApp.getState().keepFormationDraft(empty ? null : { network, signerId, name, directors, quorum, approval: null });
  }

  const updateApproval = useCallback((approval: BoardApproval | null) => {
    // An expiry timer must only change the request it was created for.
    if (draft && savedForm() === draft) useApp.getState().keepFormationDraft({ ...draft, approval });
  }, [draft]);

  function start() {
    setSubmitted(form);
    const restore = useApp.getState().startFormation(form);
    return (message: string) => {
      restore(message);
      setSubmitted(null);
    };
  }

  return { form, edit, updateApproval, start, error: submitted ? undefined : draft?.failure };
}
