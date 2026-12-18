import * as path from 'node:path';
import * as vscode from 'vscode';
import type { SyncConversation } from './chat-message-sync.js';
import type { AccountPoolManager } from './pool-manager.js';

interface ConversationPick extends vscode.QuickPickItem {
  conversation: SyncConversation;
}

function shortDate(value?: string): string {
  if (!value) return '';
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toLocaleString() : '';
}

function trunc(text: string, max = 80): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

/**
 * Given a source account (picked from an account card), choose one of its
 * conversations and copy that full conversation into the active account.
 */
export async function runMessageSyncPicker(
  manager: AccountPoolManager,
  sourceAccountId?: string
): Promise<void> {
  const view = manager.getViewState();
  const activeId = view.activeAccount?.id;

  // Command-palette entry has no preselected account: ask which account to sync from.
  if (!sourceAccountId) {
    const candidates = view.accounts.filter((a) => a.id !== activeId);
    if (candidates.length === 0) {
      void vscode.window.showInformationMessage('账号池中没有其它可同步的账号。');
      return;
    }
    const accountPick = await vscode.window.showQuickPick(
      candidates.map((a) => ({
        label: a.name,
        detail: '从该账号复制一个完整对话到当前账号',
        accountId: a.id,
      })),
      { title: '同步对话 · 选择来源账号', matchOnDetail: true }
    );
    if (!accountPick) return;
    sourceAccountId = accountPick.accountId;
  }

  const sourceId: string = sourceAccountId;
  if (activeId && sourceId === activeId) {
    void vscode.window.showInformationMessage(
      '该账号就是当前正在使用的账号，请先切换到其它账号再同步。'
    );
    return;
  }

  const sourceName =
    view.accounts.find((a) => a.id === sourceId)?.name ?? sourceId;
  const conversations = manager.listConversationsForAccount(sourceId);
  if (conversations.length === 0) {
    void vscode.window.showInformationMessage(
      `「${sourceName}」下没有找到可同步的对话。`
    );
    return;
  }

  const picks: ConversationPick[] = conversations.map((c) => ({
    label: c.name?.trim() ? trunc(c.name) : '(未命名对话)',
    description: shortDate(c.lastMessageAt ?? c.createdAt),
    detail: `工作区 ${c.workspaceHash.slice(0, 12)}…`,
    conversation: c,
  }));

  const picked = await vscode.window.showQuickPick(picks, {
    title: `同步「${sourceName}」的对话 · 选择对话`,
    placeHolder: '选择要完整复制到当前账号的对话',
    matchOnDetail: true,
  });
  if (!picked) return;

  const targetName = view.activeAccount?.name ?? '当前账号';
  const confirm = await vscode.window.showWarningMessage(
    `将对话「${picked.conversation.name?.trim() || '未命名'}」导入到当前账号「${targetName}」？`,
    {
      modal: true,
      detail:
        '会生成一个 CodeBuddy 对话归档文件。随后请在 CodeBuddy 历史面板点击「导入」按钮，选择该文件即可（走官方导入流程，立即生效）。',
    },
    '生成归档并导入'
  );
  if (confirm !== '生成归档并导入') return;

  const result = manager.exportConversationArchive(sourceId, picked.conversation);
  if (!result.ok || !result.filePath) {
    void vscode.window.showErrorMessage(`同步失败：${result.message ?? '未知原因'}`);
    return;
  }

  // Open the folder so the archive is easy to find, then open CodeBuddy history.
  try {
    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(result.filePath));
  } catch {
    // ignore if reveal is unavailable
  }
  const choice = await vscode.window.showInformationMessage(
    `已生成归档文件：${path.basename(result.filePath)}。请在 CodeBuddy 历史面板点击「导入」并选择该文件。`,
    '打开 CodeBuddy 历史'
  );
  if (choice === '打开 CodeBuddy 历史') {
    try {
      await vscode.commands.executeCommand('tencentcloud.codingcopilot.chatHistory');
    } catch {
      // ignore
    }
  }
}
