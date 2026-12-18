// Quality tiers + user settings (persisted in localStorage).

export type Tier = 'low' | 'medium' | 'high';

export interface Settings {
  tier: Tier;
  /** multiplier on top of devicePixelRatio (capped per tier) */
  resolutionScale: number;
  exposure: number;
  toneMapping: 'agx' | 'aces';
  ao: boolean;
  bloom: boolean;
  chromatic: boolean;
  grain: boolean;
  vignette: boolean;
  fxaa: boolean;
  volumetric: boolean;
  dust: boolean;
  showFps: boolean;
}

export interface TierProfile {
  maxPixelRatio: number;
  defaultScale: number;
  shadowMapSize: number;
  lampShadows: number; // how many nearest practical lamps cast shadows
  aoResolution: number;
  aoSamples: number;
  dustCount: number;
  textureSize: number;
  defaults: Partial<Settings>;
}

export const TIERS: Record<Tier, TierProfile> = {
  low: {
    maxPixelRatio: 1,
    defaultScale: 0.7,
    shadowMapSize: 512,
    lampShadows: 0,
    aoResolution: 0.5,
    aoSamples: 8,
    dustCount: 250,
    textureSize: 512,
    defaults: { ao: false, bloom: false, chromatic: false, fxaa: false, volumetric: true, dust: true },
  },
  medium: {
    maxPixelRatio: 1.5,
    defaultScale: 0.85,
    shadowMapSize: 1024,
    lampShadows: 1,
    aoResolution: 0.5,
    aoSamples: 8,
    dustCount: 600,
    textureSize: 1024,
    defaults: { ao: true, bloom: true, chromatic: true, fxaa: true, volumetric: true, dust: true },
  },
  high: {
    maxPixelRatio: 2,
    defaultScale: 0.9,
    shadowMapSize: 2048,
    lampShadows: 2,
    aoResolution: 0.75,
    aoSamples: 16,
    dustCount: 1400,
    textureSize: 1024,
    defaults: { ao: true, bloom: true, chromatic: true, fxaa: true, volumetric: true, dust: true },
  },
};

export function isTouchDevice(): boolean {
  return 'ontouchstart' in window || navigator.maxTouchPoints > 0;
}

export function isMobileLike(): boolean {
  const ua = navigator.userAgent;
  // iPadOS 13+ reports itself as Macintosh but has touch points.
  const iPadOS = /Macintosh/.test(ua) && navigator.maxTouchPoints > 1;
  return /iPhone|iPad|iPod|Android/i.test(ua) || iPadOS;
}

export function detectTier(): Tier {
  const q = new URLSearchParams(location.search).get('tier');
  if (q === 'low' || q === 'medium' || q === 'high') return q;
  // Target devices (iPhone 17, iPad Air M-series, Apple-silicon/modern Macs)
  // handle the full chain; only the pixel ratio is capped (see TIERS.high).
  // Users can still drop the tier manually in the settings overlay.
  return 'high';
}

const KEY = 'horror.settings.v1';

export function defaultSettings(tier: Tier): Settings {
  const p = TIERS[tier];
  return {
    tier,
    resolutionScale: p.defaultScale,
    exposure: 1.0,
    toneMapping: 'agx',
    ao: true,
    bloom: true,
    chromatic: true,
    grain: true,
    vignette: true,
    fxaa: true,
    volumetric: true,
    dust: true,
    showFps: true,
    ...p.defaults,
  };
}

export function loadSettings(): Settings {
  const forced = new URLSearchParams(location.search).get('tier');
  try {
    const raw = localStorage.getItem(KEY);
    if (raw && !forced) {
      const s = JSON.parse(raw) as Settings;
      if (s && TIERS[s.tier]) return { ...defaultSettings(s.tier), ...s };
    }
  } catch {
    /* ignore */
  }
  return defaultSettings(detectTier());
}

export function saveSettings(s: Settings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* ignore */
  }
}
