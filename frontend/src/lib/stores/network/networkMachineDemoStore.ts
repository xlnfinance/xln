import { writable } from 'svelte/store';
import type { StageWindow } from '#lib/network3d/model/graphLabels.ts';
import type { RuntimeGraphCanonicity } from '#lib/network3d/runtimeGraphProjection.ts';

/**
 * Playback intent for an embedded demo.
 *
 * Set by the route from the URL and consumed once by the timeline. Kept apart from
 * NetworkMachine state because it describes how to present a run, not what the run is.
 */
export type NetworkMachineDemo = {
  autoplay: boolean;
  /** Steps per second multiplier; 1 means one step per second. */
  speed: number;
};

export const NETWORK_MACHINE_DEMO_IDLE: NetworkMachineDemo = { autoplay: false, speed: 1 };

/**
 * A demo that plays too slowly reads as broken and too fast reads as noise, so an
 * unusable URL value falls back to 1× rather than being honoured.
 */
export const clampDemoSpeed = (value: unknown): number => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 1;
  return Math.min(10, Math.max(0.25, parsed));
};

export const normalizeDemo = (value: Partial<NetworkMachineDemo>): NetworkMachineDemo => ({
  autoplay: value.autoplay === true,
  speed: clampDemoSpeed(value.speed),
});

const demo = writable<NetworkMachineDemo>(NETWORK_MACHINE_DEMO_IDLE);

/**
 * Presentation mode (`/embed?...&present=1`): the model fills the stage with one title and one
 * sentence below it, and the keyboard drives playback. Null when not presenting.
 */
export type NetworkMachinePresentation = {
  title: string;
  /** Set when the trail is a chapter of the presenter's story: its place and what follows. */
  chapter?: { index: number; count: number; next: { title: string; href: string } | null };
  /** Everything beyond the title and one sentence is one switch away. */
  detailsOpen?: boolean;
  /** A small frame inside a page (the docs): the scene and its title, no controls. */
  compact?: boolean;
  /** Whose copy of an account is on the table; the newest signed one unless the presenter asks. */
  lens: RuntimeGraphCanonicity;
  /** Shows every raw R-frame instead of condensing setup frames into Story beats. */
  rawFrames?: boolean;
};

export const networkMachinePresentation = writable<NetworkMachinePresentation | null>(null);

/** The part of the presentation that no caption, control or drawer covers, in CSS pixels. */
export const presentationWindow = writable<StageWindow | null>(null);

export const networkMachineDemo = {
  subscribe: demo.subscribe,
  set: (value: Partial<NetworkMachineDemo>): void => {
    demo.set(normalizeDemo(value));
  },
  /** Autoplay is a one-shot intent: consuming it prevents a replay on every recompile. */
  consumeAutoplay: (): boolean => {
    let requested = false;
    demo.update((current) => {
      requested = current.autoplay;
      return requested ? { ...current, autoplay: false } : current;
    });
    return requested;
  },
  reset: (): void => demo.set(NETWORK_MACHINE_DEMO_IDLE),
};
