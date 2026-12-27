import type { Request } from 'express';

/**
 * Resolves the public base URL from forwarded proxy headers or the Express request.
 */
export function resolveBaseUrl(req: Request): string {
  const protoHeader = req.headers['x-forwarded-proto'];
  const proto =
    (Array.isArray(protoHeader) ? protoHeader[0] : protoHeader)
      ?.split(',')[0]
      ?.trim() || (req.secure ? 'https' : req.protocol || 'http');

  const hostHeader = req.headers['x-forwarded-host'];
  const host =
    (Array.isArray(hostHeader) ? hostHeader[0] : hostHeader)
      ?.split(',')[0]
      ?.trim() ||
    req.get('host') ||
    'localhost:4000';

  return `${proto}://${host}`;
}

/**
 * Escapes HTML special characters to prevent injection inside server-rendered pages.
 */
export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
