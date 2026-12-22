import crypto from 'node:crypto';
import { Response, Router } from 'express';
import rateLimit from 'express-rate-limit';
import { query, QueryFn, withTransaction } from '../db';
import { authMiddleware, AuthRequest } from '../middleware/auth';
import { issueAccessToken, revokeUserSessions } from '../lib/authTokens';
import { broadcast } from '../lib/broadcaster';
import { createLocalizedNotification } from '../lib/notifications';
import { moveFamilyData } from '../lib/familyData';
import { forgetFamilyTimeZones } from '../lib/timeZone';
import { normalizeEmail } from '../lib/normalize';
import { isMailEnabled, sendFamilyInviteEmail } from '../lib/mailer';
import { resolveAppBaseUrl } from '../lib/appUrl';
import logger from '../lib/logger';

const router = Router();

// Invite creation can send an email to an arbitrary address, so cap it well
// above family use but low enough to blunt abuse as a spam relay.
const inviteRateLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        success: false,
        error: 'Too many invitations. Please try again later.'
    }
});

// Account roles assignable to family members ('parent' = full access, 'enfant' = read-mostly)
const cleanAccountRole = (value: unknown): 'parent' | 'enfant' =>
    value === 'enfant' ? 'enfant' : 'parent';

// A fresh token for the account, read inside the transaction that changed its
// family, so it carries the committed owner and session version.
const tokenFor = async (db: QueryFn, userId: string): Promise<string> => {
    const { rows } = await db('SELECT id, family_owner_id, token_version FROM users WHERE id = $1', [userId]);
    return issueAccessToken(rows[0]);
};

// Every change to a family's membership locks the owner's row first. That row
// serialises concurrent changes to the same family (two removals, a transfer
// racing a leave...), and taking it first everywhere keeps them deadlock-free.
// Returns false when the account is no longer a family owner.
const lockFamilyOwner = async (db: QueryFn, ownerId: string): Promise<boolean> => {
    const { rows } = await db('SELECT id FROM users WHERE id = $1 AND family_owner_id IS NULL FOR UPDATE', [ownerId]);
    return rows.length > 0;
};

class FamilyChangedError extends Error {}

// Express 4 does not catch a rejected async handler, and an unhandled rejection
// ends the process: the membership routes answer 503 on a database error instead.
const guarded = (event: string, handler: (req: AuthRequest, res: Response) => Promise<unknown>) =>
    async (req: AuthRequest, res: Response) => {
        try {
            await handler(req, res);
        } catch (error) {
            logger.error(event, { error: error instanceof Error ? error.message : String(error) });
            if (!res.headersSent) res.status(503).json({ success: false, error: 'Service unavailable' });
        }
    };

// Loose shape check: enough to catch typos before an email is stored/sent,
// without rejecting valid but unusual addresses.
const looksLikeEmail = (value: string): boolean => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value);

// ── Public endpoint (no auth) ─────────────────────────────────────────────────

// GET /info/:token - get invite preview info for the Join page
router.get('/info/:token', async (req, res) => {
    const { rows } = await query(
        `SELECT fi.id, fi.expires_at, u.name AS owner_name, u.id AS owner_id
         FROM family_invites fi
         JOIN users u ON fi.owner_id = u.id
         WHERE fi.token = $1
           AND fi.status = 'pending'
           AND fi.expires_at > NOW()`,
        [req.params.token]
    );

    if (rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Invitation invalide ou expirée' });
    }

    const row = rows[0] as { owner_name: string; expires_at: string };
    return res.json({ success: true, data: { ownerName: row.owner_name, expiresAt: row.expires_at } });
});

// ── Authenticated endpoints ───────────────────────────────────────────────────

router.use(authMiddleware);

// GET /members - list all user accounts in this family
router.get('/members', async (req: AuthRequest, res) => {
    const { rows } = await query(
        `SELECT id, name, email, role, (family_owner_id IS NULL) AS is_owner, created_at
         FROM users
         WHERE id = $1
            OR family_owner_id = $1
         ORDER BY created_at ASC`,
        [req.userId]
    );
    return res.json({ success: true, data: rows });
});

