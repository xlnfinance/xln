import { useState } from 'react';
import { useApp } from '../../runtime/store';
import { sendEntityTxs } from '../../runtime/tx';
import { useWallet } from '../../runtime/views';

export function Profile() {
  const toast = useApp(s => s.toast);
  const commandReady = useApp(s => s.commandReady);
  const entityId = useApp(s => s.activeEntityId);
  const wallet = useWallet(entityId);
  const signed = wallet.frame?.activeEntity?.core?.profile;
  const [edits, setEdits] = useState<{ name?: string; bio?: string; website?: string }>({});
  const name = edits.name ?? signed?.name ?? '';
  const bio = edits.bio ?? signed?.bio ?? '';
  const website = edits.website ?? signed?.website ?? '';
  const [publishing, setPublishing] = useState(false);

  /** The profile is signed state other entities read, so this is a committed tx, not a local label. */
  const publishProfile = async (): Promise<void> => {
    if (!wallet.entityId || !wallet.signerId) return;
    setPublishing(true);
    try {
      await sendEntityTxs(wallet.entityId, wallet.signerId, [
        {
          type: 'profile-update',
          data: {
            profile: {
              entityId: wallet.entityId,
              name: name.trim(),
              bio: bio.trim(),
              website: website.trim(),
            },
          },
        },
      ]);
      toast('Profile published');
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), 'danger');
    } finally {
      setPublishing(false);
    }
  };

  return (
    <>
      <div className="sect">
        <h3 className="caps">Identity</h3>
        <span className="faint">what other entities see</span>
      </div>
      <div className="setting first" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8 }}>
        <div>
          <div className="t">Published name</div>
          <div className="s">
            People can pay you by this name once you publish it. Publish it again if someone cannot find you.
          </div>
        </div>
        <div className="field-row">
          <input
            aria-label="Published name"
            className="input boxed"
            value={name}
            onChange={event => setEdits({ ...edits, name: event.target.value })}
            data-testid="profile-name"
          />
          <button
            type="button"
            className="btn sm"
            disabled={publishing || !commandReady || !name.trim()}
            onClick={() => void publishProfile()}
            data-testid="profile-publish"
          >
            {publishing ? 'Publishing…' : 'Publish'}
          </button>
        </div>
        <input
          aria-label="Website"
          className="input boxed"
          value={website}
          placeholder="website · optional"
          onChange={event => setEdits({ ...edits, website: event.target.value })}
          data-testid="profile-website"
        />
        <textarea
          aria-label="About you"
          className="input boxed profile-bio"
          rows={2}
          value={bio}
          placeholder="a line about you · optional"
          onChange={event => setEdits({ ...edits, bio: event.target.value })}
          data-testid="profile-bio"
        />
      </div>
    </>
  );
}
