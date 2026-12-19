import nodemailer, { type Transporter } from 'nodemailer';
import logger from './logger';
import { Language, writingLanguage } from './languages';

/**
 * Transactional email.
 *
 * The mailer is INERT unless SMTP is configured (SMTP_HOST + MAIL_FROM), so an
 * installation with no mail relay keeps working: sending is simply skipped,
 * best-effort, and never throws toward the caller.
 *
 * Two messages: the family invitation (when the inviter supplies the invitee's
 * address) and the password-reset link. Neither ever carries a password.
 *
 * Copy rule: no em dash and no en dash anywhere in subjects or bodies.
 */

/** Optional: shown as the "any questions?" contact, omitted when unset. */
const SUPPORT_EMAIL = process.env.SUPPORT_EMAIL?.trim() || '';


/** true only when we have both a host to send through and a From address. */
export const isMailEnabled = (): boolean =>
    Boolean(process.env.SMTP_HOST?.trim()) && Boolean(process.env.MAIL_FROM?.trim());

let transporter: Transporter | null = null;
/** Warn about a disabled mailer exactly once, not on every send attempt. */
let disabledWarningLogged = false;

/** Lazily build (and reuse) the nodemailer transport from the SMTP env config. */
const getTransporter = (): Transporter => {
    if (transporter) {
        return transporter;
    }

    const host = process.env.SMTP_HOST!.trim();
    const port = parseInt(process.env.SMTP_PORT?.trim() || '587', 10);
    const secure = process.env.SMTP_SECURE?.trim() === 'true';
    const user = process.env.SMTP_USER?.trim();
    const pass = process.env.SMTP_PASS?.trim();

    transporter = nodemailer.createTransport({
        host,
        port,
        secure,
        auth: user && pass ? { user, pass } : undefined,
    });

    return transporter;
};

const normalizeLanguage = (language?: string | null): Language => writingLanguage(language);

/** Escape characters that would break out of HTML text nodes or attributes. */
const escapeHtml = (value: string): string =>
    value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

interface EmailContent {
    subject: string;
    text: string;
    html: string;
}

interface EmailStrings {
    lang: Language;
    subject: string;
    tagline: string;
    preheader: string;
    greeting: string;
    intro: string;
    /** Optional call-to-action button rendered right after the intro. */
    cta?: { label: string; url: string };
    stepsIntro?: string;
    stepsHtml?: string[];
    noteText: string;
    /** Optional "service address" block; omitted when absent. */
    service?: { label: string; url: string; host: string };
    supportHtml: string;
    signoff: string;
    team: string;
    footer: string;
}

/**
 * Beautiful, email client safe HTML: table layout, inline styles, OpenFamily
 * palette (warm cream background, rose accent, serif headings). No em/en dash.
 */
const renderEmailHtml = (s: EmailStrings): string => {
    const font = "-apple-system,'Segoe UI',Helvetica,Arial,sans-serif";
    const serif = "Georgia,'Times New Roman',serif";
    const steps = (s.stepsHtml ?? [])
        .map(
            (step, i) => `
                <tr>
                  <td valign="top" width="38" style="padding:0 14px 16px 0;">
                    <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
                      <td align="center" valign="middle" width="30" height="30" style="width:30px;height:30px;background:#dc4a60;border-radius:15px;color:#ffffff;font-size:15px;font-weight:700;font-family:${font};">${i + 1}</td>
                    </tr></table>
                  </td>
                  <td valign="middle" style="padding:0 0 16px 0;color:#2a2028;font-size:15px;line-height:1.55;font-family:${font};">${step}</td>
                </tr>`
        )
        .join('');

    // Bulletproof button: a filled table cell whose link fills the cell.
    const ctaHtml = s.cta
        ? `
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 24px 0;">
          <tr>
            <td align="center" bgcolor="#dc4a60" style="background:#dc4a60;border-radius:12px;">
              <a href="${escapeHtml(s.cta.url)}" style="display:inline-block;padding:13px 26px;font-family:${font};font-size:15px;font-weight:700;color:#ffffff;text-decoration:none;">${escapeHtml(s.cta.label)}</a>
            </td>
          </tr>
        </table>`
        : '';

    const stepsIntroHtml = s.stepsIntro
        ? `<p style="margin:0 0 14px 0;font-family:${font};font-size:15px;line-height:1.6;color:#2a2028;font-weight:600;">${s.stepsIntro}</p>`
        : '';

    const serviceHtml = s.service
        ? `
      <tr><td style="padding:22px 36px 2px 36px;">
        <div style="font-family:${font};font-size:13px;color:#6e5f66;margin-bottom:5px;">${escapeHtml(s.service.label)}</div>
        <a href="${escapeHtml(s.service.url)}" style="font-family:${font};font-size:16px;font-weight:700;color:#dc4a60;text-decoration:none;">${escapeHtml(s.service.host)}</a>
      </td></tr>`
        : '';

    return `<!DOCTYPE html>
<html lang="${s.lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light">
<title>${escapeHtml(s.subject)}</title>
</head>
<body style="margin:0;padding:0;background:#f7f2e9;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#f7f2e9;">${escapeHtml(s.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f7f2e9" style="background:#f7f2e9;">
  <tr><td align="center" style="padding:32px 14px;">
    <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:600px;background:#fcfaf5;border:1px solid #e7dccc;border-radius:16px;overflow:hidden;">
      <tr><td style="height:5px;background:#dc4a60;line-height:5px;font-size:5px;">&nbsp;</td></tr>
      <tr><td style="padding:30px 36px 6px 36px;">
        <div style="font-family:${serif};font-size:24px;font-weight:700;color:#2a2028;letter-spacing:-0.01em;">OpenFamily</div>
        <div style="font-family:${font};font-size:13px;color:#6e5f66;margin-top:5px;">${escapeHtml(s.tagline)}</div>
      </td></tr>
      <tr><td style="padding:18px 36px 4px 36px;">
        <h1 style="margin:0 0 12px 0;font-family:${serif};font-size:26px;line-height:1.25;font-weight:700;color:#2a2028;">${s.greeting}</h1>
        <p style="margin:0 0 20px 0;font-family:${font};font-size:15px;line-height:1.6;color:#2a2028;">${s.intro}</p>
        ${ctaHtml}
        ${stepsIntroHtml}
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 6px 0;">${steps}</table>
      </td></tr>
      <tr><td style="padding:6px 36px 4px 36px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f7e3de;border-radius:12px;">
          <tr><td style="padding:16px 18px;font-family:${font};font-size:13.5px;line-height:1.6;color:#6e5f66;">${s.noteText}</td></tr>
        </table>
      </td></tr>${serviceHtml}
      <tr><td style="padding:22px 36px 28px 36px;">
        <p style="margin:0;font-family:${font};font-size:15px;line-height:1.6;color:#2a2028;">${s.supportHtml}</p>
        <p style="margin:18px 0 0 0;font-family:${font};font-size:15px;line-height:1.6;color:#2a2028;">${escapeHtml(s.signoff)}<br><span style="font-weight:700;">${escapeHtml(s.team)}</span></p>
      </td></tr>
      <tr><td style="padding:18px 36px;background:#f4ece0;border-top:1px solid #e7dccc;">
        <div style="font-family:${font};font-size:12px;line-height:1.6;color:#8a8296;">${escapeHtml(s.footer)}</div>
      </td></tr>
    </table>
  </td></tr>
</table>
</body>
</html>`;
};

