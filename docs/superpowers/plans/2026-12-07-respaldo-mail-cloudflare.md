# Cloudflare Login-Mail Fallback Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When Resend's daily login budget is used up, or Resend fails, the login code goes out through Cloudflare Email Sending; if Cloudflare cannot send either, `POST /auth/email/start` answers exactly what it answers today.

**Architecture:** `src/lib/email.ts` learns to send the login email through either provider (`deliverLoginEmail`) and `sendLoginCode` takes the provider as a parameter. `startLogin` picks it: Resend while the request fits Resend's daily counters, Cloudflare (new counter `login_overflow`) when it does not or when the Resend call fails. An admin route sends a sample login email through one provider, to check delivery before the event. The fallback is on only when both `RESEND_API_KEY` and the `EMAIL` binding exist, so dev and tests without a key behave as before.

**Tech Stack:** Cloudflare Workers, Hono, D1, `send_email` binding (Cloudflare Email Service), vitest inside workerd (`test/helpers.ts`), zod 4.

**Spec:** `docs/decisiones/0004-respaldo-mail-cloudflare.md` (approved by Juani on 7/12/2026).

**Update (7/12/2026, after the final review):** Juani raised the new-account cap per IP per day from 100 to **300** (`LOGIN_NEW_USER_EMAILS_PER_IP_PER_DAY`). The value of 100 below is the plan as it was executed, not the final code; see "Decidido al implementar" in the spec.

## Global Constraints

- The app is frozen at 1.6.0. `POST /auth/email/start` keeps its statuses and bodies: 204; 429 `{ error: "Hay muchos pedidos de código ahora. Probá en un rato." }`; 429 `{ error: "Esperá un momento antes de pedir otro código" }`; 502 `{ error: "No pudimos mandar el email, probá de nuevo" }`. The 429s thrown by `startLogin` never get a `Retry-After` header (the speed 429 of the rate-limit middleware is not touched). `openapi.json` must not change.
- The answer must never show whether an email has an account: past a new-account cap the route still answers 204.
- Fallback on only when `env.RESEND_API_KEY` and `env.EMAIL` both exist (`hasLoginFallback`). Without either, behavior is identical to today.
- Values: overflow cap **300** per UTC day (kind `login_overflow` in `email_counters`, no migration). New accounts per IP per day **20 → 100**. Codes per IP per hour **20 → 60**. Both per-IP values are temporary and go back to 20 after 12/12/2026. Resend's caps stay at 80 total and 40 for new accounts.
- Binding: `send_email` named `EMAIL`, `allowed_sender_addresses: ["no-reply@rolloproject.com"]`. Same sender (`EMAIL_FROM`), content (`renderLoginEmail`) and reply-to (`SUPPORT_EMAIL`) as the Resend mail.
- Logs never contain an email address or a code.
- Out of scope: every other email, the app, the storage limit, `ratelimits` in `wrangler.jsonc`.
- Code, comments and test names in English. `{ error }` messages and notices to support in Spanish (`CLAUDE.md`).
- TDD: failing test first. Run only the touched test files, always `--maxWorkers=2`: `npx vitest run test/<file>.test.ts --maxWorkers=2`. `npm run typecheck` before handing a task back.
- Workers do not commit or push. The lead stages each reviewed task (`git add`) and commits when Juani asks.

Checked on 7/12/2026 with a throwaway test: under vitest the binding from `wrangler.jsonc` exists as miniflare's simulator. It accepts any message from an allowed sender and answers `{ messageId }`; its errors carry no `code`. `{ ...env, EMAIL: undefined }` removes it for one request. So every test that needs a failing or absent Cloudflare passes its own `EMAIL` through `api(..., { env })`.

## Review Focus

