> Language / 语言: **中文** | [English](https://github.com/SeaMonster2019/codebuddy-pool/blob/main/MARKETPLACE_EN.md)

<p align="center">
  <img src="resources/icon.png" alt="CodeBuddy Pool" width="128" />
</p>

# CodeBuddy Account Pool

把 CodeBuddy / WorkBuddy 的多个账号统一管理在 VS Code 里：实时查看积分、临期提醒、无感切换、自动签到，以及 Buddy 自动旅行托管。

## 核心能力

- **账号池统一管理**：同步本机已登录的 CodeBuddy / WorkBuddy 账号，也支持扫码、网页登录、手动 Token 和 JSON 导入导出。
- **实时积分展示**：状态栏常驻显示当前账号与剩余积分，3 天内临期积分高亮提醒。
- **无感热切换**：点击「切换使用」即可切换当前 VS Code 会话，无需重启窗口。
- **网页中心直达**：使用缓存凭据换取一次性登录码，打开网页界面中心时自动切换到对应账号，不再显示上一个浏览器登录用户。
- **智能排序**：按可用优先、临期优先、积分高优先、凭据新优先排列账号。
- **自动签到**：每日自动为池内国内个人账号签到，已签到不会重复请求。
- **自动旅行**：自动领取旅行奖励并派出下一趟，支持按到站时间自动唤醒收菜。
- **缺 Buddy 拦截**：账号没有可用 Buddy 时旅行会停下，并提示前往成长中心手动领养或激活。
- **成长奖励**：可选自动兑换 7 天、14 天、28 天连签里程碑奖励。
- **跨账号对话同步**：点击其它账号卡片上的「同步对话」，把该账号的一个完整对话（含助手回复）导出为 CodeBuddy 归档文件，再用 CodeBuddy 历史面板的「导入」按钮导入到当前账号，立即生效。

## 快速开始

1. 点击右下角状态栏角标，打开账号池管理窗口。
2. 点击「同步本机登录」导入当前机器上已有的账号。
3. 勾选需要纳入自动化任务的账号。
4. 点击账号卡片上的「切换使用」「签到」「旅行」或「网页中心」即可操作。

批量签到、批量旅行和后台自动任务只作用于已勾选入池的账号。

## 命令面板

| 命令 | 说明 |
| --- | --- |
| 打开账号池管理窗口 | 打开完整管理面板 |
| 快速切换账号 | 弹出账号快速切换列表 |
| 一键切换到最优账号（临期/高分优先） | 按临期和积分规则切换 |
| 打开当前账号的网页界面中心 | 用当前账号缓存信息打开网页中心（自动切换网页登录态） |
| 刷新所有账号积分与状态 | 刷新全部账号并触发自动任务 |
| 一键签到所有池内账号 | 批量签到 |
| 一键执行所有池内账号旅行（自动领奖+出发） | 批量领奖并派出 |
| 从本机同步已登录账号 | 重新扫描本机登录态 |
| 扫码 / 网页登录添加新账号 | 添加国内或国际账号 |
| 显示运行日志 | 打开输出频道排查问题 |
| 把其它账号的一个完整对话复制到当前账号 | 选来源账号与对话，完整复制到当前账号（含助手回复） |

## 常用设置

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| `codebuddyPool.autoCheckin` | `true` | 每日自动签到 |
| `codebuddyPool.autoTravel` | `true` | 自动领奖并派出旅行 |
| `codebuddyPool.autoRedeemGrowth` | `false` | 自动兑换连签里程碑 |
| `codebuddyPool.renewOnStartup` | `false` | 启动时用 refreshToken 换新 accessToken 延长有效期 |
| `codebuddyPool.refreshIntervalMinutes` | `30` | 后台轮询间隔，设为 `0` 关闭 |
| `codebuddyPool.statusBarCompact` | `false` | 状态栏极简模式 |

## 隐私与安全

所有凭据保存在 VS Code 的 `SecretStorage` 中。本扩展不内置、不上传、不共享任何账号凭据。

## 链接

- 项目仓库：https://github.com/SeaMonster2019/codebuddy-pool
- 问题反馈：https://github.com/SeaMonster2019/codebuddy-pool/issues
- 版本下载：https://github.com/SeaMonster2019/codebuddy-pool/releases

本项目不是 CodeBuddy / WorkBuddy 官方产品，仅供个人学习与效率工具研究使用。

## 支持项目

如果这个插件对你有帮助，欢迎前往 [GitHub 仓库](https://github.com/SeaMonster2019/codebuddy-pool) 点亮一个 ⭐ Star，你的支持是我持续维护的动力！

[![Star on GitHub](https://img.shields.io/github/stars/SeaMonster2019/codebuddy-pool.svg?style=social&label=Star)](https://github.com/SeaMonster2019/codebuddy-pool)
