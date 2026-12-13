import crypto from "crypto";

/**
 * Newsletter plumbing (server-only): Resend Audience contacts + the
 * double-opt-in confirmation flow. Uses the dedicated Resend account
 * for timfrankandersen.com (separate from the booking-form account).
 */

const RESEND_API = "https://api.resend.com";

function apiKey(): string {
  return process.env.RESEND_NEWSLETTER_API_KEY ?? "";
}
function audienceId(): string {
  return process.env.RESEND_AUDIENCE_ID ?? "";
}

export function isConfigured(): boolean {
  return Boolean(apiKey() && audienceId() && process.env.NEWSLETTER_SECRET);
}

/* ------------------------------------------------------------------ */
/* Confirmation tokens (HMAC of the email, no server-side state)       */
/* ------------------------------------------------------------------ */

export function confirmToken(email: string): string {
  return crypto
    .createHmac("sha256", process.env.NEWSLETTER_SECRET ?? "")
    .update(email.trim().toLowerCase())
    .digest("hex")
    .slice(0, 32);
}

export function tokenValid(email: string, token: string): boolean {
  const expected = confirmToken(email);
  const a = Buffer.from(expected);
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ------------------------------------------------------------------ */
/* Resend Audience contacts                                            */
/* ------------------------------------------------------------------ */

async function resend(path: string, method: string, body?: unknown) {
  const res = await fetch(`${RESEND_API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey()}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { ok: res.ok, status: res.status, json: await res.json().catch(() => null) };
}

export type AudienceContact = {
  id: string;
  email: string;
  unsubscribed: boolean;
  created_at: string;
};

/**
 * Every contact in the audience, fetched page by page. From 2027-03-09
 * Resend returns only the first 20 contacts when no limit is sent, and
 * does so without an error, so callers that count or export subscribers
 * must go through here. Throws if a page fails: a short list would look
 * like a real subscriber count.
 */
export async function listAllContacts(): Promise<AudienceContact[]> {
  const all: AudienceContact[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await resend(
      `/audiences/${audienceId()}/contacts?limit=100${after ? `&after=${after}` : ""}`,
      "GET"
    );
    if (page.status === 429) {
      await new Promise((r) => setTimeout(r, 1000));
      continue;
    }
    if (!page.ok) throw new Error(`Resend contacts list failed: ${page.status}`);
    const rows: AudienceContact[] = page.json?.data ?? [];
    all.push(...rows);
    if (!page.json?.has_more || rows.length === 0) break;
    after = rows[rows.length - 1].id;
    // Resend allows 10 requests a second.
    await new Promise((r) => setTimeout(r, 150));
  }
  return all;
}

/** Adds (or re-adds) a contact as unsubscribed until they confirm. */
export async function addPendingContact(email: string) {
  return resend(`/audiences/${audienceId()}/contacts`, "POST", {
    email: email.trim().toLowerCase(),
    unsubscribed: true,
  });
}

/**
 * Flips a confirmed contact to subscribed. The pending contact may be gone
 * by now (pruneInactiveContacts removes signups that sat unconfirmed), so
 * a late click on the confirmation link creates the contact instead.
 */
export async function activateContact(email: string) {
  const address = email.trim().toLowerCase();
  const res = await resend(
    `/audiences/${audienceId()}/contacts/${encodeURIComponent(address)}`,
    "PATCH",
    { unsubscribed: false }
  );
  if (res.status !== 404) return res;
  return resend(`/audiences/${audienceId()}/contacts`, "POST", {
    email: address,
    unsubscribed: false,
  });
}

// Unconfirmed signups get this long to click the link before they are pruned.
const PRUNE_AFTER_MS = 48 * 60 * 60 * 1000;
// Safety cap per run; a normal day has a handful.
const PRUNE_MAX = 300;

/**
 * Deletes contacts that will never receive the newsletter: signups that
 * were not confirmed within 48 hours (mostly bot signups) and people who
 * unsubscribed. Resend counts both against the plan's contact quota and
 * refuses to send broadcasts once it is full, which cost the sends on
 * 2026-11-16 and 2026-12-04. The newsletter_contacts table keeps the
 * history. Deletes go to /contacts/{id}: the audience-scoped delete only
 * removes the contact from the segment and leaves the quota unchanged.
 */
export async function pruneInactiveContacts(): Promise<{ pruned: number; failed: number }> {
  const stale: string[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await resend(
      `/audiences/${audienceId()}/contacts?limit=100${after ? `&after=${after}` : ""}`,
      "GET"
    );
    const rows: { id: string; unsubscribed: boolean; created_at: string }[] =
      page.json?.data ?? [];
    if (!page.ok || rows.length === 0) break;
    for (const c of rows) {
      const age = Date.now() - Date.parse(c.created_at);
      if (c.unsubscribed && age > PRUNE_AFTER_MS) stale.push(c.id);
    }
    if (!page.json?.has_more) break;
    after = rows[rows.length - 1].id;
    // Resend allows 10 requests a second; unpaced pages used it all up.
    await new Promise((r) => setTimeout(r, 150));
  }

  let pruned = 0;
  let failed = 0;
  for (const id of stale.slice(0, PRUNE_MAX)) {
    const res = await resend(`/contacts/${id}`, "DELETE");
    if (res.ok) pruned++;
    else failed++;
    // Resend allows 10 requests a second.
    await new Promise((r) => setTimeout(r, 150));
  }
  return { pruned, failed };
}

/* ------------------------------------------------------------------ */
/* Confirmation email                                                  */
/* ------------------------------------------------------------------ */

export async function sendConfirmEmail(email: string, baseUrl: string) {
  const url = `${baseUrl}/api/confirm?e=${encodeURIComponent(
    email.trim().toLowerCase()
  )}&t=${confirmToken(email)}`;

  const html = `
<div style="margin:0;padding:0;background:#FBF7EF">
  <div style="max-width:560px;margin:0 auto;padding:44px 24px;font-family:Helvetica,Arial,sans-serif;color:#141414">
    <p style="font-family:ui-monospace,'SF Mono',Menlo,Consolas,monospace;font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#1E4B3A;margin:0 0 18px">
      &#9632;&nbsp; Daily AI news
    </p>
    <h1 style="font-size:26px;line-height:1.2;margin:0 0 16px;font-weight:700">
      One click and you're in
    </h1>
    <p style="font-size:16px;line-height:1.6;margin:0 0 28px">
      You asked for the five AI news stories that matter, every morning,
      picked by Tim Frank Andersen. Confirm your email and the first one
      arrives tomorrow.
    </p>
    <a href="${url}"
       style="display:inline-block;background:#1E4B3A;color:#FBF7EF;text-decoration:none;font-weight:700;font-size:15px;padding:14px 28px">
      Confirm subscription &rarr;
    </a>
    <p style="font-size:12px;line-height:1.6;color:#8a877f;margin:34px 0 0">
      You are getting this because someone entered your address at
      timfrankandersen.com. If it wasn't you, just ignore this email -
      you won't hear from us again.
    </p>
  </div>
</div>`;

  return resend("/emails", "POST", {
    from: process.env.NEWSLETTER_FROM ?? "news@timfrankandersen.com",
    // news@ is send-only (no inbound MX on the domain) - replies must
    // land in Tim's real inbox or they bounce with "No such user here".
    reply_to: process.env.NEWSLETTER_REPLY_TO ?? "tim@frankandersen.com",
    to: email.trim().toLowerCase(),
    subject: "Confirm your subscription - daily AI news from Tim",
    html,
  });
}

/* ------------------------------------------------------------------ */
/* Failure alerts to Tim                                               */
/* ------------------------------------------------------------------ */

const ALERT_TO = "tim@frankandersen.com";

/**
 * Plain-text alert to Tim's inbox. Sent as a normal email, not a broadcast,
 * so it reaches him even though his address is unsubscribed from the
 * audience. The sender must stay identical to the daily subscriber report:
 * Outlook's Focused inbox sorts on sender familiarity, and an unfamiliar
 * display name sent the 10 August 2026 alerts to "Other" (same rule as
 * ~/.claude/scripts/newsletter-alert.sh).
 */
export async function sendNewsletterAlert(subject: string, text: string) {
  return resend("/emails", "POST", {
    from:
      process.env.NEWSLETTER_FROM ??
      "Tim Frank Andersen <news@timfrankandersen.com>",
    reply_to: ALERT_TO,
    to: ALERT_TO,
    subject,
    text,
  });
}
