import { expect, test } from 'bun:test';
import { moneyMeaning } from './money-words';

test('the meaning of a part says what happens and offers collateral only where a hub can give it', () => {
  const hub = moneyMeaning('unsecured', { label: 'H1', isHub: true });
  expect(hub).toContain('H1 owes you this, and both of you signed it.');
  expect(hub).toContain('what is missing stays the debt of H1 to you. Ask for collateral');
  expect(moneyMeaning('unsecured', { label: 'Alice', isHub: false })).not.toContain('collateral');
  expect(moneyMeaning('unsecured')).toContain('ask a hub for collateral');
  expect(moneyMeaning('collateralized', { label: 'H1', isHub: true })).toContain('even if H1 stops answering');
});