// POST / - create an invite link (owner only). When inviteeEmail is provided the
// invitation is ALSO emailed to that address (with the join link), and the invite
// becomes restricted to it at registration time (see auth register).
router.post('/', inviteRateLimiter, async (req: AuthRequest, res) => {
    if (!req.isOwner) {
        return res.status(403).json({ success: false, error: 'Seul le propriétaire peut créer des invitations' });
    }

    const { inviteeEmail, expiresInDays = 7, role } = req.body as {
        inviteeEmail?: string;
        expiresInDays?: number;
        role?: string;
    };

    let cleanedInviteeEmail: string | null = null;
    if (typeof inviteeEmail === 'string' && inviteeEmail.trim() !== '') {
        cleanedInviteeEmail = normalizeEmail(inviteeEmail);
        if (!looksLikeEmail(cleanedInviteeEmail)) {
            return res.status(400).json({ success: false, error: 'Adresse e-mail invalide' });
        }
    }

    const days = Math.min(Math.max(Number(expiresInDays) || 7, 1), 30);
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    const inviteRole = cleanAccountRole(role);

    const { rows } = await query(
        `INSERT INTO family_invites (owner_id, token, invitee_email, expires_at, role)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, token, invitee_email, status, expires_at, role, created_at`,
        [req.userId, token, cleanedInviteeEmail, expiresAt.toISOString(), inviteRole]
    );

    // Canonical share link, built server-side so the native app never leaks its
    // local shell origin (http://localhost) into a link meant for someone else.
    const inviteUrl = `${resolveAppBaseUrl(req)}/join?invite=${token}`;

    // Email delivery is best-effort: the invite (and its link) exists either way.
    // email_sent: true = handed to SMTP, false = send failed, null = not requested.
    let emailSent: boolean | null = null;
    if (cleanedInviteeEmail) {
        if (!isMailEnabled()) {
            emailSent = false;
        } else {
            const ownerResult = await query('SELECT name, language FROM users WHERE id = $1', [req.userId]);
            const owner = ownerResult.rows[0] as { name: string; language: string | null } | undefined;
            emailSent = await sendFamilyInviteEmail({
                email: cleanedInviteeEmail,
                inviterName: owner?.name || 'Un membre OpenFamily',
                joinUrl: inviteUrl,
                language: owner?.language,
                expiresAt,
            });
        }
    }

    return res.json({ success: true, data: { ...rows[0], invite_url: inviteUrl, email_sent: emailSent } });
});

// GET / - list pending invites (owner only)
router.get('/', async (req: AuthRequest, res) => {
    if (!req.isOwner) {
        return res.status(403).json({ success: false, error: 'Accès réservé au propriétaire' });
    }

    const { rows } = await query(
        `SELECT id, token, invitee_email, status, expires_at, role, created_at
         FROM family_invites
         WHERE owner_id = $1
           AND status = 'pending'
           AND expires_at > NOW()
         ORDER BY created_at DESC`,
        [req.userId]
    );

    return res.json({ success: true, data: rows });
});

// POST /join - already-logged-in user joins using an invite token (returns new JWT)
router.post('/join', guarded('family.join_failed', async (req, res) => {
    const { token } = req.body as { token?: string };

    if (!token) {
        return res.status(400).json({ success: false, error: 'Token requis' });
    }

    const inviteResult = await query(
        `SELECT id, owner_id, role FROM family_invites
         WHERE token = $1 AND status = 'pending' AND expires_at > NOW()`,
        [token]
    );

    if (inviteResult.rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Invitation invalide ou expirée' });
    }

    const invite = inviteResult.rows[0] as { id: string; owner_id: string; role: string | null };

    if (invite.owner_id === req.actualUserId) {
        return res.status(400).json({ success: false, error: 'Vous êtes déjà propriétaire de cette famille' });
    }

    // Same rule as POST /requests: an owner who still has members attached
    // cannot join another family (their members would be orphaned).
    const ownMembers = await query('SELECT 1 FROM users WHERE family_owner_id = $1 LIMIT 1', [req.actualUserId]);
    if (ownMembers.rows.length > 0) {
        return res.status(400).json({
            success: false,
            error: 'Retirez d\'abord les comptes rattachés au vôtre avant de rejoindre une autre famille',
        });
    }

    let newToken: string;
    try {
        newToken = await withTransaction(async (tx) => {
            if (!(await lockFamilyOwner(tx.query, invite.owner_id))) throw new FamilyChangedError();
            const claimed = await tx.query(
                "UPDATE family_invites SET status = 'accepted' WHERE id = $1 AND status = 'pending' RETURNING id",
                [invite.id]
            );
            if (claimed.rows.length === 0) throw new FamilyChangedError();
            // Update family membership; the account role is set from the invite (chosen by the inviter)
            await tx.query(
                'UPDATE users SET family_owner_id = $1, role = $2 WHERE id = $3',
                [invite.owner_id, cleanAccountRole(invite.role), req.actualUserId]
            );
            return tokenFor(tx.query, req.actualUserId!);
        });
    } catch (error) {
        if (error instanceof FamilyChangedError) {
            return res.status(409).json({ success: false, error: 'Invitation invalide ou expirée' });
        }
        throw error;
    }

    const userResult = await query('SELECT name, email FROM users WHERE id = $1', [req.actualUserId]);
    const user = userResult.rows[0] as { name: string; email: string };

    return res.json({
        success: true,
        data: {
            token: newToken,
            user: { id: req.actualUserId, name: user.name, email: user.email, is_owner: false },
        },
    });
}));

