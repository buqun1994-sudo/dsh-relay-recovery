# 在两台开发机之间同步恢复插件

`v0.1.8` 已在 DSH `0.2.2-rc.5` 验证。每台机器在自己的 DSH 中管理模型服务和凭据，恢复时会沿用出错请求的选择。

## 首次安装

1. 在目标机器打开一次 DSH 桌面版，让它初始化 Desktop 配置，然后完全退出桌面版。用有此私有仓库访问权限的账号登录 GitHub CLI。
2. 克隆插件并安装到 Desktop 配置。

   ```bash
   RECOVERY_REPO="$HOME/dsh-relay-recovery"
   gh repo clone buqun1994-sudo/dsh-relay-recovery "$RECOVERY_REPO"
   dsh plugin --profile desktop add "file:$RECOVERY_REPO"
   ```

3. 如果这台机器有旧的手动加载入口，在它自己的 `~/.dsh/profiles/desktop/cordis.patch.yml` 中移除恢复插件的 `relay-recovery-live-*` 条目以及对应的 `relay-recovery-v0-1-*` 禁用覆盖。标准 bundle 会加载一个 `relay-recovery-v0-1-8` 入口。
4. 打开 DSH。最新的 `~/.dsh/relay-recovery/runtime-<PID>-0.1.8.json` 会显示 `"active": true`。

## 更新版本

完全退出 DSH 后，从同一个仓库目录拉取并重新安装，再打开 DSH。

```bash
RECOVERY_REPO="$HOME/dsh-relay-recovery"
git -C "$RECOVERY_REPO" pull --ff-only
dsh plugin --profile desktop add "file:$RECOVERY_REPO"
```

如果需要在两台机器部署同一固定版本，可以在两边检出相同的版本标签后重新运行安装命令。
