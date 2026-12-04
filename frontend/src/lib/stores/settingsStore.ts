import { writable, get } from 'svelte/store';
import type { Settings, ThemeName, BarColorMode, BarLayoutMode, AccountDeltaViewMode, AccountSkin, AccountBarStyle, UIStyleSettings } from '#lib/types/ui.ts';
import { applyThemeToDocument } from '../utils/themes';
import {
  DEFAULT_UI_STYLE,
  applyUiStyleToDocument,
  normalizeUiStyle,
} from '../utils/ui-style';
import { normalizeWsUrl } from '#lib/utils/runtime/wsUrl.ts';
import { errorLog } from './errorLogStore';
import {
  DEFAULT_XLN_MASCOT_DOCK,
  normalizeXlnMascotDock,
} from '#lib/components/XlnMascot/mascot-geometry.ts';

const VALID_BAR_COLOR_MODES: readonly BarColorMode[] = ['rgy', 'theme', 'token'] as const;
const VALID_ACCOUNT_DELTA_VIEW_MODES: readonly AccountDeltaViewMode[] = ['per-token', 'aggregated'] as const;

const ACCOUNT_BAR_USD_PER_100PX_MIN = 10;
const ACCOUNT_BAR_USD_PER_100PX_MAX = 10_000;
const ACCOUNT_BAR_USD_PER_100PX_DEFAULT = 2_000;
const CANONICAL_BALANCE_REFRESH_MS = 1_000;

function clampAccountBarUsdPerPx(raw: unknown): number {
  const numeric = Number(raw);
  const defaultScale = ACCOUNT_BAR_USD_PER_100PX_DEFAULT / 100;
  if (!Number.isFinite(numeric)) return defaultScale;
  const min = ACCOUNT_BAR_USD_PER_100PX_MIN / 100;
  const max = ACCOUNT_BAR_USD_PER_100PX_MAX / 100;
  return Math.max(min, Math.min(max, Math.round(numeric * 100) / 100));
}

const resolveDefaultRelayUrl = (): string => {
  if (typeof window === 'undefined') return 'wss://xln.finance/relay';
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return normalizeWsUrl(`${protocol}//${window.location.host}/relay`);
};

// Default settings
const defaultSettings: Settings = {
  theme: 'dark',
  accountSkin: 'classic',
  accountBarStyle: 'hairline',
  uiStyle: DEFAULT_UI_STYLE,
  liteMode: false,
  barColorMode: 'rgy',
  barLayout: 'center',
  accountBarUsdPerPx: ACCOUNT_BAR_USD_PER_100PX_DEFAULT / 100,
  accountDeltaViewMode: 'per-token',
  tokenPrecision: 4, // 2..18 digits after decimal for token amounts (18 = full)
  showTokenIcons: true,
  showTimeMachine: false, // Off by default to reduce visual noise in wallet mode
  showXlnMascot: false,
  xlnMascotDock: DEFAULT_XLN_MASCOT_DOCK,
  dropdownMode: 'signer-first',
  runtimeDelay: 0, // 0 = no artificial frame delay (controls env.runtimeConfig.minFrameDelayMs)
  balanceRefreshMs: CANONICAL_BALANCE_REFRESH_MS, // One canonical wallet snapshot per second
  relayUrl: resolveDefaultRelayUrl(),
  portfolioScale: 5000, // Default scale: $5000 max for portfolio bars
  componentStates: {},
  compactNumbers: true, // Display 1.2K instead of 1,234
  verboseLogging: false, // Quiet by default
  barCreditGradient: true,
  barAnimTransition: true,
  barAnimSweep: false,
  barAnimGlow: false,
  barAnimDeltaFlash: false,
  barAnimRipple: false,
};

// Settings store
export const settings = writable<Settings>(defaultSettings);

// Storage keys
const SETTINGS_KEY = 'xln-settings';
const COMPONENT_STATES_KEY = 'xlnComponentStates';