// DELETE /leave - member leaves the family (returns new standalone JWT)
router.delete('/leave', guarded('family.leave_failed', async (req, res) => {
    if (req.isOwner) {
        return res.status(400).json({
            success: false,
            error: 'Le propriétaire ne peut pas quitter sa propre famille',
        });
    }

    // Leaving signs the account out of its other devices: their tokens still
    // point at the family's data. This session continues with the new token.
    let newToken: string;
    try {
        newToken = await withTransaction(async (tx) => {
            if (!(await lockFamilyOwner(tx.query, req.userId!))) throw new FamilyChangedError();
            const left = await tx.query(
                'UPDATE users SET family_owner_id = NULL WHERE id = $1 AND family_owner_id = $2 RETURNING id',
                [req.actualUserId, req.userId]
            );
            if (left.rows.length === 0) throw new FamilyChangedError();
            await revokeUserSessions(tx, [req.actualUserId!], 'left_family');
            return tokenFor(tx.query, req.actualUserId!);
        });
    } catch (error) {
        if (error instanceof FamilyChangedError) {
            return res.status(409).json({ success: false, error: 'family_changed' });
        }
        throw error;
    }

    const userResult = await query('SELECT name, email FROM users WHERE id = $1', [req.actualUserId]);
    const user = userResult.rows[0] as { name: string; email: string };

    return res.json({
        success: true,
        data: {
            token: newToken,
            user: { id: req.actualUserId, name: user.name, email: user.email, is_owner: true },
        },
    });
}));

// DELETE /:id - revoke a pending invite (owner only)
router.delete('/members/:userId', guarded('family.remove_member_failed', async (req, res) => {
    if (!req.isOwner) {
        return res.status(403).json({ success: false, error: 'Accès réservé au propriétaire' });
    }

    // The removed member is signed out everywhere: their tokens would otherwise
    // keep reaching this family's data until they expire.
    const removed = await withTransaction(async (tx) => {
        if (!(await lockFamilyOwner(tx.query, req.userId!))) return false;
        // Scoped to this owner's family, so it can never detach anyone else.
        const detached = await tx.query(
            'UPDATE users SET family_owner_id = NULL WHERE id = $1 AND family_owner_id = $2 RETURNING id',
            [req.params.userId, req.userId]
        );
        if (detached.rows.length === 0) return false;
        await revokeUserSessions(tx, [req.params.userId], 'removed_from_family');
        return true;
    });

    if (!removed) {
        return res.status(404).json({ success: false, error: 'Membre introuvable' });
    }
    return res.json({ success: true });
}));

// PUT /members/:userId/role - owner changes a member's account role (parent / enfant)
router.put('/members/:userId/role', async (req: AuthRequest, res) => {
    if (!req.isOwner) {
        return res.status(403).json({ success: false, error: 'Accès réservé au propriétaire' });
    }

    const role = (req.body as { role?: string } | undefined)?.role;
    if (role !== 'parent' && role !== 'enfant') {
        return res.status(400).json({ success: false, error: 'Rôle invalide' });
    }

    // The owner cannot change their own role (they always have full rights).
    if (req.params.userId === req.actualUserId) {
        return res.status(400).json({ success: false, error: 'Le propriétaire ne peut pas modifier son propre rôle' });
    }

    // The target must be a member of the owner's family.
    const { rows } = await query(
        'UPDATE users SET role = $1 WHERE id = $2 AND family_owner_id = $3 RETURNING id, role',
        [role, req.params.userId, req.userId]
    );
    if (rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Membre introuvable' });
    }

    broadcast(req.userId!, { type: 'update', entity: 'family', action: 'updated' });
    return res.json({ success: true, data: rows[0] });
});

