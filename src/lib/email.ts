import type { Env } from "../types";
import { renderLoginEmail } from "./login-email";
import { renderWaitlistEmail } from "./waitlist-email";

/**
 * Login codes "sent" without a Resend key (local dev and tests), by email.
 * Test-visible: tests read the code from here instead of an inbox.
 */
/** Public support mailbox (Email Routing → Juani's inbox). */
export const SUPPORT_EMAIL = "support@rolloproject.com";

export const devSentCodes = new Map<string, string>();

/** Magic-link URLs "sent" without a Resend key (local dev and tests), by email. */
export const devSentLinks = new Map<string, string>();

export const DEFAULT_LOGIN_LINK_URL = "https://rolloproject.com/login";

/**
 * The magic-link URL. Token and email go in the fragment, which browsers never send to a server,
 * so mail scanners and link previewers that open it can't see (or burn) the token.
 */
export function loginLinkUrl(env: Env, email: string, token: string): string {
  const base = env.LOGIN_LINK_URL || DEFAULT_LOGIN_LINK_URL;
  return `${base}#t=${token}&e=${encodeURIComponent(email)}`;
}

export type EmailProvider = "resend" | "cloudflare";

/** Cloudflare backs Resend up only where both exist; with no Resend key (dev, tests) nothing is really sent. */
export const hasLoginFallback = (env: Env): boolean => !!env.RESEND_API_KEY && !!env.EMAIL;

const DEFAULT_SENDER = "Rollo Project <no-reply@rolloproject.com>";

/** Code of a failed send: Cloudflare's `E_*`, `resend_<status>`, `not_configured`, or `unknown` when the error carries no string `code`. */
export function emailErrorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" ? code : "unknown";
}

const emailError = (message: string, code: string) => Object.assign(new Error(message), { code });

/** Cloudflare wants `{ email, name }` for a display name; a bare address stays a string. */
function cloudflareSender(from: string): string | { email: string; name: string } {
  const m = /^\s*(.*?)\s*<([^<>]+)>\s*$/.exec(from);
  return m?.[1] !== undefined && m[2] !== undefined ? { email: m[2], name: m[1] } : from;
}

/** Sends the login email through one provider. Never the dev shortcut. Returns the provider's message id (null if Resend's answer has none). */
export async function deliverLoginEmail(env: Env, via: EmailProvider, to: string, code: string, url: string | null): Promise<string | null> {
  const from = env.EMAIL_FROM ?? DEFAULT_SENDER;
  const content = renderLoginEmail({ code, url });
  if (via === "cloudflare") {
    if (!env.EMAIL) throw emailError("Cloudflare Email binding is not configured", "not_configured");
    const sent = await env.EMAIL.send({ from: cloudflareSender(from), to, replyTo: SUPPORT_EMAIL, ...content });
    return sent.messageId;
  }

  if (!env.RESEND_API_KEY) throw emailError("Resend is not configured", "not_configured");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      from,
      to: [to],
      // The sender is no-reply@ (it receives nothing): a reply goes to support instead of getting lost.
      reply_to: SUPPORT_EMAIL,
      ...content,
    }),
  });
  if (!res.ok) throw emailError(`Resend responded ${res.status}`, `resend_${res.status}`);
  const answer = (await res.json().catch(() => null)) as { id?: unknown } | null;
  return typeof answer?.id === "string" ? answer.id : null;
}

/**
 * Sends the login code and, when there is a link token, the magic link (without one, only the code: old app builds).
 * Without `RESEND_API_KEY` it only logs them (and keeps them in `devSentCodes`/`devSentLinks`), whatever `via` is.
 */
export async function sendLoginCode(env: Env, email: string, code: string, linkToken: string | null, via: EmailProvider = "resend"): Promise<void> {
  const url = linkToken ? loginLinkUrl(env, email, linkToken) : null;
  if (!env.RESEND_API_KEY) {
    console.log(`[auth] código para ${email}: ${code}${url ? ` · link: ${url}` : ""}`);
    devSentCodes.set(email, code);
    if (url) devSentLinks.set(email, url);
    else devSentLinks.delete(email);
    return;
  }
  await deliverLoginEmail(env, via, email, code, url);
}

export type Person = { id: string; name: string | null; username: string | null; email: string };

