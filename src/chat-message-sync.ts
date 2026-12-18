import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** A CodeBuddy chat conversation as listed in a workspace history index. */
export interface SyncConversation {
  /** Conversation directory id (also used as the message lookup key). */
  id: string;
  /** Workspace hash directory this conversation belongs to. */
  workspaceHash: string;
  /** Human-readable conversation name (may be empty). */
  name: string;
  createdAt?: string;
  lastMessageAt?: string;
}

/** A single user-authored message that can be synced into another account. */
export interface SyncUserMessage {
  id: string;
  /** Clean text the user actually typed (from `extra.inputPhrase` / `sourceContentBlocks`). */
  text: string;
  createdAt?: string;
}

export interface CopyConversationResult {
  ok: boolean;
  message?: string;
}

interface ConversationMessageIndex {
  messages: Array<{ id?: unknown; role?: unknown }>;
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

/**
 * Find every `history` directory under `Data/<uid>/VSCode` (bounded depth).
 * CodeBuddy stores them at `VSCode/<variant>/history/<workspaceHash>` but the
 * `<variant>` segment varies, so discover them instead of hard-coding it.
 */
function findHistoryDirs(uid: string, dataRoot?: string): string[] {
  if (!uid) return [];
  const vscodeRoot = path.join(dataRoot ?? dataRootOf(), uid, 'VSCode');
  if (!fs.existsSync(vscodeRoot)) return [];

  const found: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      if (entry.name === 'history') {
        found.push(full);
        continue;
      }
      walk(full, depth + 1);
    }
  };
  walk(vscodeRoot, 0);
  return found;
}

