import { execFile } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { accountIdOf } from './ranking.js';
import { readRowsByKeyMatch, type SqliteKeyValueRow } from './sqlite-reader.js';
import type { PoolAccountCredential, RawSubAccount } from './types.js';

const execFileAsync = promisify(execFile);

const ENC_PREFIX = 'v10';
const SECRET_KEY_SUFFIX = 'new.accessToken';

const IDE_PRODUCTS = [
  'Code',
  'Code - Insiders',
  'CodeBuddy',
  'CodeBuddy CN',
  'Trae',
  'Trae CN',
  'Cursor',
  'Kiro',
  'Qoder',
];

const APP_NAME_TO_PRODUCT: Record<string, string> = {
  'visual studio code': 'Code',
  'vs code': 'Code',
  code: 'Code',
  'visual studio code insiders': 'Code - Insiders',
  'code - insiders': 'Code - Insiders',
  codebuddy: 'CodeBuddy',
  'codebuddy cn': 'CodeBuddy CN',
  trae: 'Trae',
  'trae cn': 'Trae CN',
  cursor: 'Cursor',
  kiro: 'Kiro',
  qoder: 'Qoder',
};

export function mapAppNameToProduct(appName: string): string | undefined {
  return APP_NAME_TO_PRODUCT[(appName ?? '').trim().toLowerCase()];
}

export interface JwtClaims {
  sub?: string;
  nickname?: string;
  uin?: string;
  preferredUsername?: string;
  enterpriseId?: string;
  domain?: string;
  expMs?: number;
}

