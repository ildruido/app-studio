import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

describe("loadConfig", () => {
  it("needs a database", () => {
    expect(() => loadConfig({}, "1")).toThrow(/DATABASE_URL/);
  });
  it("defaults the port", () => {
    expect(loadConfig({ DATABASE_URL: "postgres://x" }, "1").port).toBe(8080);
  });
  it("refuses the test user in production unless overridden", () => {
    const env = { DATABASE_URL: "postgres://x", AUTH_TEST_USER_ID: "u", NODE_ENV: "production" };
    expect(() => loadConfig(env, "1")).toThrow(/production/);
    expect(loadConfig({ ...env, ALLOW_TEST_USER: "1" }, "1").testUserId).toBe("u");
  });
  it("keeps cookies secure unless explicitly relaxed outside production", () => {
    const base = { DATABASE_URL: "postgres://x" };
    expect(loadConfig(base, "1").secureCookie).toBe(true);
    expect(loadConfig({ ...base, COOKIE_SECURE: "0" }, "1").secureCookie).toBe(false);
    expect(
      loadConfig({ ...base, COOKIE_SECURE: "0", NODE_ENV: "production" }, "1").secureCookie,
    ).toBe(true);
  });
  it("falls back to the address the Render host reports", () => {
    const env = { DATABASE_URL: "x", RENDER_EXTERNAL_URL: "https://cc.onrender.com" };
    expect(loadConfig(env, "1").publicUrl).toBe("https://cc.onrender.com");
    expect(loadConfig({ ...env, PUBLIC_URL: "https://mine.test" }, "1").publicUrl).toBe(
      "https://mine.test",
    );
  });
  it("builds the public address without a trailing slash", () => {
    expect(loadConfig({ DATABASE_URL: "x", PUBLIC_URL: "https://a.b/" }, "1").publicUrl).toBe(
      "https://a.b",
    );
  });
});

describe("test account", () => {
  it("turns the test account on only when asked, with a dummy address by default", () => {
    const base = { DATABASE_URL: "postgres://x" };
    expect(loadConfig(base, "1").testAccount).toBeNull();
    expect(loadConfig({ ...base, TEST_ACCOUNT_PASSWORD: "test123456" }, "1").testAccount).toEqual({
      email: "test@example.com",
      password: "test123456",
    });
    expect(
      loadConfig(
        { ...base, TEST_ACCOUNT_PASSWORD: "test123456", TEST_ACCOUNT_EMAIL: " Qa@example.com" },
        "1",
      ).testAccount?.email,
    ).toBe("qa@example.com");
    expect(() => loadConfig({ ...base, TEST_ACCOUNT_PASSWORD: "short" }, "1")).toThrow(/10 to 200/);
    expect(() =>
      loadConfig({ ...base, TEST_ACCOUNT_PASSWORD: "test123456", TEST_ACCOUNT_EMAIL: "nope" }, "1"),
    ).toThrow(/TEST_ACCOUNT_EMAIL/);
  });
});

describe("signupLimit", () => {
  it("defaults to 5 new accounts per address per hour", () => {
    expect(loadConfig({ DATABASE_URL: "postgres://x" }, "1").signupLimit).toBe(5);
  });
  it("takes SIGNUP_LIMIT_PER_HOUR, and ignores a value that is not a positive whole number", () => {
    expect(
      loadConfig({ DATABASE_URL: "postgres://x", SIGNUP_LIMIT_PER_HOUR: "1000" }, "1").signupLimit,
    ).toBe(1000);
    expect(
      loadConfig({ DATABASE_URL: "postgres://x", SIGNUP_LIMIT_PER_HOUR: "abc" }, "1").signupLimit,
    ).toBe(5);
    expect(
      loadConfig({ DATABASE_URL: "postgres://x", SIGNUP_LIMIT_PER_HOUR: "0" }, "1").signupLimit,
    ).toBe(5);
  });
});