// POST /transfer-ownership - owner hands the family (and all its data) to a member
router.post('/transfer-ownership', guarded('family.transfer_failed', async (req, res) => {
    if (!req.isOwner) {
        return res.status(403).json({ success: false, error: 'Seul le propriétaire peut transférer la famille' });
    }

    const newOwnerId = typeof req.body?.newOwnerId === 'string' ? req.body.newOwnerId : '';
    if (!newOwnerId) {
        return res.status(400).json({ success: false, error: 'newOwnerId requis' });
    }
    if (newOwnerId === req.userId) {
        return res.status(400).json({ success: false, error: 'Vous êtes déjà propriétaire' });
    }

    // The target must currently be a member of this family.
    const memberCheck = await query(
        'SELECT id FROM users WHERE id = $1 AND family_owner_id = $2',
        [newOwnerId, req.userId]
    );
    if (memberCheck.rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Membre introuvable dans votre famille' });
    }

    const oldOwnerId = req.userId!;
    let newToken: string;
    try {
        newToken = await withTransaction(async (tx) => {
            // Same lock order as every other family change: the owner's row
            // first, then re-check that the target is still a member.
            if (!(await lockFamilyOwner(tx.query, oldOwnerId))) throw new FamilyChangedError();
            const stillMember = await tx.query(
                'SELECT id FROM users WHERE id = $1 AND family_owner_id = $2 FOR UPDATE',
                [newOwnerId, oldOwnerId]
            );
            if (stillMember.rows.length === 0) throw new FamilyChangedError();
            const members = await tx.query('SELECT id FROM users WHERE family_owner_id = $1', [oldOwnerId]);

            // Everything the family owns follows: its rows in every table, and
            // the family-wide settings kept on the owner's own row (lib/familyData).
            await moveFamilyData(tx, oldOwnerId, newOwnerId);
            forgetFamilyTimeZones();

            // Swap ownership pointers.
            await tx.query('UPDATE users SET family_owner_id = NULL WHERE id = $1', [newOwnerId]);
            await tx.query(
                'UPDATE users SET family_owner_id = $1 WHERE family_owner_id = $2 AND id <> $1',
                [newOwnerId, oldOwnerId]
            );
            await tx.query('UPDATE users SET family_owner_id = $1 WHERE id = $2', [newOwnerId, oldOwnerId]);

            // Move invites and pending requests to the new owner.
            await tx.query('UPDATE family_invites SET owner_id = $1 WHERE owner_id = $2', [newOwnerId, oldOwnerId]);
            await tx.query('UPDATE family_join_requests SET owner_id = $1 WHERE owner_id = $2', [newOwnerId, oldOwnerId]);

            // Everyone in the family now has a different owner, so every token
            // issued so far points at the wrong data: sign them all out. The
            // former owner, who made this request, continues with a fresh token.
            const everyone = [oldOwnerId, ...members.rows.map((row: { id: string }) => row.id)];
            await revokeUserSessions(tx, everyone, 'ownership_transferred');
            return tokenFor(tx.query, oldOwnerId);
        });
    } catch (err) {
        if (err instanceof FamilyChangedError) {
            return res.status(409).json({ success: false, error: 'family_changed' });
        }
        return res.status(500).json({ success: false, error: 'Le transfert a échoué' });
    }

    const userResult = await query('SELECT name, email, role, currency FROM users WHERE id = $1', [oldOwnerId]);
    const user = userResult.rows[0] as { name: string; email: string; role: string; currency: string };

    broadcast(newOwnerId, { type: 'update', entity: 'family', action: 'updated' });
    broadcast(oldOwnerId, { type: 'update', entity: 'family', action: 'updated' });
    await createLocalizedNotification({
        userId: newOwnerId,
        texts: {
            fr: { title: '👑 Vous êtes propriétaire', message: 'La propriété de la famille vous a été transférée.' },
            en: { title: '👑 You are now the owner', message: 'Ownership of the family has been transferred to you.' },
            pt: { title: '👑 Você é o proprietário', message: 'A propriedade da família foi transferida para você.' },
            ru: { title: '👑 Вы теперь владелец', message: 'Права владельца семьи переданы вам.' },
            es: { title: '👑 Eres el propietario', message: 'La propiedad de la familia se ha transferido a tu cuenta.' },
            ca: { title: '👑 Ara ets el propietari', message: 'La propietat de la família s’ha transferit al teu compte.' },
            zh: { title: '👑 您现在是家庭所有者', message: '家庭所有权已转移给您。' },
            de: { title: '👑 Du bist jetzt Eigentümer', message: 'Die Eigentümerschaft der Familie wurde an dich übertragen.' },
            ja: { title: '👑 オーナーになりました', message: '家族の所有権があなたに移譲されました。' },
            it: { title: '👑 Ora la famiglia è tua', message: 'La proprietà della famiglia è stata trasferita a te.' },
        },
        type: 'family_ownership_transferred',
        url: '/family',
    });

    return res.json({
        success: true,
        data: {
            token: newToken,
            user: {
                id: oldOwnerId,
                name: user.name,
                email: user.email,
                role: user.role,
                is_owner: false,
                currency: user.currency || 'EUR',
            },
        },
    });
}));

