import type { ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { FLOWS, type FlowId, type WalletSkin } from '@xln/frontend/lib/wallet-shells/skin';
import { Icon, type IconName } from '../Icons';
import { useI18n } from '../../i18n/useI18n';

const DEFAULT_ACTIONS = ['pay', 'receive', 'swap', 'move', 'lend'] as const;
const ICONS: Record<FlowId, IconName> = {
  pay: 'pay',
  receive: 'receive',
  swap: 'swap',
  move: 'arrow',
  lend: 'bank',
  manage: 'accounts',
};

/** Only presentation and order come from the skin. The wallet owns every destination and readiness check. */
export function WalletActions({
  skin,
  blocked,
  children,
}: {
  skin: WalletSkin | null;
  blocked: boolean;
  children?: ReactNode;
}) {
  const { t, locale } = useI18n();
  const navigate = useNavigate();
  const buttons = (skin?.actions ?? DEFAULT_ACTIONS).map(id => {
    const flow = FLOWS[id];
    const label = id === 'pay' ? t('home.pay')
      : id === 'receive' ? t('home.receive')
      : id === 'swap' ? t('home.swap')
      : id === 'move' ? t('home.move')
      : id === 'lend' ? (skin ? flow.label : locale === 'en' ? 'Lend' : t('nav.lending'))
      : flow.label;
    const description = skin?.layout === 'rows' ? flow.detail : undefined;
    return (
      <button
        key={id}
        type="button"
        className={skin ? undefined : id === 'pay' ? 'btn primary' : 'btn'}
        data-flow={skin ? id : undefined}
        data-testid={`home-${id}`}
        aria-label={label}
        aria-description={description}
        disabled={blocked && (id === 'pay' || id === 'swap')}
        onClick={() => navigate(flow.route)}
      >
        <Icon name={ICONS[id]} size={16} />
        <span>
          {label}
          {description && <small>{description}</small>}
        </span>
      </button>
    );
  });
  if (!skin)
    return (
      <div className="actions pills wallet-actions">
        {buttons}
        {children}
      </div>
    );
  return (
    <>
      <div
        className="xln-flow-grid"
        data-layout={skin.layout}
        data-accent={skin.accent}
        role="group"
        aria-label={t('home.walletActions')}
      >
        {buttons}
      </div>
      {children && <div className="actions">{children}</div>}
    </>
  );
}
