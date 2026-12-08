import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { api, fakeEmailBinding, makeSuperadmin, signUp, stubResend } from "./helpers";

const ENV = { ADMIN_TOKEN: "secret" };
const send = (body: unknown, extraEnv: Record<string, unknown> = {}, token: string | null = "secret") =>
  api("POST", "/admin/email/test", { body, env: { ...ENV, ...extraEnv }, ...(token && { headers: { authorization: `Bearer ${token}` } }) });

const count = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) n FROM ${table}`).first<{ n: number }>())!.n;

describe("POST /admin/email/test", () => {
  it("is a 404 without the admin token, with a wrong one, and with a normal session", async () => {
    const cf = fakeEmailBinding();
    const body = { to: "juani@rollo.test", via: "cloudflare" };
    expect((await send(body, { EMAIL: cf.binding }, null)).status).toBe(404);
    expect((await send(body, { EMAIL: cf.binding }, "wrong")).status).toBe(404);
    expect((await send(body, { EMAIL: cf.binding }, (await signUp()).token)).status).toBe(404);
    expect(cf.sent).toHaveLength(0);
  });

  it("sends the login email through Cloudflare and returns its message id", async () => {
    const cf = fakeEmailBinding();
    const res = await send({ to: "juani@rollo.test", via: "cloudflare" }, { EMAIL: cf.binding });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, messageId: "cf-1" });
    expect(cf.sent[0]).toMatchObject({
      from: { email: "no-reply@rolloproject.com", name: "Rollo Project" },
      to: "juani@rollo.test",
      replyTo: "support@rolloproject.com",
    });
    expect(cf.sent[0].subject).toMatch(/^Tu código de Rollo: [ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/);
    expect(cf.sent[0].text).toContain("https://rolloproject.com/login#t=");
  });

  it("a superadmin session can use it too", async () => {
    const cf = fakeEmailBinding();
    const res = await send({ to: "juani@rollo.test", via: "cloudflare" }, { EMAIL: cf.binding }, (await makeSuperadmin()).token);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it("reports Cloudflare's error code when it refuses", async () => {
    const cf = fakeEmailBinding({ failWith: "E_SENDER_DOMAIN_NOT_CONFIGURED" });
    const res = await send({ to: "juani@rollo.test", via: "cloudflare" }, { EMAIL: cf.binding });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: false, code: "E_SENDER_DOMAIN_NOT_CONFIGURED" });
  });

  it("sends through Resend, or says it is not configured", async () => {
    const resend = stubResend();
    try {
      const ok = await send({ to: "juani@rollo.test", via: "resend" }, { RESEND_API_KEY: "re_test" });
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ ok: true, messageId: "re_1" });
    } finally {
      resend.restore();
    }
    const missing = await send({ to: "juani@rollo.test", via: "resend" }, { RESEND_API_KEY: undefined });
    expect(missing.status).toBe(200);
    expect(missing.body).toEqual({ ok: false, code: "not_configured" });
  });

  it("rejects a bad body", async () => {
    for (const body of [{ to: "nope", via: "cloudflare" }, { to: "a@rollo.test", via: "smtp" }, undefined]) {
      const res = await send(body);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: "Cuerpo inválido" });
    }
  });

  it("stores no code and takes no email slot", async () => {
    const cf = fakeEmailBinding();
    expect((await send({ to: "juani@rollo.test", via: "cloudflare" }, { EMAIL: cf.binding })).body.ok).toBe(true);
    expect(await count("auth_codes")).toBe(0);
    expect(await count("email_counters")).toBe(0);
  });
});
