> Language / 语言: [中文](README.md) | **English**

<p align="center">
  <img src="resources/codebuddy-pool-icon-v2.png" alt="CodeBuddy Pool" width="128" />
</p>

# CodeBuddy Pool

[![VS Code](https://img.shields.io/badge/Visual%20Studio%20Code-%5E1.85-007ACC?logo=visualstudiocode&logoColor=white)](https://code.visualstudio.com/)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![GitHub](https://img.shields.io/badge/github-SeaMonster2019%2Fcodebuddy--pool-blue)](https://github.com/SeaMonster2019/codebuddy-pool)
[![Build and Release](https://github.com/SeaMonster2019/codebuddy-pool/actions/workflows/publish.yml/badge.svg)](https://github.com/SeaMonster2019/codebuddy-pool/actions/workflows/publish.yml)
[![Releases](https://img.shields.io/github/v/release/SeaMonster2019/codebuddy-pool?include_prereleases)](https://github.com/SeaMonster2019/codebuddy-pool/releases)

A lightweight, focused VS Code extension for managing multiple CodeBuddy / WorkBuddy accounts. It brings accounts already logged in on this machine, accounts added via QR-code sign-in, and manually entered tokens together into a single panel, with credit monitoring, expiry reminders, seamless switching, automatic check-in, and automated Buddy travel.

## Features

### Account Pool Management

- **Local sync**: Automatically scans accounts already logged in to VS Code / Cursor / Trae / CodeBuddy IDE and the WorkBuddy desktop app on this machine, and imports them.
- **Multiple ways to add accounts**: Supports China-edition QR-code sign-in, global-edition web sign-in, manual JWT paste, and JSON import/export compatible with `dsh-connect-workbuddy`.
- **Secure storage**: All credentials are stored in VS Code `SecretStorage`; nothing is embedded, uploaded, or shared.
- **One-click switching**: Seamlessly switch the current VS Code session without restarting or reloading the window.
- **Direct access to the web center**: Click "Web Center" on an account card or use the command palette command to exchange that account's cached credentials for a one-time login code, opening the web center already signed in as the correct account — so the browser no longer shows the previous user.
- **Cross-account conversation sync**: Click "Sync Conversation" on another account's card to export one of its full conversations (including assistant replies) as a CodeBuddy archive file, then use the "Import" button in CodeBuddy's history panel to load it into the current account — effective immediately.

### Credits & Sorting

- Precise credit display for personal plans, distinguishing monthly reset packs from one-time packs.
- Remaining quota display for enterprise accounts.
- Highlights credits that expire or reset within 3 days.
- Sort order: **available first → expiring soonest first → highest total credits first → freshest credentials first**.

### Automatic Check-in & Buddy Travel

- **Daily automatic check-in**: On startup and on a background schedule, checks the status of China-edition personal accounts in the pool before signing in, so accounts already checked in are not requested again.
- **Automatic travel**: Automatically claims completed travel rewards and dispatches the next trip, with a built-in arrival wake-up timer that collects at the earliest `arrive_at` and sets off again.
- **Growth rewards**: Optionally redeem 7/14/28-day consecutive check-in milestone rewards.
- **No-Buddy guard**: When an account has no usable Buddy, travel stops instead of running idle and prompts you to adopt or activate one manually in the growth center; clicking "旅行" (Travel) claims rewards and dispatches immediately.

## Installation

### Option 1: Install from VSIX

Official builds are published on the [Releases](https://github.com/SeaMonster2019/codebuddy-pool/releases) page. Download the latest `codebuddy-pool-*.vsix`, then in VS Code:

1. Open the Extensions view (`Ctrl+Shift+X`)
2. Click `...` in the top-right corner
3. Select `Install from VSIX...`
4. Choose the downloaded `.vsix` file

You can also install from the command line (replace `<version>` with the actual version):

```bash
code --install-extension codebuddy-pool-<version>.vsix --force
```

After installation, run `Developer: Reload Window` to reload the window.

### Option 2: Build Locally

```bash
npm install
npm run package
```

The generated package is placed in the project root, named like `codebuddy-pool-<version>.vsix`, with the version matching `package.json`.

## Market Availability

The extension is published on the following markets. Search for **CodeBuddy Pool** in your editor's extension marketplace to install it:

| Market | Supported editors |
| --- | --- |
| VS Code Marketplace | Visual Studio Code |
| Open VSX Registry | Cursor, VSCodium, Windsurf, Trae, and more |

## Quick Start

1. Click the status bar badge in the bottom-right corner to open the account pool management window.
2. Click "Sync Local Logins" to import CodeBuddy / WorkBuddy accounts already logged in on this machine.
3. Select the accounts to include in automation tasks (batch check-in / batch travel / background polling only apply to selected accounts).
4. Click "Switch To" on an account card to switch instantly; click "签到" (Check In) or "旅行" (Travel) to run the action immediately.

## Command Palette

The commands are titled in Chinese in the extension; the descriptions below are in English.

| Command | Description |
| --- | --- |
| `CodeBuddy Pool: 打开账号池管理窗口` | Open the full management panel |
| `CodeBuddy Pool: 快速切换账号 (QuickPick)` | Open the quick account-switch list |
| `CodeBuddy Pool: 一键切换到最优账号（临期/高分优先）` | Switch to the best account by expiry and credits |
| `CodeBuddy Pool: 打开当前账号的网页界面中心` | Open the web center with the current account (auto-switches the web login state) |
| `CodeBuddy Pool: 刷新所有账号积分与状态` | Refresh all accounts and trigger automatic tasks |
| `CodeBuddy Pool: 一键签到所有池内账号` | Check in all accounts in the pool |
| `CodeBuddy Pool: 一键执行所有池内账号旅行（自动领奖+出发）` | Batch claim rewards and dispatch trips |
| `CodeBuddy Pool: 从本机 VS Code / 桌面端同步已登录账号` | Re-scan logins on this machine |
| `CodeBuddy Pool: 扫码 / 网页登录添加新账号` | Add a China- or global-edition account |
| `CodeBuddy Pool: 显示运行日志` | Open the output channel for troubleshooting |
| `CodeBuddy Pool: 把其它账号的一个完整对话复制到当前账号` | Pick a source account and conversation, then copy it in full (including assistant replies) to the current account |

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `codebuddyPool.autoCheckin` | `true` | Daily automatic check-in |
| `codebuddyPool.autoTravel` | `true` | Automatically claim rewards and dispatch the next trip |
| `codebuddyPool.autoRedeemGrowth` | `false` | Automatic redemption of consecutive check-in milestone rewards |
| `codebuddyPool.renewOnStartup` | `false` | Exchange the refreshToken for a new accessToken on startup to extend account validity |
| `codebuddyPool.refreshIntervalMinutes` | `30` | Background polling interval in minutes; set to `0` to disable |
| `codebuddyPool.statusBarCompact` | `false` | Compact status bar badge |
| `codebuddyPool.cnGatewayBase` | `""` | Custom China-edition gateway; only trusted brand domains are allowed |

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
npm run package
```

- `npm run typecheck`: TypeScript type checking
- `npm test`: Vitest unit tests
- `npm run build`: Rebuild `dist/extension.js`
- `npm run package`: Build and package the `.vsix`

## Credits

- This project references [dingminhua/dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy) for its account migration format and sorting approach.
- The icon is a purple-gradient rework of the CodeBuddy website avatar, keeping the official fox shape.

## Risk Notice & Disclaimer

This extension is intended only for personal learning and productivity research, accessing the corresponding APIs with the user's own CodeBuddy / WorkBuddy login credentials on this machine. It is not an official CodeBuddy / WorkBuddy product, and it does not embed, upload, or share any account credentials. Please assess the risks of calling non-official APIs yourself.
