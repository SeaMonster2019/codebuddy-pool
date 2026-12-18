import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  buildConversationArchive,
  copyConversationToAccount,
  extractUserMessageText,
  type SyncConversation,
} from '../src/chat-message-sync.js';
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
  activeDatesFromHeatmap,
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

  it('blocks travel with a clear hint when the account has no active buddy', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const json = (data: unknown) =>
      new Response(JSON.stringify(data), { status: 200 });
    const mockFetch = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes('/buddy/travel/status')) {
        return json({
          code: 0,
          data: { state: 'idle', server_now: nowSec, daily_limit_reached: false },
        });
      }
      if (u.includes('/buddy/travel/config')) {
        return json({ code: 0, data: { locations: [{ id: 7, name: '云海' }] } });
      }
      if (u.includes('/buddy/travel/depart')) {
        return json({ code: 403, msg: 'no active buddy' });
      }
      return new Response('{}', { status: 404 });
    });

    const client = new CodeBuddyUpstreamClient({ fetchImpl: mockFetch as unknown as typeof fetch });
    const cycle = await client.runBuddyTravelCycle(
      makeCred(),
      { state: 'no_buddy', error: 'no active buddy', updatedAtMs: Date.now() }
    );

    expect(cycle.departed).toBe(false);
    expect(cycle.claimed).toBe(false);
    expect(cycle.info.state).toBe('no_buddy');
    expect(cycle.info.error).toContain('手动领养或激活');
    // Departure is attempted but no Buddy-claiming API is ever called.
    expect(mockFetch.mock.calls.some(([u]) => String(u).includes('/buddy/first'))).toBe(false);
    expect(mockFetch.mock.calls.some(([u]) => String(u).includes('/buddy/open'))).toBe(false);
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

describe('growth heatmap', () => {
  it('only counts cells with positive score as active', () => {
    const parsed = activeDatesFromHeatmap(
      {
        today: '2026-12-11',
        range: { start: '2026-12-01', end: '2026-12-31' },
        cells: [
          { date: '2026-12-10', score: 12 },
          { date: '2026-12-11', score: 30 },
          { date: '2026-12-12', score: 0 },
        ],
      },
      '2026-12-11',
      '11'
    );

    expect(parsed?.activeDates).toEqual(['2026-12-10', '2026-12-11']);
    expect(parsed?.todayActive).toBe(true);
  });
});

describe('chat message sync: extract clean user text', () => {
  it('prefers extra.inputPhrase content', () => {
    const text = extractUserMessageText({
      role: 'user',
      message: JSON.stringify({
        role: 'user',
        content: [{ type: 'text', text: '<user_query>\n自动提交代码\n</user_query>' }],
      }),
      extra: JSON.stringify({
        inputPhrase: [{ type: 'normal', content: '自动提交代码', expandContent: '自动提交代码' }],
      }),
    });
    expect(text).toBe('自动提交代码');
  });

  it('falls back to sourceContentBlocks when inputPhrase is missing', () => {
    const text = extractUserMessageText({
      role: 'user',
      message: '{}',
      extra: JSON.stringify({
        sourceContentBlocks: [{ type: 'text', text: 'hello world', _meta: {} }],
      }),
    });
    expect(text).toBe('hello world');
  });

  it('falls back to the <user_query> block inside message', () => {
    const text = extractUserMessageText({
      role: 'user',
      message: JSON.stringify({
        role: 'user',
        content: [
          {
            type: 'text',
            text: '<additional_data>date</additional_data>\n<user_query>\nfix the bug\n</user_query>',
          },
        ],
      }),
    });
    expect(text).toBe('fix the bug');
  });

  it('returns empty for empty messages', () => {
    expect(extractUserMessageText({ role: 'user', message: '', extra: '' })).toBe('');
  });
});