/**
 * Send one email. Best-effort: any failure is logged and swallowed so callers
 * never fail because of delivery. Returns whether the message was handed to the
 * SMTP relay. When SMTP is not configured this is a no-op that warns at most once.
 */
const deliver = async (to: string, content: EmailContent, kind: string): Promise<boolean> => {
    if (!isMailEnabled()) {
        if (!disabledWarningLogged) {
            disabledWarningLogged = true;
            logger.warn('mail.disabled', {
                reason: 'SMTP_HOST and MAIL_FROM must both be set to send email.',
            });
        }
        return false;
    }

    try {
        await getTransporter().sendMail({
            from: process.env.MAIL_FROM!.trim(),
            to,
            subject: content.subject,
            text: content.text,
            html: content.html,
        });

        logger.info(`mail.${kind}_sent`, { email: to });
        return true;
    } catch (error) {
        logger.warn(`mail.${kind}_failed`, {
            email: to,
            error: error instanceof Error ? error.message : String(error),
        });
        return false;
    }
};

const formatDate = (date: Date, lang: Language): string =>
    new Intl.DateTimeFormat(
        lang === 'en' ? 'en-GB' : lang === 'pt' ? 'pt-BR' : lang === 'ru' ? 'ru-RU' : lang === 'es' ? 'es-ES' : lang === 'ca' ? 'ca-ES' : lang === 'zh' ? 'zh-CN' : lang === 'de' ? 'de-DE' : lang === 'ja' ? 'ja-JP' : lang === 'it' ? 'it-IT' : 'fr-FR', {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
    }).format(date);

const hostOf = (url: string): string => {
    try {
        return new URL(url).host;
    } catch {
        return url.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
    }
};

const originOf = (url: string): string => {
    try {
        return new URL(url).origin;
    } catch {
        return url;
    }
};

export interface FamilyInviteEmailInput {
    /** The invitee's address (where the email goes). */
    email: string;
    /** Display name of the family owner sending the invite. */
    inviterName: string;
    /** Full join URL carrying the invite token. */
    joinUrl: string;
    /** The inviter's language (we do not know the invitee's yet). */
    language?: string | null;
    expiresAt: Date;
}

/**
 * Send a family invitation carrying the join link. Returns true when the email
 * was handed to the SMTP relay (best-effort, never throws).
 */
