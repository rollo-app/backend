import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { deliverLoginEmail, devSentCodes, emailErrorCode, hasLoginFallback, loginLinkUrl, sendLoginCode } from "../src/lib/email";
import { renderLoginEmail } from "../src/lib/login-email";
import type { Env } from "../src/types";
import { fakeEmailBinding, stubResend } from "./helpers";

const withEnv = (extra: Record<string, unknown>) => ({ ...env, ...extra }) as unknown as Env;
const LINK = "https://rolloproject.com/login#t=tok&e=ana%40rollo.test";

const failure = async (p: Promise<unknown>): Promise<unknown> => {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error("expected a rejection");
};

describe("login email through either provider", () => {
  it("cloudflare: sends the same email as Resend from the same sender and returns the message id", async () => {
    const cf = fakeEmailBinding();
    expect(await deliverLoginEmail(withEnv({ EMAIL: cf.binding }), "cloudflare", "ana@rollo.test", "ABC234", LINK)).toBe("cf-1");
    expect(cf.sent).toEqual([
      {
        from: { email: "no-reply@rolloproject.com", name: "Rollo Project" },
        to: "ana@rollo.test",
        replyTo: "support@rolloproject.com",
        ...renderLoginEmail({ code: "ABC234", url: LINK }),
      },
    ]);
  });

  it("cloudflare: a sender without a display name goes as a plain address, and the default sender has one", async () => {
    const plain = fakeEmailBinding();
    await deliverLoginEmail(withEnv({ EMAIL: plain.binding, EMAIL_FROM: "no-reply@rolloproject.com" }), "cloudflare", "ana@rollo.test", "ABC234", null);
    expect(plain.sent[0].from).toBe("no-reply@rolloproject.com");

    const fallback = fakeEmailBinding();
    await deliverLoginEmail(withEnv({ EMAIL: fallback.binding, EMAIL_FROM: undefined }), "cloudflare", "ana@rollo.test", "ABC234", null);
    expect(fallback.sent[0].from).toEqual({ email: "no-reply@rolloproject.com", name: "Rollo Project" });
  });

  it("cloudflare: a refusal keeps Cloudflare's error code", async () => {
    const cf = fakeEmailBinding({ failWith: "E_DAILY_LIMIT_EXCEEDED" });
    const err = await failure(deliverLoginEmail(withEnv({ EMAIL: cf.binding }), "cloudflare", "ana@rollo.test", "ABC234", LINK));
    expect(emailErrorCode(err)).toBe("E_DAILY_LIMIT_EXCEEDED");
  });

  it("an error without a code reads as unknown", () => {
    expect(emailErrorCode(new TypeError("x"))).toBe("unknown");
    expect(emailErrorCode("boom")).toBe("unknown");
  });

  it("a provider that is not configured fails with not_configured and never takes the dev shortcut", async () => {
    devSentCodes.delete("ana@rollo.test");
    const noBinding = await failure(deliverLoginEmail(withEnv({ EMAIL: undefined }), "cloudflare", "ana@rollo.test", "ABC234", LINK));
    expect(emailErrorCode(noBinding)).toBe("not_configured");
    const noKey = await failure(deliverLoginEmail(withEnv({ RESEND_API_KEY: undefined }), "resend", "ana@rollo.test", "ABC234", LINK));
    expect(emailErrorCode(noKey)).toBe("not_configured");
    expect(devSentCodes.has("ana@rollo.test")).toBe(false);
  });

  it("resend: posts the same payload as before, returns Resend's id, and fails with resend_<status>", async () => {
    const ok = stubResend();
    try {
      expect(await deliverLoginEmail(withEnv({ RESEND_API_KEY: "re_test" }), "resend", "ana@rollo.test", "ABC234", LINK)).toBe("re_1");
      expect(ok.calls[0]?.url).toBe("https://api.resend.com/emails");
      expect(ok.calls[0]?.auth).toBe("Bearer re_test");
      expect(ok.calls[0]?.body).toMatchObject({
        from: "Rollo Project <no-reply@rolloproject.com>",
        to: ["ana@rollo.test"],
        reply_to: "support@rolloproject.com",
        subject: "Tu código de Rollo: ABC234",
      });
    } finally {
      ok.restore();
    }

    const limited = stubResend(429);
    try {
      const err = await failure(deliverLoginEmail(withEnv({ RESEND_API_KEY: "re_test" }), "resend", "ana@rollo.test", "ABC234", LINK));
      expect(emailErrorCode(err)).toBe("resend_429");
    } finally {
      limited.restore();
    }
  });

  it("sendLoginCode without a Resend key sends nothing through any provider", async () => {
    const cf = fakeEmailBinding();
    await sendLoginCode(withEnv({ RESEND_API_KEY: undefined, EMAIL: cf.binding }), "ana@rollo.test", "ABC234", null, "cloudflare");
    expect(devSentCodes.get("ana@rollo.test")).toBe("ABC234");
    expect(cf.sent.length).toBe(0);
  });

  it("sendLoginCode with a key sends through the provider asked for, with the magic link", async () => {
    const cf = fakeEmailBinding();
    const resend = stubResend();
    try {
      const e = withEnv({ RESEND_API_KEY: "re_test", EMAIL: cf.binding });
      await sendLoginCode(e, "ana@rollo.test", "ABC234", "tok", "cloudflare");
      expect(cf.sent.length).toBe(1);
      expect(cf.sent[0].text).toContain(loginLinkUrl(e, "ana@rollo.test", "tok"));
      expect(resend.calls.length).toBe(0);
    } finally {
      resend.restore();
    }
  });

  it("hasLoginFallback needs both the Resend key and the binding", () => {
    const cf = fakeEmailBinding();
    expect(hasLoginFallback(withEnv({ RESEND_API_KEY: "re_test", EMAIL: cf.binding }))).toBe(true);
    expect(hasLoginFallback(withEnv({ RESEND_API_KEY: undefined, EMAIL: cf.binding }))).toBe(false);
    expect(hasLoginFallback(withEnv({ RESEND_API_KEY: "re_test", EMAIL: undefined }))).toBe(false);
  });
});
