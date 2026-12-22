import { afterEach, describe, expect, it } from 'vitest';
import { assertSafeIntegrationUrl, UnsafeUrlError } from '../src/utils/urlGuard';

// The guard in front of every address OpenFamily fetches for a user (recipe
// import, integrations, webhooks, AI provider), with literal addresses only:
// no DNS involved.

const blocked = (url: string, blockPrivate?: boolean) =>
    expect(assertSafeIntegrationUrl(url, { blockPrivate })).rejects.toBeInstanceOf(UnsafeUrlError);
const allowed = (url: string, blockPrivate?: boolean) =>
    expect(assertSafeIntegrationUrl(url, { blockPrivate })).resolves.toBeUndefined();

afterEach(() => {
    delete process.env.INTEGRATIONS_BLOCK_PRIVATE_IPS;
});

describe('URL guard', () => {
    it('always blocks the cloud metadata services, however the address is written', async () => {
        for (const url of [
            'http://169.254.169.254/latest/meta-data/',
            'http://100.100.100.200/',
            'http://169.254.0.1/',
            // An IPv4 address inside an IPv6 one: Node writes the first two as [::ffff:a9fe:a9fe].
            'http://[::ffff:169.254.169.254]/',
            'http://[::ffff:a9fe:a9fe]/',
            'http://[0:0:0:0:0:ffff:a9fe:a9fe]/',
            'http://[0000:0000:0000:0000:0000:ffff:169.254.169.254]/',
            'http://[::ffff:100.100.100.200]/',
            'http://[::ffff:0:a9fe:a9fe]/',
            'http://[::169.254.169.254]/',
            'http://[64:ff9b::a9fe:a9fe]/',
            // The IPv4 address written as one number.
            'http://2852039166/',
            'http://[fd00:ec2::254]/',
            'http://[fd00:ec2:0:0:0:0:0:254]/',
            'http://[fe80::1]/',
            'http://[febf::1]/',
            'http://metadata.google.internal/',
        ]) {
            await blocked(url);
            await blocked(url, true);
        }
    });

    it('blocks the machine and the local network when asked, however the address is written', async () => {
        for (const url of [
            'http://127.0.0.1:3001/',
            'http://localhost/',
            'http://10.0.0.5/',
            'http://192.168.1.20/',
            'http://172.16.4.4/',
            'http://[::1]/',
            'http://[0:0:0:0:0:0:0:1]/',
            'http://[::]/',
            'http://[::ffff:127.0.0.1]:8080/',
            'http://[::ffff:7f00:1]/',
            'http://[::ffff:192.168.1.20]/',
            'http://[::ffff:c0a8:114]/',
            'http://[::ffff:0a00:0005]/',
            'http://[::7f00:1]/',
            'http://[64:ff9b::c0a8:114]/',
            'http://[fd12:3456::1]/',
            'http://[fc00::1]/',
            'http://[fec0::1]/',
        ]) {
            await blocked(url, true);
        }
        process.env.INTEGRATIONS_BLOCK_PRIVATE_IPS = 'true';
        await blocked('http://[::ffff:c0a8:114]/');
    });

    it('lets a self-hosted install reach its own network by default, and the Internet always', async () => {
        await allowed('http://192.168.1.20:9000/');
        await allowed('http://[::ffff:192.168.1.20]/');
        await allowed('http://[fd12:3456::1]/');
        await allowed('http://[::1]:8123/');
        await allowed('https://93.184.216.34/', true);
        await allowed('http://[::ffff:93.184.216.34]/', true);
        await allowed('http://[2606:2800:220:1:248:1893:25c8:1946]/', true);
    });

    it('refuses what is not a web address', async () => {
        await blocked('file:///etc/passwd');
        await blocked('ftp://example.org/');
        await blocked('not a url');
    });
});
