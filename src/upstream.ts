import { randomUUID } from 'node:crypto';
import {
  CREDIT_SOON_MS,
  localDayKey,
  monthlyAtRiskOf,
  regionOfDomain,
} from './ranking.js';
import type {
  AccountCredits,
  CheckinInfo,
  CreditPackage,
  GrowthStreakInfo,
  MonthlyActiveMapInfo,
  PoolAccountCredential,
  TravelInfo,
} from './types.js';

const CN_CHAT_BASE = 'https://copilot.tencent.com';
const CN_BILLING_BASE = 'https://www.codebuddy.cn';
const CN_TRAVEL_BASE = 'https://www.workbuddy.cn';
const GLOBAL_DEFAULT_BASE = 'https://www.workbuddy.ai';

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const JSON_TIMEOUT_MS = 25000;
const SAFE_CODE_RE = /^[A-Za-z0-9_.-]{1,64}$/;

export interface ActiveCheckinModel {
  id: string;
  label: string;
  multiplier: number;
}

export interface ActiveCheckinResult {
  ok: boolean;
  model?: string;
  message?: string;
}

interface RawModelInput {
  id: string;
  label: string;
  multiplier?: number;
}

function firstStringOf(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function numericCostOf(obj: Record<string, unknown>, fallback: number): number {
  for (const key of ['multiplier', 'creditMultiplier', 'price', 'cost', 'creditCost', 'rate']) {
    const value = obj[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
    if (typeof value === 'string') {
      const parsed = Number.parseFloat(value);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return fallback;
}

function isLightweightModel(id: string): boolean {
  return !/(reason|thinking|r1|ultra|max|opus|o3|large)/i.test(id);
}

function supportsLowEffort(id: string): boolean {
  return !/^hy4/i.test(id);
}

function collectRawModels(node: unknown, out: RawModelInput[], depth = 0): void {
  if (!node || depth > 5) return;
  if (Array.isArray(node)) {
    for (const item of node) collectRawModels(item, out, depth + 1);
    return;
  }
  if (typeof node !== 'object') return;
  const obj = node as Record<string, unknown>;
  const id = firstStringOf(obj, ['id', 'model', 'modelId', 'name', 'key']);
  if (id && /^[a-z0-9][a-z0-9._\/-]{1,80}$/i.test(id)) {
    out.push({
      id,
      label: firstStringOf(obj, ['label', 'displayName', 'name']) ?? id,
      multiplier: numericCostOf(obj, Number.POSITIVE_INFINITY),
    });
  }
  for (const [key, value] of Object.entries(obj)) {
    if (/model/i.test(key) || key === 'data') collectRawModels(value, out, depth + 1);
  }
}

function normalizeHeatmapDate(raw: string, dayOfMonth: string): string | undefined {
  const full = raw.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (full) {
    return `${full[1]}-${full[2]!.padStart(2, '0')}-${full[3]!.padStart(2, '0')}`;
  }
  const monthDay = raw.trim().match(/^(\d{1,2})[.\-/](\d{1,2})$/);
  if (monthDay) {
    const now = new Date();
    const month = Number(monthDay[1]);
    const day = Number(monthDay[2]);
    if (month === now.getMonth() + 1) {
      return `${now.getFullYear()}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
    return undefined;
  }
  if (/^\d{1,2}$/.test(raw.trim())) return String(Number(raw.trim()));
  return dayOfMonth;
}

export function activeDatesFromHeatmap(
  data: Record<string, unknown>,
  todayKey: string,
  dayOfMonth: string
): { activeDates: string[]; todayActive: boolean } | undefined {
  const cells = data.cells;
  if (!Array.isArray(cells)) return undefined;

  const dates = new Set<string>();
  for (const cell of cells) {
    if (!cell || typeof cell !== 'object') continue;
    const obj = cell as Record<string, unknown>;
    const score = Number(obj.score ?? obj.value ?? obj.count ?? 0);
    if (!Number.isFinite(score) || score <= 0) continue;
    const raw = firstStringOf(obj, ['date', 'day', 'date_str', 'target_date']);
    if (!raw) continue;
    const normalized = normalizeHeatmapDate(raw, dayOfMonth);
    if (normalized) dates.add(normalized);
  }

  const todayRaw =
    typeof data.today === 'string' || typeof data.today === 'number'
      ? String(data.today)
      : todayKey;
  const today = normalizeHeatmapDate(todayRaw, dayOfMonth) ?? todayKey;
  return {
    activeDates: [...dates].sort(),
    todayActive: dates.has(today) || dates.has(dayOfMonth),
  };
}

function collectActiveDates(value: unknown, out: Set<string>, depth = 0): void {
  if (!value || depth > 6) return;
  if (Array.isArray(value)) {
    for (const item of value) collectActiveDates(item, out, depth + 1);
    return;
  }
  if (typeof value === 'string') {
    const match = value.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    if (match) {
      out.add(`${match[1]}-${match[2]!.padStart(2, '0')}-${match[3]!.padStart(2, '0')}`);
    } else if (/^\d{1,2}$/.test(value.trim())) {
      out.add(String(Number(value.trim())));
    }
    return;
  }
  if (typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const dateMatch = key.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    if (dateMatch && (item === true || (typeof item === 'number' && item > 0))) {
      out.add(`${dateMatch[1]}-${dateMatch[2]!.padStart(2, '0')}-${dateMatch[3]!.padStart(2, '0')}`);
    }
    if (/date|day|active|checkin|calendar|map|record/i.test(key)) {
      collectActiveDates(item, out, depth + 1);
    }
  }
}

const FALLBACK_ACTIVE_CHECKIN_MODELS: ActiveCheckinModel[] = [
  { id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash', multiplier: 0.1 },
  { id: 'glm-5.4', label: 'GLM 5.4', multiplier: 0.2 },
  { id: 'kimi-k2.8-preview', label: 'Kimi K2.8 Preview', multiplier: 0.3 },
];

export class UpstreamAuthError extends Error {
  readonly code = 'UPSTREAM_AUTH_REJECTED';
  constructor(message: string) {
    super(message);
    this.name = 'UpstreamAuthError';
  }
}

export function isUpstreamAuthError(err: unknown): err is UpstreamAuthError {
  return (
    err instanceof UpstreamAuthError ||
    (typeof err === 'object' &&
      err !== null &&
      (err as { code?: unknown }).code === 'UPSTREAM_AUTH_REJECTED')
  );
}

const ALLOWED_CN_SUFFIXES = [
  'copilot.tencent.com',
  'tencentbuddy.com',
  'workbuddy.cn',
  'codebuddy.cn',
];

/** Validate optional custom CN gateway host (HTTPS + allowed brand domains only). */
export function resolveCnGatewayOverride(raw?: string): string | undefined {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('自定义 CN 网关不是合法 URL，需形如 https://wb.tencentbuddy.com');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('自定义 CN 网关仅允许 https:// 协议，拒绝明文传输凭据');
  }
  const host = parsed.hostname.toLowerCase();
  const ok = ALLOWED_CN_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
  if (!ok) {
    throw new Error(
      `不支持的 CN 网关域名 ${host}，仅允许 ${ALLOWED_CN_SUFFIXES.join(' / ')} 及其子域`
    );
  }
  return `${parsed.protocol}//${parsed.host}`;
}

export function globalGatewayOf(domain: string): string {
  const lowered = (domain ?? '').trim().toLowerCase();
  if (lowered === 'codebuddy.ai' || lowered.endsWith('.codebuddy.ai')) {
    return 'https://www.codebuddy.ai';
  }
  return GLOBAL_DEFAULT_BASE;
}

export function billingBaseOf(cred: PoolAccountCredential, cnOverride?: string): string {
  if (regionOfDomain(cred.domain) === 'global') {
    return globalGatewayOf(cred.domain);
  }
  return cnOverride || CN_BILLING_BASE;
}

export function growthHostCandidates(cred: PoolAccountCredential, cnOverride?: string): string[] {
  if (regionOfDomain(cred.domain) === 'global') {
    return [globalGatewayOf(cred.domain)];
  }
  const list = cnOverride
    ? [cnOverride, CN_TRAVEL_BASE, CN_BILLING_BASE, CN_CHAT_BASE]
    : [CN_TRAVEL_BASE, CN_BILLING_BASE, CN_CHAT_BASE];
  return [...new Set(list)];
}

export function chatBaseOf(cred: PoolAccountCredential, cnOverride?: string): string {
  if (regionOfDomain(cred.domain) === 'global') {
    return globalGatewayOf(cred.domain);
  }
  return cnOverride || CN_CHAT_BASE;
}

function buildBillingHeaders(cred: PoolAccountCredential, originBase: string): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${cred.accessToken}`,
    Accept: 'application/json, text/plain, */*',
    'Content-Type': 'application/json',
    'User-Agent': BROWSER_UA,
    'X-Requested-With': 'XMLHttpRequest',
    'X-CodeBuddy-Request': '1',
    'X-Client-Platform': 'web',
    Origin: originBase,
    Referer: `${originBase}/`,
  };
  if (cred.uid) headers['X-User-Id'] = cred.uid;
  if (cred.enterpriseId) {
    headers['X-Enterprise-Id'] = cred.enterpriseId;
    headers['X-Tenant-Id'] = cred.enterpriseId;
  }
  if (cred.domain) headers['X-Domain'] = cred.domain;
  return headers;
}

function formatDateTimeLocal(date: Date): string {
  const p = (n: number, len = 2) => String(n).padStart(len, '0');
  return (
    `${p(date.getFullYear(), 4)}-${p(date.getMonth() + 1)}-${p(date.getDate())} ` +
    `${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`
  );
}

function parseDateTimeMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && raw > 1e12) return raw;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const s = raw.trim();
    const parsed = Date.parse(s.includes('T') ? s : s.replace(' ', 'T'));
    if (!Number.isNaN(parsed)) return parsed;
  }
  return undefined;
}

export interface RefreshTokenOutcome {
  accessToken: string;
  refreshToken?: string;
  expiresInSec?: number;
  domain?: string;
}

export interface EnsureBuddyOutcome {
  hasBuddy: boolean;
  buddyName?: string;
  instanceId?: number | string;
  /** Actions performed during this ensure run (e.g. claimed first buddy, opened box, switched) */
  actions: string[];
  /** Credits gained from claiming completed growth tasks along the way */
  taskCreditsGained: number;
  /** Hint when the account still cannot get a Buddy yet (e.g. unfinished beginner task) */
  blockedHint?: string;
}

export interface UpstreamClientOptions {
  cnGatewayOverride?: () => string | undefined;
  fetchImpl?: typeof fetch;
}

export class CodeBuddyUpstreamClient {
  private readonly doFetch: typeof fetch;
  private readonly cnOverrideOf: () => string | undefined;

  constructor(options: UpstreamClientOptions = {}) {
    this.doFetch = options.fetchImpl ?? fetch;
    this.cnOverrideOf = options.cnGatewayOverride ?? (() => undefined);
  }

  private checkAuthRejection(status: number, bodyObj?: Record<string, unknown>): void {
    const code = typeof bodyObj?.code === 'number' ? bodyObj.code : undefined;
    const msg = typeof bodyObj?.msg === 'string' ? bodyObj.msg : '';
    // Note: HTTP 403 is NOT treated as auth expiry because WorkBuddy travel/activity
    // APIs return HTTP 403 for business states like `no unclaimed travel` or `no active buddy`.
    if (status === 401 || code === 12153 || /session not found|session revoked/i.test(msg)) {
      throw new UpstreamAuthError(msg || `登录凭据已失效 (HTTP ${status})`);
    }
  }

  /** Refresh accessToken via refreshToken. */
  async refreshToken(cred: PoolAccountCredential): Promise<RefreshTokenOutcome> {
    if (!cred.refreshToken) {
      throw new UpstreamAuthError('该账号未保存 refreshToken，无法自动续期，请重新登录');
    }
    const base = chatBaseOf(cred, this.cnOverrideOf());
    const headers: Record<string, string> = {
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
      'X-Refresh-Token': cred.refreshToken,
      Authorization: `Bearer ${cred.accessToken}`,
    };
    if (cred.uid) headers['X-User-Id'] = cred.uid;
    if (cred.domain) headers['X-Domain'] = cred.domain;

    const resp = await this.doFetch(`${base}/v2/plugin/auth/token/refresh`, {
      method: 'POST',
      headers,
      body: '{}',
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    });

    const json = (await resp.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    if (resp.status === 401 || resp.status === 403) {
      throw new UpstreamAuthError(`刷新令牌已被上游拒绝 (HTTP ${resp.status})`);
    }
    this.checkAuthRejection(resp.status, json);
    if (!resp.ok || (typeof json?.code === 'number' && json.code !== 0)) {
      throw new Error(`Token 刷新失败: ${String(json?.msg ?? `HTTP ${resp.status}`)}`);
    }

    const data =
      typeof json?.data === 'object' && json.data !== null
        ? (json.data as Record<string, unknown>)
        : {};
    const accessToken = typeof data.accessToken === 'string' ? data.accessToken.trim() : '';
    if (!accessToken) {
      throw new Error('Token 刷新响应缺少 accessToken');
    }
    const outcome: RefreshTokenOutcome = { accessToken };
    if (typeof data.refreshToken === 'string' && data.refreshToken.trim()) {
      outcome.refreshToken = data.refreshToken.trim();
    }
    if (typeof data.expiresIn === 'number' && data.expiresIn > 0) {
      outcome.expiresInSec = data.expiresIn;
    }
    if (typeof data.domain === 'string' && data.domain.trim()) {
      outcome.domain = data.domain.trim();
    }
    return outcome;
  }

  /** Fetch remaining credits (handles both personal packages & enterprise usage). */
  async fetchCredits(cred: PoolAccountCredential): Promise<AccountCredits> {
    if (cred.enterpriseId && cred.enterpriseId.trim() !== '') {
      return this.fetchEnterpriseCredits(cred);
    }

    const base = billingBaseOf(cred, this.cnOverrideOf());
    const now = new Date();
    const nowMs = now.getTime();
    const body = JSON.stringify({
      PageNumber: 1,
      PageSize: 100,
      ProductCode: 'p_tcaca',
      Status: [0, 3],
      PackageEndTimeRangeBegin: formatDateTimeLocal(now),
      PackageEndTimeRangeEnd: formatDateTimeLocal(
        new Date(nowMs + 365 * 101 * 24 * 3600 * 1000)
      ),
    });

    let resp: Response | undefined;
    let json: Record<string, unknown> | undefined;
    for (const apiPath of ['/v2/billing/meter/get-user-resource', '/billing/meter/get-user-resource']) {
      resp = await this.doFetch(`${base}${apiPath}`, {
        method: 'POST',
        headers: buildBillingHeaders(cred, base),
        body,
        signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
      });
      json = (await resp.json().catch(() => undefined)) as Record<string, unknown> | undefined;
      this.checkAuthRejection(resp.status, json);
      if (resp.status === 404) continue;
      break;
    }

    if (!resp || !resp.ok || (typeof json?.code === 'number' && json.code !== 0)) {
      throw new Error(`积分查询失败: ${String(json?.msg ?? `HTTP ${resp?.status ?? 0}`)}`);
    }

    const dataWrapper = (json?.data as Record<string, unknown> | undefined) ?? {};
    const responseObj = (dataWrapper.Response as Record<string, unknown> | undefined) ?? {};
    const innerData = (responseObj.Data as Record<string, unknown> | undefined) ?? {};
    const rawAccounts = Array.isArray(innerData.Accounts) ? innerData.Accounts : [];

    let total = 0;
    let expiringSoon = 0;
    let nearestExpiryMs: number | undefined;
    const packages: CreditPackage[] = [];

    for (const item of rawAccounts) {
      if (!item || typeof item !== 'object') continue;
      const a = item as Record<string, unknown>;
      const numField = (k: string): number => (typeof a[k] === 'number' ? (a[k] as number) : 0);
      const preciseField = (k: string): number => {
        const raw = a[`${k}Precise`];
        if (typeof raw === 'string' && raw !== '') {
          const v = Number.parseFloat(raw);
          if (Number.isFinite(v)) return v;
        }
        if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
        return numField(k);
      };

      const monthly = numField('CapacityType') === 4;
      const size = preciseField('CycleCapacitySize') || preciseField('CapacitySize');
      const hasCycle =
        a.CycleCapacityRemain !== undefined || a.CycleCapacityRemainPrecise !== undefined;
      const remain = Math.max(
        0,
        hasCycle ? preciseField('CycleCapacityRemain') : preciseField('CapacityRemain')
      );

      const cycleEndMs = parseDateTimeMs(a.CycleEndTime);
      const expiresAtMs = monthly ? undefined : parseDateTimeMs(a.ExpiredTime) ?? cycleEndMs;
      const refreshAtMs = monthly && cycleEndMs !== undefined ? cycleEndMs + 1000 : undefined;

      if (!monthly && (remain <= 0 || (expiresAtMs !== undefined && expiresAtMs <= nowMs))) {
        continue;
      }

      total += remain;
      if (expiresAtMs !== undefined) {
        if (nearestExpiryMs === undefined || expiresAtMs < nearestExpiryMs) {
          nearestExpiryMs = expiresAtMs;
        }
        if (expiresAtMs - nowMs <= CREDIT_SOON_MS) {
          expiringSoon += remain;
        }
      }

      packages.push({
        packageName: typeof a.PackageName === 'string' && a.PackageName ? a.PackageName : '积分包',
        remain: Math.round(remain * 100) / 100,
        size: Math.round(size * 100) / 100,
        monthly,
        ...(refreshAtMs !== undefined ? { refreshAtMs } : {}),
        ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
      });
    }

    packages.sort((x, y) => {
      const dx = x.expiresAtMs ?? x.refreshAtMs ?? Number.POSITIVE_INFINITY;
      const dy = y.expiresAtMs ?? y.refreshAtMs ?? Number.POSITIVE_INFINITY;
      return dx - dy;
    });

    const resetting = monthlyAtRiskOf(packages, nowMs, false);
    return {
      total: Math.round(total * 100) / 100,
      packages,
      expiringSoon: Math.round(expiringSoon * 100) / 100,
      ...(nearestExpiryMs !== undefined ? { nearestExpiryMs } : {}),
      ...(resetting.amount > 0
        ? { resettingSoon: Math.round(resetting.amount * 100) / 100 }
        : {}),
      ...(resetting.earliestMs !== undefined ? { nearestResetMs: resetting.earliestMs } : {}),
      updatedAtMs: nowMs,
    };
  }

  private async fetchEnterpriseCredits(cred: PoolAccountCredential): Promise<AccountCredits> {
    const base = billingBaseOf(cred, this.cnOverrideOf());
    const nowMs = Date.now();
    const resp = await this.doFetch(`${base}/billing/meter/get-enterprise-user-usage`, {
      method: 'POST',
      headers: buildBillingHeaders(cred, base),
      body: '{}',
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    });
    const json = (await resp.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    this.checkAuthRejection(resp.status, json);
    if (!resp.ok || (typeof json?.code === 'number' && json.code !== 0)) {
      throw new Error(`企业额度查询失败: ${String(json?.msg ?? `HTTP ${resp.status}`)}`);
    }

    const wrapper = (json?.data as Record<string, unknown> | undefined) ?? {};
    const inner =
      typeof wrapper.Data === 'object' && wrapper.Data !== null
        ? (wrapper.Data as Record<string, unknown>)
        : wrapper;
    const limit = typeof inner.limitNum === 'number' ? inner.limitNum : undefined;
    const used = typeof inner.credit === 'number' ? inner.credit : undefined;
    if (limit === undefined || used === undefined) {
      throw new Error('企业额度接口未返回可解析的配额数据');
    }
    const remain = Math.round(Math.max(0, limit - used) * 100) / 100;
    const refreshAtMs = parseDateTimeMs(inner.cycleResetTime);
    return {
      total: remain,
      packages: [
        {
          packageName: '企业配额积分',
          remain,
          size: limit,
          monthly: true,
          ...(refreshAtMs !== undefined ? { refreshAtMs } : {}),
        },
      ],
      expiringSoon: 0,
      updatedAtMs: nowMs,
    };
  }

  /** Read today's check-in status (read-only, idempotent). */
  async fetchCheckinStatus(cred: PoolAccountCredential): Promise<CheckinInfo> {
    const nowMs = Date.now();
    const today = localDayKey(nowMs);
    if (cred.enterpriseId && cred.enterpriseId.trim() !== '') {
      return { state: 'enterprise', checkedDay: today, updatedAtMs: nowMs };
    }
    if (regionOfDomain(cred.domain) !== 'cn') {
      return { state: 'unsupported', checkedDay: today, updatedAtMs: nowMs };
    }

    const base = billingBaseOf(cred, this.cnOverrideOf());
    for (const apiPath of [
      '/v2/billing/meter/checkin-activity-status',
      '/billing/meter/checkin-status',
    ]) {
      const resp = await this.doFetch(`${base}${apiPath}`, {
        method: 'POST',
        headers: buildBillingHeaders(cred, base),
        body: '{}',
        signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
      });
      const json = (await resp.json().catch(() => undefined)) as Record<string, unknown> | undefined;
      this.checkAuthRejection(resp.status, json);
      if (resp.status === 404) continue;
      if (json?.code === 10001) {
        return { state: 'claimed', checkedDay: today, updatedAtMs: nowMs };
      }
      if (!resp.ok || (typeof json?.code === 'number' && json.code !== 0)) {
        return {
          state: 'error',
          error: String(json?.msg ?? `HTTP ${resp.status}`),
          updatedAtMs: nowMs,
        };
      }
      const data = (json?.data as Record<string, unknown> | undefined) ?? {};
      const claimed = data.today_checked_in === true;
      return {
        state: claimed ? 'claimed' : 'unclaimed',
        ...(typeof data.streak_days === 'number' ? { streakDays: data.streak_days } : {}),
        ...(typeof data.today_credit === 'number' ? { todayCredit: data.today_credit } : {}),
        ...(typeof data.daily_credit === 'number' ? { dailyCredit: data.daily_credit } : {}),
        checkedDay: today,
        updatedAtMs: nowMs,
      };
    }
    return { state: 'error', error: '签到状态接口不可达 (404)', updatedAtMs: nowMs };
  }

  /** Claim daily check-in reward (checks status first for strict idempotency). */
  async ensureDailyCheckin(
    cred: PoolAccountCredential
  ): Promise<{ info: CheckinInfo; freshlyClaimed: boolean }> {
    const status = await this.fetchCheckinStatus(cred);
    if (status.state !== 'unclaimed') {
      return { info: status, freshlyClaimed: false };
    }

    const base = billingBaseOf(cred, this.cnOverrideOf());
    const nowMs = Date.now();
    const today = localDayKey(nowMs);

    for (const apiPath of ['/v2/billing/meter/daily-checkin', '/billing/meter/daily-checkin']) {
      const resp = await this.doFetch(`${base}${apiPath}`, {
        method: 'POST',
        headers: buildBillingHeaders(cred, base),
        body: '{}',
        signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
      });
      const json = (await resp.json().catch(() => undefined)) as Record<string, unknown> | undefined;
      this.checkAuthRejection(resp.status, json);
      if (resp.status === 404) continue;

      if (json?.code === 10001) {
        return {
          info: { ...status, state: 'claimed', checkedDay: today, updatedAtMs: nowMs },
          freshlyClaimed: false,
        };
      }
      if (!resp.ok || json?.code !== 0) {
        return {
          info: {
            state: 'error',
            error: String(json?.msg ?? `HTTP ${resp.status}`),
            updatedAtMs: nowMs,
          },
          freshlyClaimed: false,
        };
      }

      const data = (json?.data as Record<string, unknown> | undefined) ?? {};
      const credit = typeof data.credit === 'number' ? data.credit : status.todayCredit;
      const streakDays =
        typeof data.streak_days === 'number' ? data.streak_days : (status.streakDays ?? 0) + 1;
      return {
        info: {
          state: 'claimed',
          ...(credit !== undefined ? { todayCredit: credit } : {}),
          streakDays,
          checkedDay: today,
          updatedAtMs: nowMs,
        },
        freshlyClaimed: true,
      };
    }

    return {
      info: { state: 'error', error: '签到领取接口不可达 (404)', updatedAtMs: nowMs },
      freshlyClaimed: false,
    };
  }

  /**
   * Unified Growth Center API caller supporting both `/activity/growth/...` (web usercenter)
   * and `/v2/activity/growth/...` (copilot gateway) across candidate hosts.
   */
  private async callGrowthApi(
    cred: PoolAccountCredential,
    subPath: string,
    method: 'GET' | 'POST',
    body?: Record<string, unknown>,
    preferV2 = false
  ): Promise<{ httpStatus: number; code: number; msg?: string; data?: Record<string, unknown> }> {
    const cleanSub = subPath.replace(/^\/+/, '');
    const prefixes = preferV2
      ? ['/v2/activity/growth/', '/activity/growth/']
      : ['/activity/growth/', '/v2/activity/growth/'];
    const bases = growthHostCandidates(cred, this.cnOverrideOf());

    let lastStatus = 404;
    let lastMsg = 'HTTP 404';

    for (const base of bases) {
      for (const prefix of prefixes) {
        let resp: Response;
        try {
          resp = await this.doFetch(`${base}${prefix}${cleanSub}`, {
            method,
            headers: {
              ...buildBillingHeaders(cred, base),
              Referer: `${base}/profile/growth-center`,
            },
            ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
            signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
          });
        } catch (err) {
          lastMsg = err instanceof Error ? err.message : String(err);
          continue;
        }

        const json = (await resp.json().catch(() => undefined)) as
          | Record<string, unknown>
          | undefined;
        this.checkAuthRejection(resp.status, json);

        if (resp.status === 404) {
          lastStatus = 404;
          continue;
        }
        if (!json) {
          return { httpStatus: resp.status, code: resp.status, msg: `HTTP ${resp.status}` };
        }
        const code = typeof json.code === 'number' ? json.code : resp.ok ? 0 : resp.status;
        const msg =
          typeof json.msg === 'string'
            ? json.msg
            : typeof json.message === 'string'
              ? json.message
              : undefined;
        const data =
          typeof json.data === 'object' && json.data !== null && !Array.isArray(json.data)
            ? (json.data as Record<string, unknown>)
            : undefined;
        return {
          httpStatus: resp.status,
          code,
          ...(msg !== undefined ? { msg } : {}),
          ...(data !== undefined ? { data } : {}),
        };
      }
    }

    return { httpStatus: lastStatus, code: lastStatus, msg: lastMsg };
  }

  /** Inspect currently active Buddy (`GET /activity/growth/buddy/info`). */
  async fetchActiveBuddyInfo(cred: PoolAccountCredential): Promise<{
    hasActive: boolean;
    name?: string;
    instanceId?: number | string;
  }> {
    const res = await this.callGrowthApi(cred, 'buddy/info', 'GET');
    if (res.code !== 0 || !res.data) return { hasActive: false };
    const buddy =
      typeof res.data.buddy === 'object' && res.data.buddy !== null
        ? (res.data.buddy as Record<string, unknown>)
        : undefined;
    if (!buddy) return { hasActive: false };
    const instanceId =
      typeof buddy.instance_id === 'number' || typeof buddy.instance_id === 'string'
        ? buddy.instance_id
        : undefined;
    const name = typeof buddy.name === 'string' && buddy.name ? buddy.name : undefined;
    return {
      hasActive: instanceId !== undefined || Boolean(name),
      ...(name ? { name } : {}),
      ...(instanceId !== undefined ? { instanceId } : {}),
    };
  }

  /**
   * Automatically claim, open, or activate a Buddy so the account never gets stuck on `no active buddy`:
   * 1. Sign Growth Agreement if not yet agreed (`/buddy/agreement`).
   * 2. Auto-accept `not_accepted` growth tasks and claim `completed` tasks (`/tasks`, `/tasks/accept`, `/tasks/{code}/claim`) -> earns Energy, Credits & task Buddies.
   * 3. Claim starter First Buddy (`POST /buddy/first`) if account has no active Buddy yet.
   * 4. Open Buddy blind boxes if energy `affordable > 0` (`GET /buddy/quota` -> `POST /buddy/open`), ONLY when `allowOpenBox` is true (i.e. Buddy is not currently traveling!).
   * 5. If still no active Buddy, inspect owned Buddy collection (`GET /buddy/list`) and activate one (`POST /buddy/switch`).
   */
  async ensureActiveBuddy(
    cred: PoolAccountCredential,
    options?: { allowOpenBox?: boolean }
  ): Promise<EnsureBuddyOutcome> {
    const actions: string[] = [];
    let taskCreditsGained = 0;
    const allowOpenBox = options?.allowOpenBox ?? true;

    // Step 1: Check current active Buddy
    let active = await this.fetchActiveBuddyInfo(cred);

    // Step 2: Check & sign Growth Program Agreement if needed when no active Buddy
    if (!active.hasActive) {
      const agr = await this.callGrowthApi(cred, 'buddy/agreement', 'GET');
      if (agr.code === 0 && agr.data?.agreed !== true) {
        const signed = await this.callGrowthApi(cred, 'buddy/agreement', 'POST', { agree: true });
        if (signed.code === 0) {
          actions.push('签署成长计划协议');
        }
      }
    }

    // Step 3: Scan Growth Tasks — accept unaccepted tasks, claim completed ones, track first_buddy status
    let firstBuddyTaskIncompleteTitle: string | undefined;
    const tasksRes = await this.callGrowthApi(cred, 'tasks', 'GET', undefined, true);
    if (tasksRes.code === 0 && Array.isArray(tasksRes.data?.tasks)) {
      const tasks = tasksRes.data.tasks.filter(
        (t): t is Record<string, unknown> => Boolean(t && typeof t === 'object')
      );

      const toAccept = tasks
        .filter(
          (t) =>
            !t.locked &&
            t.accept_status === 'not_accepted' &&
            typeof t.task_code === 'string' &&
            SAFE_CODE_RE.test(t.task_code)
        )
        .map((t) => String(t.task_code));

      if (toAccept.length > 0) {
        const accRes = await this.callGrowthApi(cred, 'tasks/accept', 'POST', {
          task_codes: toAccept.slice(0, 20),
        });
        if (accRes.code === 0) {
          actions.push(`自动接取 ${Math.min(toAccept.length, 20)} 个成长任务`);
        }
      }

      for (const t of tasks) {
        const code = typeof t.task_code === 'string' ? t.task_code : '';
        if (!SAFE_CODE_RE.test(code) || t.locked) continue;
        const status = String(t.accept_status ?? '');
        const prog =
          typeof t.progress === 'object' && t.progress !== null
            ? (t.progress as Record<string, unknown>)
            : undefined;
        const cur = typeof prog?.current === 'number' ? prog.current : 0;
        const target = typeof prog?.target === 'number' ? prog.target : 0;
        const isDone = status === 'completed' || (target > 0 && cur >= target);

        if (code === 'first_buddy') {
          if (status !== 'claimed' && !isDone) {
            firstBuddyTaskIncompleteTitle =
              typeof t.title === 'string' && t.title ? t.title : '首只 Buddy 新手任务';
          }
          if (isDone && !active.hasActive) {
            const firstRes = await this.callGrowthApi(cred, 'buddy/first', 'POST', {});
            if (firstRes.code === 0) {
              const fb =
                typeof firstRes.data?.buddy === 'object' && firstRes.data.buddy !== null
                  ? (firstRes.data.buddy as Record<string, unknown>)
                  : undefined;
              const fbName = typeof fb?.name === 'string' && fb.name ? fb.name : '首只 Buddy';
              actions.push(`成功领养「${fbName}」`);
              active = {
                hasActive: true,
                name: fbName,
                ...(typeof fb?.instance_id === 'number' || typeof fb?.instance_id === 'string'
                  ? { instanceId: fb.instance_id }
                  : {}),
              };
            }
          }
          continue;
        }

        if (status === 'claimed' || t.claimed === true || !isDone) continue;
        const claimRes = await this.callGrowthApi(cred, `tasks/${code}/claim`, 'POST', {});
        if (claimRes.code === 0 && claimRes.data?.already_claimed !== true) {
          const cGain =
            typeof claimRes.data?.credit === 'number'
              ? claimRes.data.credit
              : typeof t.reward_credit === 'number'
                ? t.reward_credit
                : 0;
          if (cGain > 0) taskCreditsGained += cGain;
          const title = typeof t.title === 'string' && t.title ? t.title : code;
          actions.push(`领取任务「${title}」奖励${cGain > 0 ? ` +${cGain}积分` : ''}`);
        }
      }
    }

    // Step 4: If still no active Buddy, attempt POST /buddy/first directly (covers cases where tasks list didn't gate it)
    if (!active.hasActive) {
      const firstRes = await this.callGrowthApi(cred, 'buddy/first', 'POST', {});
      if (firstRes.code === 0 && firstRes.data?.buddy) {
        const fb = firstRes.data.buddy as Record<string, unknown>;
        const fbName = typeof fb?.name === 'string' && fb.name ? fb.name : '首只 Buddy';
        actions.push(`成功领养「${fbName}」`);
        active = {
          hasActive: true,
          name: fbName,
          ...(typeof fb?.instance_id === 'number' || typeof fb?.instance_id === 'string'
            ? { instanceId: fb.instance_id }
            : {}),
        };
      }
    }

    // Step 5: Check Buddy blind-box quota (`GET /buddy/quota`) & open with accumulated energy if allowed
    if (allowOpenBox) {
      const quotaRes = await this.callGrowthApi(cred, 'buddy/quota', 'GET');
      if (quotaRes.code === 0 && quotaRes.data) {
        const affordable =
          typeof quotaRes.data.affordable === 'number' ? quotaRes.data.affordable : 0;
        const maxOpen =
          typeof quotaRes.data.max_open_count === 'number' && quotaRes.data.max_open_count > 0
            ? quotaRes.data.max_open_count
            : 1;
        if (affordable > 0) {
          const count = Math.min(affordable, maxOpen);
          const openRes = await this.callGrowthApi(cred, 'buddy/open', 'POST', {
            count,
            client_token: randomUUID(),
          });
          if (openRes.code === 0) {
            let openedName = '新 Buddy';
            const results = Array.isArray(openRes.data?.results) ? openRes.data.results : [];
            const firstItem = results[0] as Record<string, unknown> | undefined;
            const tpl = firstItem?.template as Record<string, unknown> | undefined;
            if (typeof tpl?.name === 'string' && tpl.name) openedName = tpl.name;
            else if (typeof openRes.data?.buddy === 'string' && openRes.data.buddy) {
              openedName = openRes.data.buddy;
            } else if (typeof openRes.data?.name === 'string' && openRes.data.name) {
              openedName = openRes.data.name;
            }
            actions.push(`能量开启 Buddy 盲盒 ×${count}（获得「${openedName}」）`);
            active = await this.fetchActiveBuddyInfo(cred);
            if (!active.hasActive) {
              active = { hasActive: true, name: openedName };
            }
          }
        }
      }
    }

    // Step 6: If still no active Buddy, check owned Buddy list (`/buddy/list`) and switch/activate the first one!
    if (!active.hasActive) {
      const listRes = await this.callGrowthApi(cred, 'buddy/list', 'GET');
      if (listRes.code === 0 && Array.isArray(listRes.data?.buddies) && listRes.data.buddies.length > 0) {
        const buddies = listRes.data.buddies.filter(
          (b): b is Record<string, unknown> => Boolean(b && typeof b === 'object')
        );
        const current = buddies.find((b) => b.current_buddy === true || b.current_buddy === 1);
        const pick = current ?? buddies[0];
        if (pick) {
          const instId = pick.instance_id;
          const bName = typeof pick.name === 'string' && pick.name ? pick.name : 'Buddy';
          if (current) {
            active = {
              hasActive: true,
              name: bName,
              ...(typeof instId === 'number' || typeof instId === 'string'
                ? { instanceId: instId }
                : {}),
            };
          } else if (typeof instId === 'number' || typeof instId === 'string') {
            const sw = await this.callGrowthApi(cred, 'buddy/switch', 'POST', {
              instance_id: instId,
            });
            if (sw.code === 0) {
              actions.push(`已激活仓库中的「${bName}」`);
              active = { hasActive: true, name: bName, instanceId: instId };
            }
          }
        }
      }
    }

    // Re-read active buddy once if we performed adoption/open actions without name
    if (actions.length > 0 && !active.hasActive) {
      active = await this.fetchActiveBuddyInfo(cred);
    }

    const blockedHint = !active.hasActive
      ? firstBuddyTaskIncompleteTitle
        ? `尚未拥有 Buddy：需先完成新手任务「${firstBuddyTaskIncompleteTitle}」（如在客户端发送一次对话）后即可自动领养`
        : '尚未拥有可激活的 Buddy（请先完成一次对话解锁首只 Buddy 或积累 10 点能量开盒）'
      : undefined;

    return {
      hasBuddy: active.hasActive,
      ...(active.name ? { buddyName: active.name } : {}),
      ...(active.instanceId !== undefined ? { instanceId: active.instanceId } : {}),
      actions,
      taskCreditsGained,
      ...(blockedHint ? { blockedHint } : {}),
    };
  }

  /** Fetch current Buddy travel status. */
  async fetchBuddyTravelStatus(
    cred: PoolAccountCredential,
    previous?: TravelInfo
  ): Promise<TravelInfo> {
    const nowMs = Date.now();
    const res = await this.callGrowthApi(cred, 'buddy/travel/status', 'GET');
    if (res.code !== 0 || !res.data) {
      return {
        ...(previous ?? {}),
        state: 'error',
        error: res.msg ?? `HTTP ${res.code}`,
        updatedAtMs: nowMs,
      };
    }

    const d = res.data;
    const rawState = typeof d.state === 'string' ? d.state : '';
    const dailyLimitReached = d.daily_limit_reached === true;
    const recordId =
      typeof d.record_id === 'number' || typeof d.record_id === 'string'
        ? d.record_id
        : undefined;
    const loc =
      typeof d.location === 'object' && d.location !== null
        ? (d.location as Record<string, unknown>)
        : undefined;

    const departAt = typeof d.depart_at === 'number' ? d.depart_at : undefined;
    const arriveAt = typeof d.arrive_at === 'number' ? d.arrive_at : undefined;
    const serverNow =
      typeof d.server_now === 'number' && d.server_now > 0
        ? d.server_now
        : Math.floor(nowMs / 1000);
    const durationHours =
      typeof d.duration_hours === 'number' && d.duration_hours > 0
        ? d.duration_hours
        : typeof loc?.duration_hours === 'number' && loc.duration_hours > 0
          ? (loc.duration_hours as number)
          : arriveAt && departAt && arriveAt > departAt
            ? Math.round(((arriveAt - departAt) / 3600) * 10) / 10
            : undefined;
    const locationName = typeof loc?.name === 'string' ? loc.name : undefined;

    // Important: check `arrived` BEFORE `dailyLimitReached`!
    // Server sets `daily_limit_reached = true` right when today's trip departs, so when the Buddy
    // returns 1-2h later, `rawState === 'arrived'` AND `daily_limit_reached === true` simultaneously!
    let state: TravelInfo['state'];
    if (rawState === 'arrived') {
      state = 'arrived';
    } else if (rawState === 'traveling' && (!arriveAt || arriveAt > serverNow)) {
      state = 'traveling';
    } else if (rawState === 'traveling' && arriveAt && arriveAt <= serverNow) {
      state = 'arrived';
    } else if (dailyLimitReached) {
      state = 'done';
    } else if (previous?.state === 'no_buddy') {
      state = 'no_buddy';
    } else {
      state = 'idle';
    }

    return {
      state,
      ...(recordId !== undefined ? { recordId } : {}),
      ...(previous?.buddyName ? { buddyName: previous.buddyName } : {}),
      ...(previous?.buddyInstanceId !== undefined
        ? { buddyInstanceId: previous.buddyInstanceId }
        : {}),
      ...(departAt !== undefined ? { departAt } : {}),
      ...(arriveAt !== undefined ? { arriveAt } : {}),
      serverNow,
      ...(durationHours !== undefined ? { durationHours } : {}),
      ...(typeof d.reward_credit === 'number' ? { rewardCredit: d.reward_credit } : {}),
      dailyLimitReached,
      ...(locationName ? { locationName } : {}),
      ...(previous?.lastClaimCredit !== undefined ? { lastClaimCredit: previous.lastClaimCredit } : {}),
      ...(previous?.lastClaimKey !== undefined ? { lastClaimKey: previous.lastClaimKey } : {}),
      ...(previous?.lastAutoDepartDay !== undefined
        ? { lastAutoDepartDay: previous.lastAutoDepartDay }
        : {}),
      updatedAtMs: nowMs,
    };
  }

  private async fetchTravelRecordReward(
    cred: PoolAccountCredential,
    departAt?: number
  ): Promise<number | undefined> {
    try {
      const res = await this.callGrowthApi(
        cred,
        'buddy/travel/records?page=1&page_size=20',
        'GET'
      );
      if (res.code !== 0 || !res.data) return undefined;
      const records = Array.isArray(res.data.records) ? res.data.records : [];
      if (records.length === 0) return undefined;
      const matched =
        departAt !== undefined
          ? records.find(
              (r) =>
                r &&
                typeof r === 'object' &&
                (r as Record<string, unknown>).depart_at === departAt
            )
          : undefined;
      const target = (matched ?? records[0]) as Record<string, unknown> | undefined;
      return typeof target?.reward_credit === 'number' ? target.reward_credit : undefined;
    } catch {
      return undefined;
    }
  }

  /** Claim completed Buddy travel reward (supports `record_id` & `reward_credit` / `records` fallback). */
  async claimBuddyTravel(
    cred: PoolAccountCredential,
    options?: { recordId?: number | string; departAt?: number }
  ): Promise<{ claimed: boolean; credit?: number; error?: string }> {
    const payload =
      options?.recordId !== undefined ? { record_id: options.recordId } : {};
    const res = await this.callGrowthApi(cred, 'buddy/travel/claim', 'POST', payload);
    if (res.code === 0) {
      let credit =
        typeof res.data?.reward_credit === 'number'
          ? res.data.reward_credit
          : typeof res.data?.credit === 'number'
            ? res.data.credit
            : undefined;
      if (!(credit && credit > 0)) {
        credit = await this.fetchTravelRecordReward(cred, options?.departAt);
      }
      return { claimed: true, ...(credit !== undefined ? { credit } : {}) };
    }
    const msg = res.msg ?? `HTTP ${res.code}`;
    if (/no unclaimed/i.test(msg)) {
      return { claimed: false, credit: 0 };
    }
    return { claimed: false, error: msg };
  }

  /** Pick valid destination `location_id` from `/buddy/travel/config` (fallback to 1). */
  private async resolveTravelLocationId(cred: PoolAccountCredential): Promise<number> {
    try {
      const res = await this.callGrowthApi(cred, 'buddy/travel/config', 'GET');
      if (res.code === 0 && Array.isArray(res.data?.locations) && res.data.locations.length > 0) {
        const first = res.data.locations[0] as Record<string, unknown> | undefined;
        if (typeof first?.id === 'number' && first.id > 0) {
          return first.id;
        }
      }
    } catch {
      // fallback to 1
    }
    return 1;
  }

  /** Send Buddy on a new travel trip. */
  async departBuddyTravel(
    cred: PoolAccountCredential,
    explicitLocationId?: number
  ): Promise<{
    departed: boolean;
    noActiveBuddy?: boolean;
    alreadyTraveling?: boolean;
    dailyLimit?: boolean;
    hours?: number;
    locationName?: string;
    status?: TravelInfo;
    error?: string;
  }> {
    const locationId = explicitLocationId ?? (await this.resolveTravelLocationId(cred));
    const res = await this.callGrowthApi(cred, 'buddy/travel/depart', 'POST', {
      location_id: locationId,
    });

    if (res.code !== 0) {
      const msg = (res.msg ?? `HTTP ${res.code}`).trim();
      if (/no\s*active\s*buddy/i.test(msg)) {
        return { departed: false, noActiveBuddy: true, error: msg };
      }
      if (/already\s*traveling/i.test(msg)) {
        const st = await this.fetchBuddyTravelStatus(cred);
        return { departed: false, alreadyTraveling: true, status: st };
      }
      if (res.httpStatus === 429 || /daily\s*limit|上限|已满/i.test(msg)) {
        return { departed: false, dailyLimit: true, error: msg };
      }
      return { departed: false, error: msg };
    }

    const freshStatus = await this.fetchBuddyTravelStatus(cred);
    const respLoc =
      typeof res.data?.location === 'object' && res.data.location !== null
        ? (res.data.location as Record<string, unknown>)
        : undefined;
    const hours =
      freshStatus.durationHours ??
      (typeof res.data?.duration_hours === 'number' && res.data.duration_hours > 0
        ? res.data.duration_hours
        : typeof respLoc?.duration_hours === 'number' && respLoc.duration_hours > 0
          ? (respLoc.duration_hours as number)
          : undefined);
    const locationName =
      freshStatus.locationName ??
      (typeof respLoc?.name === 'string' && respLoc.name ? respLoc.name : undefined);

    return {
      departed: true,
      ...(hours !== undefined ? { hours } : {}),
      ...(locationName ? { locationName } : {}),
      status: {
        ...freshStatus,
        state: 'traveling',
        ...(hours !== undefined ? { durationHours: hours } : {}),
        ...(locationName ? { locationName } : {}),
      },
    };
  }

  /**
   * Full closed-loop Buddy Travel + Auto-Adopt/Open/Activate cycle for one account:
   * 1. Fetch travel status. If actively traveling, keep it untouched.
   * 2. If `arrived` (or unclaimed previous trip), claim travel gift first (`POST /buddy/travel/claim`).
   * 3. When idle and `autoClaimBuddy !== false`, run `ensureActiveBuddy` (agreement -> tasks -> first buddy -> open box -> switch).
   * 4. If not `dailyLimitReached`, dispatch Buddy on a new trip (`POST /buddy/travel/depart`).
   * 5. If `depart` still answers `no active buddy`, run `ensureActiveBuddy` once more and retry `depart`!
   */
  async runBuddyTravelCycle(
    cred: PoolAccountCredential,
    previous?: TravelInfo,
    options?: { autoClaimBuddy?: boolean }
  ): Promise<{
    info: TravelInfo;
    claimed: boolean;
    claimedCredit?: number;
    departed: boolean;
    departHours?: number;
    buddyActions: string[];
    taskCreditsGained: number;
  }> {
    const autoClaimBuddy = options?.autoClaimBuddy ?? true;
    const buddyActions: string[] = [];
    let taskCreditsGained = 0;

    let info = await this.fetchBuddyTravelStatus(cred, previous);
    if (info.state === 'error' || info.state === 'traveling') {
      return {
        info,
        claimed: false,
        departed: false,
        buddyActions,
        taskCreditsGained,
      };
    }

    let claimed = false;
    let claimedCredit: number | undefined;
    let departed = false;
    let departHours: number | undefined;

    // Step 1: Claim arrived / unclaimed gift BEFORE opening any box or departing!
    const tripKey = String(info.recordId ?? info.departAt ?? info.arriveAt ?? 'initial');
    const shouldClaim =
      info.state === 'arrived' ||
      previous?.state === 'traveling' ||
      (info.departAt !== undefined && tripKey !== previous?.lastClaimKey);

    if (shouldClaim) {
      const claimRes = await this.claimBuddyTravel(cred, {
        recordId: info.recordId,
        departAt: info.departAt,
      });
      if (!claimRes.error) {
        info = {
          ...info,
          state: info.dailyLimitReached ? 'done' : 'idle',
          lastClaimKey: tripKey,
          ...(claimRes.credit !== undefined && claimRes.credit > 0
            ? { lastClaimCredit: claimRes.credit }
            : {}),
        };
        if (claimRes.claimed) {
          claimed = true;
          claimedCredit = claimRes.credit;
        }
      } else if (info.state === 'arrived') {
        // Do NOT overwrite an unclaimed arrived gift on claim failure
        return {
          info: { ...info, state: 'error', error: `领旅行礼物失败：${claimRes.error}` },
          claimed: false,
          departed: false,
          buddyActions,
          taskCreditsGained,
        };
      }
    }

    // Step 2: Proactively ensure active Buddy & spend accumulated energy on Buddy blind boxes while idle
    let ensured: EnsureBuddyOutcome | undefined;
    if (autoClaimBuddy) {
      ensured = await this.ensureActiveBuddy(cred, { allowOpenBox: true });
      buddyActions.push(...ensured.actions);
      taskCreditsGained += ensured.taskCreditsGained;
      if (ensured.buddyName) {
        info = {
          ...info,
          buddyName: ensured.buddyName,
          ...(ensured.instanceId !== undefined ? { buddyInstanceId: ensured.instanceId } : {}),
          ...(info.state === 'no_buddy' && ensured.hasBuddy
            ? { state: info.dailyLimitReached ? 'done' : 'idle', error: undefined }
            : {}),
        };
      }
    }

    // Step 3: Depart if daily limit not reached
    if (!info.dailyLimitReached) {
      let dep = await this.departBuddyTravel(cred);

      // Recovery path: if autoClaimBuddy was off or initial check missed, and server says `no active buddy`
      if (dep.noActiveBuddy && !ensured) {
        ensured = await this.ensureActiveBuddy(cred, { allowOpenBox: true });
        buddyActions.push(...ensured.actions);
        taskCreditsGained += ensured.taskCreditsGained;
        if (ensured.hasBuddy) {
          dep = await this.departBuddyTravel(cred);
        }
      }

      if (dep.departed) {
        departed = true;
        departHours = dep.hours;
        if (dep.status) {
          info = {
            ...dep.status,
            ...(info.buddyName ? { buddyName: info.buddyName } : {}),
            ...(info.buddyInstanceId !== undefined
              ? { buddyInstanceId: info.buddyInstanceId }
              : {}),
            lastClaimKey: info.lastClaimKey,
            ...(info.lastClaimCredit !== undefined ? { lastClaimCredit: info.lastClaimCredit } : {}),
            lastAutoDepartDay: localDayKey(),
            error: undefined,
          };
        }
      } else if (dep.alreadyTraveling && dep.status) {
        info = { ...dep.status, ...(info.buddyName ? { buddyName: info.buddyName } : {}) };
      } else if (dep.dailyLimit) {
        info = { ...info, state: 'done', dailyLimitReached: true, error: undefined };
      } else if (dep.noActiveBuddy) {
        info = {
          ...info,
          state: 'no_buddy',
          error:
            ensured?.blockedHint ??
            '当前账号尚未领养或激活 Buddy（请先完成首次对话解锁首只 Buddy）',
        };
      } else if (dep.error) {
        info = { ...info, state: 'error', error: dep.error };
      }
    } else {
      info = { ...info, state: 'done', error: undefined };
    }

    return {
      info,
      claimed,
      ...(claimedCredit !== undefined ? { claimedCredit } : {}),
      departed,
      ...(departHours !== undefined ? { departHours } : {}),
      buddyActions,
      taskCreditsGained,
    };
  }

  /** Read Growth Center streak & claimable tiers (7d/14d/28d) + energy balance. */
  async fetchGrowthStreak(cred: PoolAccountCredential): Promise<GrowthStreakInfo | undefined> {
    if (cred.enterpriseId && cred.enterpriseId.trim() !== '') return undefined;
    const nowMs = Date.now();

    const [streakRes, energyRes] = await Promise.all([
      this.callGrowthApi(cred, 'streak', 'GET', undefined, true),
      this.callGrowthApi(cred, 'energy', 'GET'),
    ]);

    if (streakRes.code !== 0 || !streakRes.data) return undefined;
    const data = streakRes.data;
    const streak = (data.streak as Record<string, unknown> | undefined) ?? {};
    const redemption = (data.redemption_status as Record<string, unknown> | undefined) ?? {};
    const cards = data.makeup_cards;
    const cardBalance =
      typeof cards === 'number'
        ? cards
        : typeof cards === 'object' && cards !== null && typeof (cards as Record<string, unknown>).balance === 'number'
          ? ((cards as Record<string, unknown>).balance as number)
          : 0;

    const availableTiers: string[] = [];
    for (const tier of ['7d', '14d', '28d']) {
      if (redemption[`tier_${tier}_status`] === 'available') {
        availableTiers.push(tier);
      }
    }

    const energyBalance =
      energyRes.code === 0 && typeof energyRes.data?.balance === 'number'
        ? energyRes.data.balance
        : undefined;

    return {
      days: typeof streak.days === 'number' ? streak.days : 0,
      availableTiers,
      ...(typeof streak.next_tier === 'string' && streak.next_tier
        ? { nextTier: streak.next_tier }
        : {}),
      ...(typeof streak.next_tier_remaining === 'number'
        ? { nextTierRemaining: streak.next_tier_remaining }
        : {}),
      makeupCardBalance: cardBalance,
      ...(energyBalance !== undefined ? { energyBalance } : {}),
      updatedAtMs: nowMs,
    };
  }

  /** Redeem one unlocked growth streak tier (`7d` / `14d` / `28d`). */
  async redeemGrowthTier(
    cred: PoolAccountCredential,
    tier: string
  ): Promise<{ credit: number }> {
    const res = await this.callGrowthApi(cred, 'redeem', 'POST', {
      tier,
      client_token: randomUUID(),
    });
    if (res.code !== 0) {
      throw new Error(res.msg ?? `HTTP ${res.code}`);
    }
    const data = res.data ?? {};
    const credit =
      typeof data.credit_granted === 'number'
        ? data.credit_granted
        : typeof data.credit === 'number'
          ? data.credit
          : 0;
    return { credit };
  }

  private async fetchActiveCheckinModels(cred: PoolAccountCredential): Promise<ActiveCheckinModel[]> {
    const bases = [...new Set([chatBaseOf(cred), billingBaseOf(cred)])];
    const raw: RawModelInput[] = [];

    for (const base of bases) {
      for (const configPath of ['/v3/config', '/v2/config']) {
        try {
          const resp = await this.doFetch(`${base}${configPath}`, {
            method: 'GET',
            headers: buildBillingHeaders(cred, base),
            signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
          });
          if (!resp.ok) continue;
          const json = (await resp.json().catch(() => undefined)) as Record<string, unknown> | undefined;
          if (!json) continue;
          const before = raw.length;
          collectRawModels(json, raw);
          if (raw.length > before) break;
        } catch {
          // Try the next config endpoint.
        }
      }
      if (raw.length > 0) break;
    }

    const seen = new Set<string>();
    const models: ActiveCheckinModel[] = [];
    for (const item of raw) {
      if (!isLightweightModel(item.id) || seen.has(item.id)) continue;
      seen.add(item.id);
      models.push({
        id: item.id,
        label: item.label,
        multiplier: Number.isFinite(item.multiplier) ? item.multiplier! : Number.POSITIVE_INFINITY,
      });
    }
    models.sort((a, b) => a.multiplier - b.multiplier || a.id.localeCompare(b.id));
    return models.length > 0 ? models.slice(0, 8) : FALLBACK_ACTIVE_CHECKIN_MODELS;
  }

  /** Read the monthly active calendar and decide whether today is already active. */
  async fetchMonthlyActiveMap(cred: PoolAccountCredential): Promise<MonthlyActiveMapInfo | undefined> {
    const paths = [
      'heatmap',
      'calendar',
      'active-calendar',
      'active-map',
      'activity-map',
      'monthly-calendar',
      'checkin-calendar',
      'days',
    ];
    const today = localDayKey();
    const dayOfMonth = String(new Date().getDate());

    for (const path of paths) {
      let res;
      try {
        res = await this.callGrowthApi(cred, path, 'GET', undefined, path !== 'heatmap');
      } catch (err) {
        if (isUpstreamAuthError(err)) throw err;
        continue;
      }
      if (res.code !== 0 || !res.data) continue;
      if (path === 'heatmap') {
        const parsed = activeDatesFromHeatmap(res.data, today, dayOfMonth);
        if (parsed) return { ...parsed, source: 'heatmap' };
        continue;
      }
      const dates = new Set<string>();
      collectActiveDates(res.data, dates);
      if (dates.size === 0) continue;
      return {
        activeDates: [...dates].sort(),
        todayActive: dates.has(today) || dates.has(dayOfMonth),
        source: path,
      };
    }

    try {
      const res = await this.callGrowthApi(cred, 'streak', 'GET', undefined, true);
      if (res.code === 0 && res.data) {
        const dates = new Set<string>();
        collectActiveDates(res.data, dates);
        if (dates.size > 0) {
          return {
            activeDates: [...dates].sort(),
            todayActive: dates.has(today) || dates.has(dayOfMonth),
            source: 'streak',
          };
        }
      }
    } catch (err) {
      if (isUpstreamAuthError(err)) throw err;
    }
    return undefined;
  }

  /**
   * Send one minimal chat message using the cheapest available model.
   * Models are tried in ascending multiplier order until one succeeds.
   */
  async sendActiveCheckinMessage(cred: PoolAccountCredential): Promise<ActiveCheckinResult> {
    const models = await this.fetchActiveCheckinModels(cred);
    const base = chatBaseOf(cred);
    const url = `${base}/v2/chat/completions`;
    const failures: string[] = [];
    const conversationId = randomUUID();
    const messageId = randomUUID();

    for (const model of models) {
      const ids = model.id.includes('/') ? [model.id] : [model.id, `copilot/${model.id}`];
      for (const id of ids) {
        try {
          const resp = await this.doFetch(url, {
            method: 'POST',
            headers: {
              ...buildBillingHeaders(cred, base),
              Accept: 'text/event-stream, application/json',
              'X-Conversation-ID': conversationId,
              'X-Session-ID': conversationId,
              'X-Conversation-Request-ID': randomUUID(),
              'X-Conversation-Message-ID': messageId,
              'X-Model-ID': id,
              'X-Agent-Type': 'craft',
              'X-Product': 'SaaS',
              'X-Trace-ID': randomUUID().replace(/-/g, ''),
            },
            body: JSON.stringify({
              model: id,
              user: cred.uid || undefined,
              conversationId,
              messages: [{ role: 'user', content: 'a' }],
              stream: true,
              temperature: 0,
              max_tokens: 16,
              thinking: { type: 'disabled' },
              output_config: { effort: 'low' },
              ...(supportsLowEffort(id) ? { reasoning_effort: 'low' } : {}),
            }),
            signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
          });

          const reader = resp.body?.getReader();
          let head = '';
          if (reader) {
            const decoder = new TextDecoder();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              head += decoder.decode(value, { stream: true });
              if (head.length > 16_000) break;
              if (head.includes('[DONE]')) break;
            }
          } else {
            head = (await resp.text()).slice(0, 16_000);
          }

          let json: Record<string, unknown> | undefined;
          try {
            const dataLine = head
              .split(/\r?\n/)
              .find((line) => line.trim().startsWith('data:'))
              ?.slice(5)
              .trim();
            if (dataLine && dataLine !== '[DONE]') {
              json = JSON.parse(dataLine) as Record<string, unknown>;
            }
          } catch {
            json = undefined;
          }
          this.checkAuthRejection(resp.status, json);
          const code = typeof json?.code === 'number' ? json.code : undefined;
          if (resp.ok && (code === undefined || code === 0) && head.includes('data:')) {
            return { ok: true, model: id };
          }
          failures.push(`${id}: HTTP ${resp.status} ${head.slice(0, 160)}`);
        } catch (err) {
          if (isUpstreamAuthError(err)) throw err;
          failures.push(`${id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    return {
      ok: false,
      message: failures.slice(0, 3).join(' | ') || '没有可用的廉价模型',
    };
  }
}
