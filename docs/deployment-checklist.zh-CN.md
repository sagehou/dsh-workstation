# 目标主机部署清单

[English](deployment-checklist.md) · 简体中文

Issue #6 要求在真实主机上完成部署并留下配套证据。本文件就是那份清单：每一项给出命令、通过的样子、以及证据放到哪里。

在目标主机上、从部署用的检出目录按顺序执行。前两节只需要主机，其余需要栈已运行。

这里的内容要么是本仓库自带的命令，要么是只读检查。验证章节里没有任何一步会写入部署。

---

## 0. 前置条件

```bash
read -r deployment_ref < deploy/public/release-commit
git fetch --quiet origin "$deployment_ref" && git checkout --quiet FETCH_HEAD
git status --porcelain    # 必须无输出
```

不是所记录发布提交的检出，与摘要所描述的内容无关。记下 `deployment_ref`。

---

## 1. 主机基线与预检

```bash
WORKSTATION_TRAEFIK_DYNAMIC=/srv/traefik/dynamic \
  bash deploy/public/preflight.sh \
    --domain <域名> --proxy <代理网络> --traefik <traefik 容器> \
    --output preflight.md
```

| 通过的样子 | 证据 |
| --- | --- |
| 退出码 0、无 `FAIL` 行、警告已阅读并接受 | `preflight.md` |

报告覆盖 OS、架构、Engine、Compose、磁盘、内存、两个解析出的镜像引用、子网检查，以及 Traefik 前置条件。它不改动任何东西。

对应工作项：*主机基线*、*Traefik 与子网预检*。

---

## 2. 安装

```bash
WORKSTATION_TRAEFIK_ENTRYPOINT=websecure WORKSTATION_TRAEFIK_RESOLVER=letsencrypt \
  bash deploy/public/init.sh "$domain" "$proxy" "$traefik" --release
docker compose --env-file .env.public up -d --wait --wait-timeout 600
docker compose --env-file .env.public run --rm --no-deps gateway-admin bootstrap
```

保留 bootstrap 的输出：其中含恢复码，且只显示一次。

```bash
docker compose --env-file .env.public ps
```

| 通过的样子 | 证据 |
| --- | --- |
| 每个服务都是 `healthy` | `compose ps` 输出 |
| `.env.public` 记录了两个 `@sha256:` 引用 | `grep IMAGE .env.public` |

---

## 3. HTTPS、认证与浏览器

以下 `<域名>` 请全部替换。这些是人工可执行的检查；`deploy/public/ci.sh` 里的自动化等价项不能替代亲眼看到真实主机的回答。

| 检查 | 命令 | 通过 |
| --- | --- | --- |
| HTTP 重定向 | `curl -sI http://<域名>/ \| head -1` | `30x` 指向 `https://` |
| 每个有效端点都需要认证 | `curl -sI https://<域名>/mgmt \| head -1` | `303` 指向登录路径 |
| 无会话时 ForwardAuth 拒绝 API 调用 | `curl -s -o /dev/null -w '%{http_code}' -H 'Accept: application/json' https://<域名>/api/remote.mux` | `401` |
| 直连 token 路由未被路由 | `curl -s -o /dev/null -w '%{http_code}' -X POST https://<域名>/browser/api/tokens` | 不是 `2xx` |
| 证书确为 Traefik 所提供 | `curl -sv https://<域名>/ 2>&1 \| grep -E 'subject\|issuer\|expire'` | 预期的签发者、可接受的到期时间 |

然后在浏览器中：

1. 用密码登录，再在独立页面输入 TOTP 验证码。
2. 从 `/mgmt/account` 注册一个 Passkey。
3. 打开 `/browser/`：共享桌面加载并可接受输入。
4. 退出登录，改用 Passkey 登录。

| 通过的样子 | 证据 |
| --- | --- |
| 以上四步全部成功 | 桌面与账户页的截图 |

