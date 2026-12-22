import { isIP } from 'node:net';
import dns from 'node:dns/promises';

/**
 * SSRF guard for user-supplied integration URLs (Mealie, Home Assistant, Grocy…).
 *
 * OpenFamily is self-hosted: private LAN targets (Home Assistant on 192.168.x.x,
 * a NAS on 10.x…) are LEGITIMATE, so RFC1918 addresses are allowed by default.
 * What is ALWAYS blocked:
 *   - non-http(s) schemes
 *   - cloud metadata endpoints (AWS/Azure/GCP link-local 169.254.169.254,
 *     AWS IPv6 fd00:ec2::254, GCP metadata.google.internal, Alibaba 100.100.100.200)
 *     — checked on the literal host AND on the DNS-resolved addresses, so a
 *     domain pointing at the metadata service is rejected too.
 *
 * For hardened deployments, set INTEGRATIONS_BLOCK_PRIVATE_IPS=true to also block
 * loopback, RFC1918, link-local and unique-local targets.
 */

const METADATA_HOSTNAMES = new Set([
    'metadata.google.internal',
    'metadata.goog',
]);

// Always-blocked literal addresses (cloud metadata services)
const METADATA_IPV4 = new Set(['169.254.169.254', '100.100.100.200']);
// AWS's IPv6 metadata service, fd00:ec2::254, as its eight 16-bit groups.
const METADATA_IPV6 = [0xfd00, 0xec2, 0, 0, 0, 0, 0, 0x254];

const ipv4ToInt = (ip: string): number => {
    const parts = ip.split('.').map(Number);
    return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
};

const inCidr4 = (ip: string, base: string, maskBits: number): boolean => {
    const mask = maskBits === 0 ? 0 : (~0 << (32 - maskBits)) >>> 0;
    return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
};

const isPrivateIpv4 = (ip: string): boolean =>
    inCidr4(ip, '127.0.0.0', 8) ||
    inCidr4(ip, '10.0.0.0', 8) ||
    inCidr4(ip, '172.16.0.0', 12) ||
    inCidr4(ip, '192.168.0.0', 16) ||
    inCidr4(ip, '169.254.0.0', 16) ||
    inCidr4(ip, '0.0.0.0', 8);

/**
 * The eight 16-bit groups of an IPv6 address, whatever its notation:
 * compressed ("::"), written out, with a dotted IPv4 tail, with a zone
 * ("%eth0"). Null when it is not an IPv6 address. Every check below works on
 * these numbers, never on the text: Node writes "[::ffff:169.254.169.254]" as
 * "[::ffff:a9fe:a9fe]", and a check on the text misses one form or the other.
 */
