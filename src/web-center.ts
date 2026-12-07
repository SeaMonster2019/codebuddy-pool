import { regionOfDomain } from './ranking.js';
import type { PoolAccountCredential } from './types.js';
import { globalGatewayOf } from './upstream.js';

const CN_WEB_BASE = 'https://www.workbuddy.cn';
const DEVICE_CODE_PATH = '/v2/plugin/device/auth/code';
const CLIENT_LOGIN_PATH = '/console/client-login';
export const DEFAULT_WEB_CENTER_TARGET = '/profile/growth-center';
const DEVICE_CODE_TIMEOUT_MS = 8000;

/** Safe web-center page targets exposed to the panel/commands. */
export const WEB_CENTER_TARGETS = {
  growth: DEFAULT_WEB_CENTER_TARGET,
  usage: '/profile/plans-usage',
  keys: '/profile/keys',
} as const;

export type WebCenterTarget = (typeof WEB_CENTER_TARGETS)[keyof typeof WEB_CENTER_TARGETS];

function webBaseOf(cred: PoolAccountCredential): string {
  return regionOfDomain(cred.domain) === 'global' ? globalGatewayOf(cred.domain) : CN_WEB_BASE;
}

/** Normalize a web-center page path to an absolute path beginning with '/'. */
export function normalizeWebTarget(target?: string): string {
  const value = (target ?? '').trim();
  if (!value) return DEFAULT_WEB_CENTER_TARGET;
  return value.startsWith('/') ? value : `/${value}`;
}

/** Plain page URL without any identity information (legacy fallback). */
export function plainWebCenterUrl(cred: PoolAccountCredential, target?: string): string {
  return `${webBaseOf(cred)}${normalizeWebTarget(target)}`;
}

/**
 * Build the official one-shot SSO bridge URL for a specific cached account.
 *
 * The web app authenticates through the browser session cookie, so simply
 * opening the profile URL always shows whichever account was last logged in
 * via the browser. The desktop client instead mints a short-lived device code
 * with the account's cached tokens, then opens
 * `/console/client-login?code=...&target=...`, which sets the session cookie
 * for that account and redirects to the target page.
 *
 * Returns undefined when the code cannot be minted; callers should fall back
 * to the plain URL in that case.
 */
export async function buildWebCenterUrl(
  cred: PoolAccountCredential,
  options?: { target?: string; fetchImpl?: typeof fetch }
): Promise<string | undefined> {
  const base = webBaseOf(cred);
  const target = normalizeWebTarget(options?.target);

  if (!cred.accessToken || !cred.refreshToken || !cred.uid) return undefined;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Authorization: `Bearer ${cred.accessToken}`,
    'X-User-Id': cred.uid,
    'X-Refresh-Token': cred.refreshToken,
    'X-Domain': cred.domain,
  };
  if (cred.enterpriseId) {
    headers['X-Enterprise-Id'] = cred.enterpriseId;
    headers['X-Tenant-Id'] = cred.enterpriseId;
  }

  let response: Response;
  try {
    const doFetch = options?.fetchImpl ?? fetch;
    response = await doFetch(`${base}${DEVICE_CODE_PATH}`, {
      method: 'POST',
      headers,
      body: '{}',
      signal: AbortSignal.timeout(DEVICE_CODE_TIMEOUT_MS),
    });
  } catch {
    return undefined;
  }

  if (!response.ok) return undefined;

  let doc: unknown;
  try {
    doc = await response.json();
  } catch {
    return undefined;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return undefined;
  const envelope = doc as Record<string, unknown>;
  const code = envelope.code;
  if (code !== 0 && code !== 200) return undefined;
  const data = envelope.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const deviceCode = (data as Record<string, unknown>).deviceCode;
  if (typeof deviceCode !== 'string' || deviceCode.trim() === '') return undefined;

  return `${base}${CLIENT_LOGIN_PATH}?code=${encodeURIComponent(deviceCode.trim())}&target=${encodeURIComponent(target)}`;
}

/** Always returns an openable URL: SSO bridge when possible, plain page otherwise. */
export async function resolveWebCenterUrl(
  cred: PoolAccountCredential,
  options?: { target?: string; fetchImpl?: typeof fetch }
): Promise<string> {
  return (await buildWebCenterUrl(cred, options)) ?? plainWebCenterUrl(cred, options?.target);
}
