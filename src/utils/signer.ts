// HMAC signing utilities for per-subscriber webhook signatures
// Uses Web Crypto (crypto.subtle) - fully supported in Bun.
// Stripe-compatible signature format for easy verification by subscribers:
//   Header: X-Webhook-Signature: t=<unix-seconds>;v1=<hex-hmac-sha256>
//   Signed content: `${timestamp}.${body}` where body is the JSON string sent in POST.

const WEBHOOK_SIGNATURE_VERSION = 'v1';

/** Generate a new 32-byte secret, base64 encoded (shown once at registration) */
export function generateSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  // Convert to base64 (URL-safe variant optional; standard b64 is fine for secrets)
  return btoa(String.fromCharCode(...bytes));
}

/** Compute raw hex HMAC-SHA256 of `${timestamp}.${body}` */
export async function computeSignature(
  timestamp: number,
  body: string,
  secret: string
): Promise<string> {
  const data = `${timestamp}.${body}`;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signatureBuffer = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return Array.from(new Uint8Array(signatureBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Construct the full signature header value */
export function constructSignatureHeader(timestamp: number, signature: string): string {
  return `t=${timestamp};${WEBHOOK_SIGNATURE_VERSION}=${signature}`;
}

/**
 * High-level helper: returns the exact body string + headers to send for a webhook.
 * Body shape (always): { id, type, timestamp: iso, payload }
 */
export async function signWebhook(
  bodyJson: { id: string; type: string; timestamp: string; payload: unknown },
  secret: string
): Promise<{ headers: Record<string, string>; body: string }> {
  const body = JSON.stringify(bodyJson);
  const timestamp = Math.floor(Date.now() / 1000); // unix seconds (standard)
  const signature = await computeSignature(timestamp, body, secret);

  return {
    body,
    headers: {
      'Content-Type': 'application/json',
      'X-Webhook-Id': bodyJson.id,
      'X-Webhook-Timestamp': String(timestamp),
      'X-Webhook-Signature': constructSignatureHeader(timestamp, signature),
    },
  };
}

/**
 * Verify an incoming webhook signature (subscriber side or for testing).
 * Parses `t=...;v1=...` header, recomputes HMAC, constant-time safe compare.
 */
export async function verifySignature(
  headers: Record<string, string | string[] | undefined>,
  receivedBody: string,
  secret: string
): Promise<boolean> {
  const sigHeader = (headers['x-webhook-signature'] ?? headers['X-Webhook-Signature']) as string;
  if (!sigHeader) return false;

  const parts = sigHeader.split(';');
  let timestamp = 0;
  let receivedSig = '';

  for (const part of parts) {
    const [k, v] = part.split('=');
    if (k === 't') timestamp = Number(v);
    if (k === WEBHOOK_SIGNATURE_VERSION) receivedSig = v ?? '';
  }

  if (!timestamp || !receivedSig) return false;

  const expectedSig = await computeSignature(timestamp, receivedBody, secret);

  // Simple constant-time compare (timing safe for short hex strings)
  if (expectedSig.length !== receivedSig.length) return false;
  let result = 0;
  for (let i = 0; i < expectedSig.length; i++) {
    result |= expectedSig.charCodeAt(i) ^ receivedSig.charCodeAt(i);
  }
  return result === 0;
}