const ipv6Groups = (ip: string): number[] | null => {
    let text = ip.toLowerCase().split('%')[0];
    const tail = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
    if (tail) {
        if (isIP(tail[2]) !== 4) return null;
        const v4 = ipv4ToInt(tail[2]);
        text = `${tail[1]}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
    }
    const halves = text.split('::');
    if (halves.length > 2) return null;
    const groupsOf = (part: string) => (part === '' ? [] : part.split(':'));
    const head = groupsOf(halves[0]);
    const rest = halves.length === 2 ? groupsOf(halves[1]) : [];
    const missing = 8 - head.length - rest.length;
    if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
    const all = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...rest];
    if (!all.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return null;
    return all.map((group) => parseInt(group, 16));
};

const zeros = (groups: number[], from: number, to: number): boolean => groups.slice(from, to).every((group) => group === 0);

/**
 * The IPv4 address an IPv6 address carries and leads to, if any: mapped
 * (::ffff:a.b.c.d), translated (::ffff:0:a.b.c.d), compatible (::a.b.c.d)
 * and NAT64 (64:ff9b::a.b.c.d). It is checked as the IPv4 address it is.
 */
const embeddedIpv4 = (groups: number[]): string | null => {
    const carried = () => `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
    if (zeros(groups, 0, 5) && groups[5] === 0xffff) return carried();
    if (zeros(groups, 0, 4) && groups[4] === 0xffff && groups[5] === 0) return carried();
    // "::" and "::1" are not IPv4 addresses.
    if (zeros(groups, 0, 6) && (groups[6] !== 0 || groups[7] > 1)) return carried();
    if (groups[0] === 0x64 && groups[1] === 0xff9b && zeros(groups, 2, 6)) return carried();
    return null;
};

const isPrivateIpv6 = (groups: number[]): boolean =>
    // Unspecified (::) and loopback (::1).
    (zeros(groups, 0, 7) && groups[7] <= 1)
    // Unique local, fc00::/7.
    || (groups[0] & 0xfe00) === 0xfc00
    // Site-local, fec0::/10 (deprecated, still routed on some networks).
    || (groups[0] & 0xffc0) === 0xfec0;

const isBlockedAddress = (address: string, blockPrivate: boolean): string | null => {
    const family = isIP(address);
    if (family === 4) {
        if (METADATA_IPV4.has(address)) return 'cloud metadata address';
        // The AWS/GCP metadata service lives in 169.254.0.0/16 — always block link-local v4.
        if (inCidr4(address, '169.254.0.0', 16)) return 'link-local (metadata) address';
        if (blockPrivate && isPrivateIpv4(address)) return 'private address';
    } else if (family === 6) {
        const groups = ipv6Groups(address);
        if (!groups) return 'unreadable address';
        const v4 = embeddedIpv4(groups);
        if (v4) return isBlockedAddress(v4, blockPrivate);
        if (groups.every((group, i) => group === METADATA_IPV6[i])) return 'cloud metadata address';
        // Link-local, fe80::/10.
        if ((groups[0] & 0xffc0) === 0xfe80) return 'link-local (metadata) address';
        if (blockPrivate && isPrivateIpv6(groups)) return 'private address';
    }
    return null;
};

export class UnsafeUrlError extends Error {}

export interface SafeUrlOptions {
    /**
     * Force-block loopback/RFC1918/link-local/unique-local targets regardless of
     * INTEGRATIONS_BLOCK_PRIVATE_IPS. Use this for routes that fetch the PUBLIC
     * internet (e.g. recipe import), where a private target is never legitimate.
     * When omitted, the env flag keeps deciding (integrations on a LAN).
     */
    blockPrivate?: boolean;
}

/**
 * Validates a user-supplied integration base URL. Throws UnsafeUrlError when the
 * URL must not be fetched. Call this both when an integration is saved AND right
 * before every test/sync request (the DNS answer can change between the two).
 */
export async function assertSafeIntegrationUrl(baseUrl: string, options: SafeUrlOptions = {}): Promise<void> {
    let url: URL;
    try {
        url = new URL(baseUrl);
    } catch {
        throw new UnsafeUrlError('URL invalide');
    }

    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new UnsafeUrlError('Seuls les protocoles http et https sont autorisés');
    }

    const blockPrivate = options.blockPrivate ?? (process.env.INTEGRATIONS_BLOCK_PRIVATE_IPS === 'true');
    // URL.hostname keeps brackets around IPv6 literals — strip them.
    const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();

    if (METADATA_HOSTNAMES.has(hostname)) {
        throw new UnsafeUrlError('Cette adresse est bloquée (service de métadonnées cloud)');
    }

    if (isIP(hostname)) {
        const reason = isBlockedAddress(hostname, blockPrivate);
        if (reason) throw new UnsafeUrlError(`Cette adresse est bloquée (${reason})`);
        return;
    }

    if (blockPrivate && hostname === 'localhost') {
        throw new UnsafeUrlError('Cette adresse est bloquée (private address)');
    }

    // Resolve the hostname and check every returned address, so a DNS name pointing
    // at a metadata endpoint is rejected too. If resolution fails we let the request
    // proceed — the subsequent fetch will fail with a clearer network error.
    let addresses: { address: string }[] = [];
    try {
        addresses = await dns.lookup(hostname, { all: true });
    } catch {
        return;
    }

    for (const { address } of addresses) {
        const reason = isBlockedAddress(address, blockPrivate);
        if (reason) {
            throw new UnsafeUrlError(`Cette adresse est bloquée (${reason})`);
        }
    }
}
