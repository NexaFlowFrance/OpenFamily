export interface ColoredMember {
    id: string;
    name: string;
    color: string;
}

export interface ColorableEvent {
    color?: string;
    family_members_data?: ColoredMember[];
}

const DEFAULT_EVENT_COLOR = '#DC4A60';
const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;

/**
 * Returns the colour(s) representing an event. When two or more assigned family
 * members have distinct colours, all of them are returned so the UI can draw a
 * split-colour bar (e.g. half red / half purple for a shared event).
 */
export function getEventColors(event: ColorableEvent, fallback = DEFAULT_EVENT_COLOR): string[] {
    const memberColors: string[] = [];
    for (const member of event.family_members_data ?? []) {
        const c = typeof member?.color === 'string' ? member.color.trim() : '';
        if (HEX_COLOR.test(c) && !memberColors.includes(c.toUpperCase())) {
            memberColors.push(c.toUpperCase());
        }
    }
    if (memberColors.length >= 2) {
        return memberColors;
    }
    const base = typeof event.color === 'string' && HEX_COLOR.test(event.color.trim())
        ? event.color.trim().toUpperCase()
        : fallback;
    return [base];
}

function hardStops(colors: string[], alphaHex = ''): string {
    const count = colors.length;
    return colors
        .map((color, index) => {
            const start = ((index / count) * 100).toFixed(2);
            const end = (((index + 1) / count) * 100).toFixed(2);
            return `${color}${alphaHex} ${start}% ${end}%`;
        })
        .join(', ');
}

/** CSS background value for a solid or split colour bar. */
export function splitBarBackground(
    colors: string[],
    direction: 'to bottom' | 'to right' = 'to bottom',
): string {
    if (colors.length <= 1) return colors[0] || DEFAULT_EVENT_COLOR;
    return `linear-gradient(${direction}, ${hardStops(colors)})`;
}

/** Subtle translucent CSS background for a calendar event pill (solid or split). */
export function splitTintBackground(colors: string[], alphaHex = '20'): string {
    if (colors.length <= 1) return `${colors[0] || DEFAULT_EVENT_COLOR}${alphaHex}`;
    return `linear-gradient(135deg, ${hardStops(colors, alphaHex)})`;
}

/** CSS background value for a circular dot indicator (solid or split). */
export function splitDotBackground(colors: string[]): string {
    if (colors.length <= 1) return colors[0] || DEFAULT_EVENT_COLOR;
    return `linear-gradient(135deg, ${hardStops(colors)})`;
}
