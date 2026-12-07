import { randomUUID } from 'node:crypto';
import { decodeJwtClaims, normalizeEpochMs } from './local-discovery.js';
import { accountIdOf } from './ranking.js';
import type { CodeBuddyRegion, PoolAccountCredential, RawSubAccount } from './types.js';

const CN_OAUTH_BASE = 'https://www.codebuddy.cn';
const GLOBAL_OAUTH_BASE = 'https://www.workbuddy.ai';
const API_PREFIX = '/v2/plugin';

export const OAUTH_TIMEOUT_SECONDS = 600;

interface OAuthSession {
  loginId: string;
  region: CodeBuddyRegion;
  base: string;
  state: string;
  verificationUri: string;
  expiresAtMs: number;
  done: boolean;
}

const sessions = new Map<string, OAuthSession>();

export function resolveOAuthBase(region: CodeBuddyRegion, explicitBase?: string): string {
  const trimmed = explicitBase?.trim().replace(/\/+$/, '');
  if (trimmed) return trimmed;
  return region === 'cn' ? CN_OAUTH_BASE : GLOBAL_OAUTH_BASE;
}

function firstString(obj: Record<string, unknown>, keys: readonly string[]): string {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return '';
}

function envelopeData(doc: Record<string, unknown>): Record<string, unknown> {
  const d = doc.data;
  return typeof d === 'object' && d !== null && !Array.isArray(d)
    ? (d as Record<string, unknown>)
    : {};
}

async function readJsonSafe(resp: Response): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = await resp.json();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore
  }
  return undefined;
}

export async function startOAuthLogin(
  region: CodeBuddyRegion,
  options?: { base?: string; fetchImpl?: typeof fetch }
): Promise<
  | { loginId: string; verificationUri: string; expiresAtMs: number }
  | { error: string }
