<p align="center">
  <img src="resources/codebuddy-pool-icon-v2.png" alt="CodeBuddy Pool" width="128" />
</p>

# CodeBuddy Pool

[![VS Code](https://img.shields.io/badge/Visual%20Studio%20Code-%5E1.85-007ACC?logo=visualstudiocode&logoColor=white)](https://code.visualstudio.com/)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![GitHub](https://img.shields.io/badge/github-SeaMonster2019%2Fcodebuddy--pool-blue)](https://github.com/SeaMonster2019/codebuddy-pool)
[![Build and Release](https://github.com/SeaMonster2019/codebuddy-pool/actions/workflows/publish.yml/badge.svg)](https://github.com/SeaMonster2019/codebuddy-pool/actions/workflows/publish.yml)
[![Releases](https://img.shields.io/github/v/release/SeaMonster2019/codebuddy-pool?include_prereleases)](https://github.com/SeaMonster2019/codebuddy-pool/releases)

轻量、专注的 **VS Code CodeBuddy / WorkBuddy 多账号池管理扩展**。把本机已登录账号、扫码新增账号和手动 Token 统一收纳到一个面板里，提供积分监控、临期提醒、无感切换、自动签到、Buddy 自动领养与自动旅行闭环。

图标基于 CodeBuddy 官网头像做紫色渐变魔改，保留官方狐狸造型。

## 功能特性

### 账号池管理

- **本机同步**：自动扫描 VS Code / Cursor / Trae / CodeBuddy IDE 的 `state.vscdb` 以及 WorkBuddy 桌面端认证文件，导入已登录账号。
- **多种添加方式**：支持国内版扫码登录、国际版网页登录、手动粘贴 JWT、以及兼容 `dsh-connect-workbuddy` 的 JSON 导入导出。
- **安全存储**：所有凭据保存在 VS Code `SecretStorage` 中，不内置、不上传、不共享任何账号凭据。
- **一键切换**：通过 `Tencent-Cloud.coding-copilot` 宿主认证通道热切换当前 VS Code 会话，无需重启或重载窗口。
- **网页中心直达**：点击账号卡片的「网页中心」或使用命令面板命令，用该账号的缓存凭据换取一次性登录码，打开网页界面中心并自动切换到对应账号，避免浏览器仍显示上一个登录用户。

### 积分与排序

- 支持个人套餐的 `CycleCapacityRemainPrecise` 精确小数，区分月度重置包与单次包。
- 支持企业配额账号，按 `limitNum - credit` 计算剩余额度。
- 3 天内失效或重置的积分高亮提醒。
- 排序规则：**可用优先 → 临期优先 → 总积分高优先 → 凭据更新优先**。

### 自动签到与 Buddy 旅行

- **每日自动签到**：启动及后台定时为入池的国内个人账号签到，先查状态，已签到不重复写请求。
- **自动领 Buddy**：自动签署成长协议、接取与领取成长任务、领养首只 Buddy、使用能量开盲盒、激活仓库中的 Buddy，解决 `no active buddy` 卡死问题。
- **自动旅行**：自动领取已完成旅行奖励并派出下一趟，内置到站唤醒定时器，按最早 `arrive_at` 精准收菜再出发。
- **成长奖励**：可选自动兑换 7/14/28 天连续签到里程碑奖励。
- **手动兜底**：点击单个账号的「领Buddy」或「旅行」时，会强制尝试自动领养流程，即使设置里关闭了自动领取也能立即自救。

## 安装

### 方式一：从 VSIX 安装

每次推送到 `main` 分支后，GitHub Actions 会自动执行类型检查、单元测试、`npm run build`，并把生成的 VSIX 上传到对应版本的 [Releases](https://github.com/SeaMonster2019/codebuddy-pool/releases) 页面。

在本仓库 [Releases](https://github.com/SeaMonster2019/codebuddy-pool/releases) 下载最新的 `codebuddy-pool-*.vsix`，然后在 VS Code 中：

1. 打开扩展视图（`Ctrl+Shift+X`）
2. 点击右上角 `...`
3. 选择 `Install from VSIX...`
4. 选择下载的 `.vsix` 文件

也可以使用命令行覆盖安装：

```bash
code --install-extension codebuddy-pool-0.1.3.vsix --force
```

安装后执行 `Developer: Reload Window` 重新加载窗口。

### 方式二：本地构建

```bash
npm install
npm run package
```

生成的安装包位于项目根目录：`codebuddy-pool-0.1.3.vsix`。

## 市场发布

扩展支持发布到两个互相独立的市场：

| 市场 | 覆盖编辑器 | 发布凭据 |
| --- | --- | --- |
| VS Code Marketplace | Visual Studio Code | Trusted Publishing / OIDC，无需 PAT |
| Open VSX Registry | Cursor、VSCodium、Windsurf、Trae 等 | `OVSX_PAT` |

`.github/workflows/publish.yml` 只在关键文件变更推送到 `main` 或手动触发时自动构建、打包并发布；`README.md`、`MARKETPLACE.md` 等描述类文件变更不会触发打包发布。

VS Code Marketplace 需要先在 publisher 页面配置 Trusted Publishing 策略：`Repository owner` 为 `SeaMonster2019`，`Repository` 为 `codebuddy-pool`，`Workflow` 为 `publish.yml`。Open VSX 需要配置仓库 Secret `OVSX_PAT`；未配置时该市场会自动跳过。

## 快速使用

1. 点击右下角状态栏角标，打开账号池管理窗口。
2. 点击「同步本机登录」导入当前机器上已有的 CodeBuddy / WorkBuddy 账号。
3. 勾选需要纳入自动化任务的账号（批量签到 / 批量旅行 / 后台轮询只作用于入池账号）。
4. 点击账号卡片上的「切换使用」即可热切换；点击「签到」「领Buddy」「旅行」可立即执行对应操作。

## 命令面板

| 命令 | 说明 |
| --- | --- |
| `CodeBuddy Pool: 打开账号池管理窗口` | 打开完整管理面板 |
| `CodeBuddy Pool: 快速切换账号 (QuickPick)` | 弹出账号快速切换列表 |
| `CodeBuddy Pool: 一键切换到最优账号` | 按临期和积分规则切换 |
| `CodeBuddy Pool: 打开当前账号的网页界面中心` | 用当前账号缓存信息打开网页中心（自动切换网页登录态） |
| `CodeBuddy Pool: 刷新所有账号积分与状态` | 刷新全部账号并触发自动任务 |
| `CodeBuddy Pool: 一键签到所有池内账号` | 批量签到 |
| `CodeBuddy Pool: 一键执行所有池内账号旅行` | 批量领奖、领 Buddy 并派出 |
| `CodeBuddy Pool: 一键为所有池内账号自动领养/开盒/激活 Buddy` | 批量领取并激活 Buddy |
| `CodeBuddy Pool: 从本机 VS Code / 桌面端同步已登录账号` | 重新扫描本机登录态 |
| `CodeBuddy Pool: 扫码 / 网页登录添加新账号` | 添加国内或国际账号 |
| `CodeBuddy Pool: 显示运行日志` | 打开输出频道排查问题 |

## 配置项

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `codebuddyPool.autoCheckin` | `true` | 每日自动签到 |
| `codebuddyPool.autoTravel` | `true` | 自动领奖并派出旅行 |
| `codebuddyPool.autoClaimBuddy` | `true` | 自动领养 / 开盒 / 激活 Buddy |
| `codebuddyPool.autoRedeemGrowth` | `false` | 自动兑换连签里程碑奖励 |
| `codebuddyPool.refreshIntervalMinutes` | `30` | 后台轮询间隔，设为 `0` 关闭 |
| `codebuddyPool.statusBarCompact` | `false` | 状态栏极简模式 |
| `codebuddyPool.cnGatewayBase` | `""` | 自定义国内网关，仅允许可信品牌域名 |

## 开发

```bash
npm install
npm run typecheck
npm test
npm run build
npm run package
```

- `npm run typecheck`：TypeScript 类型检查
- `npm test`：Vitest 单元测试
- `npm run build`：重建 `dist/extension.js`
- `npm run package`：构建并打包 `.vsix`

## 致谢

本项目参考了 [dingminhua/dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy) 的账号迁移格式与排序思路。

## 风险提示与免责声明

本扩展仅供个人学习与效率工具研究使用，通过本机用户自有的 CodeBuddy / WorkBuddy 登录凭据访问对应接口。本项目不是 CodeBuddy / WorkBuddy 官方产品，也不内置、不上传、不共享任何账号凭据。请自行评估调用非官方接口的风险。
