import { decodeJwtClaims, normalizeEpochMs } from './local-discovery.js';
import { accountIdOf, knownRegionOfDomain } from './ranking.js';
import type { PoolAccountCredential } from './types.js';

export interface TransferRecord {
  access_token: string;
  refresh_token?: string;
  uid?: string;
  nickname?: string;
  email?: string;
  domain?: string;
  expiresAt?: number;
  refreshExpiresAt?: number;
  auth_raw?: {
    auth?: Record<string, unknown>;
    account?: Record<string, unknown>;
  };
  [key: string]: unknown;
}

function unwrapRecords(parsed: unknown, depth = 0): unknown[] | undefined {
  if (Array.isArray(parsed)) return parsed;
  if (!parsed || typeof parsed !== 'object') return undefined;
  const root = parsed as Record<string, unknown>;
  for (const key of ['accounts', 'data', 'records']) {
    if (Array.isArray(root[key])) return root[key] as unknown[];
  }
  if (depth >= 1) return undefined;
  for (const key of ['data', 'result']) {
    const inner = root[key];
    if (inner && typeof inner === 'object') {
      const found = unwrapRecords(inner, depth + 1);
      if (found) return found;
    }
  }
  return undefined;
}

function strOf(v: unknown): string {
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return '';
}

/** Parse a transfer JSON file compatible with dsh-connect-workbuddy & sibling tools. */
export function parseTransferJson(text: string): {
  imported: PoolAccountCredential[];
  skipped: number;
} {
  if (!text || !text.trim()) {
    throw new Error('导入文件内容为空');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err: unknown) {
    throw new Error(`JSON 格式无效: ${err instanceof Error ? err.message : String(err)}`);
  }

  const list = unwrapRecords(parsed);
  if (!list) {
    throw new Error('未识别的账号文件结构：需要 JSON 数组或包含 accounts/data/records 数组的对象');
  }

  const byId = new Map<string, PoolAccountCredential>();
  let skipped = 0;

  for (const rawItem of list) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      skipped++;
      continue;
    }
    const item = rawItem as Record<string, unknown>;
    const rawAuth =
      typeof item.auth_raw === 'object' && item.auth_raw !== null
        ? (item.auth_raw as Record<string, unknown>)
        : undefined;
    const rawAccount =
      rawAuth && typeof rawAuth.account === 'object' && rawAuth.account !== null
        ? (rawAuth.account as Record<string, unknown>)
        : rawAuth;

    const accessToken =
      strOf(item.access_token) ||
      strOf(item.accessToken) ||
      (rawAuth && typeof rawAuth.auth === 'object' && rawAuth.auth !== null
        ? strOf((rawAuth.auth as Record<string, unknown>).accessToken)
        : '');
    if (!accessToken) {
      skipped++;
      continue;
    }

    const refreshToken =
      strOf(item.refresh_token) ||
      strOf(item.refreshToken) ||
      (rawAuth && typeof rawAuth.auth === 'object' && rawAuth.auth !== null
        ? strOf((rawAuth.auth as Record<string, unknown>).refreshToken)
        : '');

    const jwt = decodeJwtClaims(accessToken);
    let domain = strOf(item.domain) || jwt.domain || '';
    if (!domain && rawAuth && typeof rawAuth.auth === 'object' && rawAuth.auth !== null) {
      domain = strOf((rawAuth.auth as Record<string, unknown>).domain);
    }
    if (!domain) domain = 'www.codebuddy.cn';

    if (knownRegionOfDomain(domain) === undefined) {
      skipped++;
      continue;
    }

    const uid = strOf(item.uid) || (rawAccount ? strOf(rawAccount.uid) : '') || jwt.sub || '';
    const uin =
      strOf(item.uin) || (rawAccount ? strOf(rawAccount.uin) : '') || jwt.uin || undefined;
    const nickname =
      strOf(item.nickname) ||
      (rawAccount ? strOf(rawAccount.nickname) : '') ||
      jwt.nickname ||
      jwt.preferredUsername ||
      undefined;
    const enterpriseId =
      strOf(item.enterpriseId) ||
      (rawAccount ? strOf(rawAccount.enterpriseId) : '') ||
      jwt.enterpriseId ||
      undefined;

    if (!uid && !uin) {
      skipped++;
      continue;
    }

    const expiresAtMs = normalizeEpochMs(item.expiresAt) || jwt.expMs || 0;
    const refreshExpiresAtMs = normalizeEpochMs(item.refreshExpiresAt) || undefined;
    const id = accountIdOf({ uin, uid, nickname });

    byId.set(id, {
      id,
      uid: uid || uin || id,
      ...(uin ? { uin } : {}),
      ...(nickname ? { nickname } : {}),
      ...(enterpriseId ? { enterpriseId } : {}),
      domain,
      accessToken,
      refreshToken,
      expiresAtMs,
      ...(refreshExpiresAtMs ? { refreshExpiresAtMs } : {}),
      lastRefreshAtMs: Date.now(),
      source: 'import',
    });
  }

  return { imported: [...byId.values()], skipped };
}

/** Serialize credentials into the standard transfer JSON array format. */
export function serializeTransferJson(credentials: readonly PoolAccountCredential[]): string {
  const records: TransferRecord[] = credentials.map((c) => ({
    access_token: c.accessToken,
    ...(c.refreshToken ? { refresh_token: c.refreshToken } : {}),
    ...(c.uid ? { uid: c.uid } : {}),
    ...(c.nickname ? { nickname: c.nickname } : {}),
    ...(c.domain ? { domain: c.domain } : {}),
    ...(c.expiresAtMs > 0 ? { expiresAt: c.expiresAtMs } : {}),
    ...(c.refreshExpiresAtMs ? { refreshExpiresAt: c.refreshExpiresAtMs } : {}),
    auth_raw: {
      auth: {
        accessToken: c.accessToken,
        refreshToken: c.refreshToken,
        expiresAt: c.expiresAtMs > 0 ? Math.floor(c.expiresAtMs / 1000) : 0,
        ...(c.refreshExpiresAtMs
          ? { refreshExpiresAt: Math.floor(c.refreshExpiresAtMs / 1000) }
          : {}),
        lastRefreshTime: Math.floor((c.lastRefreshAtMs ?? Date.now()) / 1000),
        domain: c.domain,
      },
      account: {
        uid: c.uid,
        ...(c.uin ? { uin: c.uin } : {}),
        ...(c.nickname ? { nickname: c.nickname } : {}),
        ...(c.displayName ? { displayName: c.displayName } : {}),
        ...(c.enterpriseUserName ? { enterpriseUserName: c.enterpriseUserName } : {}),
        ...(c.enterpriseId ? { enterpriseId: c.enterpriseId } : {}),
      },
    },
  }));
  return `${JSON.stringify(records, null, 2)}\n`;
}