export type ReportEmail = {
  reason: string;
  reporter: Person;
  target: Person;
  trip?: { name: string };
  media?: { id: string; type: "photo" | "video"; caption: string | null; takenAt: number; url: string };
  /** A reported comment (its photo is not attached: it is not the reported content). */
  comment?: { id: string; text: string };
  /** Origin of the API, used to build the admin commands. */
  adminBase: string;
};

/** Reports "sent" without a Resend key (local dev and tests). */
export const devSentReports: ReportEmail[] = [];

const REASON_LABELS: Record<string, string> = {
  offensive: "Es ofensivo",
  abuse: "Es acoso o abuso",
  other: "Otro motivo",
};

const handle = (p: Person) => (p.username ? `@${p.username}` : (p.name ?? p.email));
const describePerson = (p: Person) => `${p.name ?? "(sin nombre)"} (${p.username ? `@${p.username}` : "sin usuario"}), ${p.email}, id ${p.id}`;

/** Emails sent to support without a Resend key (local dev and tests): reports and blocks. */
export const devSentBlocks: BlockEmail[] = [];

export type BlockEmail = { blocker: Person; blocked: Person; adminBase: string };

async function deliverToSupport(env: Env, subject: string, text: string): Promise<void> {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      from: env.EMAIL_FROM ?? "Rollo Project <no-reply@rolloproject.com>",
      to: [env.REPORTS_EMAIL ?? SUPPORT_EMAIL],
      subject,
      text,
    }),
  });
  if (!res.ok) throw new Error(`Resend responded ${res.status}`);
}

export const adminCurlFor = (adminBase: string, path: string) => `curl -X DELETE -H "Authorization: Bearer $ROLLO_ADMIN_TOKEN" ${adminBase}${path}`;

/**
 * Emails a report to support. Without `RESEND_API_KEY` it only logs it (and keeps it in `devSentReports`). Throws if Resend fails.
 * The admin commands come first and user-provided text (names, caption) last and quoted, so it cannot imitate a command.
 */
export async function sendReportEmail(env: Env, report: ReportEmail): Promise<void> {
  const subject = report.media
    ? `Denuncia en Rollo: ${report.media.type === "video" ? "video" : "foto"} de ${handle(report.target)}`
    : report.comment
      ? `Denuncia en Rollo: comentario de ${handle(report.target)}`
      : `Denuncia en Rollo: ${handle(report.target)}`;

  const lines: string[] = [];
  if (report.media) lines.push("Borrar el archivo:", adminCurlFor(report.adminBase, `/admin/media/${report.media.id}`), "");
  lines.push("Borrar la cuenta:", adminCurlFor(report.adminBase, `/admin/users/${report.target.id}`), "");
  lines.push(
    `Motivo: ${REASON_LABELS[report.reason] ?? report.reason}`,
    `Denunció: ${describePerson(report.reporter)}`,
    `Denunciado: ${describePerson(report.target)}`,
  );
  if (report.trip) lines.push(`Rollo: ${report.trip.name}`);
  if (report.comment) lines.push(`Comentario: ${JSON.stringify(report.comment.text)}`);
  if (report.media) {
    lines.push(
      `${report.media.type === "video" ? "Video" : "Foto"}: ${report.media.url}`,
      `Epígrafe: ${report.media.caption === null ? "(sin epígrafe)" : JSON.stringify(report.media.caption)}`,
      `Sacada: ${new Date(report.media.takenAt).toISOString()}`,
    );
  }
  const text = lines.join("\n");

  if (!env.RESEND_API_KEY) {
    console.log(`[report] ${subject}\n${text}`);
    devSentReports.push(report);
    return;
  }
  await deliverToSupport(env, subject, text);
}

/** Emails support about a new block (App Store guideline 1.2). Same dev/Resend behavior as `sendReportEmail`. */
export async function sendBlockEmail(env: Env, block: BlockEmail): Promise<void> {
  const subject = `Bloqueo en Rollo: ${handle(block.blocker)} bloqueó a ${handle(block.blocked)}`;
  const text = [
    "Borrar la cuenta del bloqueado:",
    adminCurlFor(block.adminBase, `/admin/users/${block.blocked.id}`),
    "",
    `Bloqueó: ${describePerson(block.blocker)}`,
    `Bloqueado: ${describePerson(block.blocked)}`,
  ].join("\n");

  if (!env.RESEND_API_KEY) {
    console.log(`[block] ${subject}\n${text}`);
    devSentBlocks.push(block);
    return;
  }
  await deliverToSupport(env, subject, text);
}

