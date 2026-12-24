/** The most that the other side may owe: what it owes now, the present limit and the new one on one line. */
export function CreditChange({ label, owed, present, next, money }: {
  label: string; owed: bigint; present: bigint; next: bigint | null; money: (amount: bigint) => string;
}) {
  const limit = next ?? present;
  const [low, high] = limit > present ? [present, limit] : [limit, present];
  const end = owed > high ? owed : high;
  const share = (amount: bigint): string => (end > 0n ? `${Number((amount * 10_000n) / end) / 100}%` : '0%');
  const change = limit - present;
  return (
    <div className="credit-change" data-testid="credit-change">
      <span className="credit-change-bar" aria-hidden="true">
        <i data-part="kept" style={{ width: share(low) }} />
        <i data-part={change < 0n ? 'less' : 'more'} style={{ left: share(low), width: share(high - low) }} />
        <i data-part="owed" style={{ width: share(owed) }} />
      </span>
      <dl>
        <div><dt>{label} owes you</dt><dd className="num" data-kind="risk">{money(owed)}</dd></div>
        <div><dt>Limit now</dt><dd className="num">{money(present)}</dd></div>
        <div><dt>New limit</dt><dd className="num" data-testid="credit-change-new">{next === null ? '—' : money(next)}</dd></div>
      </dl>
    </div>
  );
}
