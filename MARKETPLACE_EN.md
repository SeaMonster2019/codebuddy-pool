> Language / 语言: [中文](https://github.com/SeaMonster2019/codebuddy-pool/blob/main/MARKETPLACE.md) | **English**

<p align="center">
  <img src="resources/icon.png" alt="CodeBuddy Pool" width="128" />
</p>

# CodeBuddy Account Pool

Manage multiple CodeBuddy / WorkBuddy accounts in VS Code: live credit monitoring, expiry reminders, seamless switching, automatic check-in, plus Buddy adoption and travel automation.

## Key Features

- **Unified account pool**: Sync accounts already logged in on this machine, and also add accounts via QR-code sign-in, web sign-in, manual tokens, and JSON import/export.
- **Live credit display**: The status bar always shows the current account and remaining credits, with highlights for credits expiring within 3 days.
- **Seamless switching**: Click "Switch To" to change the current VS Code session without restarting the window.
- **Direct access to the web center**: Exchange cached credentials for a one-time login code, so opening the web center automatically signs in as the matching account instead of the previous browser user.
- **Smart sorting**: Accounts are ordered by availability first, then expiring soonest, then highest credits, then freshest credentials.
- **Automatic check-in**: Daily automatic check-in for China-edition personal accounts in the pool, without repeat requests for accounts already checked in.
- **Automatic Buddy adoption**: Automatically signs the growth agreement, claims growth tasks, adopts the first Buddy, opens boxes, and activates Buddies — solving the `no active buddy` travel block.
- **Automatic travel**: Automatically claims completed travel rewards and dispatches the next trip, collecting at the earliest arrival time.
- **Growth rewards**: Optionally redeem 7/14/28-day consecutive check-in milestone rewards.

## Quick Start

1. Click the status bar badge in the bottom-right corner to open the account pool management window.
2. Click "Sync Local Logins" to import accounts already logged in on this machine.
3. Select the accounts to include in automation tasks.
4. Click "Switch To", "签到" (Check In), "领Buddy" (Get Buddy), "旅行" (Travel), or "网页中心" (Web Center) on an account card to act.

Batch check-in, batch travel, and background automatic tasks only apply to accounts selected for the pool.

## Command Palette

The commands are titled in Chinese in the extension; the descriptions below are in English.

| Command | Description |
| --- | --- |
| 打开账号池管理窗口 | Open the full management panel |
| 快速切换账号 | Open the quick account-switch list |
| 一键切换到最优账号（临期/高分优先） | Switch to the best account by expiry and credits |
| 打开当前账号的网页界面中心 | Open the web center with the current account (auto-switches the web login state) |
| 刷新所有账号积分与状态 | Refresh all accounts and trigger automatic tasks |
| 一键签到所有池内账号 | Check in all accounts in the pool |
| 一键执行所有池内账号旅行（自动领Buddy+领奖+出发） | Batch claim rewards, get Buddies, and dispatch trips |
| 从本机同步已登录账号 | Re-scan logins on this machine |
| 扫码 / 网页登录添加新账号 | Add a China- or global-edition account |
| 显示运行日志 | Open the output channel for troubleshooting |

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `codebuddyPool.autoCheckin` | `true` | Daily automatic check-in |
| `codebuddyPool.autoTravel` | `true` | Automatically claim rewards and dispatch the next trip |
| `codebuddyPool.autoClaimBuddy` | `true` | Automatic Buddy adoption / box opening / activation |
| `codebuddyPool.autoRedeemGrowth` | `false` | Automatic redemption of streak milestone rewards |
| `codebuddyPool.renewOnStartup` | `false` | Exchange the refreshToken for a new accessToken on startup to extend account validity |
| `codebuddyPool.refreshIntervalMinutes` | `30` | Background polling interval in minutes; set to `0` to disable |
| `codebuddyPool.statusBarCompact` | `false` | Compact status bar badge |

## Privacy & Security

All credentials are stored in VS Code's `SecretStorage`. This extension does not embed, upload, or share any account credentials.

## Links

- Repository: https://github.com/SeaMonster2019/codebuddy-pool
- Issues: https://github.com/SeaMonster2019/codebuddy-pool/issues
- Downloads: https://github.com/SeaMonster2019/codebuddy-pool/releases

This extension is not an official CodeBuddy / WorkBuddy product and is intended only for personal learning and productivity research.

## Support This Project

If this extension has been helpful to you, please give it a ⭐ Star on the [GitHub repository](https://github.com/SeaMonster2019/codebuddy-pool). Your support keeps the project going!

[![Star on GitHub](https://img.shields.io/github/stars/SeaMonster2019/codebuddy-pool.svg?style=social&label=Star)](https://github.com/SeaMonster2019/codebuddy-pool)
