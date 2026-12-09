import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

interface Conversation {
  id: string;
  [key: string]: unknown;
}

interface ConversationIndex {
  conversations: Conversation[];
  current?: string;
  [key: string]: unknown;
}

export interface ChatHistorySyncResult {
  changed: boolean;
  undo?: () => void;
  message?: string;
}

function dataRootOf(): string {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return path.join(localAppData, 'CodeBuddyExtension', 'Data');
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Caches', 'CodeBuddyExtension', 'Data');
  }
  return path.join(home, '.local', 'share', 'CodeBuddyExtension', 'Data');
}

function workspaceHashOf(workspacePath: string): string {
  const normalized = path.normalize(workspacePath || '');
  return crypto.createHash('md5').update(normalized).digest('hex');
}

function historyDirsOf(uid: string, workspaceHash: string): string[] {
  if (!uid) return [];
  const base = path.join(dataRootOf(), uid, 'VSCode');
  if (!fs.existsSync(base)) return [];
  const dirs: string[] = [];
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(base, entry.name, 'history', workspaceHash);
    if (fs.existsSync(candidate)) dirs.push(candidate);
  }
  return dirs;
}

function readIndex(dir: string): ConversationIndex | undefined {
  const file = path.join(dir, 'index.json');
  if (!fs.existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as ConversationIndex;
    if (!parsed || !Array.isArray(parsed.conversations)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

export function mergeIndexes(source: ConversationIndex, target: ConversationIndex): ConversationIndex {
  const byId = new Map<string, Conversation>();
  for (const conversation of target.conversations) {
    byId.set(conversation.id, conversation);
  }
  for (const conversation of source.conversations) {
    byId.set(conversation.id, conversation);
  }
  const sourceIds = new Set(source.conversations.map((c) => c.id));
  const ordered = [
    ...source.conversations.map((c) => byId.get(c.id)!),
    ...target.conversations.filter((c) => !sourceIds.has(c.id)).map((c) => byId.get(c.id)!),
  ];
  return { ...target, conversations: ordered };
}

/**
 * Merge the previous account's CodeBuddy chat history into the target account.
 * Duplicate conversations are overwritten with the previous account's version.
 */
export function syncChatHistoryBetweenAccounts(
  sourceUid: string,
  targetUid: string,
  workspacePath: string,
  log?: (msg: string) => void
): ChatHistorySyncResult {
  if (!sourceUid || !targetUid || sourceUid === targetUid) {
    return { changed: false };
  }

  const workspaceHash = workspaceHashOf(workspacePath);
  const sourceDirs = historyDirsOf(sourceUid, workspaceHash);
  const targetDirs = historyDirsOf(targetUid, workspaceHash);
  if (sourceDirs.length === 0 || targetDirs.length === 0) {
    return { changed: false, message: '未找到对应账号的会话目录' };
  }

  const sourceDir = sourceDirs[0]!;
  const targetDir = targetDirs[0]!;
  const sourceIndex = readIndex(sourceDir);
  const targetIndex = readIndex(targetDir);
  if (!sourceIndex || !targetIndex) {
    return { changed: false, message: '会话索引读取失败' };
  }
  if (sourceIndex.conversations.length === 0) {
    return { changed: false };
  }

  const backupDir = path.join(path.dirname(targetDir), `.sync-backup-${Date.now()}`);
  fs.cpSync(targetDir, backupDir, { recursive: true, force: true });

  const undo = (): void => {
    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.cpSync(backupDir, targetDir, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
  };

  try {
    for (const conversation of sourceIndex.conversations) {
      const from = path.join(sourceDir, conversation.id);
      if (!fs.existsSync(from)) continue;
      fs.cpSync(from, path.join(targetDir, conversation.id), { recursive: true, force: true });
    }

    const merged = mergeIndexes(sourceIndex, targetIndex);
    fs.writeFileSync(path.join(targetDir, 'index.json'), JSON.stringify(merged, null, 2), 'utf-8');
    fs.rmSync(backupDir, { recursive: true, force: true });

    log?.(
      `[chat-sync] merged ${sourceIndex.conversations.length} source conversations into ${targetUid} (${sourceUid} wins on conflicts)`
    );
    return {
      changed: true,
      message: `已合并 ${sourceIndex.conversations.length} 个会话，重复会话以原账号版本为准`,
    };
  } catch (err) {
    undo();
    const message = err instanceof Error ? err.message : String(err);
    log?.(`[chat-sync] failed: ${message}`);
    return { changed: false, message };
  }
}
