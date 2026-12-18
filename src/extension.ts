import * as vscode from 'vscode';
import { runMessageSyncPicker } from './message-sync-picker.js';
import { AccountPoolManager } from './pool-manager.js';
import type { PoolAccountView, PoolFullStateView } from './types.js';
import { PoolWebviewPanel } from './webview-panel.js';

let poolManager: AccountPoolManager | undefined;

function formatCreditsShort(val?: number): string {
  if (val === undefined || !Number.isFinite(val)) return '—';
  return Number(val.toFixed(2)).toLocaleString();
}

function escapeMd(text: string): string {
  return text.replace(/([\\`*_[\]()<>!|])/g, '\\$1');
}

function buildStatusBarTooltip(view: PoolFullStateView): vscode.MarkdownString {
  const md = new vscode.MarkdownString('', true);
  md.isTrusted = true;
  md.supportHtml = false;

  const active = view.activeAccount;
  if (!active) {
    md.appendMarkdown('### ⚡ CodeBuddy 账号池\n\n');
    md.appendMarkdown('当前尚未添加账号。点击角标打开管理窗口，一键同步本机登录或扫码添加账号。\n\n');
    md.appendMarkdown(
      '[打开管理窗口](command:codebuddyPool.openPanel) · [同步本机账号](command:codebuddyPool.syncLocal)'
    );
    return md;
  }

  const regionTag = active.region === 'cn' ? 'CN' : 'Global';
  md.appendMarkdown(`### ⚡ ${escapeMd(active.name)} \`${regionTag}\`\n\n`);

  const remain = formatCreditsShort(active.credits?.total);
  const soon = (active.credits?.expiringSoon ?? 0) + (active.credits?.resettingSoon ?? 0);
  md.appendMarkdown(`剩余积分：**\`${remain}\`**`);
  if (soon > 0) {
    md.appendMarkdown(`  ·  🔥 **\`${formatCreditsShort(soon)}\`** 积分 3 天内失效`);
  }
  md.appendMarkdown('\n\n');

  const pkgs = active.credits?.packages ?? [];
  if (pkgs.length > 0) {
    md.appendMarkdown('| 套餐 | 剩余 | 总额 |\n| --- | ---: | ---: |\n');
    for (const p of pkgs.slice(0, 4)) {
      const safeName = p.packageName.replace(/\|/g, '\\|');
      md.appendMarkdown(
        `| ${safeName} | ${formatCreditsShort(p.remain)} | ${formatCreditsShort(p.size)} |\n`
      );
    }
    if (pkgs.length > 4) {
      md.appendMarkdown(`| _共 ${pkgs.length} 个套餐，点击角标查看全部_ | | |\n`);
    }
    md.appendMarkdown('\n');
  }

  const statusParts: string[] = [];
  if (active.region === 'cn' && !active.enterprise) {
    if (active.checkin?.state === 'claimed') {
      statusParts.push(
        `✓ 已签到${active.checkin.streakDays ? ` (${active.checkin.streakDays}天)` : ''}`
      );
    } else if (active.checkin?.state === 'unclaimed') {
      statusParts.push('○ 今日待签到');
    }
  }
  if (!active.enterprise && active.travel) {
    if (active.travel.state === 'traveling' && active.travel.arriveAt) {
      const nowSec = Math.floor(Date.now() / 1000);
      const left = Math.max(0, active.travel.arriveAt - nowSec);
      const hh = String(Math.floor(left / 3600)).padStart(2, '0');
      const mm = String(Math.floor((left % 3600) / 60)).padStart(2, '0');
      statusParts.push(`🐾 旅行中 ${hh}:${mm}`);
    } else if (active.travel.state === 'arrived') {
      statusParts.push('🎁 旅行已归来待领奖');
    } else if (active.travel.state === 'no_buddy') {
      statusParts.push('🥚 缺少 Buddy，需手动领养');
    } else if (active.travel.dailyLimitReached || active.travel.state === 'done') {
      statusParts.push('🐾 旅行今日已满');
    } else {
      statusParts.push('🐾 旅行待出发');
    }
  }
  if (statusParts.length > 0) {
    md.appendMarkdown(`${statusParts.join('  ·  ')}\n\n`);
  }

  const totalAll = view.accounts.reduce((s, a) => s + (a.credits?.total ?? 0), 0);
  md.appendMarkdown(
    `池内共 **${view.accounts.length}** 个账号（总计 \`${formatCreditsShort(totalAll)}\` 积分）\n\n`
  );
  md.appendMarkdown(
    '[打开账号池窗口](command:codebuddyPool.openPanel) · ' +
      '[快速换号](command:codebuddyPool.quickSwitch) · ' +
      '[切到最优号](command:codebuddyPool.switchBest) · ' +
      '[立即刷新](command:codebuddyPool.refreshAll)'
  );
  return md;
}

function updateStatusBar(item: vscode.StatusBarItem, view: PoolFullStateView): void {
  const active = view.activeAccount;
  const compact = view.settings.statusBarCompact;

  if (view.busyAction) {
    const creditPart = active ? formatCreditsShort(active.credits?.total) : '…';
    item.text = `$(sync~spin) ${creditPart}`;
    item.backgroundColor = undefined;
  } else if (!active) {
    item.text = '$(key) CB 账号池';
    item.backgroundColor = undefined;
  } else if (active.authRejected) {
    item.text = `$(warning) ${compact ? '失效' : `${active.name} · 失效`}`;
    item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
  } else {
    const credits = formatCreditsShort(active.credits?.total);
    const soon = (active.credits?.expiringSoon ?? 0) + (active.credits?.resettingSoon ?? 0);
    const flame = soon > 0 ? '$(flame)' : '$(zap)';
    item.text = compact ? `${flame} ${credits}` : `$(account) ${active.name} · ${flame} ${credits}`;
    item.backgroundColor = undefined;
  }

  item.tooltip = buildStatusBarTooltip(view);
  item.show();
}

async function showQuickSwitchPicker(
  manager: AccountPoolManager,
  extensionUri: vscode.Uri
): Promise<void> {
  const view = manager.getViewState();
  interface SwitchPickItem extends vscode.QuickPickItem {
    action: 'switch' | 'openPanel' | 'best' | 'sync';
    account?: PoolAccountView;
  }

  const items: SwitchPickItem[] = view.accounts.map((acc) => {
    const soon = (acc.credits?.expiringSoon ?? 0) + (acc.credits?.resettingSoon ?? 0);
    const details: string[] = [
      acc.region === 'cn' ? '国内版' : '国际版',
      `剩余积分: ${formatCreditsShort(acc.credits?.total)}`,
    ];
    if (soon > 0) details.push(`🔥 ${formatCreditsShort(soon)} 临期`);
    if (acc.checkin?.state === 'claimed') details.push('✓ 已签到');
    if (acc.travel?.state === 'traveling') details.push('🐾 旅行中');
    if (acc.travel?.state === 'no_buddy') details.push('🥚 缺少 Buddy');

    return {
      label: `${acc.isActive ? '$(check) ' : '$(account) '}${acc.name}`,
      description: acc.isActive ? '当前使用' : `#${acc.rank}`,
      detail: details.join(' · '),
      action: 'switch',
      account: acc,
    };
  });

  items.push(
    {
      label: '$(sparkle) 一键切换到最优账号（临期/高分优先）',
      action: 'best',
    },
    {
      label: '$(window) 打开完整账号池管理窗口',
      action: 'openPanel',
    },
    {
      label: '$(sync) 从本机同步已登录账号',
      action: 'sync',
    }
  );

  const picked = await vscode.window.showQuickPick(items, {
    title: 'CodeBuddy 快速切换账号',
    placeHolder: '选择要切换的 CodeBuddy 账号，或打开完整管理窗口',
  });
  if (!picked) return;

  if (picked.action === 'switch' && picked.account) {
    await manager.switchToAccount(picked.account.id);
  } else if (picked.action === 'best') {
    await manager.switchToBestAccount();
  } else if (picked.action === 'openPanel') {
    PoolWebviewPanel.createOrShow(extensionUri, manager);
  } else if (picked.action === 'sync') {
    await manager.syncLocalAccounts({ silent: false, clearDismissed: true });
  }
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const logChannel = vscode.window.createOutputChannel('CodeBuddy Account Pool');
  context.subscriptions.push(logChannel);

  const manager = new AccountPoolManager(context, logChannel);
  poolManager = manager;
  context.subscriptions.push(manager);

  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 101);
  statusBar.command = 'codebuddyPool.openPanel';
  statusBar.name = 'CodeBuddy Account Pool';
  context.subscriptions.push(statusBar);

  context.subscriptions.push(
    manager.onDidChange(() => {
      updateStatusBar(statusBar, manager.getViewState());
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('codebuddyPool')) {
        updateStatusBar(statusBar, manager.getViewState());
      }
    }),
    vscode.commands.registerCommand('codebuddyPool.openPanel', () => {
      PoolWebviewPanel.createOrShow(context.extensionUri, manager);
    }),
    vscode.commands.registerCommand('codebuddyPool.quickSwitch', () =>
      showQuickSwitchPicker(manager, context.extensionUri)
    ),
    vscode.commands.registerCommand('codebuddyPool.switchBest', () =>
      manager.switchToBestAccount()
    ),
    vscode.commands.registerCommand('codebuddyPool.openWebCenter', async () => {
      const view = manager.getViewState();
      const active = view.activeAccount;
      if (!active) {
        void vscode.window.showWarningMessage('当前没有可用账号，无法打开网页中心');
        return;
      }
      await manager.openWebCenterForAccount(active.id);
    }),
    vscode.commands.registerCommand('codebuddyPool.refreshAll', () =>
      manager.refreshAllAccounts({ runAutoTasks: true, silentNotifications: false })
    ),
    vscode.commands.registerCommand('codebuddyPool.checkinAll', () =>
      manager.checkinPooledAccounts()
    ),
    vscode.commands.registerCommand('codebuddyPool.travelAll', () =>
      manager.travelPooledAccounts()
    ),
    vscode.commands.registerCommand('codebuddyPool.syncLocal', () =>
      manager.syncLocalAccounts({ silent: false, clearDismissed: true })
    ),
    vscode.commands.registerCommand('codebuddyPool.copyConversation', () =>
      runMessageSyncPicker(manager)
    ),
    vscode.commands.registerCommand('codebuddyPool.oauthLogin', async () => {
      const regionPick = await vscode.window.showQuickPick(
        [
          { label: '国内版 (CodeBuddy CN / WorkBuddy CN) — 扫码登录', region: 'cn' as const },
          { label: '国际版 (WorkBuddy AI / CodeBuddy AI) — 网页登录', region: 'global' as const },
        ],
        { title: '选择要登录添加的账号区域' }
      );
      if (regionPick) {
        await manager.beginOAuthLogin(regionPick.region);
      }
    }),
    vscode.commands.registerCommand('codebuddyPool.showLogs', () => {
      logChannel.show(true);
    })
  );

  updateStatusBar(statusBar, manager.getViewState());
  await manager.initialize();
}

export function deactivate(): void {
  poolManager?.dispose();
  poolManager = undefined;
}
