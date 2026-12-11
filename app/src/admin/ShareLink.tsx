import { useState } from "react";

/** A one-time set-password link from admin-users, with ways to send it.
 *
 *  2026-12-11: Supabase's built-in mailer only delivers to the Supabase team, so
 *  emailed invites never reached staff or customers. The admin now sends the
 *  link themselves: WhatsApp, their own email app, or copy and paste. */
export function ShareLink({ email, name, link, onClose }: {
  email: string;
  name?: string | null;
  link: string;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const who = name?.trim() || email;
  const message =
    `Hi ${who.split(" ")[0]}, here is your CTP Core sign-in link. `
    + `Open it on your own phone or computer and choose a password. `
    + `It works once and expires after a while, so please use it today.\n\n${link}\n\n`
    + `After that, sign in at ${new URL(link).origin} with ${email} and your password.`;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch (e) {
      console.warn("clipboard refused:", e);
      window.prompt("Copy this link:", link);
    }
  };

  return (
    <div className="st-card" style={{ borderColor: "var(--amber, #f5a623)" }}>
      <div className="st-sub">Send {who} their sign-in link</div>
      <p className="st-note">
        The link signs {email} in once and asks them to choose a password. Send it only to them.
        If it expires or someone else opens it, tap "New sign-in link" next to their name.
      </p>
      <input className="st-in" readOnly value={link} onFocus={(e) => e.currentTarget.select()} />
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 8 }}>
        <a className="st-save" target="_blank" rel="noopener noreferrer"
          href={`https://wa.me/?text=${encodeURIComponent(message)}`}>WhatsApp</a>
        <a className="st-save"
          href={`mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent("Your CTP Core sign-in link")}`
            + `&body=${encodeURIComponent(message)}`}>Email</a>
        <button type="button" className="st-save" onClick={copy}>{copied ? "Copied" : "Copy link"}</button>
        <button type="button" className="st-remove" onClick={onClose}>Done</button>
      </div>
    </div>
  );
}
