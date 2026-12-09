import { describe, expect, it, vi } from 'vitest';
import { mergeIndexes } from '../src/chat-history-sync.js';
import {
  credentialFromManualToken,
  decodeJwtClaims,
  parseSessionObject,
} from '../src/local-discovery.js';
import { pollOAuthLogin, startOAuthLogin } from '../src/oauth.js';
import {
  accountIdOf,
  knownRegionOfDomain,
  localDayKey,
  pickBestAccount,
  preferredAccountName,
  rankPoolAccounts,
  regionOfDomain,
} from '../src/ranking.js';
import { parseTransferJson, serializeTransferJson } from '../src/transfer.js';
import type { PoolAccountCredential } from '../src/types.js';
import {
  CodeBuddyUpstreamClient,
  isUpstreamAuthError,
  resolveCnGatewayOverride,
} from '../src/upstream.js';
import {
  buildWebCenterUrl,
  plainWebCenterUrl,
  resolveWebCenterUrl,
} from '../src/web-center.js';

function makeFakeJwt(payload: Record<string, unknown>): string {
  const head = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${head}.${body}.sig`;
}

function makeCred(overrides: Partial<PoolAccountCredential> = {}): PoolAccountCredential {
  return {
    id:
      overrides.id ??
      accountIdOf({
        uin: overrides.uin,
        uid: overrides.uid ?? 'u-1',
        nickname: overrides.nickname,
      }),
    uid: 'u-1',
    nickname: 'UserOne',
    domain: 'www.codebuddy.cn',
    accessToken: 'tok-1',
    refreshToken: 'ref-1',
    expiresAtMs: Date.now() + 3600_000,
    source: 'oauth',
    ...overrides,
  };
}

describe('ranking & region rules (dsh-connect-workbuddy parity)', () => {
  it('classifies CN and Global domains accurately', () => {
    expect(regionOfDomain('www.codebuddy.cn')).toBe('cn');
    expect(regionOfDomain('copilot.tencent.com')).toBe('cn');
    expect(regionOfDomain('www.workbuddy.ai')).toBe('global');
    expect(regionOfDomain('api.codebuddy.ai')).toBe('global');

    expect(knownRegionOfDomain('codebuddy.cn.evil.com')).toBeUndefined();
    expect(knownRegionOfDomain('www.workbuddy.cn')).toBe('cn');
    expect(knownRegionOfDomain('codebuddy.ai')).toBe('global');
  });

  it('prioritizes 3-day expiring credits over large non-expiring balances', () => {
    const now = Date.parse('2026-12-07T10:00:00Z');
    const rich = {
      id: 'acc-rich',
      credits: {
        total: 50000,
        expiringSoon: 0,
        packages: [
          {
            packageName: '裂变包',
            remain: 50000,
            size: 50000,
            monthly: false,
            expiresAtMs: now + 20 * 86400_000,
          },
        ],
        updatedAtMs: now,
      },
    };
    const expiringSmall = {
      id: 'acc-expiring',
      credits: {
        total: 12,
        expiringSoon: 12,
        nearestExpiryMs: now + 12 * 3600_000,
        packages: [
          {
            packageName: '签到包',
            remain: 12,
            size: 100,
            monthly: false,
            expiresAtMs: now + 12 * 3600_000,
          },
        ],
        updatedAtMs: now,
      },
    };
    const rejected = {
      id: 'acc-rejected',
      authRejected: true,
      credits: {
        total: 99999,
        expiringSoon: 99999,
        nearestExpiryMs: now + 1000,
        packages: [],
        updatedAtMs: now,
      },
    };

    const ranked = rankPoolAccounts([rejected, rich, expiringSmall], now);
    expect(ranked.map((r) => r.id)).toEqual(['acc-expiring', 'acc-rich', 'acc-rejected']);
    expect(pickBestAccount([rejected, rich, expiringSmall], now)?.id).toBe('acc-expiring');
  });

  it('prefers displayName over enterpriseUserName over nickname', () => {
    expect(
      preferredAccountName({
        uid: 'u1',
        nickname: 'login-alias',
        enterpriseUserName: 'ent-user',
        displayName: 'Real Name',
      })
    ).toBe('Real Name');
  });
});

describe('transfer JSON import/export & JWT session parsing', () => {
  it('round-trips credentials while preserving uin identity via auth_raw', () => {
    const original = makeCred({
      uid: 'uid-abc',
      uin: '10008888',
      nickname: 'Alice',
      domain: 'copilot.tencent.com',
    });
    const json = serializeTransferJson([original]);
    const { imported, skipped } = parseTransferJson(json);
    expect(skipped).toBe(0);
    expect(imported).toHaveLength(1);
    expect(imported[0]?.id).toBe(original.id);
    expect(imported[0]?.uin).toBe('10008888');
  });

  it('accepts {accounts: [...]} wrapper and skips foreign domains', () => {
    const wrapped = JSON.stringify({
      accounts: [
        { access_token: 't1', uid: 'u1', domain: 'workbuddy.ai', nickname: 'GlobalUser' },
        { access_token: 't2', uid: 'u2', domain: 'evil.example.com', nickname: 'Spoof' },
      ],
    });
    const { imported, skipped } = parseTransferJson(wrapped);
    expect(imported).toHaveLength(1);
    expect(imported[0]?.nickname).toBe('GlobalUser');
    expect(skipped).toBe(1);
  });

  it('decodes JWT claims and strips uid+ prefix from legacy IDE session payloads', () => {
    const jwt = makeFakeJwt({
      sub: 'user-99',
      nickname: 'Coder99',
      uin: '888999',
      iss: 'https://www.codebuddy.cn/sso-ent42',
      exp: 1900000000,
    });
    const claims = decodeJwtClaims(jwt);
    expect(claims.sub).toBe('user-99');
    expect(claims.enterpriseId).toBe('ent42');
    expect(claims.domain).toBe('www.codebuddy.cn');

    const manual = credentialFromManualToken(jwt);
    expect(manual?.uid).toBe('user-99');
    expect(manual?.enterpriseId).toBe('ent42');

    const legacyIde = parseSessionObject(
      {
        accessToken: `user-99+${jwt}`,
        refreshToken: 'ref-legacy',
        account: { id: 'user-99', label: 'Coder99' },
      },
      'ide'
    );
    expect(legacyIde?.accessToken).toBe(jwt);
    expect(legacyIde?.refreshToken).toBe('ref-legacy');
  });
});

describe('upstream client: credits, check-in, Buddy travel, growth & CN gateway validation', () => {
  it('validates custom CN gateway URLs strictly', () => {
    expect(resolveCnGatewayOverride('')).toBeUndefined();
    expect(resolveCnGatewayOverride('https://wb.tencentbuddy.com/')).toBe(
      'https://wb.tencentbuddy.com'
    );
    expect(() => resolveCnGatewayOverride('http://www.codebuddy.cn')).toThrow(/https/);
    expect(() => resolveCnGatewayOverride('https://evil.com')).toThrow(/不支持/);
  });

  it('parses precise personal credits and 3-day expiring packages', async () => {
    const soonStr = new Date(Date.now() + 24 * 3600_000).toISOString();
    const farStr = new Date(Date.now() + 60 * 24 * 3600_000).toISOString();
    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          code: 0,
          data: {
            Response: {
              Data: {
                Accounts: [
                  {
                    PackageName: '月度基础包',
                    CapacityType: 4,
                    CycleCapacityRemainPrecise: '450.25',
                    CycleCapacitySizePrecise: '500',
                    CycleEndTime: farStr,
                  },
                  {
                    PackageName: '每日签到包',
                    CapacityType: 1,
                    CycleCapacityRemainPrecise: '100.50',
                    CycleCapacitySizePrecise: '100.50',
                    ExpiredTime: soonStr,
                  },
                ],
              },
            },
          },
        }),
        { status: 200 }
      )
    );

    const client = new CodeBuddyUpstreamClient({ fetchImpl: mockFetch as unknown as typeof fetch });
    const credits = await client.fetchCredits(makeCred());
    expect(credits.total).toBe(550.75);
    expect(credits.expiringSoon).toBe(100.5);
    expect(credits.packages).toHaveLength(2);
  });

  it('handles enterprise credit calculation (limitNum - credit)', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          code: 0,
          data: { limitNum: 5000, credit: 1234.4, cycleResetTime: '2027-01-01 00:00:00' },
        }),
        { status: 200 }
      )
    );
    const client = new CodeBuddyUpstreamClient({ fetchImpl: mockFetch as unknown as typeof fetch });
    const credits = await client.fetchCredits(makeCred({ enterpriseId: 'ent-1' }));
    expect(credits.total).toBe(3765.6);
    expect(credits.packages[0]?.packageName).toBe('企业配额积分');
  });

  it('executes idempotent check-in (status first, then claim)', async () => {
    const calls: string[] = [];
    const mockFetch = vi.fn(async (url: string | URL) => {
      const u = String(url);
      calls.push(u);
      if (u.includes('checkin-activity-status')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { active: true, today_checked_in: false, streak_days: 6 },
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: { credit: 100, streak_days: 7, is_streak_day: true },
        }),
        { status: 200 }
      );
    });

    const client = new CodeBuddyUpstreamClient({ fetchImpl: mockFetch as unknown as typeof fetch });
    const res = await client.ensureDailyCheckin(makeCred());
    expect(res.freshlyClaimed).toBe(true);
    expect(res.info.state).toBe('claimed');
    expect(res.info.todayCredit).toBe(100);
    expect(res.info.streakDays).toBe(7);
    expect(res.info.checkedDay).toBe(localDayKey());
    expect(calls).toHaveLength(2);
  });

  it('runs closed-loop Buddy travel: 403 no unclaimed does not expire auth, records fallback works, and departs', async () => {
    let departed = false;
    const nowSec = Math.floor(Date.now() / 1000);
    const mockFetch = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.endsWith('/buddy/travel/status')) {
        if (!departed) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                state: 'arrived',
                depart_at: 1700000000,
                arrive_at: 1700007200,
                server_now: nowSec,
                daily_limit_reached: false,
              },
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              state: 'traveling',
              depart_at: nowSec,
              arrive_at: nowSec + 7200,
              server_now: nowSec,
              daily_limit_reached: false,
              location: { name: '赛博森林', duration_hours: 2 },
            },
          }),
          { status: 200 }
        );
      }
      if (u.endsWith('/buddy/travel/claim')) {
        // Simulate server returning code:0 without credit field -> triggers records lookup
        return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
      }
      if (u.includes('/buddy/travel/records')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { records: [{ depart_at: 1700000000, reward_credit: 15 }] },
          }),
          { status: 200 }
        );
      }
      if (u.endsWith('/buddy/travel/depart')) {
        departed = true;
        return new Response(JSON.stringify({ code: 0, data: { duration_hours: 0 } }), {
          status: 200,
        });
      }
      return new Response('{}', { status: 404 });
    });

    const client = new CodeBuddyUpstreamClient({ fetchImpl: mockFetch as unknown as typeof fetch });
    const cycle = await client.runBuddyTravelCycle(makeCred(), {
      state: 'traveling',
      updatedAtMs: Date.now() - 60_000,
    });
    expect(cycle.claimed).toBe(true);
    expect(cycle.claimedCredit).toBe(15);
    expect(cycle.departed).toBe(true);
    expect(cycle.departHours).toBe(2);
    expect(cycle.info.state).toBe('traveling');
    expect(cycle.info.locationName).toBe('赛博森林');

    // Also verify 403 no unclaimed travel is treated gracefully, while 401 throws UpstreamAuthError
    const claim403 = new CodeBuddyUpstreamClient({
      fetchImpl: (async () =>
        new Response(JSON.stringify({ code: 403, msg: 'no unclaimed travel' }), {
          status: 403,
        })) as unknown as typeof fetch,
    });
    const r403 = await claim403.claimBuddyTravel(makeCred());
    expect(r403.claimed).toBe(false);
    expect(r403.error).toBeUndefined();

    const auth401 = new CodeBuddyUpstreamClient({
      fetchImpl: (async () => new Response('Unauthorized', { status: 401 })) as unknown as typeof fetch,
    });
    await expect(auth401.fetchBuddyTravelStatus(makeCred())).rejects.toSatisfy(isUpstreamAuthError);
  });

  it('auto-claims the first Buddy and departs when travel has no active buddy', async () => {
    let departed = false;
    const nowSec = Math.floor(Date.now() / 1000);
    const json = (data: unknown) =>
      new Response(JSON.stringify(data), { status: 200 });
    const mockFetch = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes('/buddy/travel/status')) {
        return json({
          code: 0,
          data: departed
            ? {
                state: 'traveling',
                depart_at: nowSec,
                arrive_at: nowSec + 3600,
                server_now: nowSec,
                daily_limit_reached: true,
                location: { name: '云海', duration_hours: 1 },
              }
            : { state: 'idle', server_now: nowSec, daily_limit_reached: false },
        });
      }
      if (u.includes('/buddy/agreement')) return json({ code: 0, data: { agreed: false } });
      if (u.includes('/activity/growth/tasks')) {
        return json({
          code: 0,
          data: {
            tasks: [
              {
                task_code: 'first_buddy',
                title: '首次对话',
                accept_status: 'completed',
                locked: false,
                progress: { current: 1, target: 1 },
              },
            ],
          },
        });
      }
      if (u.includes('/buddy/first')) {
        return json({ code: 0, data: { buddy: { name: '团子', instance_id: 42 } } });
      }
      if (u.includes('/buddy/quota')) return json({ code: 0, data: { affordable: 0 } });
      if (u.includes('/buddy/list')) return json({ code: 0, data: { buddies: [] } });
      if (u.includes('/buddy/travel/config')) {
        return json({ code: 0, data: { locations: [{ id: 7, name: '云海' }] } });
      }
      if (u.includes('/buddy/travel/depart')) {
        departed = true;
        return json({ code: 0, data: { duration_hours: 1 } });
      }
      return new Response('{}', { status: 404 });
    });

    const client = new CodeBuddyUpstreamClient({ fetchImpl: mockFetch as unknown as typeof fetch });
    const cycle = await client.runBuddyTravelCycle(
      makeCred(),
      { state: 'no_buddy', error: 'no active buddy', updatedAtMs: Date.now() },
      { autoClaimBuddy: true }
    );

    expect(cycle.buddyActions.some((a) => a.includes('成功领养'))).toBe(true);
    expect(cycle.departed).toBe(true);
    expect(cycle.info.state).toBe('traveling');
    expect(cycle.info.buddyName).toBe('团子');
    expect(cycle.info.buddyInstanceId).toBe(42);
  });

  it('completes OAuth start + poll flow with JWT fallback', async () => {
    const jwt = makeFakeJwt({ sub: 'oauth-u1', nickname: 'QRUser', uin: '777666' });
    const mockFetch = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes('/auth/state')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { state: 'st-123', authUrl: 'https://www.codebuddy.cn/login?state=st-123' },
          }),
          { status: 200 }
        );
      }
      if (u.includes('/auth/token')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              accessToken: jwt,
              refreshToken: 'ref-qr',
              expiresIn: 7200,
              domain: 'www.codebuddy.cn',
            },
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ code: 12151, data: {} }), { status: 200 });
    });

    const started = await startOAuthLogin('cn', {
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    expect('loginId' in started).toBe(true);
    if (!('loginId' in started)) return;

    const polled = await pollOAuthLogin(started.loginId, {
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    expect(polled.done).toBe(true);
    if (polled.done && 'credential' in polled) {
      expect(polled.credential.uid).toBe('oauth-u1');
      expect(polled.credential.nickname).toBe('QRUser');
      expect(polled.credential.refreshToken).toBe('ref-qr');
    }
  });
});

describe('web center SSO bridge (account-specific web login)', () => {
  it('mints a device code with cached credentials and builds the client-login URL', async () => {
    const cred = makeCred({
      uid: 'uid-alice',
      uin: '10001',
      domain: 'www.workbuddy.cn',
      accessToken: 'tok-alice',
      refreshToken: 'ref-alice',
      enterpriseId: 'ent-7',
    });
    const calls: { url: string; init: RequestInit }[] = [];
    const mockFetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(
        JSON.stringify({ code: 0, data: { deviceCode: 'device/abc+123' } }),
        { status: 200 }
      );
    });

    const url = await buildWebCenterUrl(cred, {
      target: '/profile/growth-center',
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    expect(url).toBe(
      'https://www.workbuddy.cn/console/client-login?code=device%2Fabc%2B123&target=%2Fprofile%2Fgrowth-center'
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://www.workbuddy.cn/v2/plugin/device/auth/code');
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer tok-alice');
    expect(headers['X-User-Id']).toBe('uid-alice');
    expect(headers['X-Refresh-Token']).toBe('ref-alice');
    expect(headers['X-Domain']).toBe('www.workbuddy.cn');
    expect(headers['X-Enterprise-Id']).toBe('ent-7');
  });

  it('uses the global gateway and a custom target for global accounts', async () => {
    const cred = makeCred({
      uid: 'uid-bob',
      domain: 'www.workbuddy.ai',
      accessToken: 'tok-bob',
      refreshToken: 'ref-bob',
    });
    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify({ code: 0, data: { deviceCode: 'code-global' } }), {
        status: 200,
      })
    );

    const url = await buildWebCenterUrl(cred, {
      target: '/profile/plans-usage',
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    expect(url).toBe(
      'https://www.workbuddy.ai/console/client-login?code=code-global&target=%2Fprofile%2Fplans-usage'
    );
  });

  it('falls back to the plain page URL when no device code can be minted', async () => {
    const cred = makeCred({
      uid: 'uid-carol',
      domain: 'www.workbuddy.cn',
      accessToken: 'tok-carol',
      refreshToken: 'ref-carol',
    });
    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify({ code: 500, msg: 'fail' }), { status: 200 })
    );

    const url = await resolveWebCenterUrl(cred, {
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    expect(url).toBe('https://www.workbuddy.cn/profile/growth-center');
    expect(plainWebCenterUrl(cred)).toBe('https://www.workbuddy.cn/profile/growth-center');
  });

  it('never calls the network when cached credentials are incomplete', async () => {
    const cred = makeCred({
      uid: 'uid-dave',
      domain: 'www.workbuddy.cn',
      refreshToken: '',
    });
    const mockFetch = vi.fn(async () => new Response('{}', { status: 200 }));

    const url = await resolveWebCenterUrl(cred, {
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    expect(url).toBe('https://www.workbuddy.cn/profile/growth-center');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('chat history merge on account switch', () => {
  it('puts previous account conversations first and keeps their version on conflict', () => {
    const merged = mergeIndexes(
      {
        conversations: [
          { id: 'a1', title: 'A version' },
          { id: 'a2', title: 'A second' },
          { id: 'a3', title: 'A third' },
        ],
        current: 'a3',
      },
      {
        conversations: [
          { id: 'b1', title: 'B first' },
          { id: 'b2', title: 'B second' },
          { id: 'a1', title: 'B version' },
        ],
        current: 'b1',
      }
    );

    expect(merged.conversations.map((c) => c.id)).toEqual(['a1', 'a2', 'a3', 'b1', 'b2']);
    expect(merged.conversations[0]?.title).toBe('A version');
    expect(merged.current).toBe('b1');
  });
});
