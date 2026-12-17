import { useState } from 'react';
import { useApp } from '../../runtime/store';
import { sendEntityTxs } from '../../runtime/tx';
import { useWallet } from '../../runtime/views';

import { isNumbered } from '../../runtime/financial/ownership';

export function Profile() {
  const id = useApp(s => s.activeEntityId);
  return <ProfileEditor key={id} />;
}

function ProfileEditor() {
  const toast = useApp(s => s.toast);
  const commandReady = useApp(s => s.commandReady);
  const entityId = useApp(s => s.activeEntityId);
  const wallet = useWallet(entityId);
  const core = wallet.frame?.activeEntity?.core;
  const signed = core?.profile;
  const organization = isNumbered(wallet.entityId);

  const [edits, setEdits] = useState<{ name?: string; bio?: string; website?: string }>({});
  const name = edits.name ?? signed?.name ?? '';
  const bio = edits.bio ?? signed?.bio ?? '';
  const website = edits.website ?? signed?.website ?? '';
  const [publishing, setPublishing] = useState(false);

  const enabled = !publishing && commandReady && !!name.trim() && core?.entityId === wallet.entityId &&
    (!organization || (core.height > 0 && core.config.validators.some(id => id.toLowerCase() === wallet.signerId)));

  /** The profile is signed state other entities read, so this is a committed tx, not a local label. */
  const publishProfile = async (): Promise<void> => {
    if (!enabled || !wallet.entityId || !wallet.signerId) return;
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
      toast('Profile change submitted');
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
            {organization
              ? 'The board approves this public profile. The registered number and signing keys stay the same.'
              : 'People can pay you by this name once you publish it. Publish it again if someone cannot find you.'}
          </div>
        </div>
        <div className="field-row">
          <input
            aria-label="Published name" maxLength={256}
            className="input boxed"
            value={name}
            onChange={event => setEdits({ ...edits, name: event.target.value })}
            data-testid="profile-name"
          />
          <button
            type="button"
            className="btn sm"
            disabled={!enabled}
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
