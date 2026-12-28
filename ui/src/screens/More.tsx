import { useNavigate } from 'react-router-dom';
import { Icon, type IconName } from '../components/Icons';
import { PageHead } from '../components/PageHead';
import { useBatchMark } from '../components/PendingBatch';
import { Row } from '../components/Row';
import { TutorialButton } from '../components/TutorialButton';
import { useApp } from '../runtime/store';
import { useWallet } from '../runtime/views';
import { useI18n } from '../i18n/useI18n';

/** Every place that the bar of a phone has no room for. A wide screen names them in its column. */
export function More() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const mark = useBatchMark(useWallet(useApp(s => s.activeEntityId)));
  const row = (to: string, icon: IconName, title: string) => (
    <Row key={to} onOpen={() => navigate(to)} testId={`manage-${to.split('/').pop()}`} title={title} lead={<Icon name={icon} size={18} />}
      value={to === '/batch' && mark ? <b className={`nav-count${mark.acts ? ' acts' : ''}`}>{mark.text}</b> : undefined} />
  );
  return (
    <div className="screen">
      <PageHead title={t('nav.more')} />
      <div className="card places">
        {row('/batch', 'batch', t('nav.jBatch'))}
        {row('/assets', 'wallet', t('nav.assets'))}
        {row('/lend', 'bank', t('nav.lending'))}
        {row('/ownership', 'company', t('nav.companies'))}
      </div>
      <div className="card places">
        {row('/jurisdictions', 'link', t('nav.jurisdictions'))}
        {row('/settings', 'settings', t('nav.settings'))}
        <TutorialButton className="row tutorial" chevron />
      </div>
      <div className="card places">
        {row('/desk', 'desk', t('nav.tradingDesk'))}
        {row('/inspector', 'graph', t('nav.inspector'))}
        {row('/graph3d', 'graph', t('nav.graph3d'))}
        {row('/manage/clauses', 'lab', t('nav.clauseLab'))}
        {row('/copilot', 'bolt', t('nav.copilot'))}
      </div>
    </div>
  );
}
