import { setTourActive, useTourProgress } from '../tour/progress';
import { Icon } from './Icons';

/** Opens the tutorials, or goes on where the person left: at the foot of the column, and under More on a phone. */
export function TutorialButton({ className }: { className: string }) {
  const { active, tutorial } = useTourProgress();
  return (
    <button type="button" className={className} onClick={() => setTourActive(!active)} data-testid="wallet-tutorial">
      <Icon name="book" size={18} />
      <span>{active ? 'Close tutorial' : tutorial ? 'Continue tutorial' : 'Tutorial'}</span>
    </button>
  );
}
