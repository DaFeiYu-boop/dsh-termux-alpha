# dsh-termux-alpha

在 Android / Termux 上运行 **DeepSeek Harness（`@deepseek-ai/dsh`）最新的 alpha**，
**不改 dsh 一行源码**，`dsh-t update` 一条命令换版本，失败自动回滚。

> 面向的场景：上游两天一个 alpha，你想一直跟最新的，而不是等某个项目把补丁挪一遍。

---

## 为什么还要一个项目

截至 2026-12，GitHub 上 "Termux 装 dsh" 的项目有 49 个，主流做法都是这样：

1. `npm i -g @deepseek-ai/dsh`（不锁版本 → 装到最新）
2. 再用 sed / diff / 正则把 `node_modules/@deepseek-ai/*/lib/*.js` 里的十几处代码改掉
3. 上游一改代码，补丁锚点就漂移

而漂移的后果并不一致：lilyco、cokelaoshi1、w1ngy 是**静默跳过**（打印一句 warn 继续，
最后仍显示安装成功）；Vengisk 用 `patch --dry-run` 不过就 `[SKIP]`，同样"成功"；
只有 d3ffen、Mooling、ErEbusE 这类会大声失败。结果就是：**装上的是最新版，跑的是旧补丁**。

这个项目的结论是：**上面那 2 步都可以不要**。

| 传统方案要打的补丁 | 为什么会有 | 我们怎么消除 |
|---|---|---|
| node-pty / koffi / sharp / ripgrep / require-builtin 编译或替换 | Termux 的 Node 是 Bionic，这些包只发 linux-*-gnu 预编译 | 用**官方 glibc Node**，`process.platform` 就是 `linux`，全部命中官方预编译 |
| 7 处 `link()` EACCES 补丁（会话日志、sqlite、fs 写入、附件、LiveShare） | Android SELinux 禁止应用私有目录建硬链接 | 预加载 shim 把 `fs.link*` 换成 copy+rename，**所有调用点一次覆盖，含未来新增的** |
| 附件祖先目录 fsync 补丁（`/data` 报 EACCES，`/` 报 EINVAL） | 持久化逻辑逐级 fsync 到 `/`；手机重启后 `/` 是只读挂载，fsync 返回 `EINVAL`，图片/附件保存全挂 | shim 对只读目录 open 返回不透明句柄；只读句柄的 `sync/datasync` 遇 `EINVAL`/`ENOTSUP` 等降级为 no-op，写句柄仍严格 |
| SameSite=Strict → Lax + 跨站导航豁免 | token URL 本身能过，但它 303 到 `/`（没有 token）后，这一跳和后续刷新都带 `Sec-Fetch-Site: cross-site` → 403，浏览器就停在 403 | **relay 页面**：先开 `127.0.0.1:3081`，再由它 `location.replace` 到 token URL；3081→3080 同站，整条 303 链都是 same-site，dsh 原样接受 |
| `/bin/bash` 硬编码 | Termux 没有 `/bin/bash` | 启动器设 `DSH_TERMUX_BASH`，shim 拦截 node-pty 的 spawn 参数 |
| Landlock / TMPDIR | Android 无可用沙箱后端 | 默认 `DSH_PERMISSION_MODE=danger-full-access`（上游文档对无沙箱环境的建议） |
| **所有域名解析失败** | glibc 只读 `/etc/resolv.conf`，Android 根本没有这个文件 | `shim/android-dns.cjs`：用 c-ares 按 `$PREFIX/etc/resolv.conf` 解析，A/AAAA 各一个通道 |
| IPv6 路径被运营商黑洞 | 连得上但几 KB/s，apt 表现为 `Ign:` 重试 | 安装/doctor 探测一次，坏就优选 IPv4（`--dns-result-order=ipv4first`，仅偏好不是禁用） |

**源码补丁数量：0。** 上游改什么都不会让锚点失效——因为我们根本没有锚点。

---

## 验证状态（诚实版）

