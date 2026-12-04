# Codex ↔ WorkBuddy

WorkBuddy Control 让 Codex 在 Windows 上新建 WorkBuddy 任务、发送草稿、读取当前可见的回复和停止生成。插件安装在 Codex。

## 安装

1. 准备 Windows 版 Codex Desktop，安装 WorkBuddy 并登录。在 PowerShell 确认 `codex --version` 和 `node --version` 可运行。要求 Node.js 22 或更新版本。
2. 从 [WorkBuddy Control 1.0.7+8](https://github.com/ccl4-56-23-5/CodexBridge/releases/tag/codex-workbuddy-control-v1.0.7%2B8) 下载并解压 `codex-workbuddy-control-1.0.7+8-Windows.zip`。
3. 在解压目录打开 PowerShell，执行安装脚本。

   ```powershell
   .\Install.ps1 -ManageShortcuts
   ```

4. 首次切换时完成当前任务并保存草稿，从托盘退出普通启动的 WorkBuddy，再用桌面或开始菜单的 **WorkBuddy - Control** 打开。
5. 在 Codex 新开聊天，选择 **WorkBuddy Control**。例如输入“让 WorkBuddy 新建任务，只回复 OK，完成后告诉我回复”。

需要仅安装插件时运行 `.\Install.ps1`。已打开的 Codex 聊天若仍加载旧工具，可使用新版已安装目录下的 CLI。

用 `codex plugin list --marketplace workbuddy-tools --json` 检查版本和启用状态。插件通过本机 MCP 和 Electron 进程管道操作 WorkBuddy 5.11.3及5.12.3，无需 Computer Use。

超过3000字符的文稿用短提示引用本地完整文件路径。已授权的自动折叠附件可先核对SHA-256，再通过桥移除。发送结果不明时，用 observe() 回读原任务，并核对 sendReceipt 中的任务与用户消息标识。

[源码与维护说明](codex-workbuddy-control/1.0.7+8/README.md)
