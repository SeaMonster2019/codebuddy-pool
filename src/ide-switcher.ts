import * as vscode from 'vscode';
import { preferredAccountName } from './ranking.js';
import type { PoolAccountCredential, RawSubAccount } from './types.js';

const CODING_COPILOT_EXT_ID = 'Tencent-Cloud.coding-copilot';
const CMD_AUTH_INIT = 'tencentcloud.codingcopilot.ide.host.authentication.init';
const CMD_GET_ACCOUNT_INFO = 'tencentcloud.codingcopilot.getAccountInfo';

export interface CodingCopilotAccountInfo {
  uid?: string;
  nickname?: string;
  type?: string;
  enterpriseId?: string;
  enterpriseName?: string;
  enterpriseUserName?: string;
}

export interface CodingCopilotSessionPayload {
  account: RawSubAccount & {
    uid: string;
    nickname: string;
    type: string;
    lastLogin: boolean;
    pluginEnabled: boolean;
  };
  auth: {
    accessToken: string;
    refreshToken: string;
    tokenType: string;
    domain: string;
    scope: string;
    expiresIn: number;
    expiresAt: number;
    refreshExpiresIn: number;
    refreshExpiresAt: number;
    lastRefreshTime: number;
  };
  accounts: RawSubAccount[];
}

/** Build the exact session payload expected by Tencent-Cloud.coding-copilot's AuthenticationManager. */
export function buildCodingCopilotSession(
  cred: PoolAccountCredential,
  nowMs: number = Date.now()
): CodingCopilotSessionPayload {
  const nickname = preferredAccountName(cred);
  const isEnterprise = Boolean(cred.enterpriseId && cred.enterpriseId.trim() !== '');
  const expiresAt =
    cred.expiresAtMs > nowMs ? cred.expiresAtMs : nowMs + 30 * 24 * 60 * 60 * 1000;
  const expiresIn = Math.max(60, Math.floor((expiresAt - nowMs) / 1000));
  const refreshExpiresAt =
    cred.refreshExpiresAtMs && cred.refreshExpiresAtMs > nowMs
      ? cred.refreshExpiresAtMs
      : nowMs + 60 * 24 * 60 * 60 * 1000;
  const refreshExpiresIn = Math.max(60, Math.floor((refreshExpiresAt - nowMs) / 1000));

  const primaryAccount: CodingCopilotSessionPayload['account'] = {
    uid: cred.uid,
    nickname,
    ...(cred.uin ? { uin: cred.uin } : {}),
    type: isEnterprise ? 'ultimate' : 'personal',
    lastLogin: true,
    pluginEnabled: true,
    ...(cred.enterpriseId ? { enterpriseId: cred.enterpriseId } : {}),
    ...(cred.enterpriseName ? { enterpriseName: cred.enterpriseName } : {}),
    ...(cred.enterpriseUserName ? { enterpriseUserName: cred.enterpriseUserName } : {}),
  };

  let accounts: RawSubAccount[] = [primaryAccount];
  if (cred.rawAccounts && cred.rawAccounts.length > 0) {
    const matched = cred.rawAccounts.some((a) => a.uid === cred.uid);
    accounts = matched
      ? cred.rawAccounts.map((a) => ({
          ...a,
          lastLogin: a.uid === cred.uid,
          pluginEnabled: a.pluginEnabled ?? true,
        }))
      : [primaryAccount, ...cred.rawAccounts];
  }

  return {
    account: primaryAccount,
    auth: {
      accessToken: cred.accessToken,
      refreshToken: cred.refreshToken,
      tokenType: 'Bearer',
      domain: cred.domain || 'www.codebuddy.cn',
      scope: '',
      expiresIn,
      expiresAt,
      refreshExpiresIn,
      refreshExpiresAt,
      lastRefreshTime: nowMs,
    },
    accounts,
  };
}

/** Query the live account currently active inside VS Code's CodeBuddy extension. */
export async function getActiveIdeAccountInfo(): Promise<CodingCopilotAccountInfo | undefined> {
  try {
    const ext = vscode.extensions.getExtension(CODING_COPILOT_EXT_ID);
    if (!ext) return undefined;
    if (!ext.isActive) {
      await ext.activate();
    }
    const info = await vscode.commands.executeCommand<CodingCopilotAccountInfo | null>(
      CMD_GET_ACCOUNT_INFO
    );
    return info ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Hot-switch the active account inside VS Code's Tencent-Cloud.coding-copilot extension
 * without requiring a window reload.
 */
export async function switchIdeToAccount(
  cred: PoolAccountCredential,
  log?: (msg: string) => void
): Promise<{ ok: boolean; error?: string }> {
  const ext = vscode.extensions.getExtension(CODING_COPILOT_EXT_ID);
  if (!ext) {
    return {
      ok: false,
      error: '未检测到安装 Tencent Cloud CodeBuddy 扩展 (Tencent-Cloud.coding-copilot)，已仅在本账号池内标记当前账号',
    };
  }

  try {
    if (!ext.isActive) {
      log?.('[switch] Activating Tencent-Cloud.coding-copilot...');
      await ext.activate();
    }
    const payload = buildCodingCopilotSession(cred);
    const applied = await vscode.commands.executeCommand<boolean>(CMD_AUTH_INIT, payload);
    if (!applied) {
      return {
        ok: false,
        error: 'CodeBuddy 扩展未确认接收新会话（返回 false），请确认扩展版本支持热切换',
      };
    }

    const verified = await Promise.resolve(
      vscode.commands.executeCommand<CodingCopilotAccountInfo | null>(CMD_GET_ACCOUNT_INFO)
    ).catch(() => null);
    log?.(
      `[switch] Hot-switched CodeBuddy to uid=${cred.uid} (verified=${verified?.uid ?? 'n/a'})`
    );
    const expectedUids = new Set(
      [cred.uid, cred.uin, ...(cred.rawAccounts ?? []).map((a) => a.uid)].filter(
        (value): value is string => Boolean(value)
      )
    );
    if (verified?.uid && !expectedUids.has(verified.uid)) {
      return {
        ok: false,
        error: `切换未生效：CodeBuddy 当前账号仍为 ${verified.uid}，期望 ${cred.uid}`,
      };
    }
    return { ok: true };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    log?.(`[switch] Failed to hot-switch CodeBuddy: ${message}`);
    return { ok: false, error: message };
  }
}
