import { Router } from 'express';
import { query } from '../db';
import { authMiddleware, AuthRequest, bearerToken } from '../middleware/auth';
import { vapidPublicKey } from '../lib/pushService';
import {
    DEVICE_FEED_SIZE, MAX_DEVICES_PER_ACCOUNT, MAX_DEVICE_NAME_LENGTH, hashDeviceToken, newDeviceToken,
} from '../lib/notificationDevices';

const router = Router();

// Notifications belong to an account, not to the family: a task given to one
// person, a join request for the owner. Every route here reads and writes the
// signed-in account's own (req.actualUserId).

// Public: no auth needed — client fetches this before registering SW
router.get('/vapid-public-key', (_req, res) => {
    res.json({ success: true, data: vapidPublicKey });
});

// GET /device-feed — what the phone app has not shown yet. Called by the
// app's background check, with the device's own token (POST /devices), not a
// session: the check runs while the app is closed. Notifications already read
// in the app are left out, and so are appointment reminders, which the app
// schedules on the phone itself, to the minute.
router.get('/device-feed', async (req, res) => {
    const token = bearerToken(req);
    if (!token) return res.status(401).json({ success: false, error: 'No token provided' });
    try {
        const found = await query(
            `SELECT d.id, d.user_id, (d.token_version = u.token_version) AS valid
             FROM notification_devices d JOIN users u ON u.id = d.user_id
             WHERE d.token_hash = $1`,
            [hashDeviceToken(token)]
        );
        const device = found.rows[0] as { id: string; user_id: string; valid: boolean } | undefined;
        if (!device) return res.status(401).json({ success: false, error: 'Invalid token' });
        if (!device.valid) {
            // Signed out everywhere, or the password changed: the phone forgets it.
            await query('DELETE FROM notification_devices WHERE id = $1', [device.id]);
            return res.status(401).json({ success: false, error: 'Invalid token' });
        }

        const { rows } = await query(
            `SELECT id, title, message, type, COALESCE(url, '/') AS url, created_at
             FROM notifications
             WHERE user_id = $1 AND is_read = false AND type <> 'appointment_reminder'
               AND created_at > (SELECT delivered_until FROM notification_devices WHERE id = $2)
             ORDER BY created_at ASC
             LIMIT $3`,
            [device.user_id, device.id, DEVICE_FEED_SIZE]
        );
        // The cursor is moved in SQL: the driver hands timestamps back to the
        // second, and a notification made in the same second would come twice.
        await query(
            `UPDATE notification_devices
             SET delivered_until = GREATEST(delivered_until,
                     COALESCE((SELECT max(created_at) FROM notifications WHERE id = ANY($2::uuid[])), delivered_until)),
                 last_seen_at = now()
             WHERE id = $1`,
            [device.id, rows.map((row: { id: string }) => row.id)]
        );
        return res.json({
            success: true,
            data: rows.map(({ id, title, message, type, url }) => ({ id, title, message, type, url })),
        });
    } catch {
        return res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// All other routes require authentication
router.use(authMiddleware);

// POST /subscribe — register a push subscription from the browser
router.post('/subscribe', async (req: AuthRequest, res) => {
    const { endpoint, keys } = req.body as {
        endpoint?: string;
        keys?: { auth?: string; p256dh?: string };
    };

    if (!endpoint || !keys?.auth || !keys?.p256dh) {
        return res.status(400).json({ success: false, error: 'Invalid subscription data' });
    }

    // One browser is one account's. Until 2.5 a member's browser was filed
    // under the family's owner: sent again by the app, it moves to its account.
    await query('DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_id <> $2', [endpoint, req.actualUserId]);
    await query(
        `INSERT INTO push_subscriptions (user_id, endpoint, keys)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_id, endpoint) DO UPDATE SET keys = EXCLUDED.keys`,
        [req.actualUserId, endpoint, JSON.stringify({ auth: keys.auth, p256dh: keys.p256dh })]
    );

    return res.json({ success: true });
});

// DELETE /subscribe?endpoint=... — remove a specific subscription
router.delete('/subscribe', async (req: AuthRequest, res) => {
    const endpoint = req.query.endpoint as string | undefined;

    if (endpoint) {
        await query(
            'DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2',
            [req.actualUserId, endpoint]
        );
    } else {
        // Remove all subscriptions for this user (unsubscribe all devices)
        await query('DELETE FROM push_subscriptions WHERE user_id = $1', [req.actualUserId]);
    }

    return res.json({ success: true });
});

// POST /devices — the phone app asks for its own token, to check for new
// notifications in the background. The token is shown once and kept hashed;
// signing out everywhere makes it worthless.
router.post('/devices', async (req: AuthRequest, res) => {
    if (req.authKind !== 'session') {
        return res.status(403).json({ success: false, error: 'api_token_forbidden' });
    }
    const raw = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const name = raw.slice(0, MAX_DEVICE_NAME_LENGTH) || 'Phone';
    try {
        const token = newDeviceToken();
        const created = await query(
            `INSERT INTO notification_devices (user_id, name, token_hash, token_version)
             SELECT id, $2, $3, token_version FROM users WHERE id = $1
             RETURNING id`,
            [req.actualUserId, name, hashDeviceToken(token)]
        );
        // The oldest go first past the limit: a phone reinstalled many times.
        await query(
            `DELETE FROM notification_devices WHERE user_id = $1 AND id NOT IN (
                 SELECT id FROM notification_devices WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2)`,
            [req.actualUserId, MAX_DEVICES_PER_ACCOUNT]
        );
        return res.json({ success: true, data: { id: created.rows[0].id, token } });
    } catch {
        return res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// DELETE /devices/:id — the app signs out, or stops notifications.
router.delete('/devices/:id', async (req: AuthRequest, res) => {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.json({ success: true });
    await query('DELETE FROM notification_devices WHERE id = $1 AND user_id = $2', [req.params.id, req.actualUserId]);
    return res.json({ success: true });
});

// GET / — list last 50 notifications for the user
router.get('/', async (req: AuthRequest, res) => {
    const { rows } = await query(
        'SELECT * FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50',
        [req.actualUserId]
    );
    return res.json({ success: true, data: rows });
});

// GET /unread-count
router.get('/unread-count', async (req: AuthRequest, res) => {
    const { rows } = await query(
        'SELECT COUNT(*)::int AS count FROM notifications WHERE user_id = $1 AND is_read = false',
        [req.actualUserId]
    );
    return res.json({ success: true, data: { count: rows[0]?.count ?? 0 } });
});

// PUT /read-all — mark all notifications as read
router.put('/read-all', async (req: AuthRequest, res) => {
    await query(
        'UPDATE notifications SET is_read = true WHERE user_id = $1 AND is_read = false',
        [req.actualUserId]
    );
    return res.json({ success: true });
});

// PUT /:id/read — mark one notification as read
router.put('/:id/read', async (req: AuthRequest, res) => {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.json({ success: true });
    await query(
        'UPDATE notifications SET is_read = true WHERE id = $1 AND user_id = $2',
        [req.params.id, req.actualUserId]
    );
    return res.json({ success: true });
});

export default router;
