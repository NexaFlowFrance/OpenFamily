/**
 * Telling someone a task was given to them (#160).
 *
 * A task is assigned to family members. A member linked to an account (Family
 * page) is told, in the app and by push on their devices, when a task is
 * created for them or when they are added to one. The person who did it is
 * not told, and anyone who turned it off in Settings is not either.
 */
import { query } from '../db';
import { Language } from './languages';
import { createLocalizedNotification } from './notifications';
import logger from './logger';

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const TEXTS: Record<Language, (title: string, who: string) => { title: string; message: string }> = {
    fr: (title, who) => ({ title: '📋 Nouvelle tâche pour vous', message: `${who} vous a confié « ${title} ».` }),
    en: (title, who) => ({ title: '📋 A new task for you', message: `${who} gave you "${title}".` }),
    pt: (title, who) => ({ title: '📋 Uma nova tarefa para você', message: `${who} atribuiu a você "${title}".` }),
    ru: (title, who) => ({ title: '📋 Новая задача для вас', message: `${who} поручил(а) вам «${title}».` }),
    es: (title, who) => ({ title: '📋 Una tarea nueva para ti', message: `${who} te ha asignado «${title}».` }),
    ca: (title, who) => ({ title: '📋 Una tasca nova per a tu', message: `${who} t'ha assignat «${title}».` }),
    zh: (title, who) => ({ title: '📋 你有一项新任务', message: `${who} 给你分配了“${title}”。` }),
    de: (title, who) => ({ title: '📋 Eine neue Aufgabe für dich', message: `${who} hat dir „${title}“ zugewiesen.` }),
    ja: (title, who) => ({ title: '📋 新しいタスクがあります', message: `${who} さんから「${title}」が割り当てられました。` }),
    it: (title, who) => ({ title: '📋 Una nuova attività per te', message: `${who} ti ha assegnato «${title}».` }),
};

/**
 * Tells the accounts behind `memberIds` that the task is theirs. `actorId` is
 * the account that made the change, `ownerId` the family. Never throws: the
 * task is saved whatever happens here.
 */
export async function notifyTaskAssignees(
    task: { id: string; title: string },
    memberIds: string[],
    actorId: string | undefined,
    ownerId: string,
): Promise<void> {
    if (memberIds.length === 0) return;
    try {
        const recipients = await query(
            `SELECT DISTINCT u.id
             FROM family_members fm
             JOIN users u ON u.id = fm.linked_user_id
             WHERE fm.user_id = $1 AND fm.id = ANY($2::uuid[])
               AND u.id IS DISTINCT FROM $3::uuid
               AND u.notify_task_assigned = true`,
            [ownerId, memberIds, actorId ?? null],
        );
        if (recipients.rows.length === 0) return;

        const actor = actorId ? await query('SELECT name FROM users WHERE id = $1', [actorId]) : null;
        const who = clip(String(actor?.rows[0]?.name ?? '').trim() || 'OpenFamily', 60);
        const title = clip(task.title, 120);
        const texts = Object.fromEntries(
            (Object.keys(TEXTS) as Language[]).map((lang) => [lang, TEXTS[lang](title, who)]),
        ) as Record<Language, { title: string; message: string }>;

        for (const row of recipients.rows) {
            await createLocalizedNotification({
                userId: row.id,
                type: 'task_assigned',
                relatedId: task.id,
                url: '/tasks',
                texts,
            });
        }
    } catch (err) {
        logger.warn('tasks.assignment_notice_failed', { error: err instanceof Error ? err.message : String(err) });
    }
}