function readJson(file: string): unknown | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as unknown;
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** List all chat conversations available for a given account uid, newest first. */
export function listSyncConversations(uid: string): SyncConversation[] {
  const result: SyncConversation[] = [];
  const seen = new Set<string>();

  for (const historyDir of findHistoryDirs(uid)) {
    let workspaces: fs.Dirent[];
    try {
      workspaces = fs.readdirSync(historyDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ws of workspaces) {
      if (!ws.isDirectory()) continue;
      const workspaceDir = path.join(historyDir, ws.name);
      const indexFile = path.join(workspaceDir, 'index.json');
      if (!fs.existsSync(indexFile)) continue;
      const parsed = asRecord(readJson(indexFile));
      const conversations = parsed?.conversations;
      if (!Array.isArray(conversations)) continue;

      for (const raw of conversations) {
        const conv = asRecord(raw);
        const id = typeof conv?.id === 'string' ? conv.id : undefined;
        if (!id) continue;
        // A conversation must have a directory with messages to be useful.
        if (!fs.existsSync(path.join(workspaceDir, id, 'index.json'))) continue;
        const key = `${ws.name}:${id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        result.push({
          id,
          workspaceHash: ws.name,
          name: typeof conv?.name === 'string' ? conv.name : '',
          ...(typeof conv?.createdAt === 'string' ? { createdAt: conv.createdAt } : {}),
          ...(typeof conv?.lastMessageAt === 'string' ? { lastMessageAt: conv.lastMessageAt } : {}),
        });
      }
    }
  }

  result.sort((a, b) => {
    const at = Date.parse(a.lastMessageAt ?? a.createdAt ?? '');
    const bt = Date.parse(b.lastMessageAt ?? b.createdAt ?? '');
    return (Number.isFinite(bt) ? bt : 0) - (Number.isFinite(at) ? at : 0);
  });
  return result;
}

/** Pull the inner text of a `<user_query>...</user_query>` block, if present. */
function extractUserQuery(text: string): string {
  const match = text.match(/<user_query>([\s\S]*?)<\/user_query>/i);
  return match?.[1]?.trim() ?? '';
}

/**
 * Extract the clean text the user typed from a stored message record.
 * Prefers `extra.inputPhrase[].content`, then `extra.sourceContentBlocks[].text`,
 * then the `<user_query>` block inside `message`.
 */
export function extractUserMessageText(record: Record<string, unknown>): string {
  const parseExtra = (): Record<string, unknown> | undefined => {
    if (typeof record.extra !== 'string') return undefined;
    try {
      return asRecord(JSON.parse(record.extra));
    } catch {
      return undefined;
    }
  };
  const extra = parseExtra();

  const collectText = (items: unknown): string[] => {
    if (!Array.isArray(items)) return [];
    const texts: string[] = [];
    for (const item of items) {
      const obj = asRecord(item);
      if (!obj) continue;
      const content = typeof obj.content === 'string' ? obj.content : obj.text;
      if (typeof content === 'string' && content.trim()) texts.push(content);
    }
    return texts;
  };

  const phrase = collectText(extra?.inputPhrase).join('\n').trim();
  if (phrase) return phrase;

  const blocks = collectText(extra?.sourceContentBlocks).join('\n').trim();
  if (blocks) return blocks;

  if (typeof record.message === 'string' && record.message.trim()) {
    // `message` is usually a JSON string whose content text contains real
    // newlines after parsing; extract the user query from there.
    try {
      const msg = asRecord(JSON.parse(record.message));
      const contents = msg?.content;
      if (Array.isArray(contents)) {
        const texts = collectText(contents).join('\n');
        const query = extractUserQuery(texts);
        if (query) return query;
        if (texts.trim()) return texts.trim();
      }
    } catch {
      // not JSON — treat the raw string as text
    }
    const query = extractUserQuery(record.message);
    if (query) return query;
    return record.message.trim();
  }
  return '';
}

/** List user-authored messages from one conversation, oldest first. */
export function listSyncUserMessages(
  uid: string,
  conversation: SyncConversation
): SyncUserMessage[] {
  const convDir = findHistoryDirs(uid)
    .map((h) => path.join(h, conversation.workspaceHash, conversation.id))
    .find((d) => fs.existsSync(path.join(d, 'index.json')));
  if (!convDir) return [];

  const index = asRecord(readJson(path.join(convDir, 'index.json')));
  const messages = (index as ConversationMessageIndex | undefined)?.messages;
  if (!Array.isArray(messages)) return [];

  const result: SyncUserMessage[] = [];
  for (const raw of messages) {
    const meta = asRecord(raw);
    if (meta?.role !== 'user') continue;
    const id = typeof meta.id === 'string' ? meta.id : undefined;
    if (!id) continue;

    const record = asRecord(readJson(path.join(convDir, 'messages', `${id}.json`)));
    if (!record) continue;
    const text = extractUserMessageText(record);
    if (!text) continue;
    result.push({
      id,
      text,
      ...(typeof record.createdAt === 'string' ? { createdAt: record.createdAt } : {}),
    });
  }
  return result;
}

/**
 * Locate a conversation's source directory plus the full index entry object.
 * Returns undefined when the conversation no longer exists on disk.
 */
function locateSourceConversation(
  uid: string,
  conversation: SyncConversation,
  dataRoot?: string
): { convDir: string; workspaceDir: string; entry: Record<string, unknown> } | undefined {
  for (const historyDir of findHistoryDirs(uid, dataRoot)) {
    const workspaceDir = path.join(historyDir, conversation.workspaceHash);
    const indexFile = path.join(workspaceDir, 'index.json');
    if (!fs.existsSync(indexFile)) continue;
    const parsed = asRecord(readJson(indexFile));
    const conversations = parsed?.conversations;
    if (!Array.isArray(conversations)) continue;
    const rawEntry = conversations.find((c) => asRecord(c)?.id === conversation.id);
    const entry = asRecord(rawEntry);
    if (!entry) continue;
    const convDir = path.join(workspaceDir, conversation.id);
    if (!fs.existsSync(path.join(convDir, 'index.json'))) continue;
    return { convDir, workspaceDir, entry };
  }
  return undefined;
}

/**
 * Copy a full chat conversation (all messages, assistant replies, tool records)
 * from a source account into the target account's history for the SAME workspace.
 * The conversation directory is copied verbatim and its index entry is added to
 * the target workspace index. Existing target conversation with the same id is
 * overwritten after a backup; any failure rolls back.
 */
export function copyConversationToAccount(
  sourceUid: string,
  targetUid: string,
  conversation: SyncConversation,
  dataRoot?: string
): CopyConversationResult {
  if (!sourceUid || !targetUid || sourceUid === targetUid) {
    return { ok: false, message: '源账号与目标账号不能相同' };
  }

  const source = locateSourceConversation(sourceUid, conversation, dataRoot);
  if (!source) return { ok: false, message: '未找到源会话，可能已被清理' };

  // Resolve the target workspace directory for the same workspace hash.
  const targetWorkspaceDir = findHistoryDirs(targetUid, dataRoot)
    .map((h) => path.join(h, conversation.workspaceHash))
    .find((d) => fs.existsSync(d) && fs.existsSync(path.join(d, 'index.json')));
  if (!targetWorkspaceDir) {
    return {
      ok: false,
      message: '目标账号在该工作区下还没有会话记录，请先在该工作区用目标账号产生一次对话',
    };
  }

  const targetIndexFile = path.join(targetWorkspaceDir, 'index.json');
  const targetConvDir = path.join(targetWorkspaceDir, conversation.id);
  const backupDir = path.join(targetWorkspaceDir, `.sync-backup-${conversation.id}-${Date.now()}`);
  const indexBackupFile = path.join(targetWorkspaceDir, '.index.json.sync-bak');
  const targetIndexRaw = readJson(targetIndexFile);
  const hadTargetConv = fs.existsSync(targetConvDir);

  try {
    // Backup existing target conversation directory and index.
    if (hadTargetConv) {
      fs.cpSync(targetConvDir, backupDir, { recursive: true, force: true });
    }
    fs.copyFileSync(targetIndexFile, indexBackupFile);

    // Copy the whole conversation directory verbatim.
    fs.cpSync(source.convDir, targetConvDir, { recursive: true, force: true });

    // Update target index: replace entry with same id, otherwise prepend.
    const targetIndex = asRecord(targetIndexRaw) ?? {};
    const list = Array.isArray(targetIndex.conversations)
      ? targetIndex.conversations.filter((c) => asRecord(c)?.id !== conversation.id)
      : [];
    list.unshift(source.entry);
    targetIndex.conversations = list;
    fs.writeFileSync(targetIndexFile, JSON.stringify(targetIndex, null, 2), 'utf-8');
    if (fs.existsSync(indexBackupFile)) fs.rmSync(indexBackupFile, { force: true });

    return { ok: true };
  } catch (err) {
    // Roll back on any failure.
    try {
      if (hadTargetConv && fs.existsSync(backupDir)) {
        fs.rmSync(targetConvDir, { recursive: true, force: true });
        fs.cpSync(backupDir, targetConvDir, { recursive: true, force: true });
        fs.rmSync(backupDir, { recursive: true, force: true });
      } else if (!hadTargetConv && fs.existsSync(targetConvDir)) {
        fs.rmSync(targetConvDir, { recursive: true, force: true });
      }
      if (fs.existsSync(indexBackupFile)) {
        fs.copyFileSync(indexBackupFile, targetIndexFile);
        fs.rmSync(indexBackupFile, { force: true });
      } else if (targetIndexRaw !== undefined) {
        fs.writeFileSync(targetIndexFile, JSON.stringify(targetIndexRaw, null, 2), 'utf-8');
      }
    } catch {
      // best-effort rollback
    }
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, message };
  }
}

/** Shape of a CodeBuddy conversation archive (schema `codebuddy.conversation`, v1). */
export interface ConversationArchive {
  schema: 'codebuddy.conversation';
  schemaVersion: 1;
  exportedAt: string;
  data: {
    lastMessageAt: string;
    conversations: Array<Record<string, unknown>>;
  };
}

/**
 * Build a CodeBuddy-importable archive from a source account's local conversation.
 * The archive can be imported via CodeBuddy's own "Import Conversation" button,
 * which persists through the official flow and shows up immediately.
 */
export function buildConversationArchive(
  uid: string,
  conversation: SyncConversation,
  dataRoot?: string
): { ok: boolean; archive?: ConversationArchive; message?: string } {
  const source = locateSourceConversation(uid, conversation, dataRoot);
  if (!source) return { ok: false, message: '未找到源会话，可能已被清理' };

  const convIndex = asRecord(readJson(path.join(source.convDir, 'index.json')));
  const requestMeta = Array.isArray((convIndex as { requests?: unknown } | undefined)?.requests)
    ? ((convIndex as { requests: unknown[] }).requests)
    : [];
  const messageDir = path.join(source.convDir, 'messages');

  const requests: Array<Record<string, unknown>> = [];
  for (const raw of requestMeta) {
    const req = asRecord(raw);
    const reqId = typeof req?.id === 'string' ? req.id : undefined;
    const ids = Array.isArray(req?.messages) ? req.messages : [];
    if (!reqId) continue;

    const messages: Array<Record<string, unknown>> = [];
    for (const rawId of ids) {
      const id = typeof rawId === 'string' ? rawId : asRecord(rawId)?.id;
      if (typeof id !== 'string') continue;
      const record = asRecord(readJson(path.join(messageDir, `${id}.json`)));
      if (!record) continue;
      const role = typeof record.role === 'string' ? record.role : 'user';
      const message = typeof record.message === 'string' ? record.message : '';
      if (!message) continue;
      const msg: Record<string, unknown> = { id, role, message };
      if (typeof record.extra === 'string') msg.extra = record.extra;
      if (typeof record.status === 'string') msg.status = record.status;
      messages.push(msg);
    }
    if (messages.length === 0) continue;

    const reqOut: Record<string, unknown> = {
      id: reqId,
      type: typeof req?.type === 'string' ? req.type : 'craft',
      state: typeof req?.state === 'string' ? req.state : 'complete',
      messages,
    };
    if (req?.usage && typeof req.usage === 'object') reqOut.usage = req.usage;
    requests.push(reqOut);
  }

  if (requests.length === 0) {
    return { ok: false, message: '该会话没有可导出的消息' };
  }

  const entry = source.entry;
  const archive: ConversationArchive = {
    schema: 'codebuddy.conversation',
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    data: {
      lastMessageAt:
        typeof entry.lastMessageAt === 'string'
          ? entry.lastMessageAt
          : new Date().toISOString(),
      conversations: [
        {
          id: conversation.id,
          type: typeof entry.type === 'string' ? entry.type : 'craft',
          name: typeof entry.name === 'string' ? entry.name : '',
          createdAt:
            typeof entry.createdAt === 'string' ? entry.createdAt : new Date().toISOString(),
          lastMessageAt:
            typeof entry.lastMessageAt === 'string'
              ? entry.lastMessageAt
              : new Date().toISOString(),
          requests,
        },
      ],
    },
  };
  return { ok: true, archive };
}