| 环节 | 状态 |
|---|---|
| 0.2.3-alpha.4 安装、启动 `dsh web`、token 303 → 同站 `/` 200 → SPA 加载 | ✅ 已在 aarch64 glibc Linux（本机 + CI 同款步骤）跑通 |
| 0.3.0-rc.1 同上（真机 K80 Ultra / aarch64），doctor 全绿 | ✅ 实测；插件层补丁重打后 56/56 applied |
| 附件发布（link 拒绝 + 祖先目录 fsync 拒绝，模拟 SELinux） | ✅ 真实走 `dsh-attachment-local` 的 `saveImageFile` |
| `link()` 回退、EEXIST、回调/同步/ESM 三种调用形态 | ✅ 6 个单测 |
| HMR（依赖 node-addon-require-builtin） | ✅ 默认 web profile 带 hmr 启动成功（glibc 预编译存在，**不需要** `--expose-internals`） |
| `patchelf` 改 interpreter、glibc-repo 路径、`termux-open-url`、node-pty 终端面板 | ⚠️ 按已验证项目的做法实现，**尚未在真机 Termux 上跑过**（开发环境是 glibc 容器） |

真机第一次安装后请跑 `dsh-t doctor`；任何一项红叉请贴出来，这比猜更可靠。

---

## 安装

```sh
pkg install -y git
git clone https://github.com/<you>/dsh-termux-alpha.git
cd dsh-termux-alpha
bash install.sh
```

安装过程会：

1. `pkg install glibc-repo glibc glibc-runner patchelf curl tar xz-utils`
2. 下载官方 Node 24（linux-arm64，约 31 MB），用 `patchelf --set-interpreter` 指向 Termux 的 glibc loader
3. `npm install @deepseek-ai/dsh@alpha --ignore-scripts`（只解包，编译 0 次）
4. 安装启动器 `dsh`、控制台 `dsh-t` 到 `$PREFIX/bin`
5. 跑一遍 doctor（会真的启动一次 `dsh web` 验证）

要求：**arm64**、Android 8+、F-Droid 版 Termux、首次安装约 250 MB 磁盘。

---

## 用法

```sh
dsh web              # 启动 Web UI（自动经 relay 拉起浏览器）
dsh                  # 普通 CLI
dsh web --no-open    # 不拉浏览器，自己复制打印的 URL
dsh-t status         # 当前版本 / 可用 alpha
dsh-t update         # 升级到最新 alpha（装完自动 doctor，失败自动回滚）
dsh-t update latest  # 跟 npm 的 latest 标签
dsh-t update --tag=0.2.3-alpha.4
dsh-t rollback       # 回到上一个版本
dsh-t versions       # 本地已装版本
dsh-t doctor         # 自检（--quick 跳过 web 启动）
```

### 固定 Web 令牌（可选）

远端客户端经 SSH 隧道或反代直连实例时，要填启动链接里的 `?token=`。上游每次启动随机生成且没有配置项，所以：

- `~/.dsh/web-token` 存在时，`dsh web` 的令牌固定为该值，重启不变；
- 安装与 `dsh-t update` 会自动生成该文件，并给 `dsh-host-authentication-token` 打一个幂等补丁（**项目里唯一一处修改上游代码**；删除该文件即回到原生行为）；
- 客户端只需填一次。

### 第三方补丁升级后要重放（dsh-purge 等）

本项目自己零源码补丁，但插件层补丁（最常见的是 dsh-purge）改的是
`versions/<版本>/node_modules/@deepseek-ai/*/lib/*.js`。`dsh-t update` 会切到一个
**全新的版本目录**，这些补丁不会跟过去。

升级后照这个顺序补：

```sh
dsh-t update
# 插件在运行态的宿主里跑，或显式指定新版本目录（升级后当前进程还压在旧目录上）：
DSH_BASE="$HOME/.local/share/dsh-termux-alpha/versions/<新版本>/node_modules/@deepseek-ai" \
  dsh-purge --apply
dsh web --port 3081 --no-open    # 重启才加载新版本 + 新补丁
```