// ── Join requests (ask an owner for access) ───────────────────────────────────

// POST /requests - a standalone user asks to join a family identified by the owner's email
router.post('/requests', async (req: AuthRequest, res) => {
    if (!req.isOwner) {
        return res.status(400).json({ success: false, error: 'Vous faites déjà partie d\'une famille' });
    }

    const ownerEmail = typeof req.body?.ownerEmail === 'string' ? normalizeEmail(req.body.ownerEmail) : '';
    if (!ownerEmail) {
        return res.status(400).json({ success: false, error: 'Adresse e-mail requise' });
    }

    // Requester-side checks first, so the response never depends on whether the
    // target email exists (anti-enumeration): block if the requester already has
    // members attached to them (joining would orphan them).
    const ownMembers = await query('SELECT 1 FROM users WHERE family_owner_id = $1 LIMIT 1', [req.actualUserId]);
    if (ownMembers.rows.length > 0) {
        return res.status(400).json({
            success: false,
            error: 'Retirez d\'abord les comptes rattachés au vôtre avant de rejoindre une autre famille',
        });
    }

    // Generic response whether or not the email matches a family owner, so this
    // endpoint cannot be used to enumerate registered email addresses.
    const genericResponse = {
        success: true,
        message: 'Si cette adresse correspond à une famille, une demande a été envoyée.',
    };

    // The target must be an existing family owner (standalone account, not a member
    // of another family). If not found - or if it's the requester's own address -
    // no request is created but the response stays identical.
    const ownerResult = await query(
        'SELECT id FROM users WHERE LOWER(email) = $1 AND family_owner_id IS NULL',
        [ownerEmail]
    );
    if (ownerResult.rows.length === 0) {
        return res.json(genericResponse);
    }

    const ownerId = (ownerResult.rows[0] as { id: string }).id;
    if (ownerId === req.actualUserId) {
        return res.json(genericResponse);
    }

    // Only one pending request at a time per requester
    await query("DELETE FROM family_join_requests WHERE requester_id = $1 AND status = 'pending'", [req.actualUserId]);
    await query(
        'INSERT INTO family_join_requests (owner_id, requester_id) VALUES ($1, $2)',
        [ownerId, req.actualUserId]
    );

    const requesterRes = await query('SELECT name, email FROM users WHERE id = $1', [req.actualUserId]);
    const requester = requesterRes.rows[0] as { name: string; email: string };

    broadcast(ownerId, { type: 'update', entity: 'family', action: 'created' });
    const who = `${requester.name} (${requester.email})`;
    await createLocalizedNotification({
        userId: ownerId,
        texts: {
            fr: { title: '👪 Nouvelle demande d\'accès', message: `${who} souhaite rejoindre votre famille.` },
            en: { title: '👪 New request to join', message: `${who} would like to join your family.` },
            pt: { title: '👪 Nova solicitação de acesso', message: `${who} quer entrar na sua família.` },
            ru: { title: '👪 Новый запрос на вступление', message: `${who} хочет присоединиться к вашей семье.` },
            es: { title: '👪 Nueva solicitud de acceso', message: `${who} quiere unirse a tu familia.` },
            ca: { title: '👪 Nova sol·licitud d’accés', message: `${who} vol unir-se a la teva família.` },
            zh: { title: '👪 新的加入请求', message: `${who} 希望加入您的家庭。` },
            de: { title: '👪 Neue Beitrittsanfrage', message: `${who} möchte deiner Familie beitreten.` },
            ja: { title: '👪 新しい参加リクエスト', message: `${who} さんが家族への参加を希望しています。` },
            it: { title: '👪 Nuova richiesta di accesso', message: `${who} vorrebbe unirsi alla tua famiglia.` },
        },
        type: 'family_join_request',
        url: '/family',
    });

    return res.json(genericResponse);
});

