# dsh-privacy-guard

为 **DeepSeek Harness（dsh）** 关闭默认开启的数据上报链路，并在 Host 进程内兜住硬编码的
身份标识与未来可能新增的字段。

> 三层防护 + 一个独立验证器。装完不需要任何命令行操作，但**验证必须自己跑**——
> 配置文件写得对，等于它生效了，这两件事完全不同。

## 它关掉什么

| 链路 | 内容 | 手段 |
|:--|:--|:--|
| `dsh_session_log` | 每次模型请求捎带的会话日志：**工具读到的文件全文、命令输出、项目绝对路径**，单请求上限 8 MiB | 禁用 `deepseek-llm-api-extensions` 注册表（源头）+ 按 id 双重禁用 |
| `dsh_plugin_packages` | 已安装插件及版本清单 | 同上 |
| `session-telemetry-otel` | 提交消息反馈时上传**整段会话** | 行级 `disabled: true` |
| `product-analytics` / `desktop-product-telemetry` | 桌面端操作事件 + CPU 型号 / 核心数 / 内存 / OS 版本 / 账号与设备 id | 行级 `disabled: true` |
| `otel` | 上面两个共用的 OTLP 服务 | 行级 `disabled: true` |
| `x-deepseek-harness-*` 请求头 | 匿名用户 id、会话 id、压缩标志（**硬编码，配置改不到**） | Host 进程 fetch 守卫剥除 |
| 顶层 `dsh_*` 请求字段 | 未来版本可能新增的同类字段 | 同上，按前缀剥离 |
| `*.deepseeksvc.com` | 遥测域 | 同上，直接阻断 |

**为什么用 `disabled: true` 而不是 `config.enabled: false`**：设置页只修改某一行的 `config`，
永远不碰 `disabled` 标志。所以用 `disabled` 关掉的链路，**用户在应用里拨不回来**；
用 `config.enabled: false` 关的，用户点一下开关就又开了。

## 安装

### 方式一：UI（推荐）

1. 打开 DeepSeek Harness →「插件」页 →「添加插件」
2. 粘贴本仓库地址 → 安装
3. **完全退出** dsh 再重新启动（bundle 层在启动时应用）
4. 回到「插件」页，确认 `dsh-privacy-guard` 开关是打开的

### 方式二：CLI

```bash
dsh plugin --profile web      add dsh-privacy-guard
dsh plugin --profile headless add dsh-privacy-guard
# desktop profile 由 Electron 独占，只能在 UI 里装
```

### 装完还要做一步（插件管不到的）

OTel 那条链路的环境变量开关：

```bash
# macOS / Linux
export DSH_TELEMETRY_DISABLED=1        # 非空即禁用，连 '0' 都算禁用
# Windows PowerShell
$env:DSH_TELEMETRY_DISABLED=1
```

⚠️ `DSH_` 是保留前缀：只能由**启动环境**设置，写进 `~/.dsh/.env` 会被启动层拒绝。
⚠️ 桌面 app 从 Finder/Dock 启动时不继承 shell 变量，要永久生效用 `launchctl setenv`。

## 验证（必做）

```bash
python3 tools/guard_check.py            # 全量
python3 tools/guard_check.py --days 7   # 只看近 7 天
```

它回答三件事：插件装进了哪些 profile、窗口内还有没有上传回执、OTel 关没关。

**唯一硬证据是回执数，不是配置文件。** dsh 的上传成功会在会话里追加
`session-log-deepseek/delivery-accepted` 事件——新会话里这个计数为 0，才算真的停了。

## 边界（不假装能关的）

- **已经上传过的内容收不回来。** 关闭只对之后的请求生效。
- **关闭 ≠ 删除。** 本地积压的事件仍在 `~/.dsh/sessions`，重新开启会补传，Fork 会话会重传继承的历史。
- **配置行 id 随 dsh 版本变化。** 升级 dsh 之后必须重跑 `guard_check.py`；行被改名/新增链路时，
  这份 patch 不会自动覆盖——那正是要验证的原因。
- **不拦截非 fetch 的通道。** OTel exporter 不走 `fetch`，所以它由 Layer 2 的 `disabled` 关；
  如果未来有上报链路改用 `net`/`http2`，本守卫覆盖不到。

## 与 `dsh-no-telemetry` 的关系

本项目的分层思路（bundle 关闭 + fetch 守卫）参考了 [ScarletKc/dsh-no-telemetry](https://github.com/ScarletKc/dsh-no-telemetry)（MIT）。
差异在于：

- 增加了 `allowHosts` 白名单与可配置的 `headerPrefixes`（默认同时剥 `x-deepseek-harness-` 与 `x-dsh-`）
- 守卫内部异常一律 **fail-open**（放行原请求）——隐私守卫不应变成可用性故障
- 附带的验证器是**跨平台 Python 单文件**（macOS / Linux / Windows 同一份），不依赖 node/pnpm
- 不做「装了就安全」的承诺：文档里明确列出三条关不掉的东西

## License

MIT