`dsh-t update` 检测到 profile 里装了 `dsh-purge-community` 时会打印提醒。
`shim/` 和 relay 在共享层，不受版本升级影响。

两个容易踩的点：

- **插件补丁的状态要按版本对齐看**：同一个插件版本，宿主 dsh 差一个版本就会让部分锚点
  `drifted`/`skipped`（例如 0.3.0-alpha.1 上 #55/#58/#87/#88 漂移，0.3.0-rc.1 上全部 applied）。
  先升 dsh 再判断是不是插件的问题。
- **`DSH_SKIP_DOCTOR=1` 会顺带清掉回滚位**：这时 `prev == want`，`prune_versions` 会把除当前外的
  版本目录全删。需要回滚位时用 `dsh-t update <旧版本>` 装回来，或手动 `npm install --prefix
  versions/<ver> @deepseek-ai/dsh@<ver> --ignore-scripts`（后者别切 `current`）。

升到新 alpha 的典型流程：`dsh-t update` → 通过 doctor → 完成。
上游如果改了行为导致 doctor 失败，会自动切回旧版本，**不会把你留在半坏的状态**。

---

## 自检（doctor）查什么

- glibc Node 能跑、版本不低于 dsh 声明的 engines
- `fs` 适配器真的装上了（目录 open 返回不透明句柄、link 语义保持）
- node-pty 的 `/bin/bash` 修补生效
- 有可用的 bash 子进程
- 真的启动一次 `dsh web`，拿到 token URL
- token 导航返回 303，且 303 之后的 `/` 在 same-site 下返回 200、在 cross-site 下被 403（这正是 relay 存在的理由）
- ripgrep 存在（agent 的搜索工具依赖它）

`tests/shim.test.mjs`（6 例）和 `tests/attachment.test.mjs`（真实走 dsh 的附件发布路径，
用 `DSH_TERMUX_SHIM_DENY_PREFIXES` 模拟 SELinux 拒绝）都在 CI 里跑。

`dsh-t update` 切完版本会用与启动器同一组 `--require`（`shim/android-fs.cjs` +
`shim/android-dns.cjs`）跑一次 `--quick` 自检。少了 DNS shim，Android 上 glibc 没有
`/etc/resolv.conf`，这条自检必然报 `EAI_AGAIN`，于是把刚装好的版本误判回滚——
两处 preload 必须保持一致。

---

## 和现有项目的关系

| 项目 | 方式 | 跟 alpha 能力 |
|---|---|---|
| ErEbusE/dsh-termux | glibc + 15 个版本化补丁 | 强，但要为每个 alpha 维护补丁集 |
| mashago/termux-dsh-native | glibc + LD_PRELOAD link shim + 2 个补丁 | 强，按版本号精确匹配，未测版本拒绝启动 |
| lilyco-42 / cokelaoshi1 / w1ngy | Bionic + 就地字符串替换 | 弱，锚点漂移静默跳过 |
| Vengisk / FunnelCakes | Bionic + 源码补丁 | 弱，补丁停在 rc.6 / rc.7 |
| **本项目** | **glibc + JS shim + relay + 配置** | **源码补丁 0，升级只换版本目录** |

我们没有 invent 新原理：glibc 路线来自 ErEbusE/mashago 的实践，
`link()` 用 interposer 而不是逐个改调用点来自 mashago 的 LD_PRELOAD 思路——
只是把 C 的 `.so` 换成 Node 自带的 `--require`，于是**不需要在手机上编译任何东西**。

---

## 真机上必须知道的两个坑

**1. glibc 在 Android 上没有 DNS。** `/etc/resolv.conf` 不存在，而 glibc 只认这个绝对路径；`$PREFIX/etc/resolv.conf` 里的 nameserver 它不读。后果是**每一次域名解析在 2 ms 内失败 `EAI_AGAIN`**，而 `curl` / `apt` 照常工作（它们是 bionic，走 Android 的 netd）——所以网络"看起来是好的"。
实测：

