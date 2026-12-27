import { useNavigate } from 'react-router-dom';
import { Icon } from '../components/Icons';
import { Logo } from '../components/Logo';
import { useI18n } from '../i18n/useI18n';

export function Terms() {
  const { t } = useI18n();
  const navigate = useNavigate();

  const sections = [
    {
      title: t('terms.custodyTitle'),
      body: [t('terms.custodyBody1'), t('terms.custodyBody2')],
    },
    {
      title: t('terms.livenessTitle'),
      body: [t('terms.livenessBody1'), t('terms.livenessBody2')],
    },
    {
      title: t('terms.collateralTitle'),
      body: [t('terms.collateralBody1'), t('terms.collateralBody2')],
    },
    {
      title: t('terms.sessionTitle'),
      body: [t('terms.sessionBody1'), t('terms.sessionBody2')],
    },
    {
      title: t('terms.testnetTitle'),
      body: [t('terms.testnetBody1'), t('terms.testnetBody2')],
    },
  ];

  const goBack = (): void => {
    if (window.history.length > 1) navigate(-1);
    else navigate('/', { replace: true });
  };

  return (
    <div className="screen fade-in" data-testid="terms-screen" style={{ maxWidth: 720, margin: '0 auto', padding: '24px 20px 64px' }}>
      <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, marginBottom: 24 }}>
        <button type="button" className="btn ghost sm" onClick={goBack} data-testid="terms-back">
          <Icon name="chevronLeft" size={16} /> {t('terms.back')}
        </button>
        <Logo size={24} />
      </header>
      <h1 style={{ margin: '0 0 10px', fontSize: 28 }}>{t('terms.title')}</h1>
      <p className="note" style={{ margin: '0 0 24px', fontSize: 15, lineHeight: 1.55 }}>{t('terms.intro')}</p>
      <div style={{ display: 'grid', gap: 16 }}>
        {sections.map(section => (
          <section key={section.title} className="card" style={{ padding: 20, display: 'grid', gap: 10 }}>
            <h2 style={{ margin: 0, fontSize: 17 }}>{section.title}</h2>
            {section.body.map(paragraph => (
              <p key={paragraph} style={{ margin: 0, fontSize: 14, lineHeight: 1.6, color: 'var(--ink-2)' }}>
                {paragraph}
              </p>
            ))}
          </section>
        ))}
      </div>
    </div>
  );
}