export type StorageAlert = { usedBytes: number; limitBytes: number; threshold: number };

/** Storage alerts "sent" without a Resend key (local dev and tests). */
export const devSentStorageAlerts: StorageAlert[] = [];

const formatGB = (bytes: number) => (Math.round(bytes / 1e8) / 10).toString().replace(".", ",");

/** Emails support that the bucket crossed a share of the storage limit. Same dev/Resend behavior as `sendReportEmail`. */
export async function sendStorageAlert(env: Env, alert: StorageAlert): Promise<void> {
  const subject = `Rollo: almacenamiento al ${alert.threshold}% (${formatGB(alert.usedBytes)} de ${formatGB(alert.limitBytes)} GB)`;
  const text = [
    `El almacenamiento de Rollo está en ${formatGB(alert.usedBytes)} GB de ${formatGB(alert.limitBytes)} GB (superó el ${alert.threshold}%).`,
    "",
    "Al llegar al 95% se frenan las subidas nuevas (fotos, videos y avatares); ver y descargar sigue funcionando.",
    "Pasado el límite gratis de Cloudflare R2 se empieza a cobrar.",
  ].join("\n");

  if (!env.RESEND_API_KEY) {
    console.log(`[storage] ${subject}\n${text}`);
    devSentStorageAlerts.push(alert);
    return;
  }
  await deliverToSupport(env, subject, text);
}

export type UsageAlert = { metric: string; value: number; limit: number };

/** Usage alerts "sent" without a Resend key (local dev and tests). */
export const devSentUsageAlerts: UsageAlert[] = [];

/** Emails support that a Cloudflare free-tier metric is near its limit. Same dev/Resend behavior as `sendStorageAlert`. */
export async function sendUsageAlert(env: Env, alert: UsageAlert): Promise<void> {
  const pct = Math.round((alert.value / alert.limit) * 100);
  const subject = `Rollo: ${alert.metric} al ${pct}% del límite gratis de Cloudflare`;
  const text = [
    `${alert.metric} va en ${alert.value} de ${alert.limit} (${pct}%) del límite gratis de Cloudflare.`,
    "",
    "Si seguís así, Cloudflare frena o cobra el excedente. Podés prender el modo degradado desde el panel para frenar subidas, avatares, rollos nuevos y altas.",
  ].join("\n");

  if (!env.RESEND_API_KEY) {
    console.log(`[usage] ${subject}\n${text}`);
    devSentUsageAlerts.push(alert);
    return;
  }
  await deliverToSupport(env, subject, text);
}

/** Alerts and daily summaries "sent" to support without a Resend key (local dev and tests). */
export const devSentNotices: { subject: string; text: string }[] = [];

/** Plain notice to support (cap alerts, the daily summary). Same dev/Resend behavior as the report email. Throws if Resend fails. */
export async function sendSupportNotice(env: Env, subject: string, text: string): Promise<void> {
  if (!env.RESEND_API_KEY) {
    console.log(`[support] ${subject}\n${text}`);
    devSentNotices.push({ subject, text });
    return;
  }
  await deliverToSupport(env, subject, text);
}

export type WaitlistLinks = { confirmUrl: string; unsubscribeUrl: string };

/** Waitlist confirmation emails "sent" without a Resend key (local dev and tests), in order. Test-visible: tests read the links from here. */
export const devSentWaitlist: ({ email: string } & WaitlistLinks)[] = [];

/** Sends the waitlist confirmation (confirm and unsubscribe links). Without `RESEND_API_KEY` it only logs it and keeps it in `devSentWaitlist`. Throws if Resend fails. */
export async function sendWaitlistEmail(env: Env, email: string, links: WaitlistLinks): Promise<void> {
  if (!env.RESEND_API_KEY) {
    console.log(`[waitlist] confirmación para ${email}: ${links.confirmUrl} · baja: ${links.unsubscribeUrl}`);
    devSentWaitlist.push({ email, ...links });
    return;
  }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      from: env.EMAIL_FROM ?? "Rollo Project <no-reply@rolloproject.com>",
      to: [email],
      reply_to: SUPPORT_EMAIL,
      // RFC 8058 one-click: the mail client POSTs `List-Unsubscribe=One-Click` to that same URL.
      headers: { "List-Unsubscribe": `<${links.unsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
      ...renderWaitlistEmail(links),
    }),
  });
  if (!res.ok) throw new Error(`Resend responded ${res.status}`);
}
