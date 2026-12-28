import { expect, test } from 'bun:test';
import { useApp } from './store';

test('keyed confirmation toasts survive clearScreenToasts while unkeyed toasts are cleared', () => {
  useApp.getState().clearToasts();
  useApp.getState().toast('Transient error', 'danger');
  useApp.getState().toast('Payment submitted: 1.00 USDC to hub', 'info', 'payment-submitted');
  expect(useApp.getState().toasts).toHaveLength(2);

  useApp.getState().clearScreenToasts();
  expect(useApp.getState().toasts.map(toast => toast.key)).toEqual(['payment-submitted']);
  useApp.getState().clearToasts();
});