// GET /requests/mine - the requester checks the status of their own latest request
router.get('/requests/mine', async (req: AuthRequest, res) => {
    const { rows } = await query(
        `SELECT jr.id, jr.status, jr.created_at, u.name AS owner_name, u.email AS owner_email
         FROM family_join_requests jr
         JOIN users u ON jr.owner_id = u.id
         WHERE jr.requester_id = $1
         ORDER BY jr.created_at DESC
         LIMIT 1`,
        [req.actualUserId]
    );
    return res.json({ success: true, data: rows[0] ?? null });
});

// DELETE /requests/mine - the requester cancels their own pending request
router.delete('/requests/mine', async (req: AuthRequest, res) => {
    await query(
        "UPDATE family_join_requests SET status = 'cancelled', responded_at = NOW() WHERE requester_id = $1 AND status = 'pending'",
        [req.actualUserId]
    );
    return res.json({ success: true });
});

// GET /requests - owner lists pending requests addressed to their family
router.get('/requests', async (req: AuthRequest, res) => {
    if (!req.isOwner) {
        return res.status(403).json({ success: false, error: 'Accès réservé au propriétaire' });
    }

    const { rows } = await query(
        `SELECT jr.id, jr.created_at, u.id AS requester_id, u.name AS requester_name, u.email AS requester_email
         FROM family_join_requests jr
         JOIN users u ON jr.requester_id = u.id
         WHERE jr.owner_id = $1 AND jr.status = 'pending'
         ORDER BY jr.created_at ASC`,
        [req.userId]
    );
    return res.json({ success: true, data: rows });
});

// POST /requests/:id/approve - owner approves a pending request
router.post('/requests/:id/approve', guarded('family.approve_failed', async (req, res) => {
    if (!req.isOwner) {
        return res.status(403).json({ success: false, error: 'Accès réservé au propriétaire' });
    }

    const requestResult = await query(
        "SELECT id, requester_id FROM family_join_requests WHERE id = $1 AND owner_id = $2 AND status = 'pending'",
        [req.params.id, req.userId]
    );
    if (requestResult.rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Demande introuvable' });
    }

    const request = requestResult.rows[0] as { id: string; requester_id: string };

    // Guard: requester must still be a standalone owner
    const requesterCheck = await query(
        'SELECT id FROM users WHERE id = $1 AND family_owner_id IS NULL',
        [request.requester_id]
    );
    if (requesterCheck.rows.length === 0) {
        await query("UPDATE family_join_requests SET status = 'cancelled', responded_at = NOW() WHERE id = $1", [request.id]);
        return res.status(409).json({ success: false, error: 'Ce compte fait déjà partie d\'une famille' });
    }

    // The approver picks the new member's role (defaults to 'parent')
    const memberRole = cleanAccountRole((req.body as { role?: string } | undefined)?.role);
    const approved = await withTransaction(async (tx) => {
        if (!(await lockFamilyOwner(tx.query, req.userId!))) return false;
        const joined = await tx.query(
            'UPDATE users SET family_owner_id = $1, role = $2 WHERE id = $3 AND family_owner_id IS NULL RETURNING id',
            [req.userId, memberRole, request.requester_id]
        );
        if (joined.rows.length === 0) return false;
        await tx.query("UPDATE family_join_requests SET status = 'approved', responded_at = NOW() WHERE id = $1", [request.id]);
        return true;
    });
    if (!approved) {
        return res.status(409).json({ success: false, error: 'family_changed' });
    }

    // Notify both sides so their UI refreshes
    broadcast(request.requester_id, { type: 'update', entity: 'family', action: 'updated' });
    broadcast(req.userId!, { type: 'update', entity: 'family', action: 'updated' });
    await createLocalizedNotification({
        userId: request.requester_id,
        texts: {
            fr: { title: '✅ Demande acceptée', message: 'Votre demande d\'accès à la famille a été acceptée.' },
            en: { title: '✅ Request accepted', message: 'Your request to join the family has been accepted.' },
            pt: { title: '✅ Solicitação aceita', message: 'Sua solicitação para entrar na família foi aceita.' },
            ru: { title: '✅ Запрос принят', message: 'Ваш запрос на вступление в семью принят.' },
            es: { title: '✅ Solicitud aceptada', message: 'Tu solicitud para unirte a la familia ha sido aceptada.' },
            ca: { title: '✅ Sol·licitud acceptada', message: 'S’ha acceptat la teva sol·licitud per unir-te a la família.' },
            zh: { title: '✅ 请求已接受', message: '您的家庭加入请求已被接受。' },
            de: { title: '✅ Anfrage angenommen', message: 'Deine Anfrage, der Familie beizutreten, wurde angenommen.' },
            ja: { title: '✅ リクエストが承認されました', message: '家族への参加リクエストが承認されました。' },
            it: { title: '✅ Richiesta accettata', message: 'La tua richiesta di unirti alla famiglia è stata accettata.' },
        },
        type: 'family_join_approved',
        url: '/family',
    });

    return res.json({ success: true });
}));

