import { useNavigate } from 'react-router-dom';
import { Icon, type IconName } from '../components/Icons';
import { PageHead } from '../components/PageHead';
import { useBatchMark } from '../components/PendingBatch';
import { Row } from '../components/Row';
import { TutorialButton } from '../components/TutorialButton';
import { useApp } from '../runtime/store';
import { useWallet } from '../runtime/views';

/** Every place that the bar of a phone has no room for. A wide screen names them in its column. */
export function More() {
  const navigate = useNavigate();
  const mark = useBatchMark(useWallet(useApp(s => s.activeEntityId)));
  const row = (to: string, icon: IconName, title: string) => (
    <Row key={to} onOpen={() => navigate(to)} testId={`manage-${to.split('/').pop()}`} title={title} lead={<Icon name={icon} size={18} />}
      value={to === '/batch' && mark ? <b className={`nav-count${mark.acts ? ' acts' : ''}`}>{mark.text}</b> : undefined} />
  );
  return (
    <div className="screen">
      <PageHead title="More" />
      <div className="card places">
        {row('/batch', 'batch', 'J-batch')}
        {row('/assets', 'wallet', 'Assets')}
        {row('/lend', 'bank', 'Lending')}
        {row('/ownership', 'company', 'Companies')}
      </div>
      <div className="card places">
        {row('/settings', 'settings', 'Settings')}
        <TutorialButton className="row tutorial" chevron />
      </div>
      <div className="card places">
        {row('/desk', 'desk', 'Trading desk')}
        {row('/inspector', 'graph', 'Inspector')}
        {row('/graph3d', 'graph', 'Graph 3D')}
        {row('/manage/clauses', 'lab', 'Clause lab')}
        {row('/copilot', 'bolt', 'AI Copilot')}
      </div>
    </div>
  );
}