```
dns.lookup("localhost")                      → EAI_AGAIN 2ms
new dns.Resolver().setServers(["223.5.5.5"]) → 毫秒级返回
```

`shim/android-dns.cjs` 把 `dns.lookup` 换成 c-ares，服务器从 Termux 的 resolv.conf 读。

**2. 运营商可能把 IPv6 黑洞掉。** 同一个文件实测 IPv4 2.98 MB/s、IPv6 5.7 KB/s，apt 表现为反复 `Ign:` 重试。安装和 `dsh-t doctor` 会探测一次并记录在 `net.conf`；`dsh-t net` 可随时重测，IPv6 恢复后自动改回来。

## 性能

在本机 aarch64（同一台手机，非模拟）实测：

| 指标 | 数值 |
|---|---|
| Node 自身启动 | ~58 ms |
| `dsh web` 从启动到打印 token URL | ~2.4 s（开 V8 编译缓存）／~2.6 s（不开） |
| shim 对启动的额外开销 | 0（在噪声范围内） |
| shim 对热路径 `open()` 的额外开销 | 0（157.6 µs vs 157.9 µs，2 万次） |
| 每个版本占磁盘 | ~800 MB（`dsh-t` 默认只留当前 + 上一个） |

启动那 2.4 秒几乎全在上游加载 700 多个插件包，切换版本不会变慢；容器（proot）方案在这里会再多出
每次系统调用的 ptrace 开销。

## 已知限制

- **只支持 arm64**，只支持 Termux（`--dev` 模式可以在任意 glibc Linux 上跑，CI 用）。
- 依赖 Termux 的 `glibc-repo`（多一个第三方源）；不装 proot，所以比容器方案省几百 MB。
  代价是磁盘上多一份 glibc（约 40 MB）和 Node（约 110 MB），并且系统里同时存在两套 libc。
- 默认 `danger-full-access`：Android 没有 bwrap / Landlock，这是唯一能实际执行命令的配置，
  也意味着**没有沙箱**。用前请知道这一点。
- 终端面板的 `/bin/bash` 修补（node-pty spawn 参数改写）在 dev 环境验证过，
  **真机尚未验证**；主链路（agent 的 bash 工具）不依赖它。
- 如果未来 dsh 增加**新的** Android 语义问题（比如新的系统调用被 SELinux 拦），
  shim 需要跟着补一条；这属于 shim 层的小改动，不是补丁集维护。
- relay 依赖浏览器把 `127.0.0.1:A → 127.0.0.1:B` 算作 same-site（Chromium/Firefox 均如此）。

---

## 目录

```
install.sh              安装器（Termux 包、Node、dsh、启动器、doctor）
bin/dsh                 启动器（注入 Android 环境 + --require shim + web relay）
bin/dsh-t               控制台（status/update/rollback/doctor/versions）
lib/common.sh           路径、日志、npm 版本解析
lib/node.sh             glibc Node 下载、校验、patchelf、npm 调用
shim/android-fs.cjs     link() 回退、目录 fsync 适配、node-pty 修补
scripts/launch-web.mjs  启动 dsh web + relay 页面 + 浏览器交接
scripts/doctor.mjs      自检
tests/                  shim 单测、真实附件路径集成测试
.github/workflows/      每周一跑最新 alpha 的完整冒烟
```

---

## 维护这个项目

上游发新 alpha 时，正常情况**什么都不用做**：CI 每周自动装最新 alpha、
跑真实 `dsh web` 和附件路径。失败会亮红灯，这时：

1. 看 doctor / CI 定位是 shim 需要适配，还是上游行为变了
2. 改 `shim/android-fs.cjs`（这是唯一可能过期的层）
3. 打 tag 发布

发布靠 GitHub Actions 之外没有额外东西；它是纯 shell + Node，没有构建产物。
