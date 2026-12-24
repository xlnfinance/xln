import { BASIC_STEPS } from './basic';
import type { Tutorial } from './step';

export const TUTORIALS: readonly Tutorial[] = [
  { id: 'basic', title: 'Basic', note: 'Test money, payments, a swap and a dispute.', steps: BASIC_STEPS },
];

export function tutorialOf(id: Tutorial['id']): Tutorial {
  const tutorial = TUTORIALS.find(entry => entry.id === id);
  if (!tutorial) throw new Error(`TUTORIAL_UNKNOWN:${id}`);
  return tutorial;
}
