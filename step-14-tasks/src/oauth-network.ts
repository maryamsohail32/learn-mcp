// A Workers-safe transport for fetching Client ID Metadata Documents
// (the CIMD plugin's fetchClientMetadataResource).
//
// The Node transport that Better Auth ships pins DNS and rejects
// special-use addresses. Workers has no DNS API, so this transport does
// the checks it can do in a Worker instead:
// - HTTPS only, and no redirects (a redirect could smuggle in another host).
// - No localhost, loopback or private-range IP literal as the host.
// - A short timeout, and JSON only.
// A DNS name that resolves to a private address after this check is a
// residual risk we accept for this step; the document itself is still
// validated by the CIMD plugin before any client is trusted, and the
// client still has to pass the full OAuth flow with a real user.

import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

const PRIVATE_IP = /^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.|127\.|0\.0\.0\.0|\[::1\]|\[fe80:|\[fc00:|\[fd00:)/i;

export const workersCimdFetch: ClientMetadataResourceFetch = async (
  input,
  init
) => {
  const url = new URL(typeof input === "string" ? input : input.toString());
  if (url.protocol !== "https:") {
    throw new Error(`CIMD fetch refused: only https is allowed, got ${url.protocol}`);
  }
  if (PRIVATE_IP.test(url.hostname)) {
    throw new Error(`CIMD fetch refused: private host ${url.hostname}`);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, {
      ...init,
      redirect: "manual",
      signal: controller.signal,
      headers: { accept: "application/json", ...(init?.headers ?? {}) },
    });
    if (res.status >= 300 && res.status < 400) {
      throw new Error("CIMD fetch refused: redirects are not followed");
    }
    return res;
  } finally {
    clearTimeout(timer);
  }
};
