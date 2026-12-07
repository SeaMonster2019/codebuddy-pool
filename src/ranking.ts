import { createHash } from 'node:crypto';
import type {
  AccountCredits,
  CodeBuddyRegion,
  CreditPackage,
  PoolAccountCredential,
} from './types.js';

/** 3 days in milliseconds — matches dsh-connect-workbuddy CREDIT_SOON_MS */
export const CREDIT_SOON_MS = 3 * 24 * 60 * 60 * 1000;

/** Local calendar day YYYY-MM-DD (uses local timezone, never UTC). */
export function localDayKey(nowMs: number = Date.now()): string {
  const d = new Date(nowMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Determine region from login domain (matches dsh-connect-workbuddy regionOf). */
export function regionOfDomain(domain: string): CodeBuddyRegion {
  const lowered = (domain ?? '').trim().toLowerCase();
  if (
    lowered === 'workbuddy.ai' ||
    lowered.endsWith('.workbuddy.ai') ||
    lowered === 'codebuddy.ai' ||
    lowered.endsWith('.codebuddy.ai')
  ) {
    return 'global';
  }
  return 'cn';
}

/** Strict domain recognizer used when validating imported files. */
export function knownRegionOfDomain(domain: string): CodeBuddyRegion | undefined {
  const lowered = (domain ?? '').trim().toLowerCase();
  if (!lowered) return undefined;
  if (
    lowered === 'workbuddy.ai' ||
    lowered.endsWith('.workbuddy.ai') ||
    lowered === 'codebuddy.ai' ||
    lowered.endsWith('.codebuddy.ai')
  ) {
    return 'global';
  }
  if (
    lowered === 'workbuddy.cn' ||
    lowered.endsWith('.workbuddy.cn') ||
    lowered === 'codebuddy.cn' ||
    lowered.endsWith('.codebuddy.cn') ||
    lowered === 'copilot.tencent.com' ||
    lowered.endsWith('.copilot.tencent.com')
  ) {
    return 'cn';
  }
  return undefined;
}

/** Stable 24-hex account ID derived from uin ?? uid ?? nickname (matches dsh-connect-workbuddy). */
export function accountIdOf(identity: {
  uin?: string;
  uid?: string;
  nickname?: string;
}): string {
  const seed =
    (identity.uin?.trim() || '') ||
    (identity.uid?.trim() || '') ||
    (identity.nickname?.trim() || 'unknown');
  return createHash('sha256').update(seed).digest('hex').slice(0, 24);
}

/** Display name priority: displayName -> enterpriseUserName -> nickname -> uin -> short uid. */
export function preferredAccountName(
  cred: Pick<
    PoolAccountCredential,
    'displayName' | 'enterpriseUserName' | 'nickname' | 'uin' | 'uid'
  >
): string {
  for (const c of [cred.displayName, cred.enterpriseUserName, cred.nickname]) {
    if (c && c.trim() !== '') return c.trim();
  }
  if (cred.uin && cred.uin.trim() !== '') return `UIN:${cred.uin.trim()}`;
  if (cred.uid && cred.uid.trim() !== '') return `UID:${cred.uid.trim().slice(0, 8)}`;
  return '未命名账号';
}

/** Evaluate monthly allowance at risk of resetting within 3 days (non-enterprise only). */
export function monthlyAtRiskOf(
  packages: readonly Pick<CreditPackage, 'monthly' | 'remain' | 'refreshAtMs'>[] | undefined,
  nowMs: number,
  enterprise = false
): { amount: number; earliestMs?: number } {
  if (enterprise || !packages || packages.length === 0) {
    return { amount: 0 };
  }
  let amount = 0;
  let earliestMs: number | undefined;
  for (const pkg of packages) {
    if (!pkg.monthly || pkg.remain <= 0 || pkg.refreshAtMs === undefined) continue;
    const delta = pkg.refreshAtMs - nowMs;
    if (delta > 0 && delta <= CREDIT_SOON_MS) {
      amount += pkg.remain;
      if (earliestMs === undefined || pkg.refreshAtMs < earliestMs) {
        earliestMs = pkg.refreshAtMs;
      }
    }
  }
  return earliestMs === undefined ? { amount: 0 } : { amount, earliestMs };
}

export interface RankableAccount {
  id: string;
  enterprise?: boolean;
  authRejected?: boolean;
  expiresAtMs?: number;
  credits?: AccountCredits;
}

/**
 * Rank accounts best-first following dsh-connect-workbuddy's account-pool rules:
 * 1. Usable accounts (not authRejected) outrank rejected accounts.
 * 2. Accounts with credits expiring/resetting within 3 days come first (use-it-or-lose-it).
 * 3. Manual order (if specified) applies among accounts equal on usability & at-risk flag.
 * 4. Earliest deadline wins among at-risk accounts; ties keep incumbent if provided, then larger at-risk amount.
 * 5. Higher total remaining credits win.
 * 6. Fresher token expiry wins.
 * 7. Stable lexicographical account ID tie-breaker.
 */
export function rankPoolAccounts<T extends RankableAccount>(
  items: readonly T[],
  nowMs: number = Date.now(),
  manualOrderIds?: readonly string[],
  incumbentId?: string
): T[] {
  const orderMap = new Map<string, number>();
  for (const [idx, id] of (manualOrderIds ?? []).entries()) {
    if (!orderMap.has(id)) orderMap.set(id, idx);
  }
  const automatic = !items.some((item) => orderMap.has(item.id));

  const decorated = items.map((item) => {
    const usable = item.authRejected !== true;
    let atRiskAmount = 0;
    let firstDeadline = Number.POSITIVE_INFINITY;

    if (usable && item.credits) {
      // Re-evaluate one-off expiries against current clock
      for (const pkg of item.credits.packages ?? []) {
        if (!pkg.monthly && pkg.remain > 0 && pkg.expiresAtMs !== undefined) {
          const delta = pkg.expiresAtMs - nowMs;
          if (delta > 0 && delta <= CREDIT_SOON_MS) {
            atRiskAmount += pkg.remain;
            if (pkg.expiresAtMs < firstDeadline) firstDeadline = pkg.expiresAtMs;
          }
        }
      }
      if (atRiskAmount === 0 && (item.credits.expiringSoon ?? 0) > 0) {
        atRiskAmount = item.credits.expiringSoon;
        firstDeadline = item.credits.nearestExpiryMs ?? Number.POSITIVE_INFINITY;
      }
      if (automatic) {
        const monthly = monthlyAtRiskOf(item.credits.packages, nowMs, item.enterprise === true);
        atRiskAmount += monthly.amount;
        if (monthly.earliestMs !== undefined) {
          firstDeadline = Math.min(firstDeadline, monthly.earliestMs);
        }
      }
    }

    return {
      item,
      usable,
      order: orderMap.get(item.id) ?? Number.POSITIVE_INFINITY,
      atRisk: atRiskAmount > 0,
      atRiskAmount,
      firstDeadline,
      incumbent: incumbentId !== undefined && item.id === incumbentId,
      totalCredits: item.credits?.total ?? 0,
      tokenExpiresAtMs: item.expiresAtMs ?? 0,
    };
  });

  decorated.sort((a, b) => {
    if (a.usable !== b.usable) return a.usable ? -1 : 1;
    if (a.atRisk !== b.atRisk) return a.atRisk ? -1 : 1;
    if (a.order !== b.order) return a.order - b.order;
    if (a.atRisk && b.atRisk && a.firstDeadline !== b.firstDeadline) {
      return a.firstDeadline - b.firstDeadline;
    }
    if (a.atRisk && b.atRisk && a.incumbent !== b.incumbent) {
      return a.incumbent ? -1 : 1;
    }
    if (a.atRiskAmount !== b.atRiskAmount) {
      return b.atRiskAmount - a.atRiskAmount;
    }
    if (a.totalCredits !== b.totalCredits) {
      return b.totalCredits - a.totalCredits;
    }
    if (a.tokenExpiresAtMs !== b.tokenExpiresAtMs) {
      return b.tokenExpiresAtMs - a.tokenExpiresAtMs;
    }
    return a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0;
  });

  return decorated.map((d) => d.item);
}

/** Pick the single best usable account from candidates. */
export function pickBestAccount<T extends RankableAccount>(
  items: readonly T[],
  nowMs: number = Date.now(),
  manualOrderIds?: readonly string[],
  incumbentId?: string
): T | undefined {
  const ranked = rankPoolAccounts(items, nowMs, manualOrderIds, incumbentId);
  return ranked.find((item) => item.authRejected !== true);
}
