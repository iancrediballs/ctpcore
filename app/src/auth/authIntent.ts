// What the link that opened this page was asking for.
//
// 2026-10-07: invite and reset links used to drop people straight into the app
// without a password. The set-password screen fixed that, but the token in the
// link was never actually USED: the Supabase client runs with
// detectSessionInUrl:false, so nothing ever signed the link's owner in.
//
// 2026-12-11 (Adrian): the result was two failures.
//   * On a clean device the invite link opened the login screen. The new person
//     had no password, so they were stuck.
//   * On a shared phone where Jason was still signed in, the link opened
//     "Welcome jason@... choose a password" — the screen was showing the
//     session already on the device, not the link's owner. Saving would have
//     changed Jason's password.
//
// Now the link is read here, once, at import time (main.tsx imports this first),
// then wiped from the address bar so a reload or a shared screenshot can't
// replay it. AuthProvider redeems it, which signs in the link's owner and
// replaces whoever was signed in before.
//
// Two shapes are accepted:
//   * #type=invite|recovery&token_hash=…  — links made in Settings (admin-users).
//     They point straight at the app, so a WhatsApp / mail link-preview bot
//     fetching the URL never burns the one-time token: the fragment is never
//     sent to any server and the bot does not run our JavaScript.
//   * #access_token=…&refresh_token=…&type=… — Supabase's own emails (Forgot
//     password, once a real mail server is configured).
// Either may instead carry error_description, e.g. an expired or used link.
export type AuthIntent = "invite" | "recovery" | null;

export type AuthLink =
  | { kind: "otp"; intent: "invite" | "recovery"; tokenHash: string }
  | { kind: "tokens"; intent: "invite" | "recovery"; accessToken: string; refreshToken: string }
  | { kind: "error"; message: string };

function intentOf(type: string | null): AuthIntent {
  if (type === "invite" || type === "signup") return "invite";
  if (type === "recovery" || type === "magiclink") return "recovery";
  return null;
}

function read(): AuthLink | null {
  if (typeof window === "undefined") return null;
  const hash = new URLSearchParams(window.location.hash.replace(/^#/, ""));
  const query = new URLSearchParams(window.location.search);
  const get = (k: string) => hash.get(k) ?? query.get(k);

  const errorText = get("error_description") ?? get("error");
  if (errorText) {
    const expired = /expired|invalid|otp/i.test(errorText) || get("error_code") === "otp_expired";
    return {
      kind: "error",
      message: expired
        ? "That sign-in link has expired or was already used. Ask your CTP administrator for a new one."
        : errorText.replace(/\+/g, " "),
    };
  }

  const intent = intentOf(get("type"));
  if (!intent) return null;

  const tokenHash = get("token_hash");
  if (tokenHash) return { kind: "otp", intent, tokenHash };

  const accessToken = get("access_token");
  const refreshToken = get("refresh_token");
  if (accessToken && refreshToken) return { kind: "tokens", intent, accessToken, refreshToken };

  return null;
}

/** Captured once, at module load. */
export const initialAuthLink: AuthLink | null = read();

/** Kept for callers that only need to know why the page was opened. */
export const initialAuthIntent: AuthIntent =
  initialAuthLink && initialAuthLink.kind !== "error" ? initialAuthLink.intent : null;

// Wipe the token from the address bar now that it has been read.
if (initialAuthLink && typeof window !== "undefined") {
  try {
    window.history.replaceState(null, "", window.location.pathname);
  } catch (e) {
    console.warn("could not clear the sign-in link from the address bar:", e);
  }
}