export const sendFamilyInviteEmail = async (
    { email, inviterName, joinUrl, language, expiresAt }: FamilyInviteEmailInput
): Promise<boolean> => {
    const lang = normalizeLanguage(language);
    const name = escapeHtml(inviterName);
    const expires = formatDate(expiresAt, lang);
    const host = hostOf(joinUrl);
    const linkHtml = `<a href="${escapeHtml(joinUrl)}" style="color:#dc4a60;text-decoration:none;font-weight:600;word-break:break-all;">${escapeHtml(joinUrl)}</a>`;

    let content: EmailContent;
    if (lang === 'en') {
        const text = [
            `${inviterName} invites you to join their family on OpenFamily.`,
            '',
            'OpenFamily gathers the family calendar, shopping lists, tasks, meals and budget in one shared place, with no ads and no tracking.',
            '',
            `To accept, open this link and create your account (or sign in if you already have one): ${joinUrl}`,
            '',
            `This invitation expires on ${expires}. If you do not know ${inviterName}, simply ignore this email.`,
            '',
            'See you soon,',
            'The OpenFamily team',
        ].join('\n');
        content = {
            subject: `${inviterName} invites you to their family on OpenFamily`,
            text,
            html: renderEmailHtml({
                lang: 'en',
                subject: `${inviterName} invites you to their family on OpenFamily`,
                tagline: 'Family life, well organised.',
                preheader: 'Join your family on OpenFamily in a few taps.',
                greeting: `${name} invites you`,
                intro: `${name} invites you to join their family space on OpenFamily: shared calendar, shopping lists, tasks, meals and budget, all in one place, with no ads and no tracking.`,
                cta: { label: 'Join the family', url: joinUrl },
                stepsIntro: 'How to accept:',
                stepsHtml: [
                    'Tap the Join the family button above.',
                    'Create your account (or sign in if you already have one): it is attached to the family automatically.',
                    'That is all: the shared family data appears right away.',
                ],
                noteText: `This invitation expires on ${escapeHtml(expires)}. If the button does not work, copy this link into your browser: ${linkHtml}. If you do not know ${name}, simply ignore this email.`,
                service: { label: 'Service address', url: originOf(joinUrl), host },
                supportHtml: `Any questions? Write to <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color:#dc4a60;text-decoration:none;font-weight:600;">${escapeHtml(SUPPORT_EMAIL)}</a>.`,
                signoff: 'See you soon,',
                team: 'The OpenFamily team',
                footer: 'OpenFamily, your open source family organiser. You receive this email because an OpenFamily member invited this address to join their family.',
            }),
        };
    } else if (lang === 'ru') {
        const text = [
            `${inviterName} приглашает вас присоединиться к своей семье в OpenFamily.`,
            '',
            'OpenFamily объединяет семейный календарь, покупки, задачи, питание и бюджет в одном общем пространстве — без рекламы и отслеживания.',
            '',
            `Чтобы принять приглашение, откройте ссылку и создайте аккаунт или войдите в существующий: ${joinUrl}`,
            '',
            `Приглашение действует до ${expires}. Если вы не знаете пользователя ${inviterName}, просто проигнорируйте это письмо.`,
            '',
            'До встречи,',
            'Команда OpenFamily',
        ].join('\n');
        content = {
            subject: `${inviterName} приглашает вас в свою семью в OpenFamily`,
            text,
            html: renderEmailHtml({
                lang: 'ru',
                subject: `${inviterName} приглашает вас в свою семью в OpenFamily`,
                tagline: 'Семейная жизнь в полном порядке.',
                preheader: 'Присоединитесь к своей семье в OpenFamily за несколько шагов.',
                greeting: `${name} приглашает вас`,
                intro: `${name} приглашает вас в семейное пространство OpenFamily: общий календарь, покупки, задачи, питание и бюджет в одном месте, без рекламы и отслеживания.`,
                cta: { label: 'Присоединиться к семье', url: joinUrl },
                stepsIntro: 'Как принять приглашение:',
                stepsHtml: [
                    'Нажмите кнопку «Присоединиться к семье» выше.',
                    'Создайте аккаунт или войдите в существующий — он автоматически будет добавлен в семью.',
                    'Готово: общие семейные данные появятся сразу.',
                ],
                noteText: `Приглашение действует до ${escapeHtml(expires)}. Если кнопка не работает, скопируйте эту ссылку в браузер: ${linkHtml}. Если вы не знаете пользователя ${name}, просто проигнорируйте письмо.`,
                service: { label: 'Адрес сервиса', url: originOf(joinUrl), host },
                supportHtml: `Остались вопросы? Напишите на <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color:#dc4a60;text-decoration:none;font-weight:600;">${escapeHtml(SUPPORT_EMAIL)}</a>.`,
                signoff: 'До встречи,',
                team: 'Команда OpenFamily',
                footer: 'OpenFamily — семейный органайзер с открытым исходным кодом. Вы получили это письмо, потому что пользователь OpenFamily пригласил этот адрес присоединиться к своей семье.',
            }),
        };
    } else if (lang === 'pt') {
        const text = [
            `${inviterName} convidou você para participar da família no OpenFamily.`,
            '',
            'O OpenFamily reúne o calendário da família, listas de compras, tarefas, refeições e orçamento em um só lugar compartilhado, sem anúncios e sem rastreamento.',
            '',
            `Para aceitar, abra este link e crie sua conta (ou entre, se já tiver uma): ${joinUrl}`,
            '',
            `Este convite expira em ${expires}. Se você não conhece ${inviterName}, basta ignorar este e-mail.`,
            '',
            'Até breve,',
            'Equipe OpenFamily',
        ].join('\n');
        content = {
            subject: `${inviterName} convidou você para a família no OpenFamily`,
            text,
            html: renderEmailHtml({
                lang: 'pt',
                subject: `${inviterName} convidou você para a família no OpenFamily`,
                tagline: 'A vida em família, bem organizada.',
                preheader: 'Entre na sua família no OpenFamily em poucos toques.',
                greeting: `${name} convidou você`,
                intro: `${name} convidou você para o espaço da família no OpenFamily: calendário compartilhado, listas de compras, tarefas, refeições e orçamento, tudo em um só lugar, sem anúncios e sem rastreamento.`,
                cta: { label: 'Entrar na família', url: joinUrl },
                stepsIntro: 'Como aceitar:',
                stepsHtml: [
                    'Toque no botão Entrar na família acima.',
                    'Crie sua conta (ou entre, se já tiver uma): ela é vinculada à família automaticamente.',
                    'Pronto: os dados compartilhados da família aparecem na hora.',
                ],
                noteText: `Este convite expira em ${escapeHtml(expires)}. Se o botão não funcionar, copie este link no seu navegador: ${linkHtml}. Se você não conhece ${name}, basta ignorar este e-mail.`,
                service: { label: 'Endereço do serviço', url: originOf(joinUrl), host },
                supportHtml: `Alguma dúvida? Escreva para <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color:#dc4a60;text-decoration:none;font-weight:600;">${escapeHtml(SUPPORT_EMAIL)}</a>.`,
                signoff: 'Até breve,',
                team: 'Equipe OpenFamily',
                footer: 'OpenFamily, seu organizador familiar de código aberto. Você recebeu este e-mail porque um usuário do OpenFamily convidou este endereço a participar da família dele.',
            }),
        };
    } else if (lang === 'es') {
        const text = [
            `${inviterName} te invita a unirte a su familia en OpenFamily.`,
            '',
            'OpenFamily reúne el calendario familiar, las compras, las tareas, las comidas y el presupuesto en un solo lugar, sin anuncios ni seguimiento.',
            '',
            `Para aceptar, abre este enlace y crea tu cuenta o inicia sesión si ya tienes una: ${joinUrl}`,
            '',
            `Esta invitación caduca el ${expires}. Si no conoces a ${inviterName}, ignora este correo.`,
            '',
            'Hasta pronto,',
            'El equipo de OpenFamily',
        ].join('\n');
        content = {
            subject: `${inviterName} te invita a su familia en OpenFamily`,
            text,
            html: renderEmailHtml({
                lang: 'es',
                subject: `${inviterName} te invita a su familia en OpenFamily`,
                tagline: 'La vida familiar, bien organizada.',
                preheader: 'Únete a tu familia en OpenFamily en unos pasos.',
                greeting: `${name} te invita`,
                intro: `${name} te invita a unirte a su espacio familiar en OpenFamily: calendario compartido, compras, tareas, comidas y presupuesto, todo en un solo lugar, sin anuncios ni seguimiento.`,
                cta: { label: 'Unirse a la familia', url: joinUrl },
                stepsIntro: 'Cómo aceptar:',
                stepsHtml: [
                    'Pulsa el botón Unirse a la familia de arriba.',
                    'Crea tu cuenta o inicia sesión si ya tienes una. Se vinculará a la familia automáticamente.',
                    'Eso es todo: los datos compartidos de la familia aparecen de inmediato.',
                ],
                noteText: `Esta invitación caduca el ${escapeHtml(expires)}. Si el botón no funciona, copia este enlace en tu navegador: ${linkHtml}. Si no conoces a ${name}, ignora este correo.`,
                service: { label: 'Dirección del servicio', url: originOf(joinUrl), host },
                supportHtml: `¿Alguna pregunta? Escribe a <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color:#dc4a60;text-decoration:none;font-weight:600;">${escapeHtml(SUPPORT_EMAIL)}</a>.`,
                signoff: 'Hasta pronto,',
                team: 'El equipo de OpenFamily',
                footer: 'OpenFamily, tu organizador familiar de código abierto. Recibes este correo porque un miembro de OpenFamily invitó esta dirección a unirse a su familia.',
            }),
        };
    } else if (lang === 'ca') {
        const text = [
            `${inviterName} t'ha convidat a unir-te a la seva família a OpenFamily.`,
            '',
            'OpenFamily reuneix el calendari familiar, les llistes de la compra, les tasques, els àpats i el pressupost en un sol espai, sense anuncis ni seguiment.',
            '',
            `Per acceptar la invitació, obre aquest enllaç i crea un compte o inicia sessió si ja en tens un: ${joinUrl}`,
            '',
            `Aquesta invitació caduca el ${expires}. Si no coneixes ${inviterName}, ignora aquest correu.`,
            '',
            'Fins aviat,',
            'L’equip d’OpenFamily',
        ].join('\n');
        content = {
            subject: `${inviterName} t'ha convidat a la seva família a OpenFamily`,
            text,
            html: renderEmailHtml({
                lang: 'ca',
                subject: `${inviterName} t'ha convidat a la seva família a OpenFamily`,
                tagline: 'La vida familiar, ben organitzada.',
                preheader: 'Uneix-te a la teva família a OpenFamily en pocs passos.',
                greeting: `${name} t'ha convidat`,
                intro: `${name} t'ha convidat a unir-te al seu espai familiar a OpenFamily: calendari compartit, llistes de la compra, tasques, àpats i pressupost en un sol lloc, sense anuncis ni seguiment.`,
                cta: { label: 'Uneix-te a la família', url: joinUrl },
                stepsIntro: 'Com acceptar la invitació:',
                stepsHtml: [
                    'Prem el botó Uneix-te a la família de més amunt.',
                    'Crea un compte o inicia sessió si ja en tens un. S’associarà automàticament a la família.',
                    'I ja està: les dades familiars compartides apareixeran de seguida.',
                ],
                noteText: `Aquesta invitació caduca el ${escapeHtml(expires)}. Si el botó no funciona, copia aquest enllaç al navegador: ${linkHtml}. Si no coneixes ${name}, ignora aquest correu.`,
                service: { label: 'Adreça del servei', url: originOf(joinUrl), host },
                supportHtml: `Tens cap pregunta? Escriu a <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color:#dc4a60;text-decoration:none;font-weight:600;">${escapeHtml(SUPPORT_EMAIL)}</a>.`,
                signoff: 'Fins aviat,',
                team: 'L’equip d’OpenFamily',
                footer: 'OpenFamily, el teu organitzador familiar de codi obert. Has rebut aquest correu perquè un membre d’OpenFamily ha convidat aquesta adreça a unir-se a la seva família.',
            }),
        };
    } else if (lang === 'zh') {
        const text = [
            `${inviterName} 邀请您加入 OpenFamily 中的家庭。`,
            '',
            'OpenFamily 将家庭日历、购物清单、任务、用餐计划和预算集中在一个地方，无广告，也不跟踪用户。',
            '',
            `要接受邀请，请打开此链接并创建账户，如果已有账户则直接登录：${joinUrl}`,
            '',
            `此邀请将于 ${expires} 到期。如果您不认识 ${inviterName}，请忽略此邮件。`,
            '',
            '期待您的加入，',
            'OpenFamily 团队',
        ].join('\n');
        content = {
            subject: `${inviterName} 邀请您加入 OpenFamily 家庭`,
            text,
            html: renderEmailHtml({
                lang: 'zh',
                subject: `${inviterName} 邀请您加入 OpenFamily 家庭`,
                tagline: '让家庭生活井井有条。',
                preheader: '只需几步即可加入 OpenFamily 家庭。',
                greeting: `${name} 邀请您`,
                intro: `${name} 邀请您加入 OpenFamily 家庭空间：共享日历、购物清单、任务、用餐计划和预算全部集中在一个地方，无广告，也不跟踪用户。`,
                cta: { label: '加入家庭', url: joinUrl },
                stepsIntro: '接受方式：',
                stepsHtml: [
                    '点击上方的加入家庭按钮。',
                    '创建账户，如果已有账户则直接登录。系统会自动将账户加入家庭。',
                    '完成后即可立即看到家庭共享数据。',
                ],
                noteText: `此邀请将于 ${escapeHtml(expires)} 到期。如果按钮无法使用，请将此链接复制到浏览器：${linkHtml}。如果您不认识 ${name}，请忽略此邮件。`,
                service: { label: '服务地址', url: originOf(joinUrl), host },
                supportHtml: `如有问题，请发送邮件至 <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color:#dc4a60;text-decoration:none;font-weight:600;">${escapeHtml(SUPPORT_EMAIL)}</a>。`,
                signoff: '期待您的加入，',
                team: 'OpenFamily 团队',
                footer: 'OpenFamily 是您的开源家庭管理工具。您收到此邮件，是因为一位 OpenFamily 成员邀请此地址加入其家庭。',
            }),
        };
    } else if (lang === 'de') {
        const text = [
            `${inviterName} lädt dich ein, der Familie auf OpenFamily beizutreten.`,
            '',
            'OpenFamily bündelt Familienkalender, Einkaufslisten, Aufgaben, Mahlzeiten und Budget an einem gemeinsamen Ort, ohne Werbung und ohne Tracking.',
            '',
            `Zum Annehmen öffne diesen Link und erstelle dein Konto (oder melde dich an, falls du schon eines hast): ${joinUrl}`,
            '',
            `Diese Einladung läuft am ${expires} ab. Wenn du ${inviterName} nicht kennst, ignoriere diese E-Mail einfach.`,
            '',
            'Bis bald,',
            'Dein OpenFamily-Team',
        ].join('\n');
        content = {
            subject: `Einladung von ${inviterName}: Tritt der Familie auf OpenFamily bei`,
            text,
            html: renderEmailHtml({
                lang: 'de',
                subject: `Einladung von ${inviterName}: Tritt der Familie auf OpenFamily bei`,
                tagline: 'Familienleben, gut organisiert.',
                preheader: 'Tritt deiner Familie auf OpenFamily mit wenigen Klicks bei.',
                greeting: `${name} lädt dich ein`,
                intro: `${name} lädt dich in den Familienbereich auf OpenFamily ein: gemeinsamer Kalender, Einkaufslisten, Aufgaben, Mahlzeiten und Budget, alles an einem Ort, ohne Werbung und ohne Tracking.`,
                cta: { label: 'Der Familie beitreten', url: joinUrl },
                stepsIntro: 'So nimmst du die Einladung an:',
                stepsHtml: [
                    'Tippe oben auf die Schaltfläche „Der Familie beitreten“.',
                    'Erstelle dein Konto (oder melde dich an, falls du schon eines hast): Es wird automatisch mit der Familie verknüpft.',
                    'Das war es schon: Die gemeinsamen Familiendaten erscheinen sofort.',
                ],
                noteText: `Diese Einladung läuft am ${escapeHtml(expires)} ab. Falls die Schaltfläche nicht funktioniert, kopiere diesen Link in deinen Browser: ${linkHtml}. Wenn du ${name} nicht kennst, ignoriere diese E-Mail einfach.`,
                service: { label: 'Adresse des Dienstes', url: originOf(joinUrl), host },
                supportHtml: `Fragen? Schreibe an <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color:#dc4a60;text-decoration:none;font-weight:600;">${escapeHtml(SUPPORT_EMAIL)}</a>.`,
                signoff: 'Bis bald,',
                team: 'Dein OpenFamily-Team',
                footer: 'OpenFamily, dein Open-Source-Familienorganizer. Du erhältst diese E-Mail, weil ein OpenFamily-Mitglied diese Adresse eingeladen hat, seiner Familie beizutreten.',
            }),
        };
    } else if (lang === 'ja') {
        const text = [
            `${inviterName} さんが OpenFamily の家族に招待しています。`,
            '',
            'OpenFamily は、家族のカレンダー、買い物リスト、タスク、献立、予算をひとつの共有スペースにまとめるアプリです。広告もトラッキングもありません。',
            '',
            `参加するには、このリンクを開いてアカウントを作成してください（すでにアカウントがある場合はログインしてください）: ${joinUrl}`,
            '',
            `この招待の有効期限は ${expires} です。${inviterName} さんに心当たりがない場合は、このメールを無視してください。`,
            '',
            'それでは、また。',
            'OpenFamily チーム',
        ].join('\n');
        content = {
            subject: `${inviterName} さんが OpenFamily の家族に招待しています`,
            text,
            html: renderEmailHtml({
                lang: 'ja',
                subject: `${inviterName} さんが OpenFamily の家族に招待しています`,
                tagline: '家族の毎日を、きちんと整える。',
                preheader: '数ステップで OpenFamily の家族に参加できます。',
                greeting: `${name} さんからの招待`,
                intro: `${name} さんが OpenFamily の家族スペースに招待しています。共有カレンダー、買い物リスト、タスク、献立、予算がひとつにまとまっています。広告もトラッキングもありません。`,
                cta: { label: '家族に参加する', url: joinUrl },
                stepsIntro: '参加の手順:',
                stepsHtml: [
                    '上の「家族に参加する」ボタンを押してください。',
                    'アカウントを作成してください（すでにある場合はログイン）。家族へは自動で追加されます。',
                    '以上です。家族で共有しているデータがすぐに表示されます。',
                ],
                noteText: `この招待の有効期限は ${escapeHtml(expires)} です。ボタンが動かない場合は、このリンクをブラウザに貼り付けてください: ${linkHtml}。${name} さんに心当たりがない場合は、このメールを無視してください。`,
                service: { label: 'サービスアドレス', url: originOf(joinUrl), host },
                supportHtml: `ご不明な点は <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color:#dc4a60;text-decoration:none;font-weight:600;">${escapeHtml(SUPPORT_EMAIL)}</a> までお問い合わせください。`,
                signoff: 'それでは、また。',
                team: 'OpenFamily チーム',
                footer: 'OpenFamily はオープンソースの家族向けオーガナイザーです。このメールは、OpenFamily のメンバーがこのアドレスを家族に招待したため送信されました。',
            }),
        };
    } else if (lang === 'it') {
        const text = [
            `${inviterName} ti invita a unirti alla sua famiglia su OpenFamily.`,
            '',
            'OpenFamily riunisce il calendario di famiglia, le liste della spesa, le attività, i pasti e il budget in un unico spazio condiviso, senza pubblicità né tracciamento.',
            '',
            `Per accettare, apri questo link e crea il tuo account (o accedi se ne hai già uno): ${joinUrl}`,
            '',
            `Questo invito scade il ${expires}. Se non conosci ${inviterName}, ignora semplicemente questa email.`,
            '',
            'A presto,',
            'Il team di OpenFamily',
        ].join('\n');
        content = {
            subject: `${inviterName} ti invita nella sua famiglia su OpenFamily`,
            text,
            html: renderEmailHtml({
                lang: 'it',
                subject: `${inviterName} ti invita nella sua famiglia su OpenFamily`,
                tagline: 'La vita di famiglia, ben organizzata.',
                preheader: 'Unisciti alla tua famiglia su OpenFamily in pochi passaggi.',
                greeting: `${name} ti invita`,
                intro: `${name} ti invita a unirti al suo spazio di famiglia su OpenFamily: calendario condiviso, liste della spesa, attività, pasti e budget, tutto in un unico posto, senza pubblicità né tracciamento.`,
                cta: { label: 'Unisciti alla famiglia', url: joinUrl },
                stepsIntro: 'Come accettare:',
                stepsHtml: [
                    'Tocca il pulsante Unisciti alla famiglia qui sopra.',
                    'Crea il tuo account (o accedi se ne hai già uno): verrà collegato automaticamente alla famiglia.',
                    'È tutto: i dati condivisi della famiglia compaiono subito.',
                ],
                noteText: `Questo invito scade il ${escapeHtml(expires)}. Se il pulsante non funziona, copia questo link nel tuo browser: ${linkHtml}. Se non conosci ${name}, ignora semplicemente questa email.`,
                service: { label: 'Indirizzo del servizio', url: originOf(joinUrl), host },
                supportHtml: `Hai domande? Scrivi a <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color:#dc4a60;text-decoration:none;font-weight:600;">${escapeHtml(SUPPORT_EMAIL)}</a>.`,
                signoff: 'A presto,',
                team: 'Il team di OpenFamily',
                footer: 'OpenFamily, il tuo organizer familiare open source. Ricevi questa email perché un membro di OpenFamily ha invitato questo indirizzo a unirsi alla sua famiglia.',
            }),
        };
    } else {
        const text = [
            `${inviterName} vous invite à rejoindre sa famille sur OpenFamily.`,
            '',
            "OpenFamily rassemble l'agenda familial, les courses, les tâches, les repas et le budget au même endroit, sans publicité ni pistage.",
            '',
            `Pour accepter, ouvrez ce lien et créez votre compte (ou connectez-vous si vous en avez déjà un) : ${joinUrl}`,
            '',
            `Cette invitation expire le ${expires}. Si vous ne connaissez pas ${inviterName}, ignorez simplement cet email.`,
            '',
            'À bientôt,',
            "L'équipe OpenFamily",
        ].join('\n');
        content = {
            subject: `${inviterName} vous invite dans sa famille sur OpenFamily`,
            text,
            html: renderEmailHtml({
                lang: 'fr',
                subject: `${inviterName} vous invite dans sa famille sur OpenFamily`,
                tagline: 'La vie de famille, bien organisée.',
                preheader: 'Rejoignez votre famille sur OpenFamily en quelques instants.',
                greeting: `${name} vous invite`,
                intro: `${name} vous invite à rejoindre son espace famille sur OpenFamily : agenda partagé, courses, tâches, repas et budget, tout au même endroit, sans publicité ni pistage.`,
                cta: { label: 'Rejoindre la famille', url: joinUrl },
                stepsIntro: 'Comment accepter :',
                stepsHtml: [
                    'Appuyez sur le bouton Rejoindre la famille ci-dessus.',
                    'Créez votre compte (ou connectez-vous si vous en avez déjà un) : il sera rattaché à la famille automatiquement.',
                    "C'est tout : les données partagées de la famille apparaissent aussitôt.",
                ],
                noteText: `Cette invitation expire le ${escapeHtml(expires)}. Si le bouton ne fonctionne pas, copiez ce lien dans votre navigateur : ${linkHtml}. Si vous ne connaissez pas ${name}, ignorez simplement cet email.`,
                service: { label: 'Adresse du service', url: originOf(joinUrl), host },
                supportHtml: `Une question ? Écrivez à <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color:#dc4a60;text-decoration:none;font-weight:600;">${escapeHtml(SUPPORT_EMAIL)}</a>.`,
                signoff: 'À bientôt,',
                team: "L'équipe OpenFamily",
                footer: "OpenFamily, votre organiseur familial open source. Vous recevez cet email car un membre d'OpenFamily a invité cette adresse à rejoindre sa famille.",
            }),
        };
    }

    return deliver(email, content, 'invite');
};

