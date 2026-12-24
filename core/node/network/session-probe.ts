const PROBE_ANSWER_MS = 5_000;

export type ProbedSession = { probeTimer?: ReturnType<typeof setTimeout> };

/**
 * One Runtime has one session, and the first one stays while it lives: a second wallet with the same key
 * must not end it. After sleep or a network change, though, the first connection is dead and nothing says
 * so. The refusal of a second session therefore asks the first one for a sign of life. Without an answer
 * its connection ends, and the refused side is accepted at its next try.
 */
export const probeSession = (session: ProbedSession, ws: { ping?(): unknown; terminate?(): unknown }): void => {
  if (session.probeTimer || !ws.ping || !ws.terminate) return;
  session.probeTimer = setTimeout(() => ws.terminate?.(), PROBE_ANSWER_MS);
  ws.ping();
};

/** The connection answered or ended. */
export const settleSessionProbe = (session: ProbedSession): void => {
  clearTimeout(session.probeTimer);
  delete session.probeTimer;
};
