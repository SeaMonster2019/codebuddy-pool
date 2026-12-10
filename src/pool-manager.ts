import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { syncChatHistoryBetweenAccounts } from './chat-history-sync.js';
import { getActiveIdeAccountInfo, switchIdeToAccount } from './ide-switcher.js';
import {
  credentialFromManualToken,
  decodeJwtClaims,
  scanDesktopAuthFiles,
  scanIdeSessions,
} from './local-discovery.js';
import { cancelOAuthLogin, pollOAuthLogin, startOAuthLogin } from './oauth.js';
import {
  localDayKey,
  pickBestAccount,
  preferredAccountName,
  rankPoolAccounts,
  regionOfDomain,
} from './ranking.js';
import { parseTransferJson, serializeTransferJson } from './transfer.js';
import { resolveWebCenterUrl } from './web-center.js';
import type {
  AccountRuntimeSnapshot,
  ActivityLogEntry,
  CodeBuddyRegion,
  PoolAccountCredential,
  PoolAccountView,
  PoolFullStateView,
  PoolPersistedState,
  PoolSettingsView,
  TravelInfo,
} from './types.js';
import {
  CodeBuddyUpstreamClient,
  isUpstreamAuthError,
  resolveCnGatewayOverride,
} from './upstream.js';

const VAULT_SECRET_KEY = 'codebuddyPool.vault.v1';
const STATE_GLOBAL_KEY = 'codebuddyPool.state.v1';
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const BATCH_GAP_MS = 350;
const MAX_LOGS = 80;