export interface PasswordResetEmailInput {
    email: string;
    name?: string | null;
    language?: string | null;
    /** Full reset URL carrying the one-time token. */
    resetUrl: string;
}

/**
 * Send the password-reset email. Returns true when the email was handed to the
 * SMTP relay (best-effort, never throws).
 */
export const sendPasswordResetEmail = async (
    { email, name, language, resetUrl }: PasswordResetEmailInput
): Promise<boolean> => {
    const lang = normalizeLanguage(language);
    const cleanName = name?.trim() || '';
    const host = hostOf(resetUrl);
    const linkHtml = `<a href="${escapeHtml(resetUrl)}" style="color:#dc4a60;text-decoration:none;font-weight:600;word-break:break-all;">${escapeHtml(resetUrl)}</a>`;

    let content: EmailContent;
    if (lang === 'en') {
        const greetingName = cleanName ? `Hello ${cleanName}` : 'Hello';
        const text = [
            `${greetingName},`,
            '',
            `A password reset was requested for your OpenFamily account (${email}).`,
            '',
            `To choose a new password, open this link: ${resetUrl}`,
            '',
            'The link is valid for 60 minutes and can only be used once. If you did not request this, ignore this email: your password stays unchanged.',
            '',
            'See you soon,',
            'The OpenFamily team',
        ].join('\n');
        content = {
            subject: 'Reset your OpenFamily password',
            text,
            html: renderEmailHtml({
                lang: 'en',
                subject: 'Reset your OpenFamily password',
                tagline: 'Family life, well organised.',
                preheader: 'Choose a new password for your OpenFamily account.',
                greeting: escapeHtml(greetingName),
                intro: `A password reset was requested for your OpenFamily account (<span style="font-weight:700;color:#2a2028;">${escapeHtml(email)}</span>). Click the button below to choose a new password.`,
                cta: { label: 'Choose a new password', url: resetUrl },
                noteText: `The link is valid for 60 minutes and can only be used once. If the button does not work, copy this link into your browser: ${linkHtml}. If you did not request this, ignore this email: your password stays unchanged.`,
                service: { label: 'Service address', url: originOf(resetUrl), host },
                supportHtml: `Any questions? Write to <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color:#dc4a60;text-decoration:none;font-weight:600;">${escapeHtml(SUPPORT_EMAIL)}</a>.`,
                signoff: 'See you soon,',
                team: 'The OpenFamily team',
                footer: 'OpenFamily, your open source family organiser. You receive this email because a password reset was requested for this account.',
            }),
        };
    } else if (lang === 'ru') {
        const greetingName = cleanName ? `Здравствуйте, ${cleanName}` : 'Здравствуйте';
        const text = [
            `${greetingName}!`,
            '',
            `Для вашего аккаунта OpenFamily (${email}) запрошен сброс пароля.`,
            '',
            `Чтобы выбрать новый пароль, откройте эту ссылку: ${resetUrl}`,
            '',
            'Ссылка действует 60 минут и может быть использована только один раз. Если вы не запрашивали сброс, проигнорируйте письмо — ваш пароль не изменится.',
            '',
            'До встречи,',
            'Команда OpenFamily',
        ].join('\n');
        content = {
            subject: 'Сброс пароля OpenFamily',
            text,
            html: renderEmailHtml({
                lang: 'ru',
                subject: 'Сброс пароля OpenFamily',
                tagline: 'Семейная жизнь в полном порядке.',
                preheader: 'Выберите новый пароль для аккаунта OpenFamily.',
                greeting: escapeHtml(greetingName),
                intro: `Для вашего аккаунта OpenFamily (<span style="font-weight:700;color:#2a2028;">${escapeHtml(email)}</span>) запрошен сброс пароля. Нажмите кнопку ниже, чтобы выбрать новый пароль.`,
                cta: { label: 'Выбрать новый пароль', url: resetUrl },
                noteText: `Ссылка действует 60 минут и может быть использована только один раз. Если кнопка не работает, скопируйте эту ссылку в браузер: ${linkHtml}. Если вы не запрашивали сброс, проигнорируйте письмо — ваш пароль не изменится.`,
                service: { label: 'Адрес сервиса', url: originOf(resetUrl), host },
                supportHtml: `Остались вопросы? Напишите на <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color:#dc4a60;text-decoration:none;font-weight:600;">${escapeHtml(SUPPORT_EMAIL)}</a>.`,
                signoff: 'До встречи,',
                team: 'Команда OpenFamily',
                footer: 'OpenFamily — семейный органайзер с открытым исходным кодом. Вы получили это письмо, потому что для этого аккаунта был запрошен сброс пароля.',
            }),
        };
    } else if (lang === 'pt') {
        const greetingName = cleanName ? `Olá ${cleanName}` : 'Olá';
        const text = [
            `${greetingName},`,
            '',
            `Foi solicitada a redefinição da senha da sua conta OpenFamily (${email}).`,
            '',
            `Para escolher uma nova senha, abra este link: ${resetUrl}`,
            '',
            'O link é válido por 60 minutos e só pode ser usado uma vez. Se você não fez esse pedido, ignore este e-mail: sua senha continua a mesma.',
            '',
            'Até breve,',
            'Equipe OpenFamily',
        ].join('\n');
        content = {
            subject: 'Redefina sua senha do OpenFamily',
            text,
            html: renderEmailHtml({
                lang: 'pt',
                subject: 'Redefina sua senha do OpenFamily',
                tagline: 'A vida em família, bem organizada.',
                preheader: 'Escolha uma nova senha para sua conta OpenFamily.',
                greeting: escapeHtml(greetingName),
                intro: `Foi solicitada a redefinição da senha da sua conta OpenFamily (<span style="font-weight:700;color:#2a2028;">${escapeHtml(email)}</span>). Clique no botão abaixo para escolher uma nova senha.`,
                cta: { label: 'Escolher uma nova senha', url: resetUrl },
                noteText: `O link é válido por 60 minutos e só pode ser usado uma vez. Se o botão não funcionar, copie este link no seu navegador: ${linkHtml}. Se você não fez esse pedido, ignore este e-mail: sua senha continua a mesma.`,
                service: { label: 'Endereço do serviço', url: originOf(resetUrl), host },
                supportHtml: `Alguma dúvida? Escreva para <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color:#dc4a60;text-decoration:none;font-weight:600;">${escapeHtml(SUPPORT_EMAIL)}</a>.`,
                signoff: 'Até breve,',
                team: 'Equipe OpenFamily',
                footer: 'OpenFamily, seu organizador familiar de código aberto. Você recebeu este e-mail porque foi solicitada a redefinição da senha desta conta.',
            }),
        };
    } else if (lang === 'es') {
        const greetingName = cleanName ? `Hola ${cleanName}` : 'Hola';
        const text = [
            `${greetingName},`,
            '',
            `Se ha solicitado restablecer la contraseña de tu cuenta OpenFamily (${email}).`,
            '',
            `Para elegir una nueva contraseña, abre este enlace: ${resetUrl}`,
            '',
            'El enlace es válido durante 60 minutos y solo puede usarse una vez. Si no has solicitado este cambio, ignora este correo. Tu contraseña seguirá igual.',
            '',
            'Hasta pronto,',
            'El equipo de OpenFamily',
        ].join('\n');
        content = {
            subject: 'Restablece tu contraseña de OpenFamily',
            text,
            html: renderEmailHtml({
                lang: 'es',
                subject: 'Restablece tu contraseña de OpenFamily',
                tagline: 'La vida familiar, bien organizada.',
                preheader: 'Elige una nueva contraseña para tu cuenta OpenFamily.',
                greeting: escapeHtml(greetingName),
                intro: `Se ha solicitado restablecer la contraseña de tu cuenta OpenFamily (<span style="font-weight:700;color:#2a2028;">${escapeHtml(email)}</span>). Pulsa el botón de abajo para elegir una nueva contraseña.`,
                cta: { label: 'Elegir nueva contraseña', url: resetUrl },
                noteText: `El enlace es válido durante 60 minutos y solo puede usarse una vez. Si el botón no funciona, copia este enlace en tu navegador: ${linkHtml}. Si no has solicitado este cambio, ignora este correo. Tu contraseña seguirá igual.`,
                service: { label: 'Dirección del servicio', url: originOf(resetUrl), host },
                supportHtml: `¿Alguna pregunta? Escribe a <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color:#dc4a60;text-decoration:none;font-weight:600;">${escapeHtml(SUPPORT_EMAIL)}</a>.`,
                signoff: 'Hasta pronto,',
                team: 'El equipo de OpenFamily',
                footer: 'OpenFamily, tu organizador familiar de código abierto. Recibes este correo porque se solicitó restablecer la contraseña de esta cuenta.',
            }),
        };
    } else if (lang === 'ca') {
        const greetingName = cleanName ? `Hola ${cleanName}` : 'Hola';
        const text = [
            `${greetingName},`,
            '',
            `S'ha demanat restablir la contrasenya del teu compte d'OpenFamily (${email}).`,
            '',
            `Per triar una contrasenya nova, obre aquest enllaç: ${resetUrl}`,
            '',
            'L’enllaç és vàlid durant 60 minuts i només es pot fer servir una vegada. Si no has demanat aquest canvi, ignora aquest correu. La contrasenya no canviarà.',
            '',
            'Fins aviat,',
            'L’equip d’OpenFamily',
        ].join('\n');
        content = {
            subject: 'Restableix la contrasenya d’OpenFamily',
            text,
            html: renderEmailHtml({
                lang: 'ca',
                subject: 'Restableix la contrasenya d’OpenFamily',
                tagline: 'La vida familiar, ben organitzada.',
                preheader: 'Tria una contrasenya nova per al teu compte d’OpenFamily.',
                greeting: escapeHtml(greetingName),
                intro: `S'ha demanat restablir la contrasenya del teu compte d'OpenFamily (<span style="font-weight:700;color:#2a2028;">${escapeHtml(email)}</span>). Prem el botó de sota per triar-ne una de nova.`,
                cta: { label: 'Tria una contrasenya nova', url: resetUrl },
                noteText: `L’enllaç és vàlid durant 60 minuts i només es pot fer servir una vegada. Si el botó no funciona, copia aquest enllaç al navegador: ${linkHtml}. Si no has demanat aquest canvi, ignora aquest correu. La contrasenya no canviarà.`,
                service: { label: 'Adreça del servei', url: originOf(resetUrl), host },
                supportHtml: `Tens cap pregunta? Escriu a <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color:#dc4a60;text-decoration:none;font-weight:600;">${escapeHtml(SUPPORT_EMAIL)}</a>.`,
                signoff: 'Fins aviat,',
                team: 'L’equip d’OpenFamily',
                footer: 'OpenFamily, el teu organitzador familiar de codi obert. Has rebut aquest correu perquè s’ha demanat restablir la contrasenya d’aquest compte.',
            }),
        };
    } else if (lang === 'zh') {
        const greetingName = cleanName ? `您好，${cleanName}` : '您好';
        const text = [
            `${greetingName}，`,
            '',
            `您的 OpenFamily 账户 (${email}) 收到了密码重置请求。`,
            '',
            `要设置新密码，请打开此链接：${resetUrl}`,
            '',
            '此链接在 60 分钟内有效，并且只能使用一次。如果这不是您的操作，请忽略此邮件，您的密码不会改变。',
            '',
            '期待再次见到您，',
            'OpenFamily 团队',
        ].join('\n');
        content = {
            subject: '重置您的 OpenFamily 密码',
            text,
            html: renderEmailHtml({
                lang: 'zh',
                subject: '重置您的 OpenFamily 密码',
                tagline: '让家庭生活井井有条。',
                preheader: '为您的 OpenFamily 账户设置新密码。',
                greeting: escapeHtml(greetingName),
                intro: `您的 OpenFamily 账户 (<span style="font-weight:700;color:#2a2028;">${escapeHtml(email)}</span>) 收到了密码重置请求。点击下面的按钮设置新密码。`,
                cta: { label: '设置新密码', url: resetUrl },
                noteText: `此链接在 60 分钟内有效，并且只能使用一次。如果按钮无法使用，请将此链接复制到浏览器：${linkHtml}。如果这不是您的操作，请忽略此邮件，您的密码不会改变。`,
                service: { label: '服务地址', url: originOf(resetUrl), host },
                supportHtml: `如有问题，请发送邮件至 <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color:#dc4a60;text-decoration:none;font-weight:600;">${escapeHtml(SUPPORT_EMAIL)}</a>。`,
                signoff: '期待再次见到您，',
                team: 'OpenFamily 团队',
                footer: 'OpenFamily 是您的开源家庭管理工具。您收到此邮件，是因为有人请求重置此账户的密码。',
            }),
        };
    } else if (lang === 'de') {
        const greetingName = cleanName ? `Hallo ${cleanName}` : 'Hallo';
        const text = [
            `${greetingName},`,
            '',
            `Für dein OpenFamily-Konto (${email}) wurde das Zurücksetzen des Passworts angefordert.`,
            '',
            `Um ein neues Passwort festzulegen, öffne diesen Link: ${resetUrl}`,
            '',
            'Der Link ist 60 Minuten gültig und kann nur einmal verwendet werden. Wenn du das nicht angefordert hast, ignoriere diese E-Mail: Dein Passwort bleibt unverändert.',
            '',
            'Bis bald,',
            'Dein OpenFamily-Team',
        ].join('\n');
        content = {
            subject: 'Setze dein OpenFamily-Passwort zurück',
            text,
            html: renderEmailHtml({
                lang: 'de',
                subject: 'Setze dein OpenFamily-Passwort zurück',
                tagline: 'Familienleben, gut organisiert.',
                preheader: 'Lege ein neues Passwort für dein OpenFamily-Konto fest.',
                greeting: escapeHtml(greetingName),
                intro: `Für dein OpenFamily-Konto (<span style="font-weight:700;color:#2a2028;">${escapeHtml(email)}</span>) wurde das Zurücksetzen des Passworts angefordert. Klicke auf die Schaltfläche unten, um ein neues Passwort festzulegen.`,
                cta: { label: 'Neues Passwort festlegen', url: resetUrl },
                noteText: `Der Link ist 60 Minuten gültig und kann nur einmal verwendet werden. Falls die Schaltfläche nicht funktioniert, kopiere diesen Link in deinen Browser: ${linkHtml}. Wenn du das nicht angefordert hast, ignoriere diese E-Mail: Dein Passwort bleibt unverändert.`,
                service: { label: 'Adresse des Dienstes', url: originOf(resetUrl), host },
                supportHtml: `Fragen? Schreibe an <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color:#dc4a60;text-decoration:none;font-weight:600;">${escapeHtml(SUPPORT_EMAIL)}</a>.`,
                signoff: 'Bis bald,',
                team: 'Dein OpenFamily-Team',
                footer: 'OpenFamily, dein Open-Source-Familienorganizer. Du erhältst diese E-Mail, weil für dieses Konto das Zurücksetzen des Passworts angefordert wurde.',
            }),
        };
    } else if (lang === 'ja') {
        const greetingName = cleanName ? `こんにちは、${cleanName} さん` : 'こんにちは';
        const text = [
            `${greetingName}、`,
            '',
            `OpenFamily アカウント（${email}）のパスワードリセットがリクエストされました。`,
            '',
            `新しいパスワードを設定するには、このリンクを開いてください: ${resetUrl}`,
            '',
            'リンクの有効期限は60分で、使用できるのは1回だけです。心当たりがない場合は、このメールを無視してください。パスワードは変更されません。',
            '',
            'それでは、また。',
            'OpenFamily チーム',
        ].join('\n');
        content = {
            subject: 'OpenFamily のパスワードリセット',
            text,
            html: renderEmailHtml({
                lang: 'ja',
                subject: 'OpenFamily のパスワードリセット',
                tagline: '家族の毎日を、きちんと整える。',
                preheader: 'OpenFamily アカウントの新しいパスワードを設定してください。',
                greeting: escapeHtml(greetingName),
                intro: `OpenFamily アカウント（<span style="font-weight:700;color:#2a2028;">${escapeHtml(email)}</span>）のパスワードリセットがリクエストされました。下のボタンから新しいパスワードを設定してください。`,
                cta: { label: '新しいパスワードを設定', url: resetUrl },
                noteText: `リンクの有効期限は60分で、使用できるのは1回だけです。ボタンが動かない場合は、このリンクをブラウザに貼り付けてください: ${linkHtml}。心当たりがない場合は、このメールを無視してください。パスワードは変更されません。`,
                service: { label: 'サービスアドレス', url: originOf(resetUrl), host },
                supportHtml: `ご不明な点は <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color:#dc4a60;text-decoration:none;font-weight:600;">${escapeHtml(SUPPORT_EMAIL)}</a> までお問い合わせください。`,
                signoff: 'それでは、また。',
                team: 'OpenFamily チーム',
                footer: 'OpenFamily はオープンソースの家族向けオーガナイザーです。このメールは、このアカウントのパスワードリセットがリクエストされたため送信されました。',
            }),
        };
    } else if (lang === 'it') {
        const greetingName = cleanName ? `Ciao ${cleanName}` : 'Ciao';
        const text = [
            `${greetingName},`,
            '',
            `È stata richiesta la reimpostazione della password del tuo account OpenFamily (${email}).`,
            '',
            `Per scegliere una nuova password, apri questo link: ${resetUrl}`,
            '',
            'Il link è valido per 60 minuti e può essere usato una sola volta. Se non hai fatto tu questa richiesta, ignora questa email: la tua password resta invariata.',
            '',
            'A presto,',
            'Il team di OpenFamily',
        ].join('\n');
        content = {
            subject: 'Reimposta la tua password di OpenFamily',
            text,
            html: renderEmailHtml({
                lang: 'it',
                subject: 'Reimposta la tua password di OpenFamily',
                tagline: 'La vita di famiglia, ben organizzata.',
                preheader: 'Scegli una nuova password per il tuo account OpenFamily.',
                greeting: escapeHtml(greetingName),
                intro: `È stata richiesta la reimpostazione della password del tuo account OpenFamily (<span style="font-weight:700;color:#2a2028;">${escapeHtml(email)}</span>). Clicca sul pulsante qui sotto per scegliere una nuova password.`,
                cta: { label: 'Scegli una nuova password', url: resetUrl },
                noteText: `Il link è valido per 60 minuti e può essere usato una sola volta. Se il pulsante non funziona, copia questo link nel tuo browser: ${linkHtml}. Se non hai fatto tu questa richiesta, ignora questa email: la tua password resta invariata.`,
                service: { label: 'Indirizzo del servizio', url: originOf(resetUrl), host },
                supportHtml: `Hai domande? Scrivi a <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color:#dc4a60;text-decoration:none;font-weight:600;">${escapeHtml(SUPPORT_EMAIL)}</a>.`,
                signoff: 'A presto,',
                team: 'Il team di OpenFamily',
                footer: 'OpenFamily, il tuo organizer familiare open source. Ricevi questa email perché è stata richiesta la reimpostazione della password di questo account.',
            }),
        };
    } else {
        const greetingName = cleanName ? `Bonjour ${cleanName}` : 'Bonjour';
        const text = [
            `${greetingName},`,
            '',
            `Une réinitialisation de mot de passe a été demandée pour votre compte OpenFamily (${email}).`,
            '',
            `Pour choisir un nouveau mot de passe, ouvrez ce lien : ${resetUrl}`,
            '',
            "Le lien est valable 60 minutes et ne peut être utilisé qu'une seule fois. Si vous n'êtes pas à l'origine de cette demande, ignorez cet email : votre mot de passe reste inchangé.",
            '',
            'À bientôt,',
            "L'équipe OpenFamily",
        ].join('\n');
        content = {
            subject: 'Réinitialisation de votre mot de passe OpenFamily',
            text,
            html: renderEmailHtml({
                lang: 'fr',
                subject: 'Réinitialisation de votre mot de passe OpenFamily',
                tagline: 'La vie de famille, bien organisée.',
                preheader: 'Choisissez un nouveau mot de passe pour votre compte OpenFamily.',
                greeting: escapeHtml(greetingName),
                intro: `Une réinitialisation de mot de passe a été demandée pour votre compte OpenFamily (<span style="font-weight:700;color:#2a2028;">${escapeHtml(email)}</span>). Cliquez sur le bouton ci-dessous pour choisir un nouveau mot de passe.`,
                cta: { label: 'Choisir un nouveau mot de passe', url: resetUrl },
                noteText: `Le lien est valable 60 minutes et ne peut être utilisé qu'une seule fois. Si le bouton ne fonctionne pas, copiez ce lien dans votre navigateur : ${linkHtml}. Si vous n'êtes pas à l'origine de cette demande, ignorez cet email : votre mot de passe reste inchangé.`,
                service: { label: 'Adresse du service', url: originOf(resetUrl), host },
                supportHtml: `Une question ? Écrivez à <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color:#dc4a60;text-decoration:none;font-weight:600;">${escapeHtml(SUPPORT_EMAIL)}</a>.`,
                signoff: 'À bientôt,',
                team: "L'équipe OpenFamily",
                footer: 'OpenFamily, votre organiseur familial open source. Vous recevez cet email car une réinitialisation de mot de passe a été demandée pour ce compte.',
            }),
        };
    }

    return deliver(email, content, 'reset');
};
