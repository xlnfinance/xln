import { useState } from 'react';
import { hasPasswordVault } from '../../../../frontend/src/lib/security/passwordVault';
import {
  INACTIVITY_LOCK_MAX_MINUTES,
  INACTIVITY_LOCK_PRESETS,
  normalizeInactivityLockMinutes,
} from '../../runtime/inactivity-lock';
import { useApp } from '../../runtime/store';
import { useI18n } from '../../i18n/useI18n';

export function AutoLockSettings() {
  const { t } = useI18n();
  const vault = useApp(s => s.vaults.find(entry => entry.id === s.activeVaultId) ?? null);
  const passwordVaultRevision = useApp(s => s.passwordVaultRevision);
  const minutes = useApp(s => s.inactivityLockMinutes);
  const setMinutes = useApp(s => s.setInactivityLockMinutes);
  const isPreset = (INACTIVITY_LOCK_PRESETS as readonly number[]).includes(minutes);
  const [customOpen, setCustomOpen] = useState(!isPreset && minutes > 0);
  const [customText, setCustomText] = useState(() => (!isPreset && minutes > 0 ? String(minutes) : '10'));

  const presetLabel = (value: number): string => {
    if (value === 0) return t('lock.never');
    if (value === 60) return t('lock.hour1');
    if (value === 240) return t('lock.hour4');
    if (value === 1440) return t('lock.hour24');
    return `${value} ${t('lock.minutesUnit')}`;
  };

  const missingPassword = Boolean(vault && vault.kind !== 'sandbox' && passwordVaultRevision >= 0 && !hasPasswordVault(vault.id));

  return (
    <div className="setting stacked" data-testid="autolock-settings">
      <div>
        <div className="t">{t('lock.settingTitle')}</div>
        <div className="s">{t('lock.settingHint')}</div>
      </div>
      <div className="ledger-filters" role="group" aria-label={t('lock.settingTitle')}>
        {INACTIVITY_LOCK_PRESETS.map(preset => (
          <button
            key={preset}
            type="button"
            data-testid={`autolock-preset-${preset}`}
            aria-pressed={!customOpen && minutes === preset}
            onClick={() => {
              setCustomOpen(false);
              setMinutes(preset);
            }}
          >
            {presetLabel(preset)}
          </button>
        ))}
        <button
          type="button"
          data-testid="autolock-preset-custom"
          aria-pressed={customOpen}
          onClick={() => setCustomOpen(true)}
        >
          {t('lock.custom')}
        </button>
      </div>
      {customOpen && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
          <input
            type="number"
            className="input"
            min={1}
            max={INACTIVITY_LOCK_MAX_MINUTES}
            step={1}
            value={customText}
            data-testid="autolock-custom-input"
            aria-label={t('lock.customMinutesLabel')}
            onChange={event => setCustomText(event.target.value)}
            style={{ width: 110 }}
          />
          <span className="muted" style={{ fontSize: 13 }}>{t('lock.minutesUnit')}</span>
          <button
            type="button"
            className="btn sm"
            data-testid="autolock-custom-apply"
            onClick={() => {
              const normalized = normalizeInactivityLockMinutes(customText);
              setCustomText(String(normalized || 1));
              setMinutes(normalized || 1);
            }}
          >
            {t('lock.apply')}
          </button>
        </div>
      )}
      {missingPassword && minutes > 0 && (
        <p className="note issue" style={{ margin: '6px 0 0' }} data-testid="autolock-password-warning">
          {t('lock.setPasswordHint')}
        </p>
      )}
    </div>
  );
}
