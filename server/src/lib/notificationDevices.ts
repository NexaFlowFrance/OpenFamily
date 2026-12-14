import crypto from 'node:crypto';

// The phone app's own credential for its background check of new
// notifications (routes/notifications.ts, GET /device-feed). It reads that
// account's notifications and nothing else, and it carries the account's
// token_version: signing out everywhere or changing the password ends it.

/** Marks a device token, so one pasted in the wrong place is recognisable. */
export const DEVICE_TOKEN_PREFIX = 'ofd_';
/** Phones per account: a phone reinstalled many times leaves old rows behind. */
export const MAX_DEVICES_PER_ACCOUNT = 10;
export const MAX_DEVICE_NAME_LENGTH = 80;
/** At most this many notifications per check: the phone shows each one. */
export const DEVICE_FEED_SIZE = 20;

export const newDeviceToken = (): string => DEVICE_TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');

export const hashDeviceToken = (token: string): string => crypto.createHash('sha256').update(token).digest('hex');
