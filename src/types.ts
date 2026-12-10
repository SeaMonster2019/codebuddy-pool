export type CodeBuddyRegion = 'cn' | 'global';

export type CredentialSource = 'ide' | 'desktop' | 'oauth' | 'import' | 'manual';

export interface RawSubAccount {
  uid: string;
  nickname?: string;
  uin?: string;
  type?: string;
  lastLogin?: boolean;
  pluginEnabled?: boolean;
  enterpriseId?: string;
  enterpriseName?: string;
  enterpriseUserName?: string;
  departmentFullName?: string;
  idp?: string;
}

export interface PoolAccountCredential {
  /** Stable hash ID derived from uin ?? uid ?? nickname */
  id: string;
  uid: string;
  uin?: string;
  nickname?: string;
  displayName?: string;
  enterpriseUserName?: string;
  enterpriseId?: string;
  enterpriseName?: string;
  avatarUrl?: string;
  domain: string;
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds (0 if unknown) */
  expiresAtMs: number;
  refreshExpiresAtMs?: number;
  lastRefreshAtMs?: number;
  source: CredentialSource;
  /** Optional preserved sub-account list for VS Code coding-copilot session fidelity */
  rawAccounts?: RawSubAccount[];
}

export interface CreditPackage {
  packageName: string;
  remain: number;
  size: number;
  monthly: boolean;
  refreshAtMs?: number;
  expiresAtMs?: number;
}

export interface AccountCredits {
  total: number;
  packages: CreditPackage[];
  /** One-off credits expiring within 3 days */
  expiringSoon: number;
  nearestExpiryMs?: number;
  /** Monthly allowance resetting within 3 days */
  resettingSoon?: number;
  nearestResetMs?: number;
  updatedAtMs: number;
  error?: string;
}

export type CheckinState = 'claimed' | 'unclaimed' | 'enterprise' | 'unsupported' | 'error' | 'unknown';

export interface CheckinInfo {
  state: CheckinState;
  streakDays?: number;
  todayCredit?: number;
  dailyCredit?: number;
  /** YYYY-MM-DD local date when status was confirmed */
  checkedDay?: string;
  error?: string;
  updatedAtMs: number;
}

export type TravelState = 'traveling' | 'arrived' | 'idle' | 'done' | 'no_buddy' | 'error' | 'unknown';

export interface TravelInfo {
  state: TravelState;
  /** Server record_id when state === 'arrived' */
  recordId?: number | string;
  /** Active Buddy name if known */
  buddyName?: string;
  /** Active Buddy instance_id if known */
  buddyInstanceId?: number | string;
  /** Server epoch seconds */
  departAt?: number;
  /** Server epoch seconds */
  arriveAt?: number;
  /** Server epoch seconds at the moment status was fetched */
  serverNow?: number;
  durationHours?: number;
  rewardCredit?: number;
  dailyLimitReached?: boolean;
  locationName?: string;
  lastClaimCredit?: number;
  /** Deduplication key for the last claimed trip */
  lastClaimKey?: string;
  /** Local day YYYY-MM-DD when auto-depart last fired */
  lastAutoDepartDay?: string;
  error?: string;
  updatedAtMs: number;
}

export interface GrowthStreakInfo {
  days: number;
  availableTiers: string[];
  nextTier?: string;
  nextTierRemaining?: number;
  makeupCardBalance?: number;
  energyBalance?: number;
  lastRedeemedDay?: string;
  lastRedeemedCredit?: number;
  updatedAtMs: number;
}

export interface AccountRuntimeSnapshot {
  credits?: AccountCredits;
  checkin?: CheckinInfo;
  travel?: TravelInfo;
  growth?: GrowthStreakInfo;
  authRejected?: boolean;
  lastError?: string;
}

export interface PoolAccountView {
  id: string;
  uid: string;
  uin?: string;
  name: string;
  region: CodeBuddyRegion;
  domain: string;
  enterprise: boolean;
  enterpriseName?: string;
  avatarUrl?: string;
  source: CredentialSource;
  expiresAtMs: number;
  hasRefreshToken: boolean;
  inPool: boolean;
  isActive: boolean;
  authRejected: boolean;
  rank: number;
  credits?: AccountCredits;
  checkin?: CheckinInfo;
  travel?: TravelInfo;
  growth?: GrowthStreakInfo;
}

export interface ActivityLogEntry {
  id: string;
  atMs: number;
  level: 'info' | 'success' | 'warn' | 'error';
  accountName?: string;
  action: string;
  message: string;
}

export interface PoolPersistedState {
  /** Account IDs checked into the pool for batch & auto operations */
  pooledAccountIds: string[];
  /** Optional manual priority order */
  manualOrderIds: string[];
  /** Currently selected/active account ID in VS Code */
  activeAccountId?: string;
  /** Accounts explicitly hidden from local auto-discovery until rescan */
  dismissedIds: string[];
  /** Per-account cached runtime readings */
  snapshots: Record<string, AccountRuntimeSnapshot>;
  /** Auto check-in tracking state */
  autoCheckinDay?: string;
  autoCheckinDoneIds?: string[];
  autoCheckinFailures?: number;
  autoCheckinLastAttemptMs?: number;
  autoActiveCheckinDay?: string;
  autoActiveCheckinDoneIds?: string[];
}

export interface MonthlyActiveMapInfo {
  activeDates: string[];
  todayActive: boolean;
  source?: string;
}

export interface PoolSettingsView {
  autoCheckin: boolean;
  autoActiveCheckin: boolean;
  autoTravel: boolean;
  autoClaimBuddy: boolean;
  autoRedeemGrowth: boolean;
  renewOnStartup: boolean;
  syncChatOnSwitch: boolean;
  refreshIntervalMinutes: number;
  statusBarCompact: boolean;
  cnGatewayBase: string;
}

export interface PoolFullStateView {
  accounts: PoolAccountView[];
  activeAccount?: PoolAccountView;
  settings: PoolSettingsView;
  logs: ActivityLogEntry[];
  busyAction?: string;
  oauthSession?: {
    loginId: string;
    region: CodeBuddyRegion;
    verificationUri: string;
    expiresAtMs: number;
  };
  lastRefreshAtMs?: number;
}
