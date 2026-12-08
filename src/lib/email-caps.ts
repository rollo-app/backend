import type { Env } from "../types";
import { hasLoginFallback, sendSupportNotice } from "./email";

/** Resend's free plan allows 100 emails a day, shared by login codes and support emails. */
export const LOGIN_EMAILS_PER_DAY = 80;
/** Of the login budget, at most this many go to emails with no account yet (new sign-ups): spam of fake addresses cannot lock out existing users. */
export const LOGIN_NEW_USER_EMAILS_PER_DAY = 40;
/**
 * ...and per IP, so one address cannot burn the new-user budget alone. Was 20; temporary for 12/12/2026 (decision 0004): raised to
 * the size of the Cloudflare fallback's budget, so a venue full of guests behind one IP can use it.
 */
export const LOGIN_NEW_USER_EMAILS_PER_IP_PER_DAY = 300;
/** Login emails a day that may go out through Cloudflare once Resend's budget is used up or Resend fails: abuse and cost brake. */
export const LOGIN_OVERFLOW_EMAILS_PER_DAY = 300;
export const SUPPORT_EMAILS_PER_DAY = 20;
/** Support emails (reports + blocks) one user can use per rolling 24 hours: two accounts cannot eat the whole daily support cap. */
export const SUPPORT_EMAILS_PER_USER_PER_DAY = 3;
/** Most reports and (separately) blocks a user can make per rolling 24 hours; beyond it the API answers 429. */
export const MODERATION_ACTIONS_PER_DAY = 50;

/** Waitlist confirmation emails per UTC day (their own counter; the login and support caps above are untouched). */
export const WAITLIST_EMAILS_PER_DAY = 30;
/** Waitlist posts one IP can make per UTC day (every valid post counts, sent or not). */
export const WAITLIST_POSTS_PER_IP_PER_DAY = 20;

/**
 * Waitlist emails only go out while today's login + support + waitlist emails stay at or under this: Resend's free plan is 100 a day
 * and login codes must always have room, so the optional waitlist mail yields first.
 */
export const WAITLIST_COMBINED_EMAILS_PER_DAY = 70;

export type EmailKind = "login" | "login_new" | "login_overflow" | "support" | "waitlist" | `login_new_ip:${string}` | `waitlist_ip:${string}`;

const utcDay = () => new Date().toISOString().slice(0, 10);

/**
 * Takes one slot of today's (UTC) global cap for this kind of email. Atomic: the counter is bumped and read back in one statement.
 * Returns false when the cap was already reached (the slot is not given back; call `releaseEmailSlot` if the email is not sent).
 */
export async function reserveEmailSlot(db: D1Database, kind: EmailKind, cap: number): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO email_counters (kind, day, count) VALUES (?1, ?2, 1)
       ON CONFLICT (kind, day) DO UPDATE SET count = count + 1
       RETURNING count`,
    )
    .bind(kind, utcDay())
    .first<{ count: number }>();
  return (row?.count ?? 0) <= cap;
}

/** Emails counted today (UTC) against Resend's daily quota: login, support and waitlist (per-IP and new-user counters are subsets, not extra). */
export async function combinedEmailsToday(db: D1Database): Promise<number> {
  const row = await db
    .prepare("SELECT COALESCE(SUM(count), 0) AS n FROM email_counters WHERE day = ? AND kind IN ('login', 'support', 'waitlist')")
    .bind(utcDay())
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** Gives back a slot taken with `reserveEmailSlot` when the email was not actually sent. */
export async function releaseEmailSlot(db: D1Database, kind: EmailKind): Promise<void> {
  await db.prepare("UPDATE email_counters SET count = MAX(count - 1, 0) WHERE kind = ? AND day = ?").bind(kind, utcDay()).run();
}

/**
 * The first time each UTC day a cap is hit, emails support once (it takes a support slot; if those are gone too,
 * the alert is skipped). Never throws: the caller is about to answer 429.
 * `login_overflow` is not a cap of Resend: it says the Cloudflare fallback could not send (`reason`: the cap or Cloudflare's error code).
 */
export async function alertCapReached(env: Env, kind: "login" | "login_new" | "login_overflow", reason?: string): Promise<void> {
  try {
    const first = await env.DB.prepare("INSERT OR IGNORE INTO email_counters (kind, day, count) VALUES (?, ?, 1)").bind(`alert_${kind}`, utcDay()).run();
    if (first.meta.changes === 0) return;
    if (!(await reserveEmailSlot(env.DB, "support", SUPPORT_EMAILS_PER_DAY))) return;
    if (kind === "login_overflow") {
      await sendSupportNotice(
        env,
        "Rollo: el respaldo de mails por Cloudflare no pudo mandar",
        `El respaldo de mails de login por Cloudflare no pudo mandar un código (motivo: ${reason ?? "desconocido"}). Si es por cupo, hasta mañana (UTC) los pedidos que no entren en el cupo de Resend no reciben el mail. Este aviso sale una sola vez por día.`,
      );
      return;
    }
    const what =
      kind === "login_new"
        ? `el tope diario de mails de login para cuentas nuevas (${LOGIN_NEW_USER_EMAILS_PER_DAY})`
        : `el tope diario de mails de login (${LOGIN_EMAILS_PER_DAY})`;
    const consequence = hasLoginFallback(env)
      ? `Hasta mañana (UTC) los pedidos que lo superen salen por Cloudflare (hasta ${LOGIN_OVERFLOW_EMAILS_PER_DAY} por día).`
      : "Hasta mañana (UTC) los pedidos que lo superen reciben 429.";
    await sendSupportNotice(env, `Rollo: se alcanzó ${what}`, `Se alcanzó ${what}. ${consequence}`);
  } catch (err) {
    console.error("[email-caps] could not send the cap alert", err);
  }
}

/** Counters only matter for their own UTC day: drops the ones older than 2 days. */
export async function purgeOldEmailCounters(env: Env, now: number): Promise<void> {
  const oldest = new Date(now - 2 * 24 * 60 * 60_000).toISOString().slice(0, 10);
  await env.DB.prepare("DELETE FROM email_counters WHERE day < ?").bind(oldest).run();
}
