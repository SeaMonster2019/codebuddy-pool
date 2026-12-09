import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { AccountPoolManager } from './pool-manager.js';
import type { CodeBuddyRegion, PoolSettingsView } from './types.js';

interface WebviewMessage {
  type: string;
  accountId?: string;
  inPool?: boolean;
  region?: CodeBuddyRegion;
  accessToken?: string;
  refreshToken?: string;
  key?: keyof PoolSettingsView;
  value?: unknown;
  url?: string;
}

export class PoolWebviewPanel implements vscode.Disposable {
  private static current: PoolWebviewPanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];

  static createOrShow(
    extensionUri: vscode.Uri,
    manager: AccountPoolManager
  ): PoolWebviewPanel {
    if (PoolWebviewPanel.current) {
      PoolWebviewPanel.current.panel.reveal(vscode.ViewColumn.Active);
      PoolWebviewPanel.current.pushState();
      return PoolWebviewPanel.current;
    }

    const panel = vscode.window.createWebviewPanel(
      'codebuddyPool.manager',
      'CodeBuddy 账号池',
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'resources')],
      }
    );
    panel.iconPath = vscode.Uri.joinPath(extensionUri, 'resources', 'icon.png');
    PoolWebviewPanel.current = new PoolWebviewPanel(panel, manager);
    return PoolWebviewPanel.current;
  }

  private constructor(
    panel: vscode.WebviewPanel,
    private readonly manager: AccountPoolManager
  ) {
    this.panel = panel;
    this.panel.webview.html = this.buildHtml(this.panel.webview);

    this.disposables.push(
      this.panel.onDidDispose(() => this.dispose()),
      this.manager.onDidChange(() => this.pushState()),
      this.panel.webview.onDidReceiveMessage((msg: WebviewMessage) => {
        void this.handleMessage(msg);
      })
    );
  }

  dispose(): void {
    PoolWebviewPanel.current = undefined;
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
  }

  private pushState(): void {
    try {
      void this.panel.webview.postMessage({
        type: 'state',
        payload: this.manager.getViewState(),
      });
    } catch {
      // ignore disposed webview
    }
  }

  private async handleMessage(msg: WebviewMessage): Promise<void> {
    try {
      switch (msg.type) {
        case 'ready':
          this.pushState();
          break;
        case 'switchAccount':
          if (msg.accountId) await this.manager.switchToAccount(msg.accountId);
          break;
        case 'switchBest':
          await this.manager.switchToBestAccount();
          break;
        case 'openWebCenter':
          if (msg.accountId) await this.manager.openWebCenterForAccount(msg.accountId);
          break;
        case 'refreshAll':
          await this.manager.refreshAllAccounts({ runAutoTasks: true, silentNotifications: false });
          break;
        case 'refreshOne':
          if (msg.accountId) {
            await this.manager.refreshSingleAccount(msg.accountId, { runAutoTasks: false });
          }
          break;
        case 'checkinAll':
          await this.manager.checkinPooledAccounts();
          break;
        case 'checkinOne':
          if (msg.accountId) await this.manager.checkinAccount(msg.accountId);
          break;
        case 'travelAll':
          await this.manager.travelPooledAccounts();
          break;
        case 'travelOne':
          if (msg.accountId) {
            await this.manager.travelAccount(msg.accountId, { interactive: true });
          }
          break;
        case 'claimBuddyAll':
          await this.manager.claimBuddyPooledAccounts();
          break;
        case 'claimBuddyOne':
          if (msg.accountId) {
            await this.manager.claimBuddyForAccount(msg.accountId, { interactive: true });
          }
          break;
        case 'togglePool':
          if (msg.accountId && typeof msg.inPool === 'boolean') {
            await this.manager.setAccountInPool(msg.accountId, msg.inPool);
          }
          break;
        case 'selectAllPool':
          if (typeof msg.inPool === 'boolean') {
            await this.manager.setAllAccountsInPool(msg.inPool);
          }
          break;
        case 'removeAccount':
          if (msg.accountId) {
            const answer = await vscode.window.showWarningMessage(
              '确定从账号池移除该账号吗？（不会退出本机桌面端的登录状态）',
              { modal: true },
              '移除'
            );
            if (answer === '移除') {
              await this.manager.removeAccount(msg.accountId);
            }
          }
          break;
        case 'syncLocal':
          await this.manager.syncLocalAccounts({ silent: false, clearDismissed: true });
          break;
        case 'oauthStart':
          await this.manager.beginOAuthLogin(msg.region === 'global' ? 'global' : 'cn');
          break;
        case 'oauthCancel':
          this.manager.cancelActiveOAuth();
          break;
        case 'openUrl':
          if (msg.url) await vscode.env.openExternal(vscode.Uri.parse(msg.url));
          break;
        case 'copyText':
          if (msg.url) {
            await vscode.env.clipboard.writeText(msg.url);
            void vscode.window.showInformationMessage('链接已复制到剪贴板');
          }
          break;
        case 'addManualToken':
          if (msg.accessToken) {
            await this.manager.addManualTokenAccount(msg.accessToken, msg.refreshToken ?? '');
          }
          break;
        case 'importJson':
          await this.manager.importAccountsInteractive();
          break;
        case 'exportJson':
          await this.manager.exportAccountsInteractive();
          break;
        case 'updateSetting':
          if (msg.key) {
            await this.manager.updateSetting(
              msg.key,
              msg.value as PoolSettingsView[typeof msg.key]
            );
          }
          break;
        case 'clearLogs':
          this.manager.clearLogs();
          break;
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      void vscode.window.showErrorMessage(`操作失败：${message}`);
    }
  }

  private buildHtml(webview: vscode.Webview): string {
    const nonce = randomBytes(16).toString('hex');
    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource} https: data:`,
      `style-src 'nonce-${nonce}'`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>CodeBuddy 账号池</title>
  <style nonce="${nonce}">
    :root {
      --bg: var(--vscode-editor-background);
      --fg: var(--vscode-editor-foreground);
      --muted: var(--vscode-descriptionForeground);
      --card-bg: var(--vscode-sideBar-background, rgba(128, 128, 128, 0.06));
      --border: var(--vscode-panel-border, rgba(128, 128, 128, 0.22));
      --btn-bg: var(--vscode-button-background);
      --btn-fg: var(--vscode-button-foreground);
      --btn-hover: var(--vscode-button-hoverBackground);
      --sec-bg: var(--vscode-button-secondaryBackground, rgba(128, 128, 128, 0.18));
      --sec-fg: var(--vscode-button-secondaryForeground, var(--fg));
      --sec-hover: var(--vscode-button-secondaryHoverBackground, rgba(128, 128, 128, 0.28));
      --input-bg: var(--vscode-input-background);
      --input-fg: var(--vscode-input-foreground);
      --input-border: var(--vscode-input-border, var(--border));
      --ok: #2ea043;
      --warn: #d29922;
      --err: #f85149;
      --accent: #3794ff;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px 24px 36px;
      background: var(--bg);
      color: var(--fg);
      font-family: var(--vscode-font-family, system-ui, -apple-system, sans-serif);
      font-size: 13px;
      line-height: 1.5;
    }
    .container { max-width: 1060px; margin: 0 auto; }
    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      margin-bottom: 16px;
    }
    .title-wrap { display: flex; align-items: center; gap: 10px; }
    .title { font-size: 18px; font-weight: 600; margin: 0; }
    .subtitle { color: var(--muted); font-size: 12px; }
    .busy-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 10px;
      border-radius: 999px;
      background: rgba(55, 148, 255, 0.16);
      color: var(--accent);
      font-size: 12px;
      font-weight: 500;
    }
    .spinner {
      width: 11px;
      height: 11px;
      border: 2px solid currentColor;
      border-right-color: transparent;
      border-radius: 50%;
      animation: spin 0.75s linear infinite;
    }
    @keyframes spin { to { transform: rotate(360deg); } }

    .stats-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
      gap: 12px;
      margin-bottom: 16px;
    }
    .stat-card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px 14px;
    }
    .stat-label { color: var(--muted); font-size: 11.5px; margin-bottom: 4px; }
    .stat-value { font-size: 20px; font-weight: 700; letter-spacing: -0.2px; }
    .stat-sub { font-size: 11.5px; color: var(--muted); margin-top: 3px; }
    .stat-warn { color: var(--warn); font-weight: 600; }

    .toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      padding: 10px 12px;
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      margin-bottom: 14px;
    }
    .btn-group { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
    button {
      cursor: pointer;
      border: 1px solid transparent;
      border-radius: 5px;
      padding: 5px 10px;
      font-size: 12.5px;
      font-family: inherit;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      transition: opacity 0.15s, background 0.15s;
    }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    .btn-primary { background: var(--btn-bg); color: var(--btn-fg); font-weight: 500; }
    .btn-primary:hover:not(:disabled) { background: var(--btn-hover); }
    .btn-secondary {
      background: var(--sec-bg);
      color: var(--sec-fg);
      border-color: var(--border);
    }
    .btn-secondary:hover:not(:disabled) { background: var(--sec-hover); }
    .btn-warn {
      background: rgba(210, 153, 34, 0.18);
      color: var(--warn);
      border-color: rgba(210, 153, 34, 0.4);
      font-weight: 500;
    }
    .btn-warn:hover:not(:disabled) { background: rgba(210, 153, 34, 0.28); }
    .btn-ghost {
      background: transparent;
      color: var(--muted);
      padding: 4px 8px;
    }
    .btn-ghost:hover:not(:disabled) { color: var(--fg); background: var(--sec-bg); }
    .btn-danger:hover:not(:disabled) { color: var(--err); border-color: rgba(248,81,73,0.4); }

    .banner {
      border: 1px solid var(--accent);
      background: rgba(55, 148, 255, 0.09);
      border-radius: 8px;
      padding: 12px 14px;
      margin-bottom: 14px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
    .manual-box {
      border: 1px solid var(--border);
      background: var(--card-bg);
      border-radius: 8px;
      padding: 12px 14px;
      margin-bottom: 14px;
    }
    .manual-row {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      margin-top: 8px;
    }
    input[type="text"], input[type="password"], select {
      background: var(--input-bg);
      color: var(--input-fg);
      border: 1px solid var(--input-border);
      border-radius: 4px;
      padding: 5px 9px;
      font-size: 12.5px;
      font-family: inherit;
    }
    input[type="text"], input[type="password"] { flex: 1; min-width: 200px; }

    .section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 10px;
    }
    .tabs { display: inline-flex; gap: 4px; background: var(--card-bg); padding: 3px; border-radius: 6px; border: 1px solid var(--border); }
    .tab {
      padding: 3px 10px;
      border-radius: 4px;
      font-size: 12px;
      background: transparent;
      color: var(--muted);
    }
    .tab.active { background: var(--btn-bg); color: var(--btn-fg); font-weight: 500; }

    .account-list { display: flex; flex-direction: column; gap: 10px; margin-bottom: 20px; }
    .account-card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px 14px;
      transition: border-color 0.15s;
    }
    .account-card.active-card {
      border-color: var(--accent);
      box-shadow: 0 0 0 1px rgba(55, 148, 255, 0.28);
    }
    .acc-main {
      display: grid;
      grid-template-columns: minmax(240px, 1.3fr) minmax(280px, 1fr) auto;
      align-items: center;
      gap: 12px 16px;
    }
    .acc-left { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .acc-rank {
      font-size: 11px;
      color: var(--muted);
      font-variant-numeric: tabular-nums;
      min-width: 22px;
      flex-shrink: 0;
    }
    .acc-id { flex: 1; min-width: 0; }
    .acc-identity-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
    .acc-subrow { display: flex; align-items: center; gap: 8px; min-width: 0; margin-top: 2px; white-space: nowrap; }
    .acc-uid {
      max-width: 132px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--muted);
      font-size: 11.5px;
      font-variant-numeric: tabular-nums;
      flex-shrink: 1;
    }
    .acc-expiry {
      color: var(--muted);
      font-size: 11.5px;
      font-variant-numeric: tabular-nums;
      flex-shrink: 0;
    }
    .acc-name {
      font-weight: 600;
      font-size: 14px;
      max-width: 150px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      padding: 1px 7px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 500;
      border: 1px solid transparent;
    }
    .badge-cn { background: rgba(55, 148, 255, 0.14); color: var(--accent); }
    .badge-global { background: rgba(163, 113, 247, 0.16); color: #b392f0; }
    .badge-ent { background: rgba(210, 153, 34, 0.16); color: var(--warn); }
    .badge-active { background: rgba(46, 160, 67, 0.18); color: var(--ok); border-color: rgba(46, 160, 67, 0.35); }
    .badge-err { background: rgba(248, 81, 73, 0.16); color: var(--err); }
    .badge-warn { background: rgba(210, 153, 34, 0.16); color: var(--warn); }
    .badge-renew { background: rgba(55, 148, 255, 0.12); color: var(--accent); }
    .badge-no-renew { background: transparent; color: var(--muted); border-color: var(--border); }

    .acc-metrics {
      display: grid;
      grid-template-columns: minmax(96px, 1.1fr) minmax(80px, 0.8fr) minmax(104px, 1.1fr);
      align-items: center;
      gap: 12px;
      min-width: 0;
    }
    .metric { display: flex; flex-direction: column; min-width: 0; }
    .metric-label { font-size: 11px; color: var(--muted); }
    .metric-val { font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; }
    .credits-num { font-size: 16px; font-weight: 700; cursor: pointer; text-decoration: underline dotted rgba(128,128,128,0.5); }
    .btn-group { justify-content: flex-end; }

    @media (max-width: 900px) {
      .acc-main { grid-template-columns: minmax(0, 1fr) auto; }
      .acc-left { grid-area: 1 / 1; }
      .btn-group { grid-area: 1 / 2; }
      .acc-metrics { grid-area: 2 / 1 / 3 / 3; }
    }
    @media (max-width: 620px) {
      .acc-main { grid-template-columns: minmax(0, 1fr); }
      .acc-left { grid-area: 1 / 1; }
      .btn-group { grid-area: 2 / 1; justify-content: flex-start; }
      .acc-metrics { grid-area: 3 / 1; }
    }

    .pkg-drawer {
      margin-top: 10px;
      padding-top: 10px;
      border-top: 1px dashed var(--border);
      font-size: 12px;
    }
    .pkg-table { width: 100%; border-collapse: collapse; }
    .pkg-table th, .pkg-table td {
      text-align: left;
      padding: 4px 8px;
      border-bottom: 1px solid rgba(128, 128, 128, 0.12);
    }
    .pkg-table th { color: var(--muted); font-weight: 500; }

    .empty-state {
      text-align: center;
      padding: 36px 20px;
      background: var(--card-bg);
      border: 1px dashed var(--border);
      border-radius: 8px;
      margin-bottom: 20px;
    }

    .bottom-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
      gap: 14px;
    }
    .panel-box {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 14px 16px;
    }
    .panel-title { font-size: 13.5px; font-weight: 600; margin: 0 0 10px; display: flex; justify-content: space-between; align-items: center; }
    .setting-row {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 10px;
      padding: 7px 0;
      border-bottom: 1px solid rgba(128, 128, 128, 0.12);
    }
    .setting-row:last-child { border-bottom: none; }
    .setting-desc { font-size: 11.5px; color: var(--muted); margin-top: 2px; }

    .log-list {
      max-height: 220px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 5px;
      font-size: 12px;
    }
    .log-item {
      padding: 4px 6px;
      border-radius: 4px;
      background: rgba(128, 128, 128, 0.06);
      display: flex;
      gap: 6px;
      align-items: baseline;
    }
    .log-time { color: var(--muted); font-variant-numeric: tabular-nums; flex-shrink: 0; font-size: 11px; }
    .dot-success { color: var(--ok); }
    .dot-warn { color: var(--warn); }
    .dot-error { color: var(--err); }
    .dot-info { color: var(--accent); }
  </style>
</head>
<body>
  <div class="container" id="app">
    <div class="empty-state">正在加载账号池数据…</div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    let state = null;
    let regionFilter = 'all';
    let showManualForm = false;
    let expandedAccountIds = new Set();
    let tickNowSec = Math.floor(Date.now() / 1000);

    function esc(str) {
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function fmtNum(n) {
      if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
      return Number(n.toFixed(2)).toLocaleString();
    }

    function fmtTime(ms) {
      if (!ms) return '—';
      const d = new Date(ms);
      const p = (v) => String(v).padStart(2, '0');
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    }

    function fmtShortTime(ms) {
      if (!ms) return '';
      const d = new Date(ms);
      const p = (v) => String(v).padStart(2, '0');
      return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    }

    function fmtCountdown(sec) {
      const s = Math.max(0, Math.floor(sec));
      const hh = String(Math.floor(s / 3600)).padStart(2, '0');
      const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
      const ss = String(s % 60).padStart(2, '0');
      return hh + ':' + mm + ':' + ss;
    }

    function travelTextOf(acc) {
      if (acc.enterprise) return '<span style="color:var(--muted)">企业不支持</span>';
      const travel = acc.travel;
      if (!travel) return '<span style="color:var(--muted)">未读取</span>';
      const bPrefix = travel.buddyName ? '🐱' + esc(travel.buddyName) + ' · ' : '';

      if (travel.state === 'arrived') {
        return '<span style="color:var(--ok)">🎁 已归来待领奖</span>';
      }
      if (travel.state === 'traveling') {
        if (travel.arriveAt) {
          const baseNow = travel.serverNow
            ? travel.serverNow + Math.max(0, tickNowSec - Math.floor((travel.updatedAtMs || Date.now()) / 1000))
            : tickNowSec;
          const remain = travel.arriveAt - baseNow;
          if (remain > 0) {
            const loc = travel.locationName ? ' · ' + esc(travel.locationName) : '';
            return '<span style="color:var(--accent)">🐾 ' + fmtCountdown(remain) + loc + '</span>';
          }
          return '<span style="color:var(--ok)">🎁 已归来可领奖</span>';
        }
        return '<span style="color:var(--accent)">🐾 旅行中</span>';
      }
      if (travel.state === 'no_buddy') {
        return '<span style="color:var(--warn)" title="' + esc(travel.error || '当前账号尚未领养或激活 Buddy') + '">🥚 未领养 Buddy</span>';
      }
      if (travel.dailyLimitReached || travel.state === 'done') {
        const bonus = travel.lastClaimCredit ? ' (+' + travel.lastClaimCredit + ')' : '';
        return '<span style="color:var(--ok)">✓ ' + bPrefix + '今日已完成' + bonus + '</span>';
      }
      if (travel.state === 'error') {
        const shortErr = (travel.error || '异常').slice(0, 18);
        return '<span style="color:var(--err)" title="' + esc(travel.error) + '">⚠ ' + esc(shortErr) + '</span>';
      }
      return '<span style="color:var(--warn)">' + (bPrefix ? bPrefix + '待出发' : '🐾 空闲可出发') + '</span>';
    }

    function checkinTextOf(acc) {
      if (acc.enterprise) return '<span style="color:var(--muted)">企业免签</span>';
      if (acc.region !== 'cn') return '<span style="color:var(--muted)">国际无签到</span>';
      const c = acc.checkin;
      if (!c) return '<span style="color:var(--muted)">未读取</span>';
      if (c.state === 'claimed') {
        const streak = c.streakDays ? ' · ' + c.streakDays + '天' : '';
        return '<span style="color:var(--ok)">✓ 已签到' + streak + '</span>';
      }
      if (c.state === 'unclaimed') {
        return '<span style="color:var(--warn)">○ 待签到</span>';
      }
      return '<span style="color:var(--err)" title="' + esc(c.error) + '">⚠ 失败</span>';
    }

    function render() {
      const root = document.getElementById('app');
      if (!state) return;

      const accounts = state.accounts || [];
      const filtered = accounts.filter((a) => regionFilter === 'all' || a.region === regionFilter);
      const pooled = accounts.filter((a) => a.inPool);
      const totalCredits = accounts.reduce((s, a) => s + (a.credits?.total || 0), 0);
      const soonCredits = accounts.reduce(
        (s, a) => s + (a.credits?.expiringSoon || 0) + (a.credits?.resettingSoon || 0),
        0
      );
      const cnPersonal = pooled.filter((a) => a.region === 'cn' && !a.enterprise);
      const checkedCount = cnPersonal.filter((a) => a.checkin?.state === 'claimed').length;
      const travelingCount = pooled.filter((a) => a.travel?.state === 'traveling').length;
      const doneTravelCount = pooled.filter((a) => a.travel?.dailyLimitReached || a.travel?.state === 'done').length;
      const noBuddyCount = pooled.filter((a) => a.travel?.state === 'no_buddy').length;

      const active = state.activeAccount;
      const busy = Boolean(state.busyAction);

      let html = '';
      // Header
      html += '<div class="header">';
      html += '<div class="title-wrap">';
      html += '<h1 class="title">⚡ CodeBuddy 账号池</h1>';
      if (state.busyAction) {
        html += '<span class="busy-pill"><span class="spinner"></span>' + esc(state.busyAction) + '</span>';
      } else if (state.lastRefreshAtMs) {
        html += '<span class="subtitle">最近更新 ' + fmtShortTime(state.lastRefreshAtMs) + '</span>';
      }
      html += '</div>';
      html += '<div class="btn-group">';
      html += '<button class="btn-primary" data-act="switchBest" ' + (busy || accounts.length === 0 ? 'disabled' : '') + ' title="按临期积分优先 → 余额高优先，一键切换到最优账号">⚡ 切到最优账号</button>';
      html += '<button class="btn-secondary" data-act="refreshAll" ' + (busy ? 'disabled' : '') + '>🔄 刷新全部</button>';
      html += '<button class="btn-secondary" data-act="checkinAll" ' + (busy || pooled.length === 0 ? 'disabled' : '') + '>📅 批量签到</button>';
      html += '<button class="btn-secondary" data-act="claimBuddyAll" ' + (busy || pooled.length === 0 ? 'disabled' : '') + ' title="自动签署成长协议、接取/领取成长任务、领养首只 Buddy、能量开盲盒并激活 Buddy">🐱 批量领Buddy</button>';
      html += '<button class="btn-secondary" data-act="travelAll" ' + (busy || pooled.length === 0 ? 'disabled' : '') + ' title="自动领养激活 Buddy + 领取已完成旅行奖励 + 派出新旅行">🐾 批量旅行</button>';
      html += '</div></div>';

      // Stats Grid
      html += '<div class="stats-grid">';
      html += '<div class="stat-card"><div class="stat-label">当前 VS Code 使用账号</div>';
      html += '<div class="stat-value">' + (active ? esc(active.name) : '未选择') + '</div>';
      html += '<div class="stat-sub">' + (active ? ('剩余积分 ' + fmtNum(active.credits?.total) + ' · ' + (active.region === 'cn' ? '国内版' : '国际版')) : '请同步或添加账号') + '</div></div>';

      html += '<div class="stat-card"><div class="stat-label">全池总剩余积分 (' + accounts.length + ' 账号)</div>';
      html += '<div class="stat-value">' + fmtNum(totalCredits) + '</div>';
      html += '<div class="stat-sub">' + (soonCredits > 0 ? '<span class="stat-warn">🔥 ' + fmtNum(soonCredits) + ' 积分将在 3 天内失效</span>' : '暂无 3 天内临期积分') + '</div></div>';

      html += '<div class="stat-card"><div class="stat-label">今日签到进度（池内国内个人号）</div>';
      html += '<div class="stat-value">' + checkedCount + ' / ' + cnPersonal.length + '</div>';
      html += '<div class="stat-sub">' + (state.settings.autoCheckin ? '已开启每日自动签到' : '自动签到已关闭') + '</div></div>';

      html += '<div class="stat-card"><div class="stat-label">喵喵旅行状态（池内账号）</div>';
      html += '<div class="stat-value">' + travelingCount + ' 旅行中 · ' + doneTravelCount + ' 已满</div>';
      html += '<div class="stat-sub">' + (noBuddyCount > 0 ? '<span class="stat-warn">🥚 ' + noBuddyCount + ' 个账号待领养 Buddy</span>' : (state.settings.autoTravel ? '已开启自动领Buddy与到站收菜' : '自动旅行已关闭')) + '</div></div>';
      html += '</div>';

      // Add / Transfer Toolbar
      html += '<div class="toolbar">';
      html += '<div class="btn-group">';
      html += '<button class="btn-secondary" data-act="syncLocal" title="自动读取本机 VS Code / Cursor / Trae / 桌面端中的登录态">🔍 同步本机登录</button>';
      html += '<button class="btn-secondary" data-act="oauthCn" title="无需覆盖桌面端，扫码独立添加国内版账号">📱 国内扫码添加</button>';
      html += '<button class="btn-secondary" data-act="oauthGlobal" title="打开网页授权独立添加国际版账号">🌐 国际网页添加</button>';
      html += '<button class="btn-secondary" data-act="toggleManual">🔑 粘贴 Token</button>';
      html += '</div>';
      html += '<div class="btn-group">';
      html += '<button class="btn-ghost" data-act="importJson" title="兼容 dsh-connect-workbuddy 导出格式">📥 导入</button>';
      html += '<button class="btn-ghost" data-act="exportJson" ' + (accounts.length === 0 ? 'disabled' : '') + '>📤 导出</button>';
      html += '</div></div>';

      // OAuth Banner if active
      if (state.oauthSession) {
        html += '<div class="banner">';
        html += '<div><strong>正在等待' + (state.oauthSession.region === 'cn' ? '国内版扫码' : '国际版网页') + '登录确认…</strong><div class="subtitle">在浏览器中完成授权后，新账号将自动加入此账号池。</div></div>';
        html += '<div class="btn-group">';
        html += '<button class="btn-primary" data-act="openOAuthUrl" data-url="' + esc(state.oauthSession.verificationUri) + '">重新打开授权页</button>';
        html += '<button class="btn-secondary" data-act="copyOAuthUrl" data-url="' + esc(state.oauthSession.verificationUri) + '">复制链接</button>';
        html += '<button class="btn-ghost" data-act="oauthCancel">取消</button>';
        html += '</div></div>';
      }

      // Manual Token Form
      if (showManualForm) {
        html += '<div class="manual-box">';
        html += '<div><strong>手动粘贴令牌添加账号</strong> <span class="subtitle">（支持粘贴 JWT AccessToken，可选填 RefreshToken 以支持自动续期）</span></div>';
        html += '<div class="manual-row">';
        html += '<input type="password" id="manualAccess" placeholder="粘贴 AccessToken (eyJhbGciOi...)" />';
        html += '<input type="password" id="manualRefresh" placeholder="可选：RefreshToken" />';
        html += '<button class="btn-primary" data-act="submitManual">保存入池</button>';
        html += '<button class="btn-ghost" data-act="toggleManual">收起</button>';
        html += '</div></div>';
      }

      // Section Header & Region Tabs
      html += '<div class="section-head">';
      html += '<div class="tabs">';
      html += '<button class="tab ' + (regionFilter === 'all' ? 'active' : '') + '" data-tab="all">全部 (' + accounts.length + ')</button>';
      html += '<button class="tab ' + (regionFilter === 'cn' ? 'active' : '') + '" data-tab="cn">国内版 CN (' + accounts.filter((a) => a.region === 'cn').length + ')</button>';
      html += '<button class="tab ' + (regionFilter === 'global' ? 'active' : '') + '" data-tab="global">国际版 Global (' + accounts.filter((a) => a.region === 'global').length + ')</button>';
      html += '</div>';
      if (accounts.length > 0) {
        html += '<div class="btn-group"><span class="subtitle">已入池 ' + pooled.length + ' / ' + accounts.length + '（勾选参与自动签到与自动旅行）</span>';
        html += '<button class="btn-ghost" data-act="poolAll">全选</button>';
        html += '<button class="btn-ghost" data-act="poolNone">全不选</button></div>';
      }
      html += '</div>';

      // Account Cards
      if (filtered.length === 0) {
        html += '<div class="empty-state">';
        html += '<div style="font-size:15px;font-weight:600;margin-bottom:6px">暂无匹配的 CodeBuddy 账号</div>';
        html += '<div class="subtitle">点击上方「🔍 同步本机登录」直接读取当前 VS Code 登录态，或点击「📱 国内扫码添加」添加多个账号。</div>';
        html += '</div>';
      } else {
        html += '<div class="account-list">';
        for (const acc of filtered) {
          const soon = (acc.credits?.expiringSoon || 0) + (acc.credits?.resettingSoon || 0);
          const expanded = expandedAccountIds.has(acc.id);
          const needsBuddy = acc.travel?.state === 'no_buddy';
          const expiryText = acc.expiresAtMs ? fmtTime(acc.expiresAtMs).slice(0, 10) : '未知';
          const expiryTitle = acc.expiresAtMs
            ? '有效期至 ' + fmtTime(acc.expiresAtMs)
            : '未获取到有效期（凭据来源未提供到期时间）';

          html += '<div class="account-card ' + (acc.isActive ? 'active-card' : '') + '">';
          html += '<div class="acc-main">';

          // Left identity
          html += '<div class="acc-left">';
          html += '<input type="checkbox" data-act="togglePool" data-id="' + esc(acc.id) + '" ' + (acc.inPool ? 'checked' : '') + ' title="勾选加入自动签到/旅行池" />';
          html += '<span class="acc-rank">#' + acc.rank + '</span>';
          html += '<div class="acc-id">';
          html += '<div class="acc-identity-row">';
          html += '<span class="acc-name" title="' + esc(acc.name) + '">' + esc(acc.name) + '</span>';
          html += '<span class="badge ' + (acc.region === 'cn' ? 'badge-cn' : 'badge-global') + '">' + (acc.region === 'cn' ? 'CN' : 'Global') + '</span>';
          html += '<span class="badge ' + (acc.hasRefreshToken ? 'badge-renew' : 'badge-no-renew') + '" title="' +
            (acc.hasRefreshToken ? '已保存 refreshToken，扩展启动时会尝试续期' : '未保存 refreshToken，无法自动续期；请重新登录') +
            '">' + (acc.hasRefreshToken ? '🔄 可续期' : '无刷新令牌') + '</span>';
          if (acc.enterprise) html += '<span class="badge badge-ent">企业</span>';
          if (acc.isActive) html += '<span class="badge badge-active">● 当前使用</span>';
          if (acc.authRejected) html += '<span class="badge badge-err">凭据已失效</span>';
          if (soon > 0) html += '<span class="badge badge-warn" title="3天内即将过期或月度重置">🔥 ' + fmtNum(soon) + ' 临期</span>';
          html += '</div>';
          html += '<div class="acc-subrow">';
          html += '<span class="acc-uid" title="' + esc(acc.uid) + '">UID: ' + esc(acc.uid.slice(0, 12)) + '</span>';
          html += '<span class="acc-expiry" title="' + esc(expiryTitle) + '">有效期至 ' + expiryText + '</span>';
          html += '</div>';
          html += '</div></div>';

          // Middle metrics
          html += '<div class="acc-metrics">';
          html += '<div class="metric"><span class="metric-label">剩余积分（点击看明细）</span>';
          html += '<span class="credits-num" data-act="toggleExpand" data-id="' + esc(acc.id) + '">' + fmtNum(acc.credits?.total) + '</span></div>';

          html += '<div class="metric"><span class="metric-label">今日签到</span>';
          html += '<span class="metric-val">' + checkinTextOf(acc) + '</span></div>';

          html += '<div class="metric"><span class="metric-label">喵喵旅行</span>';
          html += '<span class="metric-val" data-travel-id="' + esc(acc.id) + '">' + travelTextOf(acc) + '</span></div>';
          html += '</div>';

          // Right actions
          html += '<div class="btn-group">';
          if (acc.isActive) {
            html += '<button class="btn-secondary" disabled>正在使用</button>';
          } else {
            html += '<button class="btn-primary" data-act="switchOne" data-id="' + esc(acc.id) + '" ' + (busy ? 'disabled' : '') + '>切换使用</button>';
          }
          if (acc.region === 'cn' && !acc.enterprise && acc.checkin?.state !== 'claimed') {
            html += '<button class="btn-secondary" data-act="checkinOne" data-id="' + esc(acc.id) + '" ' + (busy ? 'disabled' : '') + ' title="立即签到">签到</button>';
          }
          if (!acc.enterprise) {
            if (needsBuddy) {
              html += '<button class="btn-warn" data-act="claimBuddyOne" data-id="' + esc(acc.id) + '" ' + (busy ? 'disabled' : '') + ' title="自动签署协议、领养首只 Buddy / 开盒激活并自动出发">🐱 领Buddy</button>';
            }
            html += '<button class="btn-secondary" data-act="travelOne" data-id="' + esc(acc.id) + '" ' + (busy ? 'disabled' : '') + ' title="自动检查/领养 Buddy + 领取旅行礼物 + 派出新旅行">旅行</button>';
          }
          html += '<button class="btn-secondary" data-act="openWebCenter" data-id="' + esc(acc.id) + '" title="用此账号缓存信息打开网页界面中心（自动切换网页登录态）">网页中心</button>';
          html += '<button class="btn-ghost" data-act="refreshOne" data-id="' + esc(acc.id) + '" ' + (busy ? 'disabled' : '') + ' title="单独刷新此账号">↻</button>';
          html += '<button class="btn-ghost btn-danger" data-act="removeOne" data-id="' + esc(acc.id) + '" title="从池中移除">✕</button>';
          html += '</div></div>';

          // Expandable package table
          if (expanded) {
            const pkgs = acc.credits?.packages || [];
            html += '<div class="pkg-drawer">';
            if (pkgs.length === 0) {
              html += '<div class="subtitle">暂无有效积分套餐明细</div>';
            } else {
              html += '<table class="pkg-table"><thead><tr><th>套餐名称</th><th>剩余</th><th>总额</th><th>类型</th><th>到期 / 下次重置时间</th></tr></thead><tbody>';
              for (const p of pkgs) {
                const deadline = p.monthly ? (p.refreshAtMs ? fmtTime(p.refreshAtMs) + ' 重置' : '周期刷新') : (p.expiresAtMs ? fmtTime(p.expiresAtMs) + ' 到期' : '—');
                html += '<tr><td>' + esc(p.packageName) + '</td><td><strong>' + fmtNum(p.remain) + '</strong></td><td>' + fmtNum(p.size) + '</td><td>' + (p.monthly ? '月度包' : '单次包') + '</td><td>' + esc(deadline) + '</td></tr>';
              }
              html += '</tbody></table>';
            }
            if (acc.growth) {
              const energyStr = typeof acc.growth.energyBalance === 'number' ? ' · 能量 ' + acc.growth.energyBalance : '';
              html += '<div class="subtitle" style="margin-top:6px">成长连签：已累计 ' + acc.growth.days + ' 天' + energyStr + (acc.growth.availableTiers?.length ? ' · 可领档位: ' + esc(acc.growth.availableTiers.join(', ')) : '') + '</div>';
            }
            html += '</div>';
          }

          html += '</div>';
        }
        html += '</div>';
      }

      // Bottom Grid: Settings + Activity Logs
      html += '<div class="bottom-grid">';
      html += '<div class="panel-box">';
      html += '<h2 class="panel-title">设置</h2>';

      html += '<div class="setting-row"><div><div><strong>每天自动签到</strong></div><div class="setting-desc">后台为池内国内个人号自动签到（先读状态，已签不重复写）</div></div>';
      html += '<input type="checkbox" data-setting="autoCheckin" ' + (state.settings.autoCheckin ? 'checked' : '') + ' /></div>';

      html += '<div class="setting-row"><div><div><strong>自动领养 / 开盒与激活 Buddy</strong></div><div class="setting-desc">自动签署成长协议、接取/领取已完成任务、领养首只 Buddy、能量开盲盒并激活（解决 no active buddy）</div></div>';
      html += '<input type="checkbox" data-setting="autoClaimBuddy" ' + (state.settings.autoClaimBuddy ? 'checked' : '') + ' /></div>';

      html += '<div class="setting-row"><div><div><strong>自动喵喵旅行（闭环托管）</strong></div><div class="setting-desc">自动领奖并派出下一趟，且按最早到站时间精准唤醒收菜</div></div>';
      html += '<input type="checkbox" data-setting="autoTravel" ' + (state.settings.autoTravel ? 'checked' : '') + ' /></div>';

      html += '<div class="setting-row"><div><div><strong>自动兑换成长连签里程碑</strong></div><div class="setting-desc">自动领取已解锁的 7天 / 14天 / 28天 奖励</div></div>';
      html += '<input type="checkbox" data-setting="autoRedeemGrowth" ' + (state.settings.autoRedeemGrowth ? 'checked' : '') + ' /></div>';

      html += '<div class="setting-row"><div><div><strong>启动时自动刷新账号有效期</strong></div><div class="setting-desc">勾选后每次扩展启动都会用 refreshToken 换取新 token 以延长有效期；不勾选则启动时不续期</div></div>';
      html += '<input type="checkbox" data-setting="renewOnStartup" ' + (state.settings.renewOnStartup ? 'checked' : '') + ' /></div>';

      html += '<div class="setting-row"><div><div><strong>切换时同步聊天记录</strong></div><div class="setting-desc">切换账号时把前一个账号的会话合并到新账号，重复会话以前一个账号版本为准</div></div>';
      html += '<input type="checkbox" data-setting="syncChatOnSwitch" ' + (state.settings.syncChatOnSwitch ? 'checked' : '') + ' /></div>';

      html += '<div class="setting-row"><div><div><strong>右下角极简角标</strong></div><div class="setting-desc">状态栏仅展示闪电图标与积分数字，隐藏昵称</div></div>';
      html += '<input type="checkbox" data-setting="statusBarCompact" ' + (state.settings.statusBarCompact ? 'checked' : '') + ' /></div>';

      html += '<div class="setting-row"><div><div><strong>后台定时刷新频率</strong></div><div class="setting-desc">定时更新池内积分、签到与旅行状态</div></div>';
      html += '<select data-setting-select="refreshIntervalMinutes">';
      for (const mins of [10, 30, 60, 120, 0]) {
        const label = mins === 0 ? '关闭定时' : '每 ' + mins + ' 分钟';
        html += '<option value="' + mins + '" ' + (state.settings.refreshIntervalMinutes === mins ? 'selected' : '') + '>' + label + '</option>';
      }
      html += '</select></div>';
      html += '</div>';

      // Logs
      html += '<div class="panel-box">';
      html += '<h2 class="panel-title"><span>活动记录</span><button class="btn-ghost" data-act="clearLogs">清空</button></h2>';
      const logs = state.logs || [];
      if (logs.length === 0) {
        html += '<div class="subtitle">尚无活动记录。账号切换、自动签到、领养 Buddy 与喵喵旅行结果会显示在这里。</div>';
      } else {
        html += '<div class="log-list">';
        for (const l of logs) {
          html += '<div class="log-item">';
          html += '<span class="log-time">' + fmtShortTime(l.atMs) + '</span>';
          html += '<span class="dot-' + esc(l.level) + '">●</span>';
          html += '<span>' + (l.accountName ? '<strong>[' + esc(l.accountName) + ']</strong> ' : '') + esc(l.action) + '：' + esc(l.message) + '</span>';
          html += '</div>';
        }
        html += '</div>';
      }
      html += '</div></div>';

      root.innerHTML = html;
    }

    // Update live travel countdowns every second without re-rendering full DOM
    setInterval(() => {
      tickNowSec = Math.floor(Date.now() / 1000);
      if (!state || !state.accounts) return;
      for (const acc of state.accounts) {
        const el = document.querySelector('[data-travel-id="' + CSS.escape(acc.id) + '"]');
        if (el && acc.travel?.state === 'traveling') {
          el.innerHTML = travelTextOf(acc);
        }
      }
    }, 1000);

    document.addEventListener('click', (ev) => {
      const target = ev.target.closest('[data-act],[data-tab]');
      if (!target) return;
      if (target.dataset.tab) {
        regionFilter = target.dataset.tab;
        render();
        return;
      }
      const act = target.dataset.act;
      const id = target.dataset.id;
      switch (act) {
        case 'switchBest':
          vscode.postMessage({ type: 'switchBest' });
          break;
        case 'switchOne':
          vscode.postMessage({ type: 'switchAccount', accountId: id });
          break;
        case 'refreshAll':
          vscode.postMessage({ type: 'refreshAll' });
          break;
        case 'refreshOne':
          vscode.postMessage({ type: 'refreshOne', accountId: id });
          break;
        case 'checkinAll':
          vscode.postMessage({ type: 'checkinAll' });
          break;
        case 'checkinOne':
          vscode.postMessage({ type: 'checkinOne', accountId: id });
          break;
        case 'claimBuddyAll':
          vscode.postMessage({ type: 'claimBuddyAll' });
          break;
        case 'claimBuddyOne':
          vscode.postMessage({ type: 'claimBuddyOne', accountId: id });
          break;
        case 'travelAll':
          vscode.postMessage({ type: 'travelAll' });
          break;
        case 'travelOne':
          vscode.postMessage({ type: 'travelOne', accountId: id });
          break;
        case 'openWebCenter':
          vscode.postMessage({ type: 'openWebCenter', accountId: id });
          break;
        case 'removeOne':
          vscode.postMessage({ type: 'removeAccount', accountId: id });
          break;
        case 'syncLocal':
          vscode.postMessage({ type: 'syncLocal' });
          break;
        case 'oauthCn':
          vscode.postMessage({ type: 'oauthStart', region: 'cn' });
          break;
        case 'oauthGlobal':
          vscode.postMessage({ type: 'oauthStart', region: 'global' });
          break;
        case 'oauthCancel':
          vscode.postMessage({ type: 'oauthCancel' });
          break;
        case 'openOAuthUrl':
          vscode.postMessage({ type: 'openUrl', url: target.dataset.url });
          break;
        case 'copyOAuthUrl':
          vscode.postMessage({ type: 'copyText', url: target.dataset.url });
          break;
        case 'toggleManual':
          showManualForm = !showManualForm;
          render();
          break;
        case 'submitManual': {
          const a = document.getElementById('manualAccess')?.value?.trim() || '';
          const r = document.getElementById('manualRefresh')?.value?.trim() || '';
          if (a) {
            showManualForm = false;
            vscode.postMessage({ type: 'addManualToken', accessToken: a, refreshToken: r });
          }
          break;
        }
        case 'importJson':
          vscode.postMessage({ type: 'importJson' });
          break;
        case 'exportJson':
          vscode.postMessage({ type: 'exportJson' });
          break;
        case 'poolAll':
          vscode.postMessage({ type: 'selectAllPool', inPool: true });
          break;
        case 'poolNone':
          vscode.postMessage({ type: 'selectAllPool', inPool: false });
          break;
        case 'toggleExpand':
          if (expandedAccountIds.has(id)) expandedAccountIds.delete(id);
          else expandedAccountIds.add(id);
          render();
          break;
        case 'clearLogs':
          vscode.postMessage({ type: 'clearLogs' });
          break;
      }
    });

    document.addEventListener('change', (ev) => {
      const el = ev.target;
      if (el.dataset?.act === 'togglePool') {
        vscode.postMessage({
          type: 'togglePool',
          accountId: el.dataset.id,
          inPool: el.checked,
        });
      } else if (el.dataset?.setting) {
        vscode.postMessage({
          type: 'updateSetting',
          key: el.dataset.setting,
          value: el.checked,
        });
      } else if (el.dataset?.settingSelect) {
        vscode.postMessage({
          type: 'updateSetting',
          key: el.dataset.settingSelect,
          value: Number(el.value),
        });
      }
    });

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (msg && msg.type === 'state') {
        state = msg.payload;
        render();
      }
    });

    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
  }
}
