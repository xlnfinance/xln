import type { ReactNode } from 'react';

/** One subject of Settings: its name and a sentence at the left, its rows in one card at the right. */
export function Part({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <section className="part">
      <div>
        <h3>{title}</h3>
        {note && <p>{note}</p>}
      </div>
      <div className="card">{children}</div>
    </section>
  );
}