const AUTO_CHECKIN_BACKOFF_MS = [30_000, 60_000, 2 * 60_000, 5 * 60_000, 15 * 60_000];

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class AccountPoolManager implements vscode.Disposable {
  private readonly _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChange = this._onDidChange.event;

  private readonly upstream: CodeBuddyUpstreamClient;
  private readonly credentials = new Map<string, PoolAccountCredential>();
  private state: PoolPersistedState = {
    pooledAccountIds: [],
    manualOrderIds: [],
    dismissedIds: [],
    snapshots: {},
  };
  private logs: ActivityLogEntry[] = [];
  private busyAction: string | undefined;
  private lastRefreshAtMs: number | undefined;
  private activeOAuth?: {
    loginId: string;
    region: CodeBuddyRegion;
    verificationUri: string;
    expiresAtMs: number;
    pollTimer?: ReturnType<typeof setInterval>;
  };

  private refreshInFlight = new Map<string, Promise<PoolAccountCredential | undefined>>();
  private pollTimer?: ReturnType<typeof setInterval>;
  private travelWakeTimer?: ReturnType<typeof setTimeout>;
  private checkinRetryTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly logChannel: vscode.OutputChannel
  ) {
    this.upstream = new CodeBuddyUpstreamClient({
      cnGatewayOverride: () => {
        try {
          return resolveCnGatewayOverride(this.getSettings().cnGatewayBase);
        } catch {
          return undefined;
        }
      },
    });
  }

  dispose(): void {
    this.disposed = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.travelWakeTimer) clearTimeout(this.travelWakeTimer);
    if (this.checkinRetryTimer) clearTimeout(this.checkinRetryTimer);
    if (this.activeOAuth?.pollTimer) clearInterval(this.activeOAuth.pollTimer);
    this._onDidChange.dispose();
  }

  private writeLog(
    level: ActivityLogEntry['level'],
    action: string,
    message: string,
    accountName?: string
  ): void {
    const entry: ActivityLogEntry = {
      id: randomUUID().slice(0, 8),
      atMs: Date.now(),
      level,
      action,
      message,
      ...(accountName ? { accountName } : {}),
    };
    this.logs.unshift(entry);
    if (this.logs.length > MAX_LOGS) this.logs.length = MAX_LOGS;
    const prefix = accountName ? `[${action}] (${accountName})` : `[${action}]`;
    this.logChannel.appendLine(
      `[${new Date().toISOString()}] ${level.toUpperCase()} ${prefix} ${message}`
    );
    this._onDidChange.fire();
  }

  clearLogs(): void {
    this.logs = [];
    this._onDidChange.fire();
  }

  getSettings(): PoolSettingsView {
    const cfg = vscode.workspace.getConfiguration('codebuddyPool');
    return {
      autoCheckin: cfg.get<boolean>('autoCheckin', true),
      autoActiveCheckin: cfg.get<boolean>('autoActiveCheckin', false),
      autoTravel: cfg.get<boolean>('autoTravel', true),
      autoClaimBuddy: cfg.get<boolean>('autoClaimBuddy', true),
      autoRedeemGrowth: cfg.get<boolean>('autoRedeemGrowth', false),
      renewOnStartup: cfg.get<boolean>('renewOnStartup', false),
      syncChatOnSwitch: cfg.get<boolean>('syncChatOnSwitch', false),
      refreshIntervalMinutes: cfg.get<number>('refreshIntervalMinutes', 30),
      statusBarCompact: cfg.get<boolean>('statusBarCompact', false),
      cnGatewayBase: cfg.get<string>('cnGatewayBase', ''),
    };
  }

  async updateSetting<K extends keyof PoolSettingsView>(
    key: K,
    value: PoolSettingsView[K]
  ): Promise<void> {
    if (key === 'cnGatewayBase' && typeof value === 'string') {
      resolveCnGatewayOverride(value);
    }
    const cfg = vscode.workspace.getConfiguration('codebuddyPool');
    await cfg.update(key, value, vscode.ConfigurationTarget.Global);
    if (key === 'refreshIntervalMinutes') {
      this.schedulePeriodicPoll();
    }
    if (key === 'autoCheckin' && value === true) {
      void this.runAutoCheckinIfDue();
    }
    if (key === 'autoActiveCheckin' && value === true) {
      void this.refreshAllAccounts({ runAutoTasks: true, silentNotifications: true });
    }
    if ((key === 'autoTravel' || key === 'autoClaimBuddy') && value === true) {
      void this.runAutoTravelForPool();
    }
    this._onDidChange.fire();
  }

  async initialize(): Promise<void> {
    await this.loadFromStorage();
    await this.syncLocalAccounts({ silent: true, clearDismissed: false });
    await this.detectCurrentIdeActiveAccount();

    this.schedulePeriodicPoll();
    void this.refreshAllAccounts({
      runAutoTasks: true,
      silentNotifications: false,
      forceRefreshTokens: this.getSettings().renewOnStartup,
    });
  }

  private async loadFromStorage(): Promise<void> {
    const savedState = this.context.globalState.get<Partial<PoolPersistedState>>(STATE_GLOBAL_KEY);
    if (savedState && typeof savedState === 'object') {
      this.state = {
        pooledAccountIds: Array.isArray(savedState.pooledAccountIds)
          ? savedState.pooledAccountIds
          : [],
        manualOrderIds: Array.isArray(savedState.manualOrderIds) ? savedState.manualOrderIds : [],
        activeAccountId: savedState.activeAccountId,
        dismissedIds: Array.isArray(savedState.dismissedIds) ? savedState.dismissedIds : [],
        snapshots:
          savedState.snapshots && typeof savedState.snapshots === 'object'
            ? savedState.snapshots
            : {},
        autoCheckinDay: savedState.autoCheckinDay,
        autoCheckinDoneIds: Array.isArray(savedState.autoCheckinDoneIds)
          ? savedState.autoCheckinDoneIds
          : [],
        autoCheckinFailures: savedState.autoCheckinFailures ?? 0,
        autoCheckinLastAttemptMs: savedState.autoCheckinLastAttemptMs,
        autoActiveCheckinDay: savedState.autoActiveCheckinDay,
        autoActiveCheckinDoneIds: Array.isArray(savedState.autoActiveCheckinDoneIds)
          ? savedState.autoActiveCheckinDoneIds
          : [],
      };
    }

    try {
      const rawVault = await this.context.secrets.get(VAULT_SECRET_KEY);
      if (rawVault) {
        const list = JSON.parse(rawVault) as PoolAccountCredential[];
        if (Array.isArray(list)) {
          for (const c of list) {
            if (c && typeof c.id === 'string' && c.accessToken) {
              this.credentials.set(c.id, c);
            }
          }
        }
      }
    } catch (err) {
      this.logChannel.appendLine(`[vault] Failed to parse vault secret: ${String(err)}`);
    }
  }

  private async saveVault(): Promise<void> {
    const list = [...this.credentials.values()];
    await this.context.secrets.store(VAULT_SECRET_KEY, JSON.stringify(list));
  }

  private async saveState(): Promise<void> {
    await this.context.globalState.update(STATE_GLOBAL_KEY, this.state);
  }

  async detectCurrentIdeActiveAccount(): Promise<void> {
    const live = await getActiveIdeAccountInfo();
    if (live?.uid) {
      for (const cred of this.credentials.values()) {
        if (cred.uid === live.uid) {
          this.state.activeAccountId = cred.id;
          await this.saveState();
          this._onDidChange.fire();
          return;
        }
      }
    }
    if (!this.state.activeAccountId && this.credentials.size > 0) {
      const first = this.credentials.values().next().value as PoolAccountCredential | undefined;
      if (first) {
        this.state.activeAccountId = first.id;
        await this.saveState();
        this._onDidChange.fire();
      }
    }
  }

  getViewState(): PoolFullStateView {
    const nowMs = Date.now();
    const today = localDayKey(nowMs);
    const poolSet = new Set(this.state.pooledAccountIds);

    const rawItems = [...this.credentials.values()].map((cred) => {
      const snap = this.state.snapshots[cred.id];
      let checkin = snap?.checkin;
      if (
        checkin &&
        checkin.checkedDay &&
        checkin.checkedDay !== today &&
        checkin.state === 'claimed'
      ) {
        checkin = {
          state: 'unclaimed',
          streakDays: checkin.streakDays,
          updatedAtMs: checkin.updatedAtMs,
        };
      }
      return {
        cred,
        id: cred.id,
        enterprise: Boolean(cred.enterpriseId),
        authRejected: snap?.authRejected === true,
        expiresAtMs: cred.expiresAtMs,
        credits: snap?.credits,
        checkin,
        travel: snap?.travel,
        growth: snap?.growth,
      };
    });

    const ranked = rankPoolAccounts(
      rawItems,
      nowMs,
      this.state.manualOrderIds,
      this.state.activeAccountId
    );

    const accounts: PoolAccountView[] = ranked.map((r, idx) => ({
      id: r.cred.id,
      uid: r.cred.uid,
      ...(r.cred.uin ? { uin: r.cred.uin } : {}),
      name: preferredAccountName(r.cred),
      region: regionOfDomain(r.cred.domain),
      domain: r.cred.domain,
      enterprise: r.enterprise,
      ...(r.cred.enterpriseName ? { enterpriseName: r.cred.enterpriseName } : {}),
      ...(r.cred.avatarUrl ? { avatarUrl: r.cred.avatarUrl } : {}),
      source: r.cred.source,
      expiresAtMs: r.cred.expiresAtMs,
      hasRefreshToken: Boolean(r.cred.refreshToken),
      inPool: poolSet.has(r.cred.id),
      isActive: r.cred.id === this.state.activeAccountId,
      authRejected: r.authRejected,
      rank: idx + 1,
      ...(r.credits ? { credits: r.credits } : {}),
      ...(r.checkin ? { checkin: r.checkin } : {}),
      ...(r.travel ? { travel: r.travel } : {}),
      ...(r.growth ? { growth: r.growth } : {}),
    }));

    const activeAccount = accounts.find((a) => a.isActive) ?? accounts[0];

    return {
      accounts,
      ...(activeAccount ? { activeAccount } : {}),
      settings: this.getSettings(),
      logs: this.logs,
      ...(this.busyAction ? { busyAction: this.busyAction } : {}),
      ...(this.activeOAuth
        ? {
            oauthSession: {
              loginId: this.activeOAuth.loginId,
              region: this.activeOAuth.region,
              verificationUri: this.activeOAuth.verificationUri,
              expiresAtMs: this.activeOAuth.expiresAtMs,
            },
          }
        : {}),
      ...(this.lastRefreshAtMs ? { lastRefreshAtMs: this.lastRefreshAtMs } : {}),
    };
  }

  private isCredentialNewer(
    candidate: PoolAccountCredential,
    baseline: PoolAccountCredential
  ): boolean {
    const candidateRefresh = candidate.lastRefreshAtMs ?? 0;
    const baselineRefresh = baseline.lastRefreshAtMs ?? 0;
    if (candidateRefresh !== baselineRefresh) return candidateRefresh > baselineRefresh;
    const candidateExpiry = candidate.expiresAtMs ?? 0;
    const baselineExpiry = baseline.expiresAtMs ?? 0;
    if (candidateExpiry !== baselineExpiry) return candidateExpiry > baselineExpiry;
    return false;
  }

  private upsertCredential(
    incoming: PoolAccountCredential,
    autoJoinPool = true,
    options?: { preferExistingToken?: boolean }
  ): boolean {
    const existing = this.credentials.get(incoming.id);
    let merged: PoolAccountCredential;
    if (!existing) {
      merged = incoming;
    } else {
      merged = {
        ...existing,
        ...incoming,
        refreshToken: incoming.refreshToken || existing.refreshToken,
        displayName: incoming.displayName ?? existing.displayName,
        enterpriseUserName: incoming.enterpriseUserName ?? existing.enterpriseUserName,
        nickname: incoming.nickname ?? existing.nickname,
        avatarUrl: incoming.avatarUrl ?? existing.avatarUrl,
        uin: incoming.uin ?? existing.uin,
        rawAccounts: incoming.rawAccounts ?? existing.rawAccounts,
      };
      if (options?.preferExistingToken && !this.isCredentialNewer(incoming, existing)) {
        merged.accessToken = existing.accessToken;
        merged.refreshToken = existing.refreshToken || incoming.refreshToken;
        merged.expiresAtMs = existing.expiresAtMs;
        merged.refreshExpiresAtMs = existing.refreshExpiresAtMs ?? incoming.refreshExpiresAtMs;
        merged.lastRefreshAtMs = existing.lastRefreshAtMs;
        merged.domain = existing.domain;
      }
    }

    const isNew = !existing;
    this.credentials.set(merged.id, merged);

    if (!existing || existing.accessToken !== merged.accessToken) {
      const snap = this.state.snapshots[merged.id];
      if (snap?.authRejected) {
        this.state.snapshots[merged.id] = { ...snap, authRejected: false, lastError: undefined };
      }
    }

    if (isNew && autoJoinPool && !this.state.pooledAccountIds.includes(merged.id)) {
      this.state.pooledAccountIds.push(merged.id);
    }
    if (!this.state.activeAccountId) {
      this.state.activeAccountId = merged.id;
    }
    return isNew;
  }

  private async ensureFreshCredential(
    id: string,
    force = false
  ): Promise<PoolAccountCredential | undefined> {
    const cred = this.credentials.get(id);
    if (!cred) return undefined;

    const inflight = this.refreshInFlight.get(id);
    if (inflight) return inflight;

    const nowMs = Date.now();
    const needsRefresh =
      cred.refreshToken !== '' &&
      (force || (cred.expiresAtMs > 0 && cred.expiresAtMs - nowMs <= REFRESH_MARGIN_MS));

    if (!needsRefresh) {
      if (force) {
        this.writeLog(
          'info',
          '启动续期',
          cred.refreshToken ? '跳过：无需刷新' : '跳过：未保存 refreshToken',
          preferredAccountName(cred)
        );
      }
      return cred;
    }

    const task = (async (): Promise<PoolAccountCredential | undefined> => {
      try {
        const base = this.credentials.get(id);
        if (!base) return undefined;

        const outcome = await this.upstream.refreshToken(base);
        const jwtExpMs = decodeJwtClaims(outcome.accessToken).expMs;
        const refreshedExpiryMs = outcome.expiresInSec
          ? Date.now() + outcome.expiresInSec * 1000
          : jwtExpMs ?? base.expiresAtMs;

        const current = this.credentials.get(id);
        if (
          !current ||
          current.accessToken !== base.accessToken ||
          current.refreshToken !== base.refreshToken
        ) {
          return current;
        }

        const updated: PoolAccountCredential = {
          ...current,
          accessToken: outcome.accessToken,
          refreshToken: outcome.refreshToken ?? current.refreshToken,
          expiresAtMs: refreshedExpiryMs,
          domain: outcome.domain ?? current.domain,
          lastRefreshAtMs: Date.now(),
        };
        this.credentials.set(id, updated);
        await this.saveVault();
        if (force) {
          const fmt = (ms: number) => (ms ? new Date(ms).toLocaleString() : '未知');
          const source = outcome.expiresInSec ? 'expiresIn' : jwtExpMs ? 'JWT exp' : '沿用原值';
          this.writeLog(
            'info',
            '启动续期',
            `${fmt(base.expiresAtMs)} → ${fmt(refreshedExpiryMs)}（${source}）`,
            preferredAccountName(base)
          );
        }
        return updated;
      } catch (err) {
        if (isUpstreamAuthError(err)) {
          if (this.credentials.has(id)) this.markAuthRejected(id, err.message);
          throw err;
        }
        const base = this.credentials.get(id);
        if (base && base.expiresAtMs > Date.now()) {
          return base;
        }
        throw err;
      } finally {
        this.refreshInFlight.delete(id);
      }
    })();

    this.refreshInFlight.set(id, task);
    return task;
  }

  private markAuthRejected(id: string, reason: string): void {
    const prev: AccountRuntimeSnapshot = this.state.snapshots[id] ?? {};
    this.state.snapshots[id] = { ...prev, authRejected: true, lastError: reason };
    void this.saveState();
    this._onDidChange.fire();
  }

  async syncLocalAccounts(options?: {
    silent?: boolean;
    clearDismissed?: boolean;
  }): Promise<number> {
    if (options?.clearDismissed) {
      this.state.dismissedIds = [];
    }
    const dismissed = new Set(this.state.dismissedIds);

    const ideCreds = await scanIdeSessions(vscode.env.appName, (m) =>
      this.logChannel.appendLine(m)
    );
    const desktop = await scanDesktopAuthFiles((m) => this.logChannel.appendLine(m));

    let added = 0;
    for (const c of [...ideCreds, ...desktop.credentials]) {
      if (dismissed.has(c.id)) continue;
      if (this.upsertCredential(c, true, { preferExistingToken: true })) {
        added++;
      }
    }

    await this.saveVault();
    await this.saveState();
    await this.detectCurrentIdeActiveAccount();
    this._onDidChange.fire();

    if (!options?.silent) {
      const msg =
        added > 0
          ? `已同步并新增 ${added} 个本机账号（当前共 ${this.credentials.size} 个）`
          : `本机扫描完成，未发现新账号（当前共 ${this.credentials.size} 个）`;
      this.writeLog('info', '本地同步', msg);
      void vscode.window.showInformationMessage(`CodeBuddy 账号池：${msg}`);
    }
    return added;
  }

  async beginOAuthLogin(region: CodeBuddyRegion): Promise<void> {
    if (this.activeOAuth?.pollTimer) {
      clearInterval(this.activeOAuth.pollTimer);
      cancelOAuthLogin(this.activeOAuth.loginId);
      this.activeOAuth = undefined;
    }

    const cnBase =
      region === 'cn'
        ? resolveCnGatewayOverride(this.getSettings().cnGatewayBase)
        : undefined;
    const started = await startOAuthLogin(region, cnBase ? { base: cnBase } : undefined);
    if ('error' in started) {
      this.writeLog('error', '扫码登录', started.error);
      void vscode.window.showErrorMessage(`发起登录失败：${started.error}`);
      return;
    }

    const pollTimer = setInterval(() => {
      void this.tickOAuthPoll(started.loginId);
    }, 2500);

    this.activeOAuth = {
      loginId: started.loginId,
      region,
      verificationUri: started.verificationUri,
      expiresAtMs: started.expiresAtMs,
      pollTimer,
    };
    this._onDidChange.fire();

    await vscode.env.openExternal(vscode.Uri.parse(started.verificationUri));
    this.writeLog(
      'info',
      '扫码登录',
      `已打开${region === 'cn' ? '国内版扫码' : '国际版网页'}授权页，等待确认…`
    );
  }

  cancelActiveOAuth(): void {
    if (!this.activeOAuth) return;
    if (this.activeOAuth.pollTimer) clearInterval(this.activeOAuth.pollTimer);
    cancelOAuthLogin(this.activeOAuth.loginId);
    this.activeOAuth = undefined;
    this.writeLog('info', '扫码登录', '已取消登录等待');
    this._onDidChange.fire();
  }

  private async tickOAuthPoll(loginId: string): Promise<void> {
    if (!this.activeOAuth || this.activeOAuth.loginId !== loginId) return;
    const outcome = await pollOAuthLogin(loginId);
    if (!outcome.done) return;

    if (this.activeOAuth.pollTimer) clearInterval(this.activeOAuth.pollTimer);
    this.activeOAuth = undefined;

    if ('error' in outcome) {
      this.writeLog('warn', '扫码登录', outcome.error);
      this._onDidChange.fire();
      return;
    }

    const cred = outcome.credential;
    this.state.dismissedIds = this.state.dismissedIds.filter((id) => id !== cred.id);
    this.upsertCredential(cred, true);
    await this.saveVault();
    await this.saveState();

    const name = preferredAccountName(cred);
    this.writeLog('success', '扫码登录', `成功添加账号「${name}」`, name);
    void vscode.window.showInformationMessage(`CodeBuddy 账号池：已添加账号「${name}」`);
    await this.refreshSingleAccount(cred.id, { runAutoTasks: true });
  }

  async addManualTokenAccount(accessToken: string, refreshToken = ''): Promise<void> {
    const cred = credentialFromManualToken(accessToken, refreshToken);
    if (!cred) return;
    this.state.dismissedIds = this.state.dismissedIds.filter((id) => id !== cred.id);
    this.upsertCredential(cred, true);
    await this.saveVault();
    await this.saveState();

    const name = preferredAccountName(cred);
    this.writeLog('success', '手动添加', `已添加账号「${name}」`, name);
    await this.refreshSingleAccount(cred.id, { runAutoTasks: true });
  }

  async importAccountsInteractive(): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
      title: '选择要导入的 CodeBuddy / WorkBuddy 账号池 JSON 文件',
      canSelectMany: false,
      filters: { JSON: ['json'] },
    });
    if (!picked || picked.length === 0 || !picked[0]) return;

    try {
      const bytes = await vscode.workspace.fs.readFile(picked[0]);
      const text = Buffer.from(bytes).toString('utf8');
      const { imported, skipped } = parseTransferJson(text);
      if (imported.length === 0) {
        void vscode.window.showWarningMessage(
          `未导入任何有效账号（跳过 ${skipped} 条记录）`
        );
        return;
      }
      for (const cred of imported) {
        this.state.dismissedIds = this.state.dismissedIds.filter((id) => id !== cred.id);
        this.upsertCredential(cred, true);
      }
      await this.saveVault();
      await this.saveState();
      this._onDidChange.fire();

      const msg = `成功导入 ${imported.length} 个账号${skipped > 0 ? `（跳过 ${skipped} 条）` : ''}`;
      this.writeLog('success', '导入账号', msg);
      void vscode.window.showInformationMessage(`CodeBuddy 账号池：${msg}`);
      void this.refreshAllAccounts({ runAutoTasks: true, silentNotifications: true });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.writeLog('error', '导入账号', message);
      void vscode.window.showErrorMessage(`导入失败：${message}`);
    }
  }

  async exportAccountsInteractive(): Promise<void> {
    const list = [...this.credentials.values()];
    if (list.length === 0) {
      void vscode.window.showWarningMessage('当前账号池为空，无可导出的账号');
      return;
    }
    const target = await vscode.window.showSaveDialog({
      title: '导出 CodeBuddy 账号池凭据（包含敏感令牌，请妥善保管）',
      defaultUri: vscode.Uri.file(`codebuddy-accounts-${localDayKey()}.json`),
      filters: { JSON: ['json'] },
    });
    if (!target) return;

    const content = serializeTransferJson(list);
    await vscode.workspace.fs.writeFile(target, Buffer.from(content, 'utf8'));
    this.writeLog('success', '导出账号', `已导出 ${list.length} 个账号到 ${target.fsPath}`);
    void vscode.window.showInformationMessage(`已导出 ${list.length} 个账号凭据`);
  }

  async setAccountInPool(id: string, inPool: boolean): Promise<void> {
    const set = new Set(this.state.pooledAccountIds);
    if (inPool) set.add(id);
    else set.delete(id);
    this.state.pooledAccountIds = [...set];
    await this.saveState();
    this._onDidChange.fire();
  }

  async setAllAccountsInPool(inPool: boolean): Promise<void> {
    this.state.pooledAccountIds = inPool ? [...this.credentials.keys()] : [];
    await this.saveState();
    this._onDidChange.fire();
  }

  async removeAccount(id: string): Promise<void> {
    const cred = this.credentials.get(id);
    if (!cred) return;
    const name = preferredAccountName(cred);
    this.credentials.delete(id);
    this.state.pooledAccountIds = this.state.pooledAccountIds.filter((x) => x !== id);
    this.state.manualOrderIds = this.state.manualOrderIds.filter((x) => x !== id);
    if (!this.state.dismissedIds.includes(id)) {
      this.state.dismissedIds.push(id);
    }
    delete this.state.snapshots[id];
    if (this.state.activeAccountId === id) {
      this.state.activeAccountId = this.credentials.keys().next().value;
    }
    await this.saveVault();
    await this.saveState();
    this.writeLog('info', '移除账号', `已移除账号「${name}」（点击本地同步可重新找回桌面登录）`, name);
  }

  /**
   * Open the account's web interface center in the system browser.
   *
   * Uses the cached credential to mint a short-lived SSO device code so the
   * browser session is switched to this exact account before landing on the
   * target page. Without this bridge the web app would keep showing whichever
   * account the browser happened to have logged in via cookies.
   */
  async openWebCenterForAccount(id: string): Promise<void> {
    let cred: PoolAccountCredential | undefined;
    try {
      cred = await this.ensureFreshCredential(id);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      void vscode.window.showErrorMessage(`打开网页中心失败（凭据续期失败）：${msg}`);
      return;
    }
    if (!cred) {
      void vscode.window.showWarningMessage('账号不存在或凭据不可用，无法打开网页中心');
      return;
    }

    const name = preferredAccountName(cred);
    const url = await resolveWebCenterUrl(cred);
    this.writeLog('info', '打开网页中心', `正在为「${name}」打开网页界面中心`, name);
    await vscode.env.openExternal(vscode.Uri.parse(url));
  }

  async switchToAccount(id: string): Promise<boolean> {
    let cred: PoolAccountCredential | undefined;
    try {
      cred = await this.ensureFreshCredential(id);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      void vscode.window.showErrorMessage(`切换账号失败（凭据续期失败）：${msg}`);
      return false;
    }
    if (!cred) return false;

    const name = preferredAccountName(cred);
    this.busyAction = `正在切换到 ${name}…`;
    this._onDidChange.fire();

    let undoChatSync: (() => void) | undefined;
    if (this.getSettings().syncChatOnSwitch) {
      const previous = this.state.activeAccountId
        ? this.credentials.get(this.state.activeAccountId)
        : undefined;
      if (previous && previous.uid !== cred.uid) {
        try {
          const workspacePath =
            vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ??
            vscode.workspace.workspaceFile?.fsPath ??
            '';
          const result = syncChatHistoryBetweenAccounts(
            previous.uid,
            cred.uid,
            workspacePath,
            (m) => this.logChannel.appendLine(m)
          );
          undoChatSync = result.undo;
          if (result.message) {
            this.writeLog(result.changed ? 'success' : 'warn', '聊天同步', result.message, name);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.writeLog('warn', '聊天同步', `合并会话失败（不影响切换）：${msg}`, name);
        }
      }
    }

    try {
      const res = await switchIdeToAccount(cred, (m) => this.logChannel.appendLine(m));
      if (!res.ok) {
        undoChatSync?.();
        this.writeLog('warn', '切换账号', res.error ?? '切换失败', name);
        void vscode.window.showWarningMessage(`切换「${name}」失败，账号池状态未变更：${res.error ?? '未知原因'}`);
        return false;
      }

      this.state.activeAccountId = cred.id;
      await this.saveState();
      this.writeLog('success', '切换账号', `已无感切换 VS Code CodeBuddy 至「${name}」`, name);
      void vscode.window.showInformationMessage(`已切换 CodeBuddy 账号至：${name}`);
      return true;
    } catch (err) {
      undoChatSync?.();
      const msg = err instanceof Error ? err.message : String(err);
      this.writeLog('error', '切换账号', msg, name);
      void vscode.window.showErrorMessage(`切换账号失败：${msg}`);
      return false;
    } finally {
      this.busyAction = undefined;
      this._onDidChange.fire();
    }
  }

  async switchToBestAccount(): Promise<boolean> {
    const view = this.getViewState();
    const poolCandidates = view.accounts.filter((a) => a.inPool && !a.authRejected);
    const candidates =
      poolCandidates.length > 0
        ? poolCandidates
        : view.accounts.filter((a) => !a.authRejected);
    const best = pickBestAccount(
      candidates,
      Date.now(),
      this.state.manualOrderIds,
      this.state.activeAccountId
    );
    if (!best) {
      void vscode.window.showWarningMessage('当前没有可用的账号可供切换');
      return false;
    }
    if (best.id === this.state.activeAccountId) {
      void vscode.window.showInformationMessage(
        `当前已在最优账号「${best.name}」（剩余 ${best.credits?.total ?? '—'} 积分）`
      );
      return true;
    }
    return this.switchToAccount(best.id);
  }

  /** Refresh credits, check-in, Buddy adoption/opening, and travel for one account. */
  async refreshSingleAccount(
    id: string,
    options?: { runAutoTasks?: boolean; forceRefreshToken?: boolean }
  ): Promise<void> {
    let cred: PoolAccountCredential | undefined;
    try {
      cred = await this.ensureFreshCredential(id, options?.forceRefreshToken ?? false);
    } catch (err: unknown) {
      const raw = this.credentials.get(id);
      const msg = err instanceof Error ? err.message : String(err);
      this.writeLog('error', '凭据续期', msg, raw ? preferredAccountName(raw) : undefined);
      return;
    }
    if (!cred) return;

    const name = preferredAccountName(cred);
    const prev: AccountRuntimeSnapshot = this.state.snapshots[id] ?? {};
    const inPool = this.state.pooledAccountIds.includes(id);
    const settings = this.getSettings();

    try {
      // 1. Check-in
      let checkin = prev.checkin;
      if (options?.runAutoTasks && settings.autoCheckin && inPool) {
        const res = await this.upstream.ensureDailyCheckin(cred);
        checkin = res.info;
        if (res.freshlyClaimed) {
          const bonus = res.info.todayCredit ? ` +${res.info.todayCredit} 积分` : '';
          this.writeLog('success', '自动签到', `签到成功${bonus}`, name);
        }
      } else {
        checkin = await this.upstream.fetchCheckinStatus(cred);
      }

      if (options?.runAutoTasks && settings.autoActiveCheckin && inPool) {
        const today = localDayKey();
        if (this.state.autoActiveCheckinDay !== today) {
          this.state.autoActiveCheckinDay = today;
          this.state.autoActiveCheckinDoneIds = [];
        }
        const done = this.state.autoActiveCheckinDoneIds ?? [];
        if (!done.includes(id)) {
          try {
            const activeMap = await this.upstream.fetchMonthlyActiveMap(cred);
            if (activeMap?.todayActive) {
              this.writeLog(
                'info',
                '自动活跃签到',
                `活跃地图显示今日已活跃（${activeMap.source}），跳过对话`,
                name
              );
            } else {
              const result = await this.upstream.sendActiveCheckinMessage(cred);
              if (result.ok) {
                this.writeLog('success', '自动活跃签到', `已用 ${result.model} 发送最简对话`, name);
              } else {
                this.writeLog('warn', '自动活跃签到', result.message ?? '发送失败', name);
              }
            }
            done.push(id);
            this.state.autoActiveCheckinDoneIds = done;
            await this.saveState();
          } catch (err) {
            if (isUpstreamAuthError(err)) this.markAuthRejected(id, err.message);
            this.writeLog(
              'warn',
              '自动活跃签到',
              err instanceof Error ? err.message : String(err),
              name
            );
          }
        }
      }

      // 2. Buddy Travel + Auto Claim/Open/Activate Buddy ( skip enterprise accounts )
      let travel = prev.travel;
      if (!cred.enterpriseId) {
        if (options?.runAutoTasks && settings.autoTravel && inPool) {
          const res = await this.upstream.runBuddyTravelCycle(cred, prev.travel, {
            autoClaimBuddy: settings.autoClaimBuddy,
          });
          travel = res.info;
          for (const act of res.buddyActions) {
            this.writeLog('success', '自动领Buddy', act, name);
          }
          if (res.claimed) {
            this.writeLog(
              'success',
              '自动旅行',
              res.claimedCredit ? `领取旅行奖励 +${res.claimedCredit} 积分` : '已领取旅行积分',
              name
            );
          }
          if (res.departed) {
            const loc = res.info.locationName ? `前往${res.info.locationName}` : '';
            this.writeLog(
              'success',
              '自动旅行',
              `已派出${res.info.buddyName ? `「${res.info.buddyName}」` : ' Buddy '}${loc}${res.departHours ? `（${res.departHours}h）` : ''}`,
              name
            );
          } else if (res.info.state === 'no_buddy' && prev.travel?.state !== 'no_buddy') {
            this.writeLog('warn', '自动旅行', res.info.error ?? '尚未领养 Buddy', name);
          }
        } else {
          const [st, activeBuddy] = await Promise.all([
            this.upstream.fetchBuddyTravelStatus(cred, prev.travel),
            this.upstream.fetchActiveBuddyInfo(cred).catch(() => ({
              hasActive: false,
              name: undefined,
              instanceId: undefined,
            })),
          ]);
          travel = {
            ...st,
            ...(activeBuddy.name ? { buddyName: activeBuddy.name } : {}),
            ...(activeBuddy.instanceId !== undefined
              ? { buddyInstanceId: activeBuddy.instanceId }
              : {}),
            ...(!activeBuddy.hasActive && st.state === 'idle' && !st.dailyLimitReached
              ? { state: 'no_buddy' as const }
              : {}),
          };
        }
      }

      // 3. Growth Streak
      let growth = await this.upstream.fetchGrowthStreak(cred);
      if (
        growth &&
        growth.availableTiers.length > 0 &&
        options?.runAutoTasks &&
        settings.autoRedeemGrowth &&
        inPool
      ) {
        let gained = 0;
        for (const tier of growth.availableTiers) {
          try {
            const r = await this.upstream.redeemGrowthTier(cred, tier);
            gained += r.credit;
          } catch {
            break;
          }
        }
        if (gained > 0) {
          this.writeLog('success', '成长奖励', `自动兑换连签里程碑 +${gained} 积分`, name);
          growth = (await this.upstream.fetchGrowthStreak(cred)) ?? growth;
        }
      }

      // 4. Fetch Credits AFTER all rewards land so total reflects everything earned
      const credits = await this.upstream.fetchCredits(cred);

      this.state.snapshots[id] = {
        credits,
        checkin,
        ...(travel ? { travel } : {}),
        ...(growth ? { growth } : {}),
        authRejected: false,
      };
      await this.saveState();
      this.scheduleSmartTravelWakeup();
      this._onDidChange.fire();
    } catch (err: unknown) {
      if (isUpstreamAuthError(err)) {
        this.markAuthRejected(id, err.message);
        this.writeLog('error', '认证失效', err.message, name);
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        this.state.snapshots[id] = { ...prev, lastError: msg };
        await this.saveState();
        this.writeLog('warn', '刷新失败', msg, name);
      }
    }
  }

  async refreshAllAccounts(options?: {
    runAutoTasks?: boolean;
    silentNotifications?: boolean;
    forceRefreshTokens?: boolean;
  }): Promise<void> {
    const ids = [...this.credentials.keys()];
    if (ids.length === 0) return;

    this.busyAction = `正在刷新 ${ids.length} 个账号…`;
    this._onDidChange.fire();

    try {
      for (let i = 0; i < ids.length; i++) {
        if (this.disposed) return;
        if (i > 0) await sleep(BATCH_GAP_MS);
        await this.refreshSingleAccount(ids[i]!, {
          runAutoTasks: options?.runAutoTasks ?? true,
          forceRefreshToken: options?.forceRefreshTokens ?? false,
        });
      }
      this.lastRefreshAtMs = Date.now();
      if (options?.runAutoTasks && this.getSettings().autoCheckin) {
        this.evaluateAutoCheckinBackoff();
      }
    } finally {
      this.busyAction = undefined;
      this._onDidChange.fire();
    }
  }

  async checkinAccount(id: string): Promise<void> {
    const cred = await this.ensureFreshCredential(id).catch(() => undefined);
    if (!cred) return;
    const name = preferredAccountName(cred);
    this.busyAction = `正在为 ${name} 签到…`;
    this._onDidChange.fire();

    try {
      const res = await this.upstream.ensureDailyCheckin(cred);
      const credits = await this.upstream.fetchCredits(cred).catch(() => undefined);
      const prev = this.state.snapshots[id] ?? {};
      this.state.snapshots[id] = {
        ...prev,
        checkin: res.info,
        ...(credits ? { credits } : {}),
      };
      await this.saveState();

      if (res.freshlyClaimed) {
        const msg = `签到成功${res.info.todayCredit ? ` (+${res.info.todayCredit} 积分)` : ''}`;
        this.writeLog('success', '每日签到', msg, name);
        void vscode.window.showInformationMessage(`${name}：${msg}`);
      } else if (res.info.state === 'claimed') {
        this.writeLog('info', '每日签到', '今日已签到，无需重复领取', name);
        void vscode.window.showInformationMessage(`${name}：今日已签到`);
      } else if (res.info.state === 'enterprise') {
        this.writeLog('info', '每日签到', '企业账号无每日签到活动', name);
      } else if (res.info.state === 'unsupported') {
        this.writeLog('info', '每日签到', '国际区账号无每日签到活动', name);
      } else if (res.info.error) {
        this.writeLog('error', '每日签到', res.info.error, name);
        void vscode.window.showWarningMessage(`${name} 签到失败：${res.info.error}`);
      }
    } catch (err: unknown) {
      if (isUpstreamAuthError(err)) this.markAuthRejected(id, err.message);
      const msg = err instanceof Error ? err.message : String(err);
      this.writeLog('error', '每日签到', msg, name);
      void vscode.window.showErrorMessage(`${name} 签到异常：${msg}`);
    } finally {
      this.busyAction = undefined;
      this._onDidChange.fire();
    }
  }

  async checkinPooledAccounts(): Promise<void> {
    const targets = this.state.pooledAccountIds.filter((id) => this.credentials.has(id));
    if (targets.length === 0) {
      void vscode.window.showWarningMessage('请先勾选至少一个入池账号再执行批量签到');
      return;
    }
    this.busyAction = `正在批量签到 (${targets.length} 个账号)…`;
    this._onDidChange.fire();

    let newlyClaimed = 0;
    let alreadyDone = 0;
    try {
      for (let i = 0; i < targets.length; i++) {
        if (i > 0) await sleep(BATCH_GAP_MS);
        const id = targets[i]!;
        const before = this.state.snapshots[id]?.checkin?.state;
        await this.checkinAccount(id);
        const after = this.state.snapshots[id]?.checkin?.state;
        if (after === 'claimed') {
          if (before !== 'claimed') newlyClaimed++;
          else alreadyDone++;
        }
      }
      void vscode.window.showInformationMessage(
        `批量签到完成：新签 ${newlyClaimed} 个，此前已签 ${alreadyDone} 个`
      );
    } finally {
      this.busyAction = undefined;
      this._onDidChange.fire();
    }
  }

  async activeCheckinPooledAccounts(): Promise<void> {
    const targets = this.state.pooledAccountIds.filter((id) => this.credentials.has(id));
    if (targets.length === 0) {
      void vscode.window.showWarningMessage('请先勾选至少一个入池账号再执行批量活跃签到');
      return;
    }
    this.busyAction = `正在批量活跃签到 (${targets.length} 个账号)…`;
    this._onDidChange.fire();

    let succeeded = 0;
    let failed = 0;
    let skipped = 0;
    try {
      for (let i = 0; i < targets.length; i++) {
        if (i > 0) await sleep(BATCH_GAP_MS);
        const id = targets[i]!;
        const cred = await this.ensureFreshCredential(id).catch(() => undefined);
        if (!cred) {
          failed++;
          this.writeLog('warn', '批量活跃签到', '凭据不可用', id);
          continue;
        }
        const name = preferredAccountName(cred);
        try {
          const activeMap = await this.upstream.fetchMonthlyActiveMap(cred);
          if (activeMap?.todayActive) {
            skipped++;
            this.writeLog('info', '批量活跃签到', `活跃地图显示今日已活跃（${activeMap.source}），跳过对话`, name);
            continue;
          }
          const result = await this.upstream.sendActiveCheckinMessage(cred);
          if (result.ok) {
            succeeded++;
            this.writeLog('success', '批量活跃签到', `已用 ${result.model} 发送最简对话`, name);
          } else {
            failed++;
            this.writeLog('warn', '批量活跃签到', result.message ?? '发送失败', name);
          }
        } catch (err) {
          failed++;
          if (isUpstreamAuthError(err)) {
            this.markAuthRejected(id, err.message);
          }
          this.writeLog('error', '批量活跃签到', err instanceof Error ? err.message : String(err), name);
        }
      }
      void vscode.window.showInformationMessage(
        `批量活跃签到完成：成功 ${succeeded} 个，失败 ${failed} 个，今日已活跃跳过 ${skipped} 个`
      );
    } finally {
      this.busyAction = undefined;
      this._onDidChange.fire();
    }
  }

  /** Explicitly claim/adopt/open/activate Buddy for one account (and auto-depart if autoTravel is enabled). */
  async claimBuddyForAccount(
    id: string,
    options?: { interactive?: boolean }
  ): Promise<boolean> {
    const cred = await this.ensureFreshCredential(id).catch(() => undefined);
    if (!cred) return false;
    const name = preferredAccountName(cred);
    if (cred.enterpriseId) {
      if (options?.interactive) {
        void vscode.window.showInformationMessage(`${name}：企业账号不支持个人成长中心 Buddy 功能`);
      }
      return false;
    }

    this.busyAction = `正在为 ${name} 领取/激活 Buddy…`;
    this._onDidChange.fire();

    try {
      const prev = this.state.snapshots[id] ?? {};
      const st = await this.upstream.fetchBuddyTravelStatus(cred, prev.travel);
      const isTraveling = st.state === 'traveling' || st.state === 'arrived';

      const outcome = await this.upstream.ensureActiveBuddy(cred, {
        allowOpenBox: !isTraveling,
      });

      for (const act of outcome.actions) {
        this.writeLog('success', '领养Buddy', act, name);
      }

      let nextTravel: TravelInfo = {
        ...st,
        ...(outcome.buddyName ? { buddyName: outcome.buddyName } : {}),
        ...(outcome.instanceId !== undefined ? { buddyInstanceId: outcome.instanceId } : {}),
        ...(outcome.hasBuddy
          ? { state: st.state === 'no_buddy' ? ('idle' as const) : st.state, error: undefined }
          : { state: 'no_buddy' as const, error: outcome.blockedHint }),
      };

      // If Buddy is now ready and idle, and autoTravel is on, immediately send it on travel!
      let departedMsg = '';
      if (outcome.hasBuddy && nextTravel.state === 'idle' && !nextTravel.dailyLimitReached) {
        const dep = await this.upstream.departBuddyTravel(cred);
        if (dep.departed && dep.status) {
          nextTravel = {
            ...dep.status,
            ...(outcome.buddyName ? { buddyName: outcome.buddyName } : {}),
            ...(outcome.instanceId !== undefined ? { buddyInstanceId: outcome.instanceId } : {}),
            lastAutoDepartDay: localDayKey(),
          };
          departedMsg = `，并已派出前往${dep.locationName ?? '旅行'}（${dep.hours ?? '?'}h）`;
          this.writeLog('success', '自动旅行', `领养激活后已自动派出${departedMsg}`, name);
        }
      }

      const credits =
        outcome.taskCreditsGained > 0
          ? await this.upstream.fetchCredits(cred).catch(() => prev.credits)
          : prev.credits;

      this.state.snapshots[id] = {
        ...prev,
        travel: nextTravel,
        ...(credits ? { credits } : {}),
      };
      await this.saveState();
      this.scheduleSmartTravelWakeup();

      if (options?.interactive) {
        if (outcome.hasBuddy) {
          const summary =
            outcome.actions.length > 0
              ? `${outcome.actions.join('；')}${departedMsg}`
              : `当前已激活 Buddy「${outcome.buddyName ?? 'Buddy'}」${departedMsg}`;
          void vscode.window.showInformationMessage(`${name}：${summary}`);
        } else {
          const hint = outcome.blockedHint ?? '暂时无法领取 Buddy，请前往成长中心查看新手任务';
          this.writeLog('warn', '领养Buddy', hint, name);
          void vscode.window
            .showWarningMessage(`${name}：${hint}`, '打开成长中心')
            .then((choice) => {
              if (choice === '打开成长中心') {
                void resolveWebCenterUrl(cred).then((url) =>
                  vscode.env.openExternal(vscode.Uri.parse(url))
                );
              }
            });
        }
      }
      return outcome.hasBuddy;
    } catch (err: unknown) {
      if (isUpstreamAuthError(err)) this.markAuthRejected(id, err.message);
      const msg = err instanceof Error ? err.message : String(err);
      this.writeLog('error', '领养Buddy', msg, name);
      if (options?.interactive) {
        void vscode.window.showErrorMessage(`${name} 领取 Buddy 失败：${msg}`);
      }
      return false;
    } finally {
      this.busyAction = undefined;
      this._onDidChange.fire();
    }
  }

  /**
   * Execute Buddy Travel (auto-claim Buddy + claim gift + depart) for one account.
   * When `interactive: true`, always gives immediate VS Code popup notification feedback!
   */
  async travelAccount(
    id: string,
    options?: { interactive?: boolean }
  ): Promise<{ departed: boolean; claimed: boolean; state?: string }> {
    const cred = await this.ensureFreshCredential(id).catch(() => undefined);
    if (!cred) return { departed: false, claimed: false };
    const name = preferredAccountName(cred);
    if (cred.enterpriseId) {
      if (options?.interactive) {
        void vscode.window.showInformationMessage(`${name}：企业账号无个人喵喵旅行功能`);
      }
      return { departed: false, claimed: false };
    }

    this.busyAction = `正在处理 ${name} 的旅行…`;
    this._onDidChange.fire();

    try {
      const prev = this.state.snapshots[id] ?? {};
      const settings = this.getSettings();
      // When user clicks "旅行" manually, ALWAYS enable autoClaimBuddy so `no active buddy` is healed automatically!
      const res = await this.upstream.runBuddyTravelCycle(cred, prev.travel, {
        autoClaimBuddy: options?.interactive ? true : settings.autoClaimBuddy,
      });

      const credits =
        res.claimed || res.taskCreditsGained > 0
          ? await this.upstream.fetchCredits(cred).catch(() => prev.credits)
          : prev.credits;

      this.state.snapshots[id] = {
        ...prev,
        travel: res.info,
        ...(credits ? { credits } : {}),
      };
      await this.saveState();
      this.scheduleSmartTravelWakeup();

      for (const act of res.buddyActions) {
        this.writeLog('success', '自动领Buddy', act, name);
      }

      const parts: string[] = [...res.buddyActions];
      if (res.claimed) {
        parts.push(res.claimedCredit ? `领旅行礼 +${res.claimedCredit} 积分` : '已领旅行礼');
      }
      if (res.departed) {
        const loc = res.info.locationName ? `前往${res.info.locationName}` : '已派出旅行';
        parts.push(`${loc}${res.departHours ? ` (${res.departHours}h)` : ''}`);
      }

      if (parts.length > 0) {
        const joined = parts.join('，');
        this.writeLog('success', '喵喵旅行', joined, name);
        if (options?.interactive) {
          void vscode.window.showInformationMessage(`${name}：${joined}`);
        }
      } else if (res.info.state === 'traveling') {
        const nowSec = Math.floor(Date.now() / 1000);
        const leftMin = res.info.arriveAt
          ? Math.max(1, Math.ceil((res.info.arriveAt - nowSec) / 60))
          : undefined;
        const msg = `正在旅行途中${res.info.locationName ? `（${res.info.locationName}）` : ''}${leftMin ? `，约 ${leftMin} 分钟后归来` : ''}`;
        this.writeLog('info', '喵喵旅行', msg, name);
        if (options?.interactive) {
          void vscode.window.showInformationMessage(`${name}：${msg}`);
        }
      } else if (res.info.dailyLimitReached || res.info.state === 'done') {
        const msg = '今日旅行次数已达上限，明天将自动继续派出';
        this.writeLog('info', '喵喵旅行', msg, name);
        if (options?.interactive) {
          void vscode.window.showInformationMessage(`${name}：${msg}`);
        }
      } else if (res.info.state === 'no_buddy') {
        const hint = res.info.error ?? '当前账号尚未拥有 Buddy，请先完成一次对话任务解锁首只 Buddy';
        this.writeLog('warn', '喵喵旅行', hint, name);
        if (options?.interactive) {
          void vscode.window
            .showWarningMessage(`${name}：${hint}`, '打开成长中心')
            .then((choice) => {
              if (choice === '打开成长中心') {
                void resolveWebCenterUrl(cred).then((url) =>
                  vscode.env.openExternal(vscode.Uri.parse(url))
                );
              }
            });
        }
      } else if (res.info.error) {
        this.writeLog('warn', '喵喵旅行', res.info.error, name);
        if (options?.interactive) {
          void vscode.window.showWarningMessage(`${name} 旅行失败：${res.info.error}`);
        }
      }

      return { departed: res.departed, claimed: res.claimed, state: res.info.state };
    } catch (err: unknown) {
      if (isUpstreamAuthError(err)) this.markAuthRejected(id, err.message);
      const msg = err instanceof Error ? err.message : String(err);
      this.writeLog('error', '喵喵旅行', msg, name);
      if (options?.interactive) {
        void vscode.window.showErrorMessage(`${name} 旅行异常：${msg}`);
      }
      return { departed: false, claimed: false };
    } finally {
      this.busyAction = undefined;
      this._onDidChange.fire();
    }
  }

  async travelPooledAccounts(): Promise<void> {
    const targets = this.state.pooledAccountIds.filter((id) => this.credentials.has(id));
    if (targets.length === 0) {
      void vscode.window.showWarningMessage('请先勾选至少一个入池账号再执行批量旅行');
      return;
    }
    this.busyAction = `正在批量处理旅行 (${targets.length} 个账号)…`;
    this._onDidChange.fire();

    let departedCount = 0;
    let claimedCount = 0;
    let noBuddyCount = 0;
    try {
      for (let i = 0; i < targets.length; i++) {
        if (i > 0) await sleep(BATCH_GAP_MS);
        const r = await this.travelAccount(targets[i]!, { interactive: false });
        if (r.departed) departedCount++;
        if (r.claimed) claimedCount++;
        if (r.state === 'no_buddy') noBuddyCount++;
      }
      const summary = [
        `新派出 ${departedCount} 个`,
        `领奖 ${claimedCount} 个`,
        ...(noBuddyCount > 0 ? [`${noBuddyCount} 个需先完成首次对话任务解锁首只 Buddy`] : []),
      ].join('，');
      void vscode.window.showInformationMessage(`批量旅行执行完成：${summary}`);
    } finally {
      this.busyAction = undefined;
      this._onDidChange.fire();
    }
  }

  private async runAutoTravelForPool(): Promise<void> {
    if (!this.getSettings().autoTravel) return;
    const targets = this.state.pooledAccountIds.filter((id) => this.credentials.has(id));
    for (let i = 0; i < targets.length; i++) {
      if (this.disposed) return;
      if (i > 0) await sleep(BATCH_GAP_MS);
      await this.travelAccount(targets[i]!, { interactive: false });
    }
  }

  private scheduleSmartTravelWakeup(): void {
    if (this.travelWakeTimer) {
      clearTimeout(this.travelWakeTimer);
      this.travelWakeTimer = undefined;
    }
    if (!this.getSettings().autoTravel || this.disposed) return;

    const nowSec = Math.floor(Date.now() / 1000);
    let earliestSec: number | undefined;

    for (const id of this.state.pooledAccountIds) {
      const t = this.state.snapshots[id]?.travel;
      if (t?.state === 'traveling' && t.arriveAt && t.arriveAt > nowSec) {
        if (earliestSec === undefined || t.arriveAt < earliestSec) {
          earliestSec = t.arriveAt;
        }
      }
    }

    if (earliestSec !== undefined) {
      const delayMs = Math.min(
        6 * 3600 * 1000,
        Math.max(10_000, (earliestSec - nowSec + 8) * 1000)
      );
      this.travelWakeTimer = setTimeout(() => {
        void this.runAutoTravelForPool();
      }, delayMs);
    }
  }

  private evaluateAutoCheckinBackoff(): void {
    if (this.checkinRetryTimer) {
      clearTimeout(this.checkinRetryTimer);
      this.checkinRetryTimer = undefined;
    }
    if (!this.getSettings().autoCheckin || this.disposed) return;

    const today = localDayKey();
    const pending = this.state.pooledAccountIds.filter((id) => {
      const cred = this.credentials.get(id);
      if (!cred || cred.enterpriseId || regionOfDomain(cred.domain) !== 'cn') return false;
      const snap = this.state.snapshots[id];
      if (snap?.authRejected) return false;
      return !(snap?.checkin?.state === 'claimed' && snap.checkin.checkedDay === today);
    });

    if (pending.length === 0) {
      this.state.autoCheckinFailures = 0;
      return;
    }

    const stepIdx = Math.min(
      this.state.autoCheckinFailures ?? 0,
      AUTO_CHECKIN_BACKOFF_MS.length - 1
    );
    const delay = AUTO_CHECKIN_BACKOFF_MS[stepIdx] ?? 15 * 60_000;
    this.state.autoCheckinFailures = (this.state.autoCheckinFailures ?? 0) + 1;
    this.checkinRetryTimer = setTimeout(() => {
      void this.runAutoCheckinIfDue();
    }, delay);
  }

  private async runAutoCheckinIfDue(): Promise<void> {
    if (!this.getSettings().autoCheckin || this.disposed) return;
    const today = localDayKey();
    for (const id of this.state.pooledAccountIds) {
      const cred = this.credentials.get(id);
      if (!cred || cred.enterpriseId || regionOfDomain(cred.domain) !== 'cn') continue;
      const snap = this.state.snapshots[id];
      if (snap?.authRejected) continue;
      if (snap?.checkin?.state === 'claimed' && snap.checkin.checkedDay === today) continue;
      await this.checkinAccount(id);
      await sleep(BATCH_GAP_MS);
    }
    this.evaluateAutoCheckinBackoff();
  }

  private schedulePeriodicPoll(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    const mins = this.getSettings().refreshIntervalMinutes;
    if (mins > 0) {
      this.pollTimer = setInterval(() => {
        void this.refreshAllAccounts({ runAutoTasks: true, silentNotifications: true });
      }, mins * 60 * 1000);
    }
  }
}
