import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { devSentCodes } from "../src/lib/email";
import { api, fakeEmailBinding, stubResend } from "./helpers";

const today = () => new Date().toISOString().slice(0, 10);
const setCounter = (kind: string, count: number) =>
  // An upsert: test L has already spent a slot of the same kind with a first request.
  env.DB.prepare("INSERT INTO email_counters (kind, day, count) VALUES (?, ?, ?) ON CONFLICT (kind, day) DO UPDATE SET count = excluded.count")
    .bind(kind, today(), count)
    .run();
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
const SUPPORT = "support@rolloproject.com";

describe("login email overflow and fallback through Cloudflare", () => {
  it("past the new-account cap a new email gets its code through Cloudflare", async () => {
    const resend = stubResend();
    try {
      const cf = fakeEmailBinding();
      await setCounter("login_new", 40);
      const res = await start("nueva@rollo.test", live(cf));
      expect(res.status).toBe(204);
      expect(cf.sent).toHaveLength(1);
      expect(cf.sent[0].to).toBe("nueva@rollo.test");
      expect(sentTo(resend.calls, "nueva@rollo.test")).toHaveLength(0);
      expect(await counter("login_overflow")).toBe(1);
      expect(await counter("login")).toBe(0);
    } finally {
      resend.restore();
    }
  });

  it("past the total cap an existing account gets its code through Cloudflare", async () => {
    const resend = stubResend();
    try {
      const cf = fakeEmailBinding();
      await addUser("ya@rollo.test");
      await setCounter("login", 80);
      const res = await start("ya@rollo.test", live(cf));
      expect(res.status).toBe(204);
      expect(cf.sent).toHaveLength(1);
      expect(await counter("login_overflow")).toBe(1);
    } finally {
      resend.restore();
    }
  });

  it("the code Cloudflare delivers signs the user in and the mail carries the magic link", async () => {
    const resend = stubResend();
    try {
      const cf = fakeEmailBinding();
      await addUser("link@rollo.test");
      await setCounter("login", 80);
      const linkChallenge = "A".repeat(43);
      const res = await start("link@rollo.test", live(cf), { linkChallenge });
      expect(res.status).toBe(204);
      const code = /: ([A-Z2-9]{6})$/.exec(cf.sent[0].subject)![1];
      const verify = await api("POST", "/auth/email/verify", { body: { email: "link@rollo.test", code } });
      expect(verify.status).toBe(200);
      expect(cf.sent[0].text).toContain("https://rolloproject.com/login#t=");
    } finally {
      resend.restore();
    }
  });

  it("when Resend fails the code goes out through Cloudflare", async () => {
    const resend = stubResend(500);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const cf = fakeEmailBinding();
      const res = await start("falla@rollo.test", live(cf));
      expect(res.status).toBe(204);
      expect(sentTo(resend.calls, "falla@rollo.test")).toHaveLength(1);
      expect(cf.sent).toHaveLength(1);
      expect(await counter("login_overflow")).toBe(1);
      expect(warn).toHaveBeenCalledWith("[auth] login email sent through Cloudflare (Resend failed)");
    } finally {
      resend.restore();
    }
  });

  it("Resend and Cloudflare both failing answer 502 and leave no trace", async () => {
    const email = "ambos@rollo.test";
    const ip = "203.0.113.9";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failing = stubResend(500);
    try {
      const cf = fakeEmailBinding({ failWith: "E_DAILY_LIMIT_EXCEEDED" });
      const res = await start(email, live(cf), { ip });
      expect(res.status).toBe(502);
      expect(res.body).toEqual({ error: "No pudimos mandar el email, probá de nuevo" });
      expect(await codeRows(email)).toBe(0);
      for (const kind of ["login", "login_new", `login_new_ip:${ip}`, "login_overflow"]) expect(await counter(kind)).toBe(0);
      expect(warn).toHaveBeenCalledWith("[auth] Cloudflare refused the login email: E_DAILY_LIMIT_EXCEEDED");
    } finally {
      failing.restore();
    }
    const ok = stubResend();
    try {
      const cf = fakeEmailBinding();
      expect((await start(email, live(cf), { ip })).status).toBe(204);
    } finally {
      ok.restore();
    }
  });

  it("past the total cap, Cloudflare failing answers today's 429 without Retry-After", async () => {
    const resend = stubResend();
    try {
      const cf = fakeEmailBinding({ failWith: "E_DAILY_LIMIT_EXCEEDED" });
      await addUser("tope@rollo.test");
      await setCounter("login", 80);
      const res = await start("tope@rollo.test", live(cf));
      expect(res.status).toBe(429);
      expect(res.body).toEqual(TOO_MANY_TODAY);
      expect(res.headers.get("retry-after")).toBeNull();
      expect(await codeRows("tope@rollo.test")).toBe(0);
      expect(await counter("login_overflow")).toBe(0);
    } finally {
      resend.restore();
    }
  });

  it("past the new-account cap, Cloudflare failing still answers 204 and sends nothing", async () => {
    const resend = stubResend();
    try {
      const cf = fakeEmailBinding({ failWith: "E_DAILY_LIMIT_EXCEEDED" });
      await setCounter("login_new", 40);
      const res = await start("nueva2@rollo.test", live(cf));
      expect(res.status).toBe(204);
      expect(await codeRows("nueva2@rollo.test")).toBe(0);
      expect(await counter("login_overflow")).toBe(0);
    } finally {
      resend.restore();
    }
  });

  it("a Cloudflare error without a code is a failed send, not a 500", async () => {
    const resend = stubResend();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const cf = fakeEmailBinding({ failWith: new TypeError("bad message") });
      await addUser("sincodigo@rollo.test");
      await setCounter("login", 80);
      const res = await start("sincodigo@rollo.test", live(cf));
      expect(res.status).toBe(429);
      expect(res.body).toEqual(TOO_MANY_TODAY);
      expect(warn).toHaveBeenCalledWith("[auth] Cloudflare refused the login email: unknown");
    } finally {
      resend.restore();
    }
  });

  it("the overflow has its own daily cap", async () => {
    const resend = stubResend();
    try {
      const cf = fakeEmailBinding();
      await addUser("uno@rollo.test");
      await addUser("dos@rollo.test");
      await setCounter("login", 80);
      await setCounter("login_overflow", 299);
      expect((await start("uno@rollo.test", live(cf))).status).toBe(204);
      expect(cf.sent).toHaveLength(1);
      const two = await start("dos@rollo.test", live(cf));
      expect(two.status).toBe(429);
      expect(two.body).toEqual(TOO_MANY_TODAY);
      expect(cf.sent).toHaveLength(1);
      await setCounter("login_new", 40);
      expect((await start("tres@rollo.test", live(cf))).status).toBe(204);
      expect(cf.sent).toHaveLength(1);
      expect(await codeRows("tres@rollo.test")).toBe(0);
    } finally {
      resend.restore();
    }
  });

  it("overflow does not skip the per-email pacing", async () => {
    const resend = stubResend();
    try {
      const cf = fakeEmailBinding();
      await addUser("ritmo@rollo.test");
      await setCounter("login", 80);
      expect((await start("ritmo@rollo.test", live(cf))).status).toBe(204);
      const again = await start("ritmo@rollo.test", live(cf));
      expect(again.status).toBe(429);
      expect(again.body).toEqual({ error: "Esperá un momento antes de pedir otro código" });
      expect(cf.sent).toHaveLength(1);
    } finally {
      resend.restore();
    }
  });

  it("without the binding everything is as before", async () => {
    const resend = stubResend();
    try {
      await addUser("sinbinding@rollo.test");
      await setCounter("login", 80);
      const res = await start("sinbinding@rollo.test", { RESEND_API_KEY: "re_test", EMAIL: undefined });
      expect(res.status).toBe(429);
      expect(res.body).toEqual(TOO_MANY_TODAY);
    } finally {
      resend.restore();
    }
  });

  it("without a Resend key there is no fallback and the code still lands in devSentCodes", async () => {
    const cf = fakeEmailBinding();
    const e = { RESEND_API_KEY: undefined, EMAIL: cf.binding };
    expect((await start("dev@rollo.test", e)).status).toBe(204);
    expect(devSentCodes.has("dev@rollo.test")).toBe(true);
    expect(cf.sent).toHaveLength(0);
    await addUser("dev2@rollo.test");
    await setCounter("login", 80);
    expect((await start("dev2@rollo.test", e)).status).toBe(429);
    expect(cf.sent).toHaveLength(0);
  });

  it("support is told that requests past a cap go out through Cloudflare", async () => {
    const resend = stubResend();
    try {
      const cf = fakeEmailBinding();
      await addUser("aviso@rollo.test");
      await setCounter("login", 80);
      await start("aviso@rollo.test", live(cf));
      const notices = sentTo(resend.calls, SUPPORT);
      expect(notices).toHaveLength(1);
      expect(notices[0]!.body.text).toContain("salen por Cloudflare (hasta 300 por día)");
    } finally {
      resend.restore();
    }
  });

  it("support is told once a day when the fallback cannot send", async () => {
    const resend = stubResend();
    try {
      const cf = fakeEmailBinding({ failWith: "E_DAILY_LIMIT_EXCEEDED" });
      await addUser("a1@rollo.test");
      await addUser("a2@rollo.test");
      await setCounter("login", 80);
      await start("a1@rollo.test", live(cf));
      await start("a2@rollo.test", live(cf));
      const notices = sentTo(resend.calls, SUPPORT).filter((c) => c.body.subject === "Rollo: el respaldo de mails por Cloudflare no pudo mandar");
      expect(notices).toHaveLength(1);
      expect(notices[0]!.body.text).toContain("E_DAILY_LIMIT_EXCEEDED");
    } finally {
      resend.restore();
    }
  });

  it("Resend failing with the overflow full answers 502 and gives the Resend slots back", async () => {
    const email = "lleno@rollo.test";
    const ip = "203.0.113.10";
    const resend = stubResend(500);
    try {
      const cf = fakeEmailBinding();
      await setCounter("login_overflow", 300);
      const res = await start(email, live(cf), { ip });
      expect(res.status).toBe(502);
      expect(res.body).toEqual({ error: "No pudimos mandar el email, probá de nuevo" });
      expect(cf.sent).toHaveLength(0);
      expect(await codeRows(email)).toBe(0);
      for (const kind of ["login", "login_new", `login_new_ip:${ip}`]) expect(await counter(kind)).toBe(0);
    } finally {
      resend.restore();
    }
  });

  it("a new email past the total cap, with Cloudflare failing, answers 429 and gives its new-account and IP slots back", async () => {
    const email = "nuevatope@rollo.test";
    const ip = "203.0.113.11";
    const resend = stubResend();
    try {
      const cf = fakeEmailBinding({ failWith: "E_DAILY_LIMIT_EXCEEDED" });
      await setCounter("login", 80);
      const res = await start(email, live(cf), { ip });
      expect(res.status).toBe(429);
      expect(res.body).toEqual(TOO_MANY_TODAY);
      expect(res.headers.get("retry-after")).toBeNull();
      expect(await codeRows(email)).toBe(0);
      for (const kind of ["login_new", `login_new_ip:${ip}`, "login_overflow"]) expect(await counter(kind)).toBe(0);
    } finally {
      resend.restore();
    }
  });

  // Temporary, like the per-IP cap it pins (300 for 12/12/2026, decision 0004): it goes away when that cap returns to 20.
  it("one IP can ask for 300 new-account codes in a day", async () => {
    const email = "invitada300@rollo.test";
    const ip = "203.0.113.12";
    const resend = stubResend();
    try {
      const cf = fakeEmailBinding();
      await setCounter(`login_new_ip:${ip}`, 299);
      const res = await start(email, live(cf), { ip });
      expect(res.status).toBe(204);
      expect(sentTo(resend.calls, email)).toHaveLength(1);
      expect(await codeRows(email)).toBe(1);
    } finally {
      resend.restore();
    }
  });
});
