import cron from 'node-cron';
import { query } from '../db';
import { assertSafeIntegrationUrl } from '../utils/urlGuard';
import { syncMealie } from '../services/integrations/mealie';
import { syncTandoor } from '../services/integrations/tandoor';
import { syncHomeAssistant } from '../services/integrations/homeassistant';
import { syncGrocy } from '../services/integrations/grocy';
import { syncNextcloud } from '../services/integrations/nextcloud';
import { syncImmich } from '../services/integrations/immich';
import { syncHomebox } from '../services/integrations/homebox';
import { broadcast, type WsEntity } from './broadcaster';
import { logger } from './logger';
import { serverTimeZone } from './timeZone';

// One sync of an integration, whether a parent pressed the button or the
// family chose to have it run by itself (auto_sync_hours, issue #176).

export interface IntegrationRow {
    id: string;
    family_id: string;
    type: string;
    base_url: string;
    encrypted_credentials: string;
    config: Record<string, unknown> | null;
}

export type SyncResult = { imported: number; errors: number } & Record<string, unknown>;

/** The choices offered for a sync that runs by itself, in hours. 0 is off. */
export const AUTO_SYNC_HOURS = [0, 1, 6, 24] as const;

/** Immich has nothing to bring in: its photos are read when the kiosk shows them. */
export const AUTO_SYNC_TYPES = new Set(['mealie', 'tandoor', 'homeassistant', 'grocy', 'nextcloud', 'homebox']);

/** What each sync can change in the family's data, so open pages reload it. */
const TOUCHES: Record<string, WsEntity[]> = {
    mealie: ['recipes', 'shopping'],
    tandoor: ['recipes'],
    homeassistant: ['shopping'],
    grocy: ['shopping', 'pantry'],
    nextcloud: ['appointments'],
    homebox: ['appointments'],
    immich: [],
};

// A sync already running for an integration is not started a second time.
const running = new Set<string>();

export class SyncAlreadyRunningError extends Error {
    constructor() {
        super('A sync is already running');
    }
}

export async function runIntegrationSync(integ: IntegrationRow): Promise<SyncResult> {
    if (running.has(integ.id)) throw new SyncAlreadyRunningError();
    running.add(integ.id);
    try {
        await query(
            "UPDATE integrations SET status = 'syncing', last_attempt_at = NOW(), updated_at = NOW() WHERE id = $1",
            [integ.id]
        );
        try {
            // Re-validate the stored URL at use time (DNS answers can change).
            await assertSafeIntegrationUrl(integ.base_url);
            const familyId = integ.family_id;
            const config = integ.config || {};
            let result: SyncResult;
            switch (integ.type) {
                case 'mealie':        result = await syncMealie(integ.id, familyId, integ.base_url, integ.encrypted_credentials); break;
                case 'tandoor':       result = await syncTandoor(integ.id, familyId, integ.base_url, integ.encrypted_credentials); break;
                case 'homeassistant': result = await syncHomeAssistant(integ.id, familyId, integ.base_url, integ.encrypted_credentials, config); break;
                case 'grocy':         result = await syncGrocy(integ.id, familyId, integ.base_url, integ.encrypted_credentials); break;
                case 'nextcloud':     result = await syncNextcloud(integ.id, familyId, integ.base_url, integ.encrypted_credentials, config); break;
                case 'immich':        result = await syncImmich(integ.id, familyId, integ.base_url, integ.encrypted_credentials); break;
                case 'homebox':       result = await syncHomebox(integ.id, familyId, integ.base_url, integ.encrypted_credentials); break;
                default: throw new Error('Type inconnu');
            }
            await query(
                "UPDATE integrations SET status = 'connected', last_synced_at = NOW(), last_error = NULL, updated_at = NOW() WHERE id = $1",
                [integ.id]
            );
            broadcast(familyId, { type: 'update', entity: 'integrations', action: 'synced' });
            for (const entity of TOUCHES[integ.type] ?? []) {
                broadcast(familyId, { type: 'update', entity, action: 'updated' });
            }
            return result;
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Sync error';
            await query(
                "UPDATE integrations SET status = 'error', last_error = $2, updated_at = NOW() WHERE id = $1",
                [integ.id, message]
            ).catch(() => undefined);
            broadcast(integ.family_id, { type: 'update', entity: 'integrations', action: 'updated' });
            throw error;
        }
    } finally {
        running.delete(integ.id);
    }
}

/**
 * The integrations whose turn has come: a sync that runs by itself, and no
 * attempt (a success or a failure) within its interval. A server that cannot
 * be reached is tried again at the next interval, not every few minutes.
 */
export async function runDueIntegrationSyncs(): Promise<number> {
    const due = await query(
        `SELECT id, family_id, type, base_url, encrypted_credentials, config
         FROM integrations
         WHERE auto_sync_hours > 0
           AND type = ANY($1::text[])
           AND (last_attempt_at IS NULL OR last_attempt_at <= NOW() - make_interval(hours => auto_sync_hours) + INTERVAL '2 minutes')
         ORDER BY last_attempt_at NULLS FIRST`,
        [[...AUTO_SYNC_TYPES]]
    );
    let ran = 0;
    for (const row of due.rows as IntegrationRow[]) {
        try {
            await runIntegrationSync(row);
            ran++;
        } catch (error) {
            if (error instanceof SyncAlreadyRunningError) continue;
            logger.warn('integration.auto_sync_failed', {
                integrationId: row.id,
                type: row.type,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }
    return ran;
}

export function startIntegrationSyncScheduler(): void {
    cron.schedule('*/15 * * * *', () => {
        void runDueIntegrationSyncs().catch((error) => {
            logger.error('integration.auto_sync_scheduler_error', {
                error: error instanceof Error ? error.message : String(error),
            });
        });
    }, { timezone: serverTimeZone() });
    logger.info('integration.auto_sync_scheduler_started', { everyMinutes: 15 });
}