1. **Cloudflare fails with an error that has no `code`** (a `TypeError` for a malformed message, the simulator's plain `Error`): it is a failed send with today's answer, never a 500. Test in Task 2 (H).
2. **The code Cloudflare delivers must sign the user in**, and the mail must carry the magic link when the app sent a challenge (1.6.0 always does). Test in Task 2 (C).
3. **Overflow must not skip pacing**: the same email asking again within a minute gets 429 "Esperá un momento antes de pedir otro código" and nothing is sent. Test in Task 2 (J).
4. **A failed fallback must leave no trace**: counters and `auth_codes` back where they were, so retrying right away works. Test in Task 2 (E).
5. **An environment with the binding but no Resend key** (dev, tests, a preview) must not reroute mail: codes still land in `devSentCodes`. Test in Task 2 (L).

## File Structure

| File | Responsibility |
| --- | --- |
| `wrangler.jsonc` | `send_email` binding `EMAIL` (already added while checking the simulator) |
| `src/types.ts` | `Env.EMAIL?: SendEmail` |
| `src/lib/email.ts` | provider choice, `deliverLoginEmail`, `emailErrorCode`, `hasLoginFallback` |
| `src/lib/email-caps.ts` | `login_overflow` kind and cap, per-IP new-account cap, notices to support |
| `src/modules/auth/auth.service.ts` | overflow and fallback inside `startLogin`, `IP_PER_HOUR` |
| `src/modules/admin/admin.{schemas,service,controller,router}.ts` | `POST /admin/email/test` |
| `test/helpers.ts` | `fakeEmailBinding`, `stubResend` |
| `test/email-providers.test.ts`, `test/login-overflow.test.ts`, `test/admin-email-test.test.ts` | new tests, one file per task |
| `test/auth.test.ts`, `test/rate-limit.test.ts`, `test/ip.test.ts` | existing tests that pin the old per-IP values or rely on Cloudflare being absent |
| `CLAUDE.md`, `docs/decisiones/0004-respaldo-mail-cloudflare.md` | docs |

---

### Task 1: Send the login email through either provider

**Files:**
- Modify: `src/types.ts`, `src/lib/email.ts`, `test/helpers.ts`
- Check: `wrangler.jsonc` already has `"send_email": [{ "name": "EMAIL", "allowed_sender_addresses": ["no-reply@rolloproject.com"] }]`
- Create: `test/email-providers.test.ts`

**Interfaces:**
- Consumes: `renderLoginEmail({ code, url })` (`src/lib/login-email.ts`), `SUPPORT_EMAIL`, `loginLinkUrl`, `devSentCodes`, `devSentLinks` (`src/lib/email.ts`).
- Produces:

```ts
// src/types.ts, inside Env
/** Cloudflare Email Sending (`send_email` in wrangler.jsonc): fallback for login codes. Without it there is no fallback. */
EMAIL?: SendEmail;

// src/lib/email.ts
export type EmailProvider = "resend" | "cloudflare";
/** Cloudflare backs Resend up only where both exist; with no Resend key (dev, tests) nothing is really sent. */
export const hasLoginFallback: (env: Env) => boolean; // !!env.RESEND_API_KEY && !!env.EMAIL
/** Code of a failed send: Cloudflare's `E_*`, `resend_<status>`, `not_configured`, or `unknown` when the error carries no string `code`. */
export function emailErrorCode(err: unknown): string;
/** Sends the login email through one provider. Never the dev shortcut. Returns the provider's message id (null if Resend's answer has none). */
export async function deliverLoginEmail(env: Env, via: EmailProvider, to: string, code: string, url: string | null): Promise<string | null>;
export async function sendLoginCode(env: Env, email: string, code: string, linkToken: string | null, via?: EmailProvider): Promise<void>; // via defaults to "resend"

// test/helpers.ts
/** Stand-in for the EMAIL binding: records messages, or rejects with a Cloudflare code (string) or with the given Error. */
export function fakeEmailBinding(opts?: { failWith?: string | Error }): { sent: any[]; binding: { send(message: unknown): Promise<{ messageId: string }> } };
/** Replaces `globalThis.fetch` for `https://api.resend.com/`: records each call and answers `status` (default 200, body `{ "id": "re_1" }`). Other URLs go to the previous fetch. Call `restore()` in a `finally`. */
export function stubResend(status?: number): { calls: { url: string; auth: string | null; body: any }[]; restore(): void };
```

Behavior the signatures do not show:
- `fakeEmailBinding`: the n-th accepted message answers `{ messageId: "cf-<n>" }`; a string `failWith` rejects with `Object.assign(new Error(code), { code })`.
- `deliverLoginEmail` via `cloudflare` calls `env.EMAIL.send({ from, to, replyTo: SUPPORT_EMAIL, subject, text, html })`. `from` comes from `env.EMAIL_FROM ?? "Rollo Project <no-reply@rolloproject.com>"`: `"Name <address>"` becomes `{ email, name }` (Cloudflare needs the object form for a display name), a bare address stays a string.
- `deliverLoginEmail` via `resend` posts what `sendLoginCode` posts today and returns the answer's `id`. A non-2xx answer throws with code `resend_<status>`. A missing key or binding throws with code `not_configured`.
- `sendLoginCode`: without `RESEND_API_KEY` it keeps today's dev shortcut whatever `via` is; otherwise it calls `deliverLoginEmail`.

- [ ] **Step 1: Write the failing tests** in `test/email-providers.test.ts`

```ts
const withEnv = (extra: Record<string, unknown>) => ({ ...env, ...extra }) as unknown as Env;
const LINK = "https://rolloproject.com/login#t=tok&e=ana%40rollo.test";

it("cloudflare: sends the same email as Resend from the same sender and returns the message id", async () => {
  const cf = fakeEmailBinding();
  expect(await deliverLoginEmail(withEnv({ EMAIL: cf.binding }), "cloudflare", "ana@rollo.test", "ABC234", LINK)).toBe("cf-1");
  expect(cf.sent).toEqual([{
    from: { email: "no-reply@rolloproject.com", name: "Rollo Project" },
    to: "ana@rollo.test",
    replyTo: "support@rolloproject.com",
    ...renderLoginEmail({ code: "ABC234", url: LINK }),
  }]);
});
it("cloudflare: a sender without a display name goes as a plain address, and the default sender has one");
//   EMAIL_FROM: "no-reply@rolloproject.com" -> cf.sent[0].from === "no-reply@rolloproject.com"
//   EMAIL_FROM: undefined                   -> cf.sent[0].from toEqual { email: "no-reply@rolloproject.com", name: "Rollo Project" }
it("cloudflare: a refusal keeps Cloudflare's error code");
//   fakeEmailBinding({ failWith: "E_DAILY_LIMIT_EXCEEDED" }) -> rejects; emailErrorCode(err) === "E_DAILY_LIMIT_EXCEEDED"
it("an error without a code reads as unknown");
//   emailErrorCode(new TypeError("x")) === "unknown"; emailErrorCode("boom") === "unknown"
it("a provider that is not configured fails with not_configured and never takes the dev shortcut");
//   via "cloudflare" with EMAIL: undefined, and via "resend" with RESEND_API_KEY: undefined -> code "not_configured";
//   devSentCodes.has("ana@rollo.test") === false
it("resend: posts the same payload as before, returns Resend's id, and fails with resend_<status>");
//   stubResend(): result "re_1"; calls[0].url === "https://api.resend.com/emails"; calls[0].auth === "Bearer re_test";
//   calls[0].body toMatchObject { from: "Rollo Project <no-reply@rolloproject.com>", to: ["ana@rollo.test"],
//                                 reply_to: "support@rolloproject.com", subject: "Tu código de Rollo: ABC234" }
//   stubResend(429): rejects with code "resend_429"
it("sendLoginCode without a Resend key sends nothing through any provider");
//   env { RESEND_API_KEY: undefined, EMAIL: cf.binding }, via "cloudflare" -> devSentCodes.get(email) === "ABC234"; cf.sent.length === 0
it("sendLoginCode with a key sends through the provider asked for, with the magic link");
//   env { RESEND_API_KEY: "re_test", EMAIL: cf.binding }, linkToken "tok", via "cloudflare"
//   -> cf.sent.length === 1; cf.sent[0].text contains loginLinkUrl(env, email, "tok"); no Resend call
it("hasLoginFallback needs both the Resend key and the binding");
```

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/email-providers.test.ts --maxWorkers=2`
Expected: FAIL (`deliverLoginEmail`, `fakeEmailBinding` and the rest do not exist).

- [ ] **Step 3: Implement** the Produces block above.

- [ ] **Step 4: Run the tests of everything this touches**

Run: `npx vitest run test/email-providers.test.ts test/auth.test.ts test/magic-link.test.ts --maxWorkers=2` and `npm run typecheck`
Expected: PASS, no type errors (`startLogin` still calls `sendLoginCode` with four arguments).

- [ ] **Step 5: Hand back** the list of changed files. No commit.

---

### Task 2: Overflow and fallback in `startLogin`

**Files:**
- Modify: `src/lib/email-caps.ts`, `src/modules/auth/auth.service.ts`, `test/auth.test.ts`, `test/rate-limit.test.ts`, `test/ip.test.ts`
- Create: `test/login-overflow.test.ts`

**Interfaces:**
- Consumes: Task 1's `EmailProvider`, `hasLoginFallback`, `emailErrorCode`, `sendLoginCode(env, email, code, linkToken, via)`, `fakeEmailBinding`, `stubResend`.
- Produces:

```ts
// src/lib/email-caps.ts
/** Login emails a day that may go out through Cloudflare once Resend's budget is used up or Resend fails: abuse and cost brake. */
export const LOGIN_OVERFLOW_EMAILS_PER_DAY = 300;
export const LOGIN_NEW_USER_EMAILS_PER_IP_PER_DAY = 100; // was 20; temporary for 12/12/2026 (decision 0004)
export type EmailKind = "login" | "login_new" | "login_overflow" | "support" | "waitlist" | `login_new_ip:${string}` | `waitlist_ip:${string}`;
export async function alertCapReached(env: Env, kind: "login" | "login_new" | "login_overflow", reason?: string): Promise<void>;

// src/modules/auth/auth.service.ts
const IP_PER_HOUR = 60; // was 20; temporary for 12/12/2026 (decision 0004)
```

`startLogin` keeps its signature and `StartResult`. What changes, case by case (an "overflow slot" is `reserveEmailSlot(env.DB, "login_overflow", LOGIN_OVERFLOW_EMAILS_PER_DAY)`, taken only when `hasLoginFallback(env)`):

| The request… | Goes out through | If that send fails |
| --- | --- | --- |
| fits Resend's budget | Resend | one try through Cloudflare if an overflow slot is free. If there is none or it fails too: delete the code, release `login`, `login_new`, the IP slot and the overflow slot it took → `"send_failed"` (502) |
| is past the new-account cap (`login_new`) | Cloudflare if an overflow slot is free, else today's silent `"sent"` | delete the code, release the overflow slot (the IP slot stays spent, as today) → `"sent"` (204) |
| is past the total cap (`login`) | Cloudflare if an overflow slot is free, else today's 429 | delete the code, release the overflow slot, `login_new` and the IP slot → 429 "Hay muchos pedidos de código ahora. Probá en un rato." |

- A request that goes out through Cloudflare does not take a `login` slot. Slots already held stay held when the send succeeds.
- Pacing checks, the per-IP new-account cap, degraded mode and the review account are untouched and run first, as today.
- Logs: `console.warn("[auth] login email sent through Cloudflare (<reason>)")` with `<reason>` one of `new-account cap`, `daily cap`, `Resend failed`; and `console.warn("[auth] Cloudflare refused the login email: <emailErrorCode>")`.
- Notices to support (`alertCapReached`, still once per UTC day per kind, still never throws):
  - `login` / `login_new` with `hasLoginFallback(env)`: same subject, text `Se alcanzó ${what}. Hasta mañana (UTC) los pedidos que lo superen salen por Cloudflare (hasta 300 por día).` Without the fallback the text stays as it is.
  - `login_overflow` (new; called when no overflow slot is left, with reason `tope de 300 por día`, and when Cloudflare refuses, with its error code): subject `Rollo: el respaldo de mails por Cloudflare no pudo mandar`, text `El respaldo de mails de login por Cloudflare no pudo mandar un código (motivo: ${reason}). Si es por cupo, hasta mañana (UTC) los pedidos que no entren en el cupo de Resend no reciben el mail. Este aviso sale una sola vez por día.`

- [ ] **Step 1: Write the failing tests** in `test/login-overflow.test.ts`

```ts
const today = () => new Date().toISOString().slice(0, 10);
const setCounter = (kind: string, count: number) =>
  env.DB.prepare("INSERT INTO email_counters (kind, day, count) VALUES (?, ?, ?)").bind(kind, today(), count).run();
const counter = async (kind: string) =>
  (await env.DB.prepare("SELECT count FROM email_counters WHERE kind = ? AND day = ?").bind(kind, today()).first<{ count: number }>())?.count ?? 0;
const codeRows = async (email: string) =>
  (await env.DB.prepare("SELECT COUNT(*) AS n FROM auth_codes WHERE email = ?").bind(email).first<{ n: number }>())!.n;
const addUser = (email: string) =>
  env.DB.prepare("INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)").bind(crypto.randomUUID(), email, Date.now()).run();
const live = (cf: { binding: unknown }) => ({ RESEND_API_KEY: "re_test", EMAIL: cf.binding });
const start = (email: string, e: Record<string, unknown>, opts: { linkChallenge?: string; ip?: string } = {}) =>
  api("POST", "/auth/email/start", {
    body: { email, ...(opts.linkChallenge && { linkChallenge: opts.linkChallenge }) },
    env: e,
    ...(opts.ip && { headers: { "cf-connecting-ip": opts.ip } }),
  });
const sentTo = (calls: { body: any }[], address: string) => calls.filter((c) => c.body.to?.[0] === address);
const TOO_MANY_TODAY = { error: "Hay muchos pedidos de código ahora. Probá en un rato." };
```

Every test stubs Resend with `stubResend(...)` and restores it in a `finally`.

- **A** `"past the new-account cap a new email gets its code through Cloudflare"`: `setCounter("login_new", 40)`; start `nueva@rollo.test` with `live(cf)` → 204; `cf.sent` has 1 message with `to === "nueva@rollo.test"`; `sentTo(resend.calls, "nueva@rollo.test")` is empty; `counter("login_overflow") === 1`; `counter("login") === 0`.
- **B** `"past the total cap an existing account gets its code through Cloudflare"`: `addUser`; `setCounter("login", 80)` → 204; `cf.sent.length === 1`; `counter("login_overflow") === 1`.
- **C** `"the code Cloudflare delivers signs the user in and the mail carries the magic link"`: as B, with a valid `linkChallenge` (43 base64url characters, see `BASE64URL_SHA256` in `auth.schemas.ts`). Read the code with `/: ([A-Z2-9]{6})$/` from `cf.sent[0].subject`; `POST /auth/email/verify` with it → 200; `cf.sent[0].text` contains `"https://rolloproject.com/login#t="`.
- **D** `"when Resend fails the code goes out through Cloudflare"`: `stubResend(500)`, new email, no counters set → 204; `sentTo(resend.calls, email).length === 1`; `cf.sent.length === 1`; `counter("login_overflow") === 1`; `console.warn` (spied with `vi.spyOn`) called with `"[auth] login email sent through Cloudflare (Resend failed)"`.
- **E** `"Resend and Cloudflare both failing answer 502 and leave no trace"`: `stubResend(500)`, `fakeEmailBinding({ failWith: "E_DAILY_LIMIT_EXCEEDED" })`, new email, `ip: "203.0.113.9"` → 502 with body `{ error: "No pudimos mandar el email, probá de nuevo" }`; `codeRows(email) === 0`; `counter` of `login`, `login_new`, `login_new_ip:203.0.113.9` and `login_overflow` all 0; `console.warn` called with `"[auth] Cloudflare refused the login email: E_DAILY_LIMIT_EXCEEDED"`. Then, with `stubResend()` and a working `fakeEmailBinding()`, the same email right away → 204.
- **F** `"past the total cap, Cloudflare failing answers today's 429 without Retry-After"`: `addUser`; `setCounter("login", 80)`; failing binding → 429, body `TOO_MANY_TODAY`, `res.headers.get("retry-after") === null`; `codeRows(email) === 0`; `counter("login_overflow") === 0`.
- **G** `"past the new-account cap, Cloudflare failing still answers 204 and sends nothing"`: `setCounter("login_new", 40)`; failing binding → 204; `codeRows(email) === 0`; `counter("login_overflow") === 0`.
- **H** `"a Cloudflare error without a code is a failed send, not a 500"`: as F with `fakeEmailBinding({ failWith: new TypeError("bad message") })` → 429 `TOO_MANY_TODAY`; `console.warn` called with `"[auth] Cloudflare refused the login email: unknown"`.
- **I** `"the overflow has its own daily cap"`: `setCounter("login", 80)`, `setCounter("login_overflow", 299)`; existing account one → 204 and `cf.sent.length === 1`; existing account two → 429 `TOO_MANY_TODAY` and `cf.sent.length` still 1. Then `setCounter("login_new", 40)` and a new email → 204, `cf.sent.length` still 1, `codeRows` 0.
- **J** `"overflow does not skip the per-email pacing"`: as B, then the same email again → 429 `{ error: "Esperá un momento antes de pedir otro código" }`; `cf.sent.length === 1`.
- **K** `"without the binding everything is as before"`: env `{ RESEND_API_KEY: "re_test", EMAIL: undefined }`, `addUser`, `setCounter("login", 80)` → 429 `TOO_MANY_TODAY`.
- **L** `"without a Resend key there is no fallback and the code still lands in devSentCodes"`: env `{ RESEND_API_KEY: undefined, EMAIL: cf.binding }`: a fresh email → 204, `devSentCodes.has(email)`, `cf.sent.length === 0`; then `addUser` + `setCounter("login", 80)` → 429, `cf.sent.length === 0`.
- **M** `"support is told that requests past a cap go out through Cloudflare"`: as B; the call in `sentTo(resend.calls, "support@rolloproject.com")` has a `body.text` containing `"salen por Cloudflare (hasta 300 por día)"`.
- **N** `"support is told once a day when the fallback cannot send"`: `setCounter("login", 80)`, failing binding with `E_DAILY_LIMIT_EXCEEDED`, two existing accounts ask → exactly one call to support whose `body.subject` is `"Rollo: el respaldo de mails por Cloudflare no pudo mandar"`, and its `body.text` contains `"E_DAILY_LIMIT_EXCEEDED"`.

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/login-overflow.test.ts --maxWorkers=2`
Expected: FAIL (A–J, M, N: 429 or nothing sent where a Cloudflare send is expected; `login_overflow` unknown).

- [ ] **Step 3: Implement** the Produces block and the table in `startLogin`.

- [ ] **Step 4: Update the existing tests that pin the old values**

- `test/auth.test.ts` `"allows at most 20 codes per IP per hour"` → `"allows at most 60 codes per IP per hour"`: 61 accounts, 60 answers of 204, then 429.
- `test/auth.test.ts` `"answers 502 and doesn't burn the rate limit if the email can't be sent"`: env becomes `{ RESEND_API_KEY: "re_test", EMAIL: undefined }` with a comment (the test environment has a simulated Cloudflare binding that always accepts).
- `test/rate-limit.test.ts` `"each IP gets a few new-signup emails per day, then a silent 204"`: no loop (100 requests would hit the hourly limit of 60 and the new-account cap of 40). `setCounter("login_new_ip:9.9.9.9", LOGIN_NEW_USER_EMAILS_PER_IP_PER_DAY - 1)`; one request from 9.9.9.9 → 204 and in `devSentCodes`; the next → 204 and not in `devSentCodes`; a request from 8.8.8.8 → sent; `login_new` count is 2.
- `test/ip.test.ts` `"addresses inside one /64 share the new-signup budget"`: no loop. Seed `login_new_ip:${ipKey("2001:db8:aaaa:bbbb::1")}` at `LOGIN_NEW_USER_EMAILS_PER_IP_PER_DAY`; a request from `2001:db8:aaaa:bbbb:1:2:3:4` → 204 and not in `devSentCodes`; a request from `2001:db8:aaaa:cccc::1` → in `devSentCodes`.

- [ ] **Step 5: Run the tests of everything this touches**

Run: `npx vitest run test/login-overflow.test.ts test/auth.test.ts test/rate-limit.test.ts test/ip.test.ts test/magic-link.test.ts test/waitlist.test.ts test/registrations-closed.test.ts --maxWorkers=2` and `npm run typecheck`
Expected: PASS, no type errors.

- [ ] **Step 6: Hand back** the list of changed files. No commit.

---

### Task 3: Admin route that sends a sample login email

**Files:**
- Modify: `src/modules/admin/admin.schemas.ts`, `src/modules/admin/admin.service.ts`, `src/modules/admin/admin.controller.ts`, `src/modules/admin/admin.router.ts`
- Create: `test/admin-email-test.test.ts`

**Interfaces:**
- Consumes: `deliverLoginEmail`, `emailErrorCode`, `loginLinkUrl`, `EmailProvider` (`src/lib/email.ts`); `generateLoginCode` (`src/lib/login-code.ts`); `generateToken` (`src/lib/auth.ts`); `emailField` (`src/modules/auth/auth.schemas.ts`); `adminAuth` (`src/lib/admin-auth.ts`); `fakeEmailBinding`, `stubResend`, `signUp`, `makeSuperadmin` (`test/helpers.ts`).
- Produces:

```ts
// admin.schemas.ts
export const EmailTestBodySchema = z.object({ to: emailField, via: z.enum(["resend", "cloudflare"]) });
// admin.service.ts
export type EmailTestResult = { ok: true; messageId: string | null } | { ok: false; code: string };
/** Sends the login email with a sample code and a sample link (neither is stored, so neither signs anyone in) through one provider. Never throws. */
export async function sendTestLoginEmail(env: Env, to: string, via: EmailProvider): Promise<EmailTestResult>;
// admin.controller.ts
export async function testEmail(c: Context<AppEnv>); // 200 with the EmailTestResult; a bad body is badRequest("Cuerpo inválido")
// admin.router.ts
admin.post("/email/test", adminAuth({ session: true }), controller.testEmail);
```

The route is outside the OpenAPI contract, takes no email slot and writes nothing to D1. A refused send is still HTTP 200, with `{ ok: false, code }`.

- [ ] **Step 1: Write the failing tests** in `test/admin-email-test.test.ts`

```ts
const ENV = { ADMIN_TOKEN: "secret" };
const send = (body: unknown, extraEnv: Record<string, unknown> = {}, token: string | null = "secret") =>
  api("POST", "/admin/email/test", { body, env: { ...ENV, ...extraEnv }, ...(token && { headers: { authorization: `Bearer ${token}` } }) });
```

- `"is a 404 without the admin token, with a wrong one, and with a normal session"`: no token, `"wrong"`, and `(await signUp()).token` → 404 each; the fake binding got nothing.
- `"sends the login email through Cloudflare and returns its message id"`: `{ to: "juani@rollo.test", via: "cloudflare" }` with `{ EMAIL: cf.binding }` → 200 `{ ok: true, messageId: "cf-1" }`; `cf.sent[0]` matches `{ from: { email: "no-reply@rolloproject.com", name: "Rollo Project" }, to: "juani@rollo.test", replyTo: "support@rolloproject.com" }`; its `subject` matches `/^Tu código de Rollo: [ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/`; its `text` contains `"https://rolloproject.com/login#t="`.
- `"a superadmin session can use it too"`: `(await makeSuperadmin()).token` → 200 `ok: true`.
- `"reports Cloudflare's error code when it refuses"`: `fakeEmailBinding({ failWith: "E_SENDER_DOMAIN_NOT_CONFIGURED" })` → 200 `{ ok: false, code: "E_SENDER_DOMAIN_NOT_CONFIGURED" }`.
- `"sends through Resend, or says it is not configured"`: `{ RESEND_API_KEY: "re_test" }` with `stubResend()` → 200 `{ ok: true, messageId: "re_1" }`; `{ RESEND_API_KEY: undefined }` → 200 `{ ok: false, code: "not_configured" }`.
- `"rejects a bad body"`: `{ to: "nope", via: "cloudflare" }`, `{ to: "a@rollo.test", via: "smtp" }` and no body → 400 `{ error: "Cuerpo inválido" }`.
- `"stores no code and takes no email slot"`: after a successful send, `SELECT COUNT(*) FROM auth_codes` and `SELECT COUNT(*) FROM email_counters` are both 0.

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/admin-email-test.test.ts --maxWorkers=2`
Expected: FAIL (404 everywhere: the route does not exist).

- [ ] **Step 3: Implement** the Produces block.

- [ ] **Step 4: Run the tests of everything this touches**

Run: `npx vitest run test/admin-email-test.test.ts test/admin.test.ts test/admin-session.test.ts test/openapi.test.ts --maxWorkers=2` and `npm run typecheck`
Expected: PASS (`openapi.test.ts` proves the contract did not change).

- [ ] **Step 5: Hand back** the list of changed files. No commit.

---

### Task 4: Docs and final check (lead)

**Files:**
- Modify: `CLAUDE.md`, `docs/decisiones/0004-respaldo-mail-cloudflare.md`

- [ ] **Step 1:** `CLAUDE.md`: in the rate-limiting paragraph, the new per-IP values (100 new accounts per IP per day, 60 codes per IP per hour, both temporary), the `login_overflow` counter (300 a day), when a code goes out through Cloudflare and what the API answers when it cannot, and the notice to support. In the mail bullet of "Estado", the `EMAIL` binding and its sender restriction. In the backoffice routes, `POST /admin/email/test`. In the TDD bullet, that the test environment has a simulated `EMAIL` binding and how to replace or remove it per request.
- [ ] **Step 2:** Decision 0004: status "aceptada (Juani, 7/12/2026)", and the two calls made while implementing (the fallback needs both the Resend key and the binding; the notice to support when the fallback cannot send).
- [ ] **Step 3:** Run `npx vitest run test/email-providers.test.ts test/login-overflow.test.ts test/admin-email-test.test.ts test/auth.test.ts test/rate-limit.test.ts test/ip.test.ts test/magic-link.test.ts test/waitlist.test.ts test/registrations-closed.test.ts test/admin.test.ts test/admin-session.test.ts test/openapi.test.ts --maxWorkers=2`, `npm run typecheck`, `npm run openapi` followed by `git diff --stat openapi.json` (expected: no change) and `npx wrangler deploy --dry-run --outdir <scratch dir>` (expected: it builds and lists the `EMAIL` binding).