describe('chat message sync: copy full conversation between accounts', () => {
  const makeTree = (root: string, uid: string, workspaceHash: string, conversations: Array<{ id: string; name: string }>): void => {
    const wsDir = path.join(root, uid, 'VSCode', uid, 'history', workspaceHash);
    fs.mkdirSync(wsDir, { recursive: true });
    const index = {
      conversations: conversations.map((c) => ({
        id: c.id,
        name: c.name,
        createdAt: '2026-12-18T00:00:00.000Z',
        lastMessageAt: '2026-12-18T00:00:00.000Z',
      })),
      current: conversations[0]?.id,
    };
    fs.writeFileSync(path.join(wsDir, 'index.json'), JSON.stringify(index), 'utf-8');
    for (const c of conversations) {
      const convDir = path.join(wsDir, c.id);
      fs.mkdirSync(path.join(convDir, 'messages'), { recursive: true });
      fs.writeFileSync(path.join(convDir, 'index.json'), JSON.stringify({ messages: [{ id: 'm1', role: 'user' }, { id: 'm2', role: 'assistant' }] }), 'utf-8');
      fs.writeFileSync(path.join(convDir, 'messages', 'm1.json'), JSON.stringify({ role: 'user', message: 'hi' }), 'utf-8');
      fs.writeFileSync(path.join(convDir, 'messages', 'm2.json'), JSON.stringify({ role: 'assistant', message: 'hello' }), 'utf-8');
    }
  };

  it('copies source conversation into target history with index entry', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-sync-'));
    try {
      const srcUid = 'src-uid';
      const tgtUid = 'tgt-uid';
      const ws = 'workspace-hash';
      makeTree(root, srcUid, ws, [{ id: 'conv-1', name: 'My Chat' }]);
      makeTree(root, tgtUid, ws, [{ id: 'existing', name: 'Existing' }]);

      const conversation: SyncConversation = {
        id: 'conv-1',
        workspaceHash: ws,
        name: 'My Chat',
        createdAt: '2026-12-18T00:00:00.000Z',
      };
      const result = copyConversationToAccount(srcUid, tgtUid, conversation, root);
      expect(result.ok).toBe(true);

      const targetWs = path.join(root, tgtUid, 'VSCode', tgtUid, 'history', ws);
      const targetIndex = JSON.parse(fs.readFileSync(path.join(targetWs, 'index.json'), 'utf-8'));
      expect(targetIndex.conversations.map((c: { id: string }) => c.id)).toContain('conv-1');
      // original conversation preserved
      expect(targetIndex.conversations.map((c: { id: string }) => c.id)).toContain('existing');
      // full messages copied including assistant reply
      const targetConv = path.join(targetWs, 'conv-1');
      expect(fs.existsSync(path.join(targetConv, 'messages', 'm1.json'))).toBe(true);
      expect(fs.existsSync(path.join(targetConv, 'messages', 'm2.json'))).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('overwrites an existing conversation with same id', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-sync-'));
    try {
      const srcUid = 'src-uid';
      const tgtUid = 'tgt-uid';
      const ws = 'workspace-hash';
      makeTree(root, srcUid, ws, [{ id: 'conv-1', name: 'Source Version' }]);
      makeTree(root, tgtUid, ws, [{ id: 'conv-1', name: 'Old Version' }]);
      // differentiate source message content
      fs.writeFileSync(
        path.join(root, srcUid, 'VSCode', srcUid, 'history', ws, 'conv-1', 'messages', 'm1.json'),
        JSON.stringify({ role: 'user', message: 'from source' }),
        'utf-8'
      );

      const conversation: SyncConversation = { id: 'conv-1', workspaceHash: ws, name: 'Source Version' };
      const result = copyConversationToAccount(srcUid, tgtUid, conversation, root);
      expect(result.ok).toBe(true);

      const targetIndex = JSON.parse(
        fs.readFileSync(path.join(root, tgtUid, 'VSCode', tgtUid, 'history', ws, 'index.json'), 'utf-8')
      );
      const ids = targetIndex.conversations.map((c: { id: string }) => c.id);
      expect(ids.filter((id: string) => id === 'conv-1')).toHaveLength(1);
      expect(targetIndex.conversations.find((c: { id: string }) => c.id === 'conv-1').name).toBe('Source Version');
      const copied = JSON.parse(
        fs.readFileSync(path.join(root, tgtUid, 'VSCode', tgtUid, 'history', ws, 'conv-1', 'messages', 'm1.json'), 'utf-8')
      );
      expect(copied.message).toBe('from source');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects same source and target account', () => {
    const result = copyConversationToAccount('same', 'same', { id: 'x', workspaceHash: 'w', name: '' });
    expect(result.ok).toBe(false);
  });
});

describe('chat message sync: build importable archive', () => {
  it('builds a CodeBuddy conversation archive with full messages', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-archive-'));
    try {
      const uid = 'src-uid';
      const ws = 'workspace-hash';
      const wsDir = path.join(root, uid, 'VSCode', uid, 'history', ws);
      fs.mkdirSync(path.join(wsDir, 'conv-1', 'messages'), { recursive: true });
      fs.writeFileSync(
        path.join(wsDir, 'index.json'),
        JSON.stringify({
          conversations: [
            { id: 'conv-1', type: 'craft', name: 'My Chat', createdAt: '2026-12-18T00:00:00.000Z', lastMessageAt: '2026-12-18T01:00:00.000Z' },
          ],
        }),
        'utf-8'
      );
      fs.writeFileSync(
        path.join(wsDir, 'conv-1', 'index.json'),
        JSON.stringify({
          messages: [{ id: 'm1', role: 'user', type: 'text' }, { id: 'm2', role: 'assistant', type: 'text' }],
          requests: [{ id: 'r1', type: 'craft', state: 'complete', messages: ['m1', 'm2'] }],
        }),
        'utf-8'
      );
      fs.writeFileSync(path.join(wsDir, 'conv-1', 'messages', 'm1.json'), JSON.stringify({ role: 'user', message: 'hello', id: 'm1' }), 'utf-8');
      fs.writeFileSync(path.join(wsDir, 'conv-1', 'messages', 'm2.json'), JSON.stringify({ role: 'assistant', message: 'hi there', id: 'm2' }), 'utf-8');

      const result = buildConversationArchive(uid, { id: 'conv-1', workspaceHash: ws, name: 'My Chat' }, root);
      expect(result.ok).toBe(true);
      expect(result.archive?.schema).toBe('codebuddy.conversation');
      expect(result.archive?.schemaVersion).toBe(1);
      const conv = result.archive!.data.conversations[0] as { requests: Array<{ messages: Array<{ id: string; role: string; message: string }> }> };
      expect(conv.requests).toHaveLength(1);
      expect(conv.requests[0].messages.map((m) => m.id)).toEqual(['m1', 'm2']);
      expect(conv.requests[0].messages[1].role).toBe('assistant');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
