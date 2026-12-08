<script lang="ts">
  import { browserSupportsWebAuthn, startAuthentication } from "@simplewebauthn/browser";
  import { api, errorMessage } from "../lib/api";
  import { app } from "../lib/app.svelte";
  import { navigate, router } from "../lib/router.svelte";
  import { t } from "../lib/i18n.svelte";

  // The token is posted on a click, so that mail scanners following the link do not use it up.
  const token = router.params.get("token") ?? "";
  // Signed in by the company's provider, the second factor is all that is left (?totp=1).
  let step = $state<"link" | "totp">(router.params.get("totp") === "1" ? "totp" : "link");
  /** The second factors the account set up, a passkey first: one of them is enough. */
  let methods = $state<("passkey" | "totp")[]>([]);
  const canPasskey = browserSupportsWebAuthn();
  let code = $state("");
  let busy = $state(false);
  let error = $state("");

  async function done() {
    await app.init();
    navigate("/", { replace: true });
  }

  async function signIn() {
    busy = true;
    error = "";
    try {
      const r = await api.post<{ secondFactor?: ("passkey" | "totp")[] }>("/auth/magic", { token });
      if (r.secondFactor) {
        methods = r.secondFactor;
        step = "totp";
      } else await done();
    } catch (err) {
      error = errorMessage(err);
    } finally {
      busy = false;
    }
  }

  // After the company's sign-in, the page asks which factors the pending step takes.
  if (router.params.get("totp") === "1") {
    api
      .get<{ methods: ("passkey" | "totp")[] }>("/auth/second-factor")
      .then((r) => (methods = r.methods))
      .catch((err) => (error = errorMessage(err)));
  }

  async function withPasskey() {
    busy = true;
    error = "";
    try {
      const optionsJSON = await api.post<Parameters<typeof startAuthentication>[0]["optionsJSON"]>("/auth/passkey/options");
      let response;
      try {
        response = await startAuthentication({ optionsJSON });
      } catch {
        error = t("The passkey was not used (cancelled or not allowed). Try again.");
        return;
      }
      await api.post("/auth/passkey", { response });
      await done();
    } catch (err) {
      error = errorMessage(err);
    } finally {
      busy = false;
    }
  }

  async function verify(e: SubmitEvent) {
    e.preventDefault();
    busy = true;
    error = "";
    try {
      await api.post("/auth/totp", { code });
      await done();
    } catch (err) {
      error = errorMessage(err);
      code = "";
    } finally {
      busy = false;
    }
  }
</script>

<div class="login">
  <div class="login-box">
    <svg width="40" height="40" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="8" fill="currentColor"/><rect x="7" y="8" width="5" height="16" rx="2" fill="var(--background)"/><rect x="14" y="8" width="5" height="11" rx="2" fill="var(--background)" opacity=".75"/><rect x="21" y="8" width="5" height="7" rx="2" fill="var(--background)" opacity=".5"/></svg>
    {#if step === "link"}
      <h1>{t("Sign in to TasksPipes")}</h1>
      {#if app.me}
        <p class="muted">{t("You are signed in as {name}: continuing will sign you in with the account of this link.", { name: app.me.user.name })}</p>
      {:else}
        <p class="muted">{t("You will be signed in with the account of this link.")}</p>
      {/if}
      {#if error}<div class="callout danger">{error}</div>{/if}
      {#if !token}
        <div class="callout danger">{t("Incomplete link.")}</div>
      {:else}
        <button class="btn full" disabled={busy} onclick={signIn}>{t("Continue")}</button>
      {/if}
      <p class="small"><a href="/login">{t("Ask for a new link")}</a></p>
    {:else}
      <h1>{t("Two-factor authentication")}</h1>
      {#if error}<div class="callout danger">{error}</div>{/if}
      {#if methods.includes("passkey")}
        {#if canPasskey}
          <p class="muted">{t("Confirm with your passkey (fingerprint, face, PIN or security key).")}</p>
          <button class="btn full" disabled={busy} onclick={withPasskey}>{t("Use a passkey")}</button>
        {:else}
          <p class="muted">{t("This browser cannot use passkeys.")}</p>
        {/if}
      {/if}
      {#if methods.includes("totp")}
        {#if methods.includes("passkey")}<p class="or muted">{t("or")}</p>{/if}
        <p class="muted">{t("Enter the 6-digit code shown by your app (Google Authenticator…).")}</p>
        <form onsubmit={verify}>
          <div class="field">
            <!-- svelte-ignore a11y_autofocus -->
            <input class="input code" inputmode="numeric" autocomplete="one-time-code" maxlength="7" placeholder="123 456"
              bind:value={code} autofocus={!methods.includes("passkey")} aria-label={t("Code")} />
          </div>
          <button class="btn full" disabled={busy || code.replace(/\s/g, "").length !== 6}>{t("Confirm")}</button>
        </form>
      {/if}
    {/if}
  </div>
</div>

<style>
  .login { min-height: 100%; display: flex; align-items: center; justify-content: center; padding: 24px; }
  .login-box { width: 100%; max-width: 380px; }
  h1 { font-size: 28px; margin: 16px 0 6px; }
  .full { width: 100%; height: 40px; font-size: 15px; margin-top: 8px; }
  .code { font-size: 24px; letter-spacing: 0.2em; text-align: center; font-variant-numeric: tabular-nums; }
  .small { margin-top: 16px; }
  .or { text-align: center; margin: 16px 0 4px; }
</style>