// Settings operations
const settingsOperations = {
  // Load settings from localStorage
  loadFromStorage() {
    try {
      if (typeof localStorage === 'undefined') return;
      
      // Load main settings
      const savedSettings = localStorage.getItem(SETTINGS_KEY);
      if (savedSettings) {
        const parsed = JSON.parse(savedSettings);
        // Validate barColorMode against allowed values
        if (parsed.barColorMode && !VALID_BAR_COLOR_MODES.includes(parsed.barColorMode)) {
          parsed.barColorMode = 'rgy';
        }
        if (!Number.isFinite(parsed.tokenPrecision)) {
          parsed.tokenPrecision = defaultSettings.tokenPrecision;
        } else {
          parsed.tokenPrecision = Math.max(2, Math.min(18, Math.floor(parsed.tokenPrecision)));
        }
        if (typeof parsed.showTokenIcons !== 'boolean') {
          parsed.showTokenIcons = defaultSettings.showTokenIcons;
        }
        if (typeof parsed.showTimeMachine !== 'boolean') {
          parsed.showTimeMachine = defaultSettings.showTimeMachine;
        }
        if (typeof parsed.showXlnMascot !== 'boolean') {
          parsed.showXlnMascot = defaultSettings.showXlnMascot;
        }
        parsed.xlnMascotDock = normalizeXlnMascotDock(parsed.xlnMascotDock);
        if (typeof parsed.liteMode !== 'boolean') {
          parsed.liteMode = defaultSettings.liteMode;
        }
        parsed.accountBarUsdPerPx = clampAccountBarUsdPerPx(parsed.accountBarUsdPerPx);
        if (!VALID_ACCOUNT_DELTA_VIEW_MODES.includes(parsed.accountDeltaViewMode)) {
          parsed.accountDeltaViewMode = defaultSettings.accountDeltaViewMode;
        }
        parsed.balanceRefreshMs = CANONICAL_BALANCE_REFRESH_MS;
        parsed.uiStyle = normalizeUiStyle(parsed.uiStyle);
        settings.update(current => ({ ...current, ...parsed }));
      }
      
      // Load component states
      const savedComponentStates = localStorage.getItem(COMPONENT_STATES_KEY);
      if (savedComponentStates) {
        const componentStates = JSON.parse(savedComponentStates);
        settings.update(current => ({ ...current, componentStates }));
      }
      
    } catch (error) {
      errorLog.log('Failed to load settings; clearing corrupted storage', 'Settings', error);
      localStorage.removeItem(SETTINGS_KEY);
      localStorage.removeItem(COMPONENT_STATES_KEY);
      settings.set(defaultSettings);
    }
  },

  // Save settings to localStorage
  saveToStorage() {
    try {
      if (typeof localStorage === 'undefined') return;
      
      const currentSettings = get(settings);
      
      // Save main settings (excluding componentStates)
      const { componentStates, ...mainSettings } = currentSettings;
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(mainSettings));
      
      // Save component states separately
      localStorage.setItem(COMPONENT_STATES_KEY, JSON.stringify(componentStates));
      
    } catch (error) {
      errorLog.log('Failed to save settings', 'Settings', error);
    }
  },

  // Update theme
  setTheme(theme: ThemeName) {
    settings.update(current => ({ ...current, theme }));
    this.saveToStorage();
    applyThemeToDocument(theme);
    applyUiStyleToDocument(get(settings).uiStyle);
  },

  setUiStyle(partial: Partial<UIStyleSettings>) {
    settings.update(current => ({
      ...current,
      uiStyle: normalizeUiStyle({ ...current.uiStyle, ...partial }),
    }));
    this.saveToStorage();
    applyUiStyleToDocument(get(settings).uiStyle);
  },

  setBarLayout(layout: BarLayoutMode) {
    const next: BarLayoutMode = layout === 'sides' ? 'sides' : 'center';
    settings.update(current => ({ ...current, barLayout: next }));
    this.saveToStorage();
  },

  setShowTimeMachine(show: boolean) {
    settings.update(current => ({ ...current, showTimeMachine: !!show }));
    this.saveToStorage();
  },

  setShowXlnMascot(show: boolean) {
    settings.update(current => ({ ...current, showXlnMascot: !!show }));
    this.saveToStorage();
  },

  setXlnMascotDock(dock: unknown) {
    settings.update(current => ({ ...current, xlnMascotDock: normalizeXlnMascotDock(dock) }));
    this.saveToStorage();
  },

  setAccountBarUsdPerPx(value: number) {
    const next = clampAccountBarUsdPerPx(value);
    settings.update(current => ({ ...current, accountBarUsdPerPx: next }));
    this.saveToStorage();
  },

  setAccountBarUsdPer100Px(value: number) {
    this.setAccountBarUsdPerPx(Number(value) / 100);
  },

  setAccountSkin(skin: AccountSkin) {
    const safe: AccountSkin = skin === 'apple' ? 'apple' : 'classic';
    settings.update(current => ({ ...current, accountSkin: safe }));
    this.saveToStorage();
  },

  setAccountBarStyle(style: AccountBarStyle) {
    const valid: readonly AccountBarStyle[] = ['hairline', 'pips', 'twin', 'capsule', 'thread'];
    const safe: AccountBarStyle = valid.includes(style) ? style : 'hairline';
    settings.update(current => ({ ...current, accountBarStyle: safe }));
    this.saveToStorage();
  },

  // Reset to defaults
  resetToDefaults() {
    settings.set(defaultSettings);
    this.saveToStorage();
    
    // Clear localStorage
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(SETTINGS_KEY);
      localStorage.removeItem(COMPONENT_STATES_KEY);
    }
    applyThemeToDocument(defaultSettings.theme);
    applyUiStyleToDocument(defaultSettings.uiStyle);
  },

  // Generic partial update + persist
  update(partial: Partial<Settings>) {
    settings.update(current => ({
      ...current,
      ...partial,
      ...(partial.uiStyle ? { uiStyle: normalizeUiStyle({ ...current.uiStyle, ...partial.uiStyle }) } : {}),
    }));
    this.saveToStorage();
    const current = get(settings);
    if (partial.theme) applyThemeToDocument(current.theme);
    if (partial.uiStyle) applyUiStyleToDocument(current.uiStyle);
  },

  // Initialize settings
  initialize() {
    this.loadFromStorage();

    // Apply initial theme
    const current = get(settings);
    applyThemeToDocument(current.theme);
    applyUiStyleToDocument(current.uiStyle);
  }
};

// Export stores and operations
export { settingsOperations };