> {
  const base = resolveOAuthBase(region, options?.base);
  const doFetch = options?.fetchImpl ?? fetch;

  let resp: Response;
  try {
    resp = await doFetch(`${base}${API_PREFIX}/auth/state?platform=workbuddy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(30000),
    });
  } catch (err: unknown) {
    return { error: `无法连接登录服务 ${base}: ${err instanceof Error ? err.message : String(err)}` };
  }

  const doc = await readJsonSafe(resp);
  if (!doc) {
    return { error: `登录服务返回非 JSON 响应 (HTTP ${resp.status})` };
  }
  const data = envelopeData(doc);
  const state = firstString(data, ['state', 'State']);
  if (!state) {
    return { error: `登录服务未签发 state (HTTP ${resp.status})` };
  }

  const verificationUri =
    firstString(data, ['authUrl', 'auth_url', 'url', 'Url']) ||
    `${base}/login?state=${encodeURIComponent(state)}`;
  const loginId = `cbp_${randomUUID().replace(/-/g, '')}`;
  const expiresAtMs = Date.now() + OAUTH_TIMEOUT_SECONDS * 1000;

  sessions.set(loginId, {
    loginId,
    region,
    base,
    state,
    verificationUri,
    expiresAtMs,
    done: false,
  });

  return { loginId, verificationUri, expiresAtMs };
}

export function cancelOAuthLogin(loginId: string): void {
  sessions.delete(loginId);
}

export type OAuthPollOutcome =
  | { done: false }
  | { done: true; credential: PoolAccountCredential }
  | { done: true; error: string };

export async function pollOAuthLogin(
  loginId: string,
  options?: { fetchImpl?: typeof fetch }
): Promise<OAuthPollOutcome> {
  const session = sessions.get(loginId);
  if (!session) {
    return { done: true, error: '登录会话不存在或已取消' };
  }
  if (Date.now() > session.expiresAtMs) {
    sessions.delete(loginId);
    return { done: true, error: '扫码/网页登录已超时，请重新发起' };
  }

  const doFetch = options?.fetchImpl ?? fetch;
  let resp: Response;
  try {
    resp = await doFetch(
      `${session.base}${API_PREFIX}/auth/token?state=${encodeURIComponent(session.state)}`,
      {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(20000),
      }
    );
  } catch {
    return { done: false };
  }

  const doc = await readJsonSafe(resp);
  if (!doc) return { done: false };
  const code = typeof doc.code === 'number' ? doc.code : -1;
  if (code !== 0 && code !== 200) return { done: false };

  const tokenData = envelopeData(doc);
  const accessToken = firstString(tokenData, ['accessToken', 'access_token', 'AccessToken']);
  if (!accessToken) return { done: false };

  session.done = true;
  sessions.delete(loginId);

  try {
    const credential = await assembleOAuthCredential(session, accessToken, tokenData, doFetch);
    return { done: true, credential };
  } catch (err: unknown) {
    return { done: true, error: err instanceof Error ? err.message : String(err) };
  }
}

async function assembleOAuthCredential(
  session: OAuthSession,
  accessToken: string,
  tokenData: Record<string, unknown>,
  doFetch: typeof fetch
): Promise<PoolAccountCredential> {
  const tokenDomain = firstString(tokenData, ['domain', 'Domain']);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
  };
  if (tokenDomain) headers['X-Domain'] = tokenDomain;

  let profile: Record<string, unknown> = {};
  for (const p of [`${API_PREFIX}/account`, `${API_PREFIX}/login/account`]) {
    try {
      const r = await doFetch(`${session.base}${p}`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(15000),
      });
      const d = await readJsonSafe(r);
      if (!d) continue;
      const candidate = envelopeData(d);
      if (firstString(candidate, ['uid', 'Uid', 'userId', 'UserID'])) {
        profile = candidate;
        break;
      }
    } catch {
      // ignore profile blip
    }
  }

  // Also try fetching sub-accounts list (/v2/accounts) for full coding-copilot switch fidelity
  let rawAccounts: RawSubAccount[] | undefined;
  try {
    const r = await doFetch(`${session.base}/v2/accounts`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(15000),
    });
    const d = await readJsonSafe(r);
    const data = d ? envelopeData(d) : {};
    if (Array.isArray(data.accounts) && data.accounts.length > 0) {
      rawAccounts = data.accounts.filter((a) => a && typeof a === 'object') as RawSubAccount[];
    }
  } catch {
    // optional
  }

  const jwt = decodeJwtClaims(accessToken);
  const uid =
    firstString(profile, ['uid', 'Uid', 'userId', 'UserID']) ||
    rawAccounts?.[0]?.uid ||
    jwt.sub ||
    '';
  if (!uid) {
    throw new Error('上游未返回账号身份信息（uid），请稍后重试');
  }

  const nickname =
    firstString(profile, ['nickname', 'NickName', 'ScreenName']) ||
    rawAccounts?.[0]?.nickname ||
    jwt.nickname ||
    jwt.preferredUsername ||
    undefined;
  const uin =
    firstString(profile, ['uin', 'Uin']) ||
    rawAccounts?.[0]?.uin ||
    jwt.uin ||
    undefined;
  const enterpriseId =
    firstString(profile, ['enterpriseId', 'EnterpriseId']) ||
    rawAccounts?.[0]?.enterpriseId ||
    jwt.enterpriseId ||
    undefined;
  const enterpriseName =
    firstString(profile, ['enterpriseName', 'EnterpriseName']) ||
    rawAccounts?.[0]?.enterpriseName ||
    undefined;
  const avatarUrl = firstString(profile, ['avatarUrl', 'AvatarUrl']) || undefined;

  let expiresAtMs = normalizeEpochMs(tokenData.expiresAt ?? tokenData.expires_at);
  if (!expiresAtMs) {
    const ttl = Number(tokenData.expiresIn ?? tokenData.expires_in ?? 0);
    if (Number.isFinite(ttl) && ttl > 0) expiresAtMs = Date.now() + ttl * 1000;
    else if (jwt.expMs) expiresAtMs = jwt.expMs;
  }

  let refreshExpiresAtMs: number | undefined =
    normalizeEpochMs(tokenData.refreshExpiresAt ?? tokenData.refresh_expires_at) || undefined;
  if (!refreshExpiresAtMs) {
    const rttl = Number(tokenData.refreshExpiresIn ?? tokenData.refresh_expires_in ?? 0);
    if (Number.isFinite(rttl) && rttl > 0) refreshExpiresAtMs = Date.now() + rttl * 1000;
  }

  const refreshToken = firstString(tokenData, ['refreshToken', 'refresh_token', 'RefreshToken']);
  const domain =
    tokenDomain ||
    firstString(profile, ['domain', 'Domain']) ||
    jwt.domain ||
    new URL(session.base).hostname;

  const id = accountIdOf({ uin, uid, nickname });
  return {
    id,
    uid,
    ...(uin ? { uin } : {}),
    ...(nickname ? { nickname } : {}),
    ...(enterpriseId ? { enterpriseId } : {}),
    ...(enterpriseName ? { enterpriseName } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
    domain,
    accessToken,
    refreshToken,
    expiresAtMs,
    ...(refreshExpiresAtMs ? { refreshExpiresAtMs } : {}),
    lastRefreshAtMs: Date.now(),
    source: 'oauth',
    ...(rawAccounts ? { rawAccounts } : {}),
  };
}