/** Decode unsigned JWT payload for display/identity fallback. */
export function decodeJwtClaims(token: string): JwtClaims {
  if (!token || typeof token !== 'string') return {};
  const parts = token.split('.');
  if (parts.length < 2 || !parts[1]) return {};
  try {
    const raw = Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const payload = JSON.parse(raw) as Record<string, unknown>;
    const out: JwtClaims = {};
    if (typeof payload.sub === 'string' && payload.sub.trim()) out.sub = payload.sub.trim();
    if (typeof payload.nickname === 'string' && payload.nickname.trim()) out.nickname = payload.nickname.trim();
    if (typeof payload.uin === 'string' && payload.uin.trim()) out.uin = payload.uin.trim();
    else if (typeof payload.uin === 'number') out.uin = String(payload.uin);
    if (typeof payload.preferred_username === 'string' && payload.preferred_username.trim()) {
      out.preferredUsername = payload.preferred_username.trim();
    }
    if (typeof payload.exp === 'number' && payload.exp > 0) {
      out.expMs = payload.exp > 1e12 ? payload.exp : payload.exp * 1000;
    }
    if (typeof payload.iss === 'string' && payload.iss.trim()) {
      const iss = payload.iss.trim();
      const tail = iss.split('/').pop() ?? '';
      if (tail.startsWith('sso-')) {
        out.enterpriseId = tail.slice(4);
      }
      try {
        out.domain = new URL(iss).hostname;
      } catch {
        const m = iss.match(/https?:\/\/([^/]+)/);
        if (m?.[1]) out.domain = m[1];
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function normalizeEpochMs(val: unknown): number {
  const num = typeof val === 'number' ? val : typeof val === 'string' ? Number(val) : 0;
  if (!Number.isFinite(num) || num <= 0) return 0;
  return num > 1e12 ? Math.floor(num) : Math.floor(num * 1000);
}

/** Build a PoolAccountCredential from a raw pasted JWT accessToken (+ optional refreshToken). */
export function credentialFromManualToken(
  accessToken: string,
  refreshToken = '',
  domainHint = ''
): PoolAccountCredential | undefined {
  const trimmed = accessToken.trim();
  if (!trimmed) return undefined;
  const claims = decodeJwtClaims(trimmed);
  const uid = claims.sub || claims.uin || claims.preferredUsername || '';
  if (!uid) {
    throw new Error('无法从该 Token 解析出账号身份（sub/uin），请确认粘贴的是有效的 CodeBuddy JWT AccessToken');
  }
  const nickname = claims.nickname || claims.preferredUsername;
  const domain = domainHint.trim() || claims.domain || 'www.codebuddy.cn';
  const id = accountIdOf({ uin: claims.uin, uid, nickname });
  return {
    id,
    uid,
    ...(claims.uin ? { uin: claims.uin } : {}),
    ...(nickname ? { nickname } : {}),
    ...(claims.enterpriseId ? { enterpriseId: claims.enterpriseId } : {}),
    domain,
    accessToken: trimmed,
    refreshToken: refreshToken.trim(),
    expiresAtMs: claims.expMs ?? 0,
    lastRefreshAtMs: Date.now(),
    source: 'manual',
  };
}

/** Parse a desktop or IDE session JSON object into a PoolAccountCredential. */
export function parseSessionObject(
  rawObj: unknown,
  source: PoolAccountCredential['source']
): PoolAccountCredential | undefined {
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) return undefined;
  const doc = rawObj as Record<string, unknown>;
  const auth =
    typeof doc.auth === 'object' && doc.auth !== null
      ? (doc.auth as Record<string, unknown>)
      : doc;
  const account =
    typeof doc.account === 'object' && doc.account !== null
      ? (doc.account as Record<string, unknown>)
      : doc;

  // Reject desktop encrypted field wrappers if present without plaintext
  if (typeof auth.accessToken === 'object' && auth.accessToken !== null) {
    return undefined;
  }

  let accessToken =
    typeof auth.accessToken === 'string'
      ? auth.accessToken.trim()
      : typeof doc.token === 'string'
        ? doc.token.trim()
        : '';
  // Old coding-copilot format sometimes prefixed `${uid}+${jwt}` on root accessToken
  if (accessToken.includes('+') && typeof doc.token === 'string' && doc.token.trim()) {
    accessToken = doc.token.trim();
  } else if (accessToken.includes('+')) {
    const plusIdx = accessToken.indexOf('+');
    const after = accessToken.slice(plusIdx + 1);
    if (after.startsWith('eyJ')) accessToken = after;
  }
  if (!accessToken) return undefined;

  const refreshToken =
    typeof auth.refreshToken === 'string'
      ? auth.refreshToken.trim()
      : typeof doc.refreshToken === 'string'
        ? doc.refreshToken.trim()
        : '';

  const claims = decodeJwtClaims(accessToken);
  const uid =
    (typeof account.uid === 'string' && account.uid.trim()) ||
    (typeof account.id === 'string' && account.id.trim()) ||
    claims.sub ||
    '';
  const uin =
    (typeof account.uin === 'string' && account.uin.trim()) ||
    (typeof account.uin === 'number' ? String(account.uin) : undefined) ||
    claims.uin;
  const nickname =
    (typeof account.nickname === 'string' && account.nickname.trim()) ||
    (typeof account.label === 'string' && account.label.trim()) ||
    claims.nickname ||
    claims.preferredUsername;
  if (!uid && !uin) return undefined;

  const displayName =
    typeof account.displayName === 'string' && account.displayName.trim()
      ? account.displayName.trim()
      : undefined;
  const enterpriseUserName =
    typeof account.enterpriseUserName === 'string' && account.enterpriseUserName.trim()
      ? account.enterpriseUserName.trim()
      : undefined;
  const enterpriseId =
    (typeof account.enterpriseId === 'string' && account.enterpriseId.trim()) ||
    claims.enterpriseId ||
    undefined;
  const enterpriseName =
    typeof account.enterpriseName === 'string' && account.enterpriseName.trim()
      ? account.enterpriseName.trim()
      : undefined;
  const avatarUrl =
    typeof account.avatarUrl === 'string' && account.avatarUrl.trim()
      ? account.avatarUrl.trim()
      : undefined;
  const domain =
    (typeof auth.domain === 'string' && auth.domain.trim()) ||
    (typeof doc.domain === 'string' && doc.domain.trim()) ||
    claims.domain ||
    'www.codebuddy.cn';

  const expiresAtMs =
    normalizeEpochMs(auth.expiresAt ?? doc.expiresAt) || claims.expMs || 0;
  const refreshExpiresAtMs = normalizeEpochMs(auth.refreshExpiresAt) || undefined;
  const lastRefreshAtMs = normalizeEpochMs(auth.lastRefreshTime) || undefined;

  const rawAccounts: RawSubAccount[] | undefined = Array.isArray(doc.accounts)
    ? (doc.accounts.filter((a) => a && typeof a === 'object') as RawSubAccount[])
    : undefined;

  const id = accountIdOf({ uin, uid, nickname: displayName ?? enterpriseUserName ?? nickname });
  return {
    id,
    uid: uid || uin || id,
    ...(uin ? { uin } : {}),
    ...(nickname ? { nickname } : {}),
    ...(displayName ? { displayName } : {}),
    ...(enterpriseUserName ? { enterpriseUserName } : {}),
    ...(enterpriseId ? { enterpriseId } : {}),
    ...(enterpriseName ? { enterpriseName } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
    domain,
    accessToken,
    refreshToken,
    expiresAtMs,
    ...(refreshExpiresAtMs ? { refreshExpiresAtMs } : {}),
    ...(lastRefreshAtMs ? { lastRefreshAtMs } : {}),
    source,
    ...(rawAccounts && rawAccounts.length > 0 ? { rawAccounts } : {}),
  };
}

function fileMtime(p: string): number {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

interface IdeHostCandidate {
  label: string;
  dbPath: string;
  localStatePath?: string;
  keychainService?: string;
  keychainAccount?: string;
}

function listIdeHosts(preferredProduct?: string): IdeHostCandidate[] {
  let raw: IdeHostCandidate[] = [];
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    raw = IDE_PRODUCTS.map((app) => ({
      label: app,
      dbPath: path.join(appData, app, 'User', 'globalStorage', 'state.vscdb'),
      localStatePath: path.join(appData, app, 'Local State'),
    }));
  } else if (process.platform === 'darwin') {
    const base = path.join(os.homedir(), 'Library', 'Application Support');
    raw = IDE_PRODUCTS.map((app) => ({
      label: app,
      dbPath: path.join(base, app, 'User', 'globalStorage', 'state.vscdb'),
      keychainService: `${app} Safe Storage`,
      keychainAccount: `${app} Key`,
    }));
  } else {
    return [];
  }

  const pref = preferredProduct?.toLowerCase();
  return raw.sort((a, b) => {
    if (pref) {
      const pa = a.label.toLowerCase() === pref ? 1 : 0;
      const pb = b.label.toLowerCase() === pref ? 1 : 0;
      if (pa !== pb) return pb - pa;
    }
    const ta = Math.max(fileMtime(a.dbPath), fileMtime(`${a.dbPath}-wal`));
    const tb = Math.max(fileMtime(b.dbPath), fileMtime(`${b.dbPath}-wal`));
    return tb - ta;
  });
}

function readSecretRowsFromVscdb(dbPath: string): SqliteKeyValueRow[] {
  if (!fs.existsSync(dbPath)) return [];
  try {
    // Try built-in node:sqlite if available in newer Electron/Node runtimes
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('node:sqlite') as {
      DatabaseSync: new (
        p: string,
        opts: { readOnly: boolean }
      ) => {
        prepare: (sql: string) => { all: () => Array<{ key?: string; value?: string }> };
        close?: () => void;
      };
    };
    const db = new mod.DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare(`SELECT key, value FROM ItemTable WHERE key LIKE '%new.accessToken%' ORDER BY rowid`)
        .all();
      if (rows && rows.length > 0) {
        return rows
          .filter((r) => typeof r.key === 'string' && typeof r.value === 'string')
          .map((r) => ({ key: String(r.key), value: String(r.value) }));
      }
    } finally {
      db.close?.();
    }
  } catch {
    // Fallback to pure TypeScript WAL-aware B-tree reader
  }
  return readRowsByKeyMatch(dbPath, (k) => k.includes(SECRET_KEY_SUFFIX));
}

function powershellExe(): string {
  const root = process.env.SystemRoot || 'C:\\Windows';
  const full = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fs.existsSync(full) ? full : 'powershell.exe';
}

async function readWindowsSafeStorageKey(localStatePath: string): Promise<Buffer | undefined> {
  if (!localStatePath || !fs.existsSync(localStatePath)) return undefined;
  let protectedKey: Buffer;
  try {
    const state = JSON.parse(fs.readFileSync(localStatePath, 'utf8')) as {
      os_crypt?: { encrypted_key?: string };
    };
    const b64 = state?.os_crypt?.encrypted_key;
    if (!b64) return undefined;
    const raw = Buffer.from(b64, 'base64');
    const dpapiPrefix = Buffer.from('DPAPI', 'ascii');
    protectedKey = raw.subarray(0, 5).equals(dpapiPrefix) ? raw.subarray(5) : raw;
  } catch {
    return undefined;
  }

  const script = [
    "$ErrorActionPreference='Stop'",
    'Add-Type -AssemblyName System.Security',
    `$b=[Convert]::FromBase64String('${protectedKey.toString('base64')}')`,
    '$k=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($k))',
  ].join(';');
  try {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const { stdout } = await execFileAsync(
      powershellExe(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { timeout: 30000 }
    );
    const key = Buffer.from(String(stdout).trim(), 'base64');
    return key.length > 0 ? key : undefined;
  } catch {
    return undefined;
  }
}

async function readMacSafeStorageKey(
  service: string,
  account: string
): Promise<{ key?: Buffer; denied?: boolean }> {
  try {
    const { stdout } = await execFileAsync(
      'security',
      ['find-generic-password', '-s', service, '-a', account, '-w'],
      { timeout: 120000 }
    );
    const pw = String(stdout).trim();
    if (!pw) return {};
    return { key: crypto.pbkdf2Sync(pw, 'saltysalt', 1003, 16, 'sha1') };
  } catch (err: unknown) {
    const code = (err as { code?: number | string })?.code;
    if (code === 44 || code === '44') return {};
    return { denied: true };
  }
}

function decryptElectronSafeStorage(enc: Buffer, key: Buffer): string | undefined {
  if (enc.subarray(0, 3).toString('ascii') !== ENC_PREFIX) return undefined;
  if (process.platform === 'win32') {
    if (enc.length <= 3 + 12 + 16) return undefined;
    try {
      const nonce = enc.subarray(3, 15);
      const tag = enc.subarray(enc.length - 16);
      const data = enc.subarray(15, enc.length - 16);
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    } catch {
      return undefined;
    }
  } else {
    if (enc.length <= 3 + 16) return undefined;
    try {
      const iv = enc.subarray(3, 19);
      const data = enc.subarray(19);
      const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    } catch {
      return undefined;
    }
  }
}

function decodeStoredBuffer(rawJson: string): Buffer | undefined {
  try {
    const parsed = JSON.parse(rawJson.trim()) as { data?: number[] };
    if (parsed && Array.isArray(parsed.data)) {
      return Buffer.from(parsed.data);
    }
  } catch {
    // ignore
  }
  return undefined;
}

/**
 * Scan local VS Code / derivative IDEs (`state.vscdb`) for logged-in CodeBuddy sessions,
 * reconstructing chunked `_refresh_token` and `_accounts` keys when present.
 */
export async function scanIdeSessions(
  preferredAppName?: string,
  log?: (msg: string) => void
): Promise<PoolAccountCredential[]> {
  const preferredProduct = preferredAppName ? mapAppNameToProduct(preferredAppName) : undefined;
  const hosts = listIdeHosts(preferredProduct);
  const found = new Map<string, PoolAccountCredential>();

  for (const host of hosts) {
    if (!fs.existsSync(host.dbPath)) continue;
    const rows = readSecretRowsFromVscdb(host.dbPath);
    if (rows.length === 0) continue;

    let key: Buffer | undefined;
    if (process.platform === 'win32') {
      key = await readWindowsSafeStorageKey(host.localStatePath ?? '');
    } else if (process.platform === 'darwin') {
      const res = await readMacSafeStorageKey(host.keychainService ?? '', host.keychainAccount ?? '');
      if (res.denied) {
        log?.(`[discovery] macOS Keychain access denied on ${host.label}, stopping IDE scan`);
        break;
      }
      key = res.key;
    }
    if (!key) continue;

    // Decrypt all matched rows so chunked _refresh_token / _accounts can be reassembled
    const plainByInnerKey = new Map<string, string>();
    const mainEntries: Array<{ key: string; payload: string }> = [];
    for (const row of rows) {
      const buf = decodeStoredBuffer(row.value);
      if (!buf) continue;
      const plain = decryptElectronSafeStorage(buf, key);
      if (!plain) continue;
      let innerKey = row.key;
      try {
        if (row.key.startsWith('secret://')) {
          const parsedKey = JSON.parse(row.key.slice('secret://'.length)) as { key?: string };
          if (parsedKey.key) innerKey = parsedKey.key;
        }
      } catch {
        // keep raw key
      }
      plainByInnerKey.set(innerKey, plain);
      if (innerKey.endsWith(SECRET_KEY_SUFFIX)) {
        mainEntries.push({ key: innerKey, payload: plain });
      }
    }

    // Walk newest first. Chunked secrets are keyed by the same prefix as their main payload;
    // never attach a chunk from a different account.
    for (const { key: mainKey, payload: plain } of mainEntries.reverse()) {
      try {
        const parsed = JSON.parse(plain) as Record<string, unknown>;
        const refreshToken =
          plainByInnerKey.get(`${mainKey}_refresh_token`)?.trim() ||
          (mainEntries.length === 1
            ? ([...plainByInnerKey.entries()].find(([k, v]) => k.endsWith('_refresh_token') && v.trim())?.[1] ?? '').trim()
            : '');
        if (refreshToken) {
          if (typeof parsed.auth === 'object' && parsed.auth !== null) {
            const a = parsed.auth as Record<string, unknown>;
            if (!a.refreshToken) a.refreshToken = refreshToken;
          }
          if (!parsed.refreshToken) parsed.refreshToken = refreshToken;
        }
        const accountsRaw =
          plainByInnerKey.get(`${mainKey}_accounts`)?.trim() ||
          (mainEntries.length === 1
            ? ([...plainByInnerKey.entries()].find(([k, v]) => k.endsWith('_accounts') && v.trim())?.[1] ?? '').trim()
            : '');
        if (accountsRaw) {
          try {
            const accs = JSON.parse(accountsRaw);
            if (Array.isArray(accs) && (!Array.isArray(parsed.accounts) || parsed.accounts.length === 0)) {
              parsed.accounts = accs;
            }
          } catch {
            // ignore
          }
        }
        const cred = parseSessionObject(parsed, 'ide');
        if (cred && !found.has(cred.id)) {
          found.set(cred.id, cred);
          log?.(`[discovery] Found IDE session in ${host.label}: ${cred.nickname ?? cred.uid}`);
        }
      } catch {
        // Fallback regex extraction if JSON was truncated
        const tokenMatch = plain.match(/"(?:accessToken|access_token)":"([^"]+)"/);
        const rawToken = tokenMatch?.[1]?.includes('+')
          ? tokenMatch[1].slice(tokenMatch[1].indexOf('+') + 1)
          : tokenMatch?.[1];
        if (rawToken) {
          try {
            const cred = credentialFromManualToken(rawToken);
            if (cred && !found.has(cred.id)) {
              const nick = plain.match(/"nickname":"([^"]*)"/)?.[1];
              const avatar = plain.match(/"avatarUrl":"([^"]*)"/)?.[1];
              found.set(cred.id, {
                ...cred,
                source: 'ide',
                ...(nick ? { nickname: nick } : {}),
                ...(avatar ? { avatarUrl: avatar } : {}),
              });
            }
          } catch {
            // ignore
          }
        }
      }
    }
  }

  return [...found.values()];
}

/** Platform-default directories for WorkBuddy / CodeBuddy Desktop App auth files (matches dsh-connect-workbuddy). */
export function defaultDesktopAuthDirs(): string[] {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const roaming = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return [
      path.join(local, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
      path.join(roaming, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
    ];
  }
  if (process.platform === 'darwin') {
    return [path.join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth')];
  }
  if (process.platform === 'linux') {
    const cfg = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
    const data = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
    return [
      path.join(cfg, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
      path.join(data, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
    ];
  }
  return [];
}

/** Scan WorkBuddy / CodeBuddy Desktop App `.info` files for additional local accounts. */
export async function scanDesktopAuthFiles(
  log?: (msg: string) => void
): Promise<{ credentials: PoolAccountCredential[]; encryptedSkipped: number }> {
  const dirs = defaultDesktopAuthDirs();
  const explicitFile = process.env.WORKBUDDY_AUTH_FILE?.trim();
  const candidateFiles: string[] = [];
  if (explicitFile && fs.existsSync(explicitFile)) {
    candidateFiles.push(explicitFile);
  }

  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      const entries = fs.readdirSync(dir);
      // Canonical live files first, then newest backups
      const sorted = entries
        .filter((e) => e.endsWith('.info') || e.endsWith('.json'))
        .sort((a, b) => {
          const liveA = a === 'workbuddy-desktop.info' || a === 'workbuddy-desktop-ai.info' ? 1 : 0;
          const liveB = b === 'workbuddy-desktop.info' || b === 'workbuddy-desktop-ai.info' ? 1 : 0;
          if (liveA !== liveB) return liveB - liveA;
          return fileMtime(path.join(dir, b)) - fileMtime(path.join(dir, a));
        });
      for (const name of sorted) {
        candidateFiles.push(path.join(dir, name));
      }
    } catch {
      // ignore unreadable directory
    }
  }

  const found = new Map<string, PoolAccountCredential>();
  let encryptedSkipped = 0;

  for (const filePath of candidateFiles) {
    try {
      const text = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const auth = (parsed.auth as Record<string, unknown> | undefined) ?? parsed;
      if (
        typeof auth.accessToken === 'object' &&
        auth.accessToken !== null &&
        (auth.accessToken as Record<string, unknown>).$wbEncrypted === 1
      ) {
        encryptedSkipped++;
        continue;
      }
      const cred = parseSessionObject(parsed, 'desktop');
      if (!cred) continue;
      const existing = found.get(cred.id);
      if (!existing || (cred.lastRefreshAtMs ?? 0) > (existing.lastRefreshAtMs ?? 0)) {
        found.set(cred.id, cred);
        log?.(`[discovery] Found desktop auth file account: ${cred.nickname ?? cred.uid}`);
      }
    } catch {
      // ignore malformed file
    }
  }

  return { credentials: [...found.values()], encryptedSkipped };
}