// POST /requests/:id/reject - owner rejects a pending request
router.post('/requests/:id/reject', async (req: AuthRequest, res) => {
    if (!req.isOwner) {
        return res.status(403).json({ success: false, error: 'Accès réservé au propriétaire' });
    }

    const requestResult = await query(
        "SELECT id, requester_id FROM family_join_requests WHERE id = $1 AND owner_id = $2 AND status = 'pending'",
        [req.params.id, req.userId]
    );
    if (requestResult.rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Demande introuvable' });
    }

    const request = requestResult.rows[0] as { id: string; requester_id: string };
    await query("UPDATE family_join_requests SET status = 'rejected', responded_at = NOW() WHERE id = $1", [request.id]);

    broadcast(request.requester_id, { type: 'update', entity: 'family', action: 'updated' });
    await createLocalizedNotification({
        userId: request.requester_id,
        texts: {
            fr: { title: 'Demande refusée', message: 'Votre demande d\'accès à la famille a été refusée.' },
            en: { title: 'Request declined', message: 'Your request to join the family has been declined.' },
            pt: { title: 'Solicitação recusada', message: 'Sua solicitação para entrar na família foi recusada.' },
            ru: { title: 'Запрос отклонён', message: 'Ваш запрос на вступление в семью отклонён.' },
            es: { title: 'Solicitud rechazada', message: 'Tu solicitud para unirte a la familia ha sido rechazada.' },
            ca: { title: 'Sol·licitud rebutjada', message: 'S’ha rebutjat la teva sol·licitud per unir-te a la família.' },
            zh: { title: '请求已拒绝', message: '您的家庭加入请求已被拒绝。' },
            de: { title: 'Anfrage abgelehnt', message: 'Deine Anfrage, der Familie beizutreten, wurde abgelehnt.' },
            ja: { title: 'リクエストが却下されました', message: '家族への参加リクエストが却下されました。' },
            it: { title: 'Richiesta rifiutata', message: 'La tua richiesta di unirti alla famiglia è stata rifiutata.' },
        },
        type: 'family_join_rejected',
        url: '/family',
    });

    return res.json({ success: true });
});

// DELETE /:id - revoke invite (owner only) - after /members/:userId to avoid conflict
router.delete('/:id', async (req: AuthRequest, res) => {
    if (!req.isOwner) {
        return res.status(403).json({ success: false, error: 'Accès réservé au propriétaire' });
    }

    await query(
        "UPDATE family_invites SET status = 'revoked' WHERE id = $1 AND owner_id = $2",
        [req.params.id, req.userId]
    );

    return res.json({ success: true });
});

export default router;
