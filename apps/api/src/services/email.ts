/**
 * Transactional email through Resend (https://resend.com/docs/api-reference/emails/send-email). Plain fetch, no SDK.
 *
 *   RESEND_API_KEY  secret (Cloudflare dashboard). Never committed or logged.
 *   EMAIL_FROM      optional; must be on a domain verified in Resend.
 *
 * Errors carry only the HTTP status and Resend's error name: the response body can repeat the recipient address.
 */
export interface EmailEnv {
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
}

export const DEFAULT_FROM = "UseItUp <billing@useitup.uk>";
export const REPLY_TO = "useitup.uk@gmail.com";

export class EmailError extends Error {}

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  /** Resend ignores a repeat of the same key for 24 hours only: callers that can retry later need their own record. */
  idempotencyKey: string;
}

/** Returns Resend's message id, or null when Resend had already accepted this key. */
export async function sendEmail(env: EmailEnv, message: EmailMessage): Promise<string | null> {
  if (!env.RESEND_API_KEY) throw new EmailError("RESEND_API_KEY is not set");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
      "Idempotency-Key": message.idempotencyKey,
    },
    body: JSON.stringify({
      from: env.EMAIL_FROM || DEFAULT_FROM,
      to: message.to,
      reply_to: REPLY_TO,
      subject: message.subject,
      text: message.text,
    }),
  });
  const json = (await res.json().catch(() => ({}))) as { id?: string; name?: string };
  if (res.ok) return json.id ?? null;
  // Same key, different body: an earlier attempt was accepted.
  if (res.status === 409 && json.name === "invalid_idempotent_request") return null;
  throw new EmailError(`Resend ${res.status} ${json.name ?? ""}`.trim());
}
