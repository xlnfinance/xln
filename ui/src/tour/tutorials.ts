import { BASIC_STEPS } from './basic';
import { COMPANY_FORMATION_STEPS } from './company-formation-steps';
import { COMPANY_STEPS } from './company-steps';
import { LENDING_STEPS } from './lending-steps';
import { MORE_STEPS } from './more-steps';
import { PRO_STEPS } from './pro-steps';
import type { Tutorial } from './step';

export const TUTORIALS: readonly Tutorial[] = [
  { id: 'basic', title: 'Basic', note: 'Test money, payments, a swap and a dispute.', steps: BASIC_STEPS },
  // An Account with test money comes first here too. Who has it already does not see these two steps.
  { id: 'advanced', title: 'Advanced', note: 'Lending, a company with shares, and more.', steps: [BASIC_STEPS[0], ...BASIC_STEPS.slice(1, 2), ...LENDING_STEPS, ...COMPANY_STEPS, ...MORE_STEPS] },
  { id: 'company-formation', title: 'Company Formation', note: 'Delaware-style setup: charter, cap table, board donut, 60-day recovery & governance.', steps: COMPANY_FORMATION_STEPS },
  { id: 'pro-power-user', title: 'Pro Power User', note: 'Shared value bar, credit policy, cross-J swaps, J-batch, disputes, Clause Lab, Copilot & Inspector.', steps: PRO_STEPS },
];

export function tutorialOf(id: Tutorial['id']): Tutorial {
  const tutorial = TUTORIALS.find(entry => entry.id === id);
  if (!tutorial) throw new Error(`TUTORIAL_UNKNOWN:${id}`);
  return tutorial;
}
