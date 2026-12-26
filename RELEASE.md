# v1.3.0 — 官方 Desktop 插件版

本版只发布 `rison-dsh-endfield-ui-1.3.0.tgz` 插件包。请先安装 DeepSeek Harness 官方 macOS 或 Windows Desktop；本仓库不再提供独立桌面可执行程序。

## 兼容范围

- DeepSeek Harness Desktop 内置 DSH：`0.2.2-rc.3` 至 `0.2.x`。
- `dsh-better-sidebar`：安装命令固定 `0.33.0`，与终末地插件同为 Desktop Profile 的直接 bundle。
- Node.js：`>=22.19.0`。使用官方 Desktop 自带的命令和运行时，不要用另一份全局旧版 `dsh` 管理 Desktop Profile。
- macOS 已在隔离的 DSH Profile 中完成安装、启动、资源访问和卸载验证；Windows 共用同一个跨平台插件包和官方 Profile 安装机制，发布时未完成 Windows 实机视觉回归。

## 安装

启动一次官方 Desktop 后完全退出；Windows 还需从系统托盘退出。通过应用的“管理 dsh 命令…”注册内置命令，在下载目录运行：

```bash
dsh plugin --profile desktop add dsh-better-sidebar@0.33.0 ./rison-dsh-endfield-ui-1.3.0.tgz
```

重新打开 Desktop。Web 用户可将 `desktop` 改成 `web`，并另行启动 `dsh web`。

## 本版内容

- 整理浅色、深色和跟随系统外观的文字、按钮、输入框与文件预览对比度。
- 更新原生右侧工作台、Goal 卡片和输入布局适配。
- 保留独立的 Host 静态资源服务与 Client 主题适配；不修改 DSH 核心文件。

本包不包含本机另外开发的完成提示音、失败提示音草案或独立 Electron App。
