import { formatMoment } from './format';

const formatSkewDuration = (ms: number): string => {
  const seconds = Math.max(1, Math.round(Math.abs(ms) / 1_000));
  if (seconds >= 86_400) {
    const days = Math.round(seconds / 86_400);
    return `${days} ${days === 1 ? 'day' : 'days'}`;
  }
  if (seconds >= 3_600) {
    const hours = Math.round(seconds / 3_600);
    return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  }
  if (seconds >= 60) {
    const minutes = Math.round(seconds / 60);
    return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
  }
  return `${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
};

/** Translates device-clock consensus or hello failures into one clear user sentence. */
export function formatClockFaultSentence(raw: string): string | null {
  const skew = /Hello timestamp skew too large \(([+-]?\d+)ms\)/i.exec(raw);
  if (skew) {
    const ms = Number(skew[1]);
    if (Number.isFinite(ms)) {
      return `The clock of this device is wrong by ${formatSkewDuration(ms)}. Set the correct date and time, then reload.`;
    }
  }
  const ahead = /RUNTIME_CLOCK_AHEAD:\s*env\.timestamp=(\d+)/.exec(raw);
  if (ahead) {
    const ts = Number(ahead[1]);
    if (Number.isFinite(ts) && ts > 0 && Number.isFinite(new Date(ts).getTime())) {
      return `This wallet last signed with a clock that was ahead, on ${formatMoment(ts)}. Reload after that time to sign again.`;
    }
  }
  return null;
}
