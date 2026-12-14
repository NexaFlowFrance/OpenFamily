// The app and the phone around it (android/.../AppWindowPlugin.java).
//
// - The bars around the app in its own colours: the browser's address bar
//   (theme-color) and, in the Android app, the status and navigation bars.
// - The phone's own colours (Material You, Android 12 and later), which the
//   app can take as its accent.
import { registerPlugin } from '@capacitor/core';
import { isNative } from './serverConfig';

type Tone = '0' | '100' | '200' | '300' | '400' | '600' | '700' | '800' | '900';

interface AppWindowPlugin {
    setColors(options: { background: string; dark: boolean }): Promise<void>;
    phoneColors(): Promise<{ available: boolean; tones?: Record<Tone, string> }>;
}

const AppWindow = registerPlugin<AppWindowPlugin>('AppWindow');

/** The page's background (design/tokens.css: "247 242 233") as #rrggbb. */
const pageBackground = (): string | null => {
    const value = getComputedStyle(document.documentElement).getPropertyValue('--background').trim();
    const parts = value.split(/[\s,]+/).map(Number);
    if (parts.length < 3 || parts.slice(0, 3).some((n) => !Number.isFinite(n))) return null;
    return `#${parts.slice(0, 3).map((n) => Math.round(n).toString(16).padStart(2, '0')).join('')}`;
};

/** Called whenever the theme changes. */
export function syncSystemBars(dark: boolean): void {
    const background = pageBackground();
    if (!background) return;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', background);
    if (isNative()) void AppWindow.setColors({ background, dark }).catch(() => undefined);
}

/** The accent tokens of design/tokens.css, as "r g b". */
export type AccentTokens = Record<
    '--primary' | '--primary-hover' | '--primary-pressed' | '--primary-soft' | '--primary-foreground'
    | '--accent' | '--accent-foreground' | '--ring',
    string
>;

export interface PhoneAccent {
    /** The swatch shown in Settings. */
    swatch: string;
    light: AccentTokens;
    dark: AccentTokens;
}

const rgb = (hex: string): string => {
    const n = parseInt(hex.replace('#', ''), 16);
    return `${(n >> 16) & 255} ${(n >> 8) & 255} ${n & 255}`;
};

/**
 * The phone's accent, in the tones each theme of the app uses, the way the
 * stock accents are built: a strong colour on light, a soft one on dark.
 * Null in a browser, before Android 12, or on an app without the plugin.
 */
export async function phoneAccent(): Promise<PhoneAccent | null> {
    if (!isNative()) return null;
    try {
        const { available, tones } = await AppWindow.phoneColors();
        if (!available || !tones) return null;
        const t = (tone: Tone) => rgb(tones[tone]);
        return {
            swatch: tones['600'],
            light: {
                '--primary': t('600'), '--primary-hover': t('700'), '--primary-pressed': t('800'),
                '--primary-soft': t('100'), '--primary-foreground': t('0'),
                '--accent': t('100'), '--accent-foreground': t('600'), '--ring': t('600'),
            },
            dark: {
                '--primary': t('200'), '--primary-hover': t('300'), '--primary-pressed': t('400'),
                '--primary-soft': t('900'), '--primary-foreground': t('900'),
                '--accent': t('900'), '--accent-foreground': t('200'), '--ring': t('200'),
            },
        };
    } catch {
        return null;
    }
}
