import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import MagicLogin from "./MagicLogin.svelte";
import { app } from "../lib/app.svelte";
import { router } from "../lib/router.svelte";

let answers: Record<string, unknown>;
const open = (url: string) => {
  history.replaceState({}, "", url);
  router.sync();
  render(MagicLogin);
};

beforeEach(() => {
  answers = {};
  vi.spyOn(app, "init").mockResolvedValue(undefined);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const key = Object.keys(answers).find((k) => url.endsWith(k));
    return new Response(JSON.stringify(key ? answers[key] : {}), { status: 200, headers: { "content-type": "application/json" } });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as { PublicKeyCredential?: unknown }).PublicKeyCredential;
});

describe("signing in with an e-mailed link", () => {
  it("asks for no second factor when the account has none", async () => {
    answers["/auth/magic"] = { ok: true };
    open("/magic?token=abc");
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    await vi.waitFor(() => expect(location.pathname).toBe("/"));
    expect(screen.queryByText("Two-factor authentication")).toBeNull();
  });

  it("offers a passkey or a code when the account has both", async () => {
    (window as { PublicKeyCredential?: unknown }).PublicKeyCredential = function PublicKeyCredential() {};
    answers["/auth/magic"] = { secondFactor: ["passkey", "totp"] };
    open("/magic?token=abc");
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("button", { name: "Use a passkey" })).toBeTruthy();
    expect(screen.getByText("or")).toBeTruthy();
    expect(screen.getByLabelText("Code")).toBeTruthy();
  });

  it("says when the browser cannot use the account's passkey", async () => {
    answers["/auth/magic"] = { secondFactor: ["passkey"] };
    open("/magic?token=abc");
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByText("This browser cannot use passkeys.")).toBeTruthy();
    expect(screen.queryByLabelText("Code")).toBeNull();
  });

  it("asks which factors are set up after the company's sign-in", async () => {
    (window as { PublicKeyCredential?: unknown }).PublicKeyCredential = function PublicKeyCredential() {};
    answers["/auth/second-factor"] = { methods: ["totp"] };
    open("/login/magic?totp=1");
    expect(await screen.findByLabelText("Code")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Use a passkey" })).toBeNull();
  });
});
