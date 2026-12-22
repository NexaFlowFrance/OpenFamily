// Every schema change from 1.7.2 on goes here, appended at the end, never
// inserted, edited or removed once shipped. See runner.ts for the rules.
//
//   {
//       id: 'core/0001-short-description',
//       statements: [
//           'ALTER TABLE ... ',
//       ],
//   },
//
// Each migration runs once, inside a transaction, so it does not need to be
// idempotent (no IF NOT EXISTS required), and a failure leaves nothing behind.
// Ids are namespaced: 'core/' for this repository. A downstream build that
// carries its own migrations uses its own namespace and its own list.

import type { Migration } from './runner';

export const coreMigrations: readonly Migration[] = [
    {
        // Recurring budget items move from "every month on debit_day" to a real
        // schedule: a start date, a frequency (daily to yearly), an interval and
        // an optional end. Items can also be income. Existing items become
        // monthly schedules that behave exactly as before, and every month
        // already marked as paid keeps its mark.
        id: 'core/0001-budget-recurrence',
        statements: [
            'ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS is_expense BOOLEAN NOT NULL DEFAULT true',
            'ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS start_date DATE',
            "ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS recurrence_frequency VARCHAR(16) NOT NULL DEFAULT 'monthly'",
            'ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS recurrence_interval INTEGER NOT NULL DEFAULT 1',
            'ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS recurrence_until DATE',
            // Start in the earlier of the month the item was created and the
            // first month anyone marked it paid, on its debit day, clamped to
            // the month's last day (the 31st in April is the 30th).
            `UPDATE recurring_expenses re
             SET start_date = (
                 SELECT (b.m + (LEAST(re.debit_day,
                                      EXTRACT(DAY FROM (b.m + interval '1 month' - interval '1 day'))::int) - 1))::date
                 FROM (
                     SELECT date_trunc('month', LEAST(
                         COALESCE(re.created_at, now()),
                         COALESCE(
                             (SELECT min(make_date(l.year, l.month, 1))::timestamp
                              FROM recurring_expense_logs l
                              WHERE l.recurring_expense_id = re.id),
                             COALESCE(re.created_at, now())
                         )
                     ))::date AS m
                 ) b
             )
             WHERE start_date IS NULL`,
            'ALTER TABLE recurring_expenses ALTER COLUMN start_date SET NOT NULL',
            'CREATE INDEX IF NOT EXISTS idx_recurring_expenses_start_date ON recurring_expenses(start_date)',
            // Paid marks were one per month; a weekly item needs one per
            // occurrence. Existing marks land on the month's debit day, clamped
            // the same way, which is exactly where the new schedule puts them.
            'ALTER TABLE recurring_expense_logs ADD COLUMN IF NOT EXISTS occurrence_date DATE',
            `UPDATE recurring_expense_logs rel
             SET occurrence_date = make_date(rel.year, rel.month, 1) + (
                 LEAST(re.debit_day,
                       EXTRACT(DAY FROM (make_date(rel.year, rel.month, 1) + interval '1 month' - interval '1 day'))::int) - 1
             )
             FROM recurring_expenses re
             WHERE re.id = rel.recurring_expense_id
               AND rel.occurrence_date IS NULL`,
            'ALTER TABLE recurring_expense_logs ALTER COLUMN occurrence_date SET NOT NULL',
            'ALTER TABLE recurring_expense_logs DROP CONSTRAINT IF EXISTS recurring_expense_logs_recurring_expense_id_month_year_key',
            'CREATE UNIQUE INDEX IF NOT EXISTS idx_recurring_expense_logs_occurrence ON recurring_expense_logs(recurring_expense_id, occurrence_date)',
        ],
    },
    {
        // A calendar event can carry a budget item (one-off or recurring), kept
        // in step with the event's date and recurrence. Deleting the budget item
        // removes its event; deleting the event only unlinks, so money records
        // are only ever deleted from the Budget page.
        id: 'core/0002-calendar-budget-link',
        statements: [
            'ALTER TABLE appointments ADD COLUMN IF NOT EXISTS linked_budget_entry_id UUID REFERENCES budget_entries(id) ON DELETE SET NULL',
            'ALTER TABLE appointments ADD COLUMN IF NOT EXISTS linked_recurring_expense_id UUID REFERENCES recurring_expenses(id) ON DELETE SET NULL',
            'CREATE UNIQUE INDEX IF NOT EXISTS idx_appointments_linked_budget_entry ON appointments(linked_budget_entry_id) WHERE linked_budget_entry_id IS NOT NULL',
            'CREATE UNIQUE INDEX IF NOT EXISTS idx_appointments_linked_recurring_expense ON appointments(linked_recurring_expense_id) WHERE linked_recurring_expense_id IS NOT NULL',
        ],
    },
    {
        // Each member chooses the first day of their week (ISO numbering,
        // Monday = 1 ... Sunday = 7). NULL means automatic: it follows the
        // regional conventions of the member's language and browser.
        id: 'core/0003-week-start',
        statements: [
            'ALTER TABLE users ADD COLUMN IF NOT EXISTS week_start_day SMALLINT CHECK (week_start_day BETWEEN 1 AND 7)',
        ],
    },
    {
        // Reminders at any offset before an appointment (in minutes, up to four
        // weeks), several per appointment, instead of the two fixed "30 minutes"
        // and "1 hour" flags. The flags stay, kept in step, for older clients.
        // Each reminder sent is logged per occurrence, so a recurring event
        // reminds before every occurrence and never twice for the same one.
        id: 'core/0004-appointment-reminders',
        statements: [
            "ALTER TABLE appointments ADD COLUMN IF NOT EXISTS reminder_minutes INTEGER[] NOT NULL DEFAULT '{}'",
            `UPDATE appointments
             SET reminder_minutes = array_remove(ARRAY[
                 CASE WHEN reminder_30min THEN 30 END,
                 CASE WHEN reminder_1hour THEN 60 END
             ], NULL)
             WHERE reminder_30min OR reminder_1hour`,
            `CREATE TABLE IF NOT EXISTS appointment_reminder_log (
                appointment_id UUID NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
                occurrence_start TIMESTAMP NOT NULL,
                minutes_before INTEGER NOT NULL,
                sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                PRIMARY KEY (appointment_id, occurrence_start, minutes_before)
            )`,
            'CREATE INDEX IF NOT EXISTS idx_appointment_reminder_log_sent_at ON appointment_reminder_log(sent_at)',
        ],
    },
    {
        // Calendars followed by address (Google Calendar's secret iCal address,
        // Outlook, Apple, Proton, a school's public calendar...). Their events
        // are copied into appointments and refreshed on a schedule; external_uid
        // and external_hash let a refresh update or remove exactly what changed.
        // A one-off .ics file import uses the same columns without a
        // subscription, so importing the same file twice updates, not doubles.
        id: 'core/0005-calendar-subscriptions',
        statements: [
            `CREATE TABLE IF NOT EXISTS calendar_subscriptions (
                id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
                user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                name VARCHAR(100) NOT NULL,
                encrypted_url TEXT NOT NULL,
                url_host VARCHAR(255) NOT NULL,
                color VARCHAR(7) NOT NULL DEFAULT '#3B82F6',
                family_member_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
                last_synced_at TIMESTAMPTZ,
                last_error TEXT,
                event_count INTEGER NOT NULL DEFAULT 0,
                created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
            )`,
            'CREATE INDEX IF NOT EXISTS idx_calendar_subscriptions_user ON calendar_subscriptions(user_id)',
            'ALTER TABLE appointments ADD COLUMN IF NOT EXISTS subscription_id UUID REFERENCES calendar_subscriptions(id) ON DELETE CASCADE',
            'ALTER TABLE appointments ADD COLUMN IF NOT EXISTS external_uid TEXT',
            'ALTER TABLE appointments ADD COLUMN IF NOT EXISTS external_hash TEXT',
            `CREATE UNIQUE INDEX IF NOT EXISTS idx_appointments_external_uid
             ON appointments(user_id, (COALESCE(subscription_id, '00000000-0000-0000-0000-000000000000'::uuid)), external_uid)
             WHERE external_uid IS NOT NULL`,
            'CREATE INDEX IF NOT EXISTS idx_appointments_subscription ON appointments(subscription_id) WHERE subscription_id IS NOT NULL',
        ],
    },
    {
        // Recipes synced from Tandoor or Mealie stored their ingredients as
        // { name, quantity, unit } and their steps as { step, text }, where the
        // app expects lines of text: such recipes could not be opened, edited
        // or sent to the shopping list. They become lines ("250 g pâtes"); a
        // Mealie name already starts with its quantity and is kept as is.
        id: 'core/0006-recipe-text-lines',
        statements: [
            `UPDATE recipes
             SET ingredients = COALESCE((
                 SELECT jsonb_agg(line) FROM (
                     SELECT CASE
                         WHEN jsonb_typeof(e) <> 'object' THEN e
                         WHEN COALESCE(e->>'quantity', '') = ''
                              OR position(e->>'quantity' IN COALESCE(e->>'name', '')) = 1
                             THEN to_jsonb(trim(COALESCE(e->>'name', '')))
                         ELSE to_jsonb(trim(concat_ws(' ', e->>'quantity', NULLIF(e->>'unit', ''), NULLIF(e->>'name', ''))))
                     END AS line
                     FROM jsonb_array_elements(ingredients) WITH ORDINALITY AS t(e, n)
                     ORDER BY n
                 ) lines
                 WHERE line <> '""'::jsonb
             ), '[]'::jsonb)
             WHERE jsonb_typeof(ingredients) = 'array'
               AND EXISTS (SELECT 1 FROM jsonb_array_elements(ingredients) e WHERE jsonb_typeof(e) = 'object')`,
            `UPDATE recipes
             SET instructions = COALESCE((
                 SELECT jsonb_agg(line) FROM (
                     SELECT CASE
                         WHEN jsonb_typeof(e) = 'object' THEN to_jsonb(trim(COALESCE(e->>'text', '')))
                         ELSE e
                     END AS line
                     FROM jsonb_array_elements(instructions) WITH ORDINALITY AS t(e, n)
                     ORDER BY n
                 ) lines
                 WHERE line <> '""'::jsonb
             ), '[]'::jsonb)
             WHERE jsonb_typeof(instructions) = 'array'
               AND EXISTS (SELECT 1 FROM jsonb_array_elements(instructions) e WHERE jsonb_typeof(e) = 'object')`,
        ],
    },
    {
        // A task can carry a category (a room, a kind of chore...), from the
        // list each family defines for itself like the shopping, recipe and
        // budget categories. Optional: existing tasks have none.
        id: 'core/0007-task-categories',
        statements: [
            'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS category VARCHAR(50)',
        ],
    },
    {
        // Single sign-on through an OpenID Connect provider. An account created
        // through SSO has no password. Each account can be linked to at most one
        // identity at the provider, recognised by (issuer, subject), never by
        // email. A sign-in in progress lives in oidc_flows for a few minutes:
        // the server keeps no sessions to hold it otherwise.
        //
        // token_version is copied into every login token and checked on each
        // request: raising it signs that account out of every device (password
        // reset, removal from a family, "sign out everywhere"...). Tokens issued
        // before this migration carry no version and count as 0.
        id: 'core/0008-oidc',
        statements: [
            'ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL',
            'ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0',
            `CREATE TABLE user_identities (
                id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
                user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                issuer TEXT NOT NULL,
                subject TEXT NOT NULL,
                email VARCHAR(255),
                created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                last_login_at TIMESTAMPTZ,
                CONSTRAINT user_identities_issuer_subject_key UNIQUE (issuer, subject),
                CONSTRAINT user_identities_user_issuer_key UNIQUE (user_id, issuer)
            )`,
            `CREATE TABLE oidc_flows (
                id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
                state_hash VARCHAR(64) UNIQUE,
                code_verifier TEXT NOT NULL,
                nonce TEXT NOT NULL,
                client_challenge VARCHAR(64) NOT NULL,
                mode VARCHAR(8) NOT NULL CHECK (mode IN ('login', 'link')),
                link_user_id UUID REFERENCES users(id) ON DELETE CASCADE,
                invite_token VARCHAR(255),
                claims JSONB,
                handoff_hash VARCHAR(64) UNIQUE,
                expires_at TIMESTAMPTZ NOT NULL
            )`,
            'CREATE INDEX idx_oidc_flows_expires_at ON oidc_flows(expires_at)',
        ],
    },
    {
        // Display links: a stable address that shows the family's day without
        // signing in, for a screen that cannot (e-paper frame, e-reader). A
        // family has several, each with a name and revocable on its own. The
        // token is kept readable, like users.calendar_token, so that Settings
        // can show the address again. locale is the language and region the
        // page is written in, taken from whoever created the link.
        id: 'core/0009-display-links',
        statements: [
            `CREATE TABLE display_links (
                id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
                user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                name VARCHAR(80) NOT NULL,
                token VARCHAR(64) NOT NULL UNIQUE,
                locale VARCHAR(35) NOT NULL,
                created_by UUID REFERENCES users(id) ON DELETE SET NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                last_used_at TIMESTAMPTZ
            )`,
            'CREATE INDEX idx_display_links_user ON display_links(user_id)',
        ],
    },
    {
        // Personal API tokens (lib/apiTokens): a long-lived credential for
        // another program. user_id is the family (moved on ownership transfer,
        // like the data), created_by the parent account the token acts as.
        // Only the SHA-256 of the secret is kept; token_prefix is how the
        // secret starts, so that Settings can tell tokens apart.
        id: 'core/0010-api-tokens',
        statements: [
            `CREATE TABLE api_tokens (
                id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
                user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                created_by UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                name VARCHAR(80) NOT NULL,
                token_hash CHAR(64) NOT NULL UNIQUE,
                token_prefix VARCHAR(12) NOT NULL,
                scope VARCHAR(5) NOT NULL CHECK (scope IN ('read', 'write')),
                created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                last_used_at TIMESTAMPTZ
            )`,
            'CREATE INDEX idx_api_tokens_user ON api_tokens(user_id)',
        ],
    },
    {
        // The family's time zone (lib/timeZone), an IANA name such as
        // Europe/Paris. Family-wide, so it is read on the owner's row; NULL
        // means the zone the server runs in, as before.
        id: 'core/0011-family-timezone',
        statements: ['ALTER TABLE users ADD COLUMN timezone VARCHAR(64)'],
    },
    {
        // Outgoing webhooks (lib/webhooks): addresses told when the family's
        // data changes. user_id is the family, like the data. The address and
        // the signing secret are encrypted together in encrypted_target; only
        // the host is kept readable, for Settings. events is a JSON list of
        // entity names, empty for all. A webhook that keeps failing is
        // switched off (enabled), with the last outcome kept for Settings.
        id: 'core/0012-webhooks',
        statements: [
            `CREATE TABLE webhooks (
                id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
                user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                created_by UUID REFERENCES users(id) ON DELETE SET NULL,
                name VARCHAR(80) NOT NULL,
                url_host VARCHAR(255) NOT NULL,
                encrypted_target TEXT NOT NULL,
                events TEXT NOT NULL DEFAULT '[]',
                enabled BOOLEAN NOT NULL DEFAULT true,
                created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                last_delivery_at TIMESTAMPTZ,
                last_status INTEGER,
                last_error VARCHAR(200),
                failure_count INTEGER NOT NULL DEFAULT 0
            )`,
            'CREATE INDEX idx_webhooks_user ON webhooks(user_id)',
        ],
    },
    {
        // Birthdays (lib/birthdays) are worked out from the dates of birth and
        // stored nowhere. This only remembers that a family was told about a
        // member's birthday in a given year, so that it is told once.
        id: 'core/0013-birthday-notices',
        statements: [
            `CREATE TABLE birthday_notice_log (
                family_member_id UUID NOT NULL REFERENCES family_members(id) ON DELETE CASCADE,
                year INTEGER NOT NULL,
                sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                PRIMARY KEY (family_member_id, year)
            )`,
        ],
    },
    {
        // The pantry (routes/pantry): what the family has at home. user_id is
        // the family, like the rest of its data. location is one of fridge,
        // freezer, cupboard, other; barcode holds the digits of a scanned
        // product, kept so that the next pack is recognised.
        id: 'core/0014-pantry',
        statements: [
            `CREATE TABLE pantry_items (
                id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
                user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                name VARCHAR(255) NOT NULL,
                quantity DECIMAL(10, 2),
                unit VARCHAR(50),
                location VARCHAR(20) NOT NULL DEFAULT 'cupboard',
                expires_on DATE,
                barcode VARCHAR(20),
                notes TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )`,
            'CREATE INDEX idx_pantry_items_user ON pantry_items(user_id)',
        ],
    },
    {
        // Single sign-on from the Android app: the sign-in happens in the
        // phone's browser, and the callback has to hand the one-time code back
        // to the app (a link of its own scheme) instead of the web address.
        id: 'core/0015-oidc-native',
        statements: [
            'ALTER TABLE oidc_flows ADD COLUMN native BOOLEAN NOT NULL DEFAULT false',
        ],
    },
    {
        // Weekly planning, every N weeks: an entry repeats every week (1) or
        // every repeat_weeks weeks, counted from repeat_from, the date of its
        // first occurrence. An entry of one date (specific_date) ignores both.
        id: 'core/0016-planning-repeat-weeks',
        statements: [
            'ALTER TABLE schedule_entries ADD COLUMN repeat_weeks INTEGER NOT NULL DEFAULT 1 CHECK (repeat_weeks BETWEEN 1 AND 52)',
            'ALTER TABLE schedule_entries ADD COLUMN repeat_from DATE',
        ],
    },
    {
        // A weekly appointment on chosen weekdays (Monday to Friday, the
        // weekend...): ISO weekdays, 1 = Monday. Null: the weekday it starts on.
        id: 'core/0017-appointment-weekdays',
        statements: [
            'ALTER TABLE appointments ADD COLUMN recurrence_weekdays INTEGER[]',
        ],
    },
    {
        // Being told when a task is given to you (#160): on unless the person
        // turns it off in Settings. It is a choice of the account, not of the family.
        id: 'core/0018-notify-task-assigned',
        statements: [
            'ALTER TABLE users ADD COLUMN notify_task_assigned BOOLEAN NOT NULL DEFAULT true',
        ],
    },
    {
        // The family's accounts (#167): bank account, savings, cash. An account
        // starts from a balance known on a date. A budget item, one-off or
        // recurring, can be put on an account, and money can be moved from one
        // account to another. Deleting an account leaves its items in the budget.
        id: 'core/0019-budget-accounts',
        statements: [
            `CREATE TABLE budget_accounts (
                id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
                user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                name VARCHAR(80) NOT NULL,
                kind VARCHAR(20) NOT NULL DEFAULT 'checking',
                initial_balance DECIMAL(12, 2) NOT NULL DEFAULT 0,
                opening_date DATE NOT NULL DEFAULT CURRENT_DATE,
                position INTEGER NOT NULL DEFAULT 0,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )`,
            'CREATE INDEX idx_budget_accounts_user ON budget_accounts(user_id)',
            'ALTER TABLE budget_entries ADD COLUMN account_id UUID REFERENCES budget_accounts(id) ON DELETE SET NULL',
            'ALTER TABLE recurring_expenses ADD COLUMN account_id UUID REFERENCES budget_accounts(id) ON DELETE SET NULL',
            'CREATE INDEX idx_budget_entries_account ON budget_entries(account_id) WHERE account_id IS NOT NULL',
            `CREATE TABLE budget_transfers (
                id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
                user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                from_account_id UUID NOT NULL REFERENCES budget_accounts(id) ON DELETE CASCADE,
                to_account_id UUID NOT NULL REFERENCES budget_accounts(id) ON DELETE CASCADE,
                amount DECIMAL(12, 2) NOT NULL CHECK (amount > 0),
                date DATE NOT NULL,
                note TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                CHECK (from_account_id <> to_account_id)
            )`,
            'CREATE INDEX idx_budget_transfers_user ON budget_transfers(user_id, date)',
        ],
    },
    {
        // A bought item added to the family's Homebox inventory: the id of the
        // entity it became there, so it is added once and can be linked to.
        id: 'core/0020-shopping-homebox-entity',
        statements: [
            'ALTER TABLE shopping_items ADD COLUMN homebox_entity_id TEXT',
        ],
    },
    {
        // Notifications on the phone app. A WebView has no web push, so the
        // app checks in the background with a token of its own, which reads
        // that account's notifications only. delivered_until is how far it
        // has shown them; url is where a notification opens.
        id: 'core/0021-notification-devices',
        statements: [
            `CREATE TABLE notification_devices (
                id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
                user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                token_hash TEXT NOT NULL UNIQUE,
                token_version INTEGER NOT NULL,
                delivered_until TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                last_seen_at TIMESTAMP
            )`,
            'CREATE INDEX idx_notification_devices_user ON notification_devices(user_id)',
            'ALTER TABLE notifications ADD COLUMN url TEXT',
            'CREATE INDEX IF NOT EXISTS idx_notifications_user_created ON notifications(user_id, created_at)',
        ],
    },
    {
        // Integrations that sync by themselves (issue #176): every
        // auto_sync_hours hours, 0 for never; last_attempt_at is the last try,
        // a success or not, so a server that is down is not called every few
        // minutes. integration_imported_items remembers each item of another
        // program's shopping list once brought over, so an item ticked or
        // removed here does not come back at the next sync. grocy_product_id
        // ties a pantry item to the Grocy product whose stock it shows (#178).
        id: 'core/0022-integration-sync',
        statements: [
            'ALTER TABLE integrations ADD COLUMN auto_sync_hours INTEGER NOT NULL DEFAULT 0',
            'ALTER TABLE integrations ADD COLUMN last_attempt_at TIMESTAMP WITH TIME ZONE',
            `CREATE TABLE integration_imported_items (
                integration_id UUID NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
                external_id TEXT NOT NULL,
                imported_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (integration_id, external_id)
            )`,
            'ALTER TABLE pantry_items ADD COLUMN grocy_product_id TEXT',
            'CREATE UNIQUE INDEX idx_pantry_items_grocy ON pantry_items(user_id, grocy_product_id) WHERE grocy_product_id IS NOT NULL',
        ],
    },
    {
        // Events from another calendar given to the family members they name
        // (lib/calendarMatching): nicknames to find each member by, a switch on
        // each followed calendar, and a mark on an event whose people were
        // chosen by hand, which a refresh then leaves alone.
        id: 'core/0023-calendar-people',
        statements: [
            "ALTER TABLE family_members ADD COLUMN IF NOT EXISTS match_aliases JSONB NOT NULL DEFAULT '[]'::jsonb",
            'ALTER TABLE calendar_subscriptions ADD COLUMN IF NOT EXISTS match_members BOOLEAN NOT NULL DEFAULT false',
            'ALTER TABLE appointments ADD COLUMN IF NOT EXISTS members_set_by_hand BOOLEAN NOT NULL DEFAULT false',
            // People changed on a followed event before this mark existed.
            `UPDATE appointments a SET members_set_by_hand = true
             FROM calendar_subscriptions s
             WHERE a.subscription_id = s.id AND a.family_member_ids IS DISTINCT FROM s.family_member_ids`,
        ],
    },
    {
        // The family's appointments sent to a Google calendar (#184): each
        // event written there, with the appointment it comes from and a hash
        // of what was sent, so that only what changed is sent again and what
        // was removed here is removed there.
        id: 'core/0024-google-calendar-push',
        statements: [
            `CREATE TABLE IF NOT EXISTS google_calendar_events (
                integration_id UUID NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
                event_id TEXT NOT NULL,
                appointment_id UUID NOT NULL,
                calendar_id TEXT NOT NULL,
                hash TEXT NOT NULL,
                PRIMARY KEY (integration_id, event_id)
            )`,
        ],
    },
];
