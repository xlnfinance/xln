import { setTourActive, useTour } from '../tour/progress';
import { Icon } from './Icons';

/** Starts and stops the first steps: at the foot of the column, and under More on a phone. */
export function TutorialButton({ className }: { className: string }) {
  const touring = useTour(s => s.active);
  return (
    <button type="button" className={className} onClick={() => setTourActive(!touring)} data-testid="wallet-tutorial">
      <Icon name="book" size={18} />
      <span>{touring ? 'Close tutorial' : 'Tutorial'}</span>
    </button>
  );
}