对应工作项：*DNS、HTTPS、ACME 或既有证书、ForwardAuth、WebSocket 与 /browser/*。

---

## 4. 非 root 运行、所有权与重建

```bash
id -un                                   # 不是 root
docker compose --env-file .env.public exec -T runtime id
docker compose --env-file .env.public exec -T runtime ls -ld /dsh-home /workspace /backup
```

Runtime 必须报告 `uid=1000`，目录须由该用户拥有。

密钥留在宿主机、不进镜像：

```bash
ls -l .workstation/secrets                # 权限 0700，属运维用户
git status --porcelain                    # 必须无输出
git grep -l 'BEGIN.*PRIVATE KEY' -- .     # 必须无输出
```

重建不得丢失状态：

```bash
docker compose --env-file .env.public up -d --force-recreate --wait
docker compose --env-file .env.public ps
```

| 通过的样子 | 证据 |
| --- | --- |
| 容器已重建、全部健康、会话仍有效 | 两次 `ps` 输出 |

对应工作项：*非 root 运行、密钥权限、卷所有权、重建*。

---

## 5. 备份与恢复演练

这一节没有第二次机会。在部署真正投入使用之前完成它。

### 5a. 取一份备份

```bash
docker compose --env-file .env.public stop
bash deploy/public/dr-backup.sh backup --to /var/backups/workstation
```

### 5b. 校验它，然后复制一份离开本机

```bash
bash deploy/public/dr-backup.sh verify --from /var/backups/workstation/dr-<时间戳>
ls -l /var/backups/workstation/dr-<时间戳>          # 权限 0700
```

复制到别处。归档含 TOTP 加密密钥、Gateway 数据库和 Provider 凭据：持有它的人可以登录。

### 5c. 在全新部署上还原

演练的意义在于**走通还原路径**，而不是数据侥幸还在。还原到一个空无一物的部署：

```bash
docker compose --env-file .env.public down --volumes    # 销毁演练数据
docker volume rm dsh-workstation_auth-data 2>/dev/null || true
bash deploy/public/dr-backup.sh restore --from /var/backups/workstation/dr-<时间戳>
docker compose --env-file .env.public up -d --wait --wait-timeout 600
```

然后用 TOTP **和** Passkey 各登录一次。两者都必须在还原后的数据上可用。账户能进但 Passkey 失效，是**失败的演练**，不是部分成功。

```bash
docker compose --env-file .env.public exec -T runtime dsh-runtime status
```

| 通过的样子 | 证据 |
| --- | --- |
| `verify` 报告每个归档均匹配 | `verify` 输出 |
| TOTP 与 Passkey 都能登录 | Passkey 登录后 `/mgmt/account` 的截图 |
| 记录的 DSH 版本重新被选中 | `dsh-runtime status` |

对应工作项：*DSH_HOME、workspace、Chromium profile、Auth SQLite、Provider state 与密钥的备份恢复*。

### 5d. Runtime 自带的备份是另一回事

`dsh-runtime backup` 只覆盖 `DSH_HOME`，用于版本回退，且有意排除 pnpm store 与已安装版本。它**不**覆盖其余四类存储，也不是 5a 的替代品。

```bash
docker compose --env-file .env.public run --rm --no-deps maintenance backup
```

---

## 6. 升级、回滚与恢复

| 步骤 | 命令 | 通过 |
| --- | --- | --- |
| 升级到更新的 DSH | `... maintenance upgrade <版本>` | 进度到达 `verified`；DSH 正常服务 |
| 回退指针 | 停止栈后执行 `... run --rm --no-deps -T maintenance rollback` | 上一版本生效，数据未动 |
| 还原匹配数据 | 停止栈后执行 `... run --rm --no-deps -T maintenance restore <备份 ID>` | Profile 状态与备份一致 |
| 重建 Traefik | 重启 Traefik 容器，重载其 file provider | `/browser/` 与 DSH 仍有响应 |
| 浏览器恢复 | `docker compose … restart browser` | Gateway 重新连上；桌面可加载 |

`upgrade` 与 `restore` 由维护监听接受，因为事务由 supervisor 掌管。`rollback` 不是：它在栈停止时直接对 `dsh-runtime` 执行。

工作台网络变更时 Chromium 的地址可能改变。若子网变更后 `/browser/` 无法加载，重跑预检并重建 browser 容器，让 Gateway 的上游地址重新推导。

对应工作项：*升级、回滚、Traefik 重建与 IP 变化、Chromium 与 relay 恢复*。

---

## 7. 单操作员模型

没有 `list` 子命令：真正的保证来自存储的 schema。

```bash
docker compose --env-file .env.public exec -T gateway \
  sh -c 'command -v sqlite3 >/dev/null && sqlite3 /data/auth.sqlite \
    "select count(*) from account" || echo "no sqlite3 in the image"'
```

`account` 表声明为 `id INTEGER PRIMARY KEY CHECK(id=1)`，因此该表只能容纳一行。第二个账户不是某个可以关掉的设置，而是**无法表示**。

在页面上确认同一件事：`/mgmt/account` 只显示一个管理员（Passkey 数量不限），且没有邀请、角色或共享用户控件。

对应工作项：*单管理员、无第二账户*。

---

## 8. 浏览器设置与输入门禁

记录这个部署实际运行的配置：

```bash
docker compose --env-file .env.public config | grep -E 'BROWSER_|SELKIES_' | sort
```

| 属性 | 在哪一层强制 |
| --- | --- |
| 未认证的 `/browser/api/tokens` 与 `/browser/api/websockets` 被拒绝 | Selkies 路由表；由 `browser/selkies-guard.sh` 在启动时断言，并在每个健康检查周期重复 |
| 桌面仅在登录之后可达 | `/browser/` 路由上的 Traefik ForwardAuth |
| Agent 接管前释放按住的输入 | `browser-gate`，由 `public-compose` 腿证明 |

门禁是服务端的 WebSocket 对端，不是页面上的开关。它的证据是 `public-compose` 日志中的 `Held pointer and key:` 与 `Held pointer: a client that vanished`。

对应工作项：*ADR-0006 下的浏览器设置、服务端会话绑定、Selkies 输入门禁*。

---

## 9. 关闭 Issue

把以下内容附到 Issue：

- `preflight.md`
- 第 2 节与第 4 节的 `compose ps` 输出
- 第 3 节的四项登录观察
- 第 5 节的 `verify` 输出与 TOTP+Passkey 结果
- 还原后的 `dsh-runtime status`

需脱敏：你认为敏感的域名、bootstrap 恢复码、任何 TOTP 验证码，以及 `.workstation/secrets` 的内容。

在这些证据附上之前，Issue 保持 open。在另一台机器上 CI 变绿，不算这份证据。
