import { useApp } from '../store';
import { orderNoticeKey } from './outcomes';

/** Says that an order waits. An order can fill before its command returns, and then its end is already on screen and stays. */
export function noticeOrderWaits(orderId: string, text: string): void {
  const { toasts, toast } = useApp.getState();
  const key = orderNoticeKey(orderId);
  if (!toasts.some(shown => shown.key === key)) toast(text, 'info', key);
}
