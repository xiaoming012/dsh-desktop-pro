# 控制台账号密码登录 · 设计文档

- 日期：2026-11-26
- 状态：待实现
- 项目：dsh-desktop-pro / apps/server + apps/console

## 1. 背景与目标

### 现状

控制台（`/console/`）目前有三种登录方式：

| 方式 | 实现 | 限制 |
|---|---|---|
| 公司 SSO（OIDC / 飞书 / 钉钉 / 企业微信） | `auth.startFlow` → callback → `consoleSession` | 需要外部 IdP，内网/离线环境不可用 |
| devLogin（仅填邮箱） | `POST /v1/auth/dev` | 不校验密码，仅限试用 |
| bootstrap token | `POST /admin/api/session` | 一次性，首个 admin 通过 SSO 登录后永久失效 |

`users` 表（`migrations.ts:22`）没有密码字段，所有身份都靠外部 IdP 或 token 认定。

### 目标

让管理员/审计员用**企业账号 + 密码**登录控制台，不依赖外部 IdP：

1. 首次启动时通过引导页创建首个管理员（Dify 风格）
2. 日常用邮箱 + 密码登录控制台
3. 管理员可自助修改密码
4. 现有 SSO / devLogin / bootstrap token 入口全部保留

### 非目标（YAGNI）

- ❌ 员工端（DSH 客户端）用账号密码加入组织 —— 仍走 SSO / 设备码
- ❌ 邮件找回密码 —— 无邮件服务，忘记密码由运维在数据库重置
- ❌ 管理员重置他人密码 —— 只保留"改自己的密码"
- ❌ 密码历史、强制轮换、复杂度字典 —— 超出当前需求
- ❌ MFA / 双因子 —— 后续版本

## 2. 关键决策

| 决策点 | 选择 | 理由 |
|---|---|---|
| 密码存哪 | users 表新增 `password_hash` 列 | 审计可追溯到人；与现有 user 记录绑定 |
| 登录入口形态 | 账号密码为**主**登录方式，SSO 降级为次要链接 | 用户明确要求"使用账号和密码登录" |
| 首启引导 | 页面创建首个 admin（Dify 风格） | 比 bootstrap token 更友好；无需看服务端日志 |
| 密码录入 | 仅首启引导页 + 自助改密码 | 不做管理员互相重置，减少权限面 |
| 改密码验证 | 需当前密码；但 `password_hash IS NULL` 时免当前密码 | 解决"已有 admin 首次设密码"的死锁 |
| 哈希算法 | Node 内置 `crypto.scrypt` | 零新增依赖；安全性足够 |
| 实现路径 | 新增独立端点，复用现有 session 体系 | 对 SSO/devLogin/bootstrap 零侵入 |
| 登录后跳转 | 上次访问的页面（`location.hash` 记录） | 用户明确要求 |

### 被否决的方案

- **Basic Auth 中间件**：每次请求发 base64 明文密码，会出现在浏览器网络面板和代理日志。安全问题，否决。
- **复用 OAuth flow 机制**：flow 的 state/nonce/redirect 对账号密码无用，强行复用是过度设计。
- **环境变量初始化 admin**：密码进配置文件/日志，且无法支持多管理员。

## 3. 架构

### 3.1 数据流

```
首次启动                          日常登录                        改密码
    │                                │                              │
    ▼                                ▼                              ▼
┌─────────────┐              ┌──────────────┐              ┌──────────────┐
│ GET /       │              │ GET /console │              │ 头像菜单     │
│ 检测无 admin│              │ 检测未登录   │              │ 修改密码     │
└──────┬──────┘              └──────┬───────┘              └──────┬───────┘
       │                            │                              │
       ▼                            ▼                              ▼
┌─────────────┐              ┌──────────────┐              ┌──────────────┐
│ 引导页表单  │              │ 账号密码表单 │              │ 改密码弹窗   │
│ 姓名/邮箱/  │              │ 邮箱/密码    │              │ 旧密码/新密码│
│ 密码/确认   │              │              │              │ /确认       │
└──────┬──────┘              └──────┬───────┘              └──────┬───────┘
       │                            │                              │
       ▼                            ▼                              ▼
┌─────────────┐              ┌──────────────┐              ┌──────────────┐
│POST /admin/ │              │POST /admin/  │              │POST /admin/  │
│api/setup    │              │api/login     │              │api/change-pw │
└──────┬──────┘              └──────┬───────┘              └──────┬───────┘
       │                            │                              │
       ▼                            ▼                              ▼
┌─────────────┐              ┌──────────────┐              ┌──────────────┐
│ 创建 admin  │              │ 验证 scrypt  │              │ 验证旧密码   │
│ 写 password │              │ hash 匹配    │              │ 写新 hash    │
│ _hash       │              │ 写 cookie    │              │ 吊销旧会话   │
│ 写 cookie   │              │              │              │              │
└──────┬──────┘              └──────┬───────┘              └──────┬───────┘
       │                            │                              │
       ▼                            ▼                              ▼
   跳转控制台主页               跳转上次页面                   重新登录
```

### 3.2 与现有认证体系的关系

```
┌─────────────────────────────────────────────────────────────────────┐
│                        控制台认证入口                                │
├─────────────────────────────────────────────────────────────────────┤
│ SSO (OIDC/飞书/钉钉/企微) │ devLogin │ bootstrap │ ★账号密码(新增)★  │
│ (现有，不动)              │ (现有)   │ (现有)    │ (新增)            │
└──────────┬────────────────┴──────────┴───────────┴────────┬────────┘
           │                                                 │
           ▼                                                 ▼
┌─────────────────────────────────────────────────────────────────────┐
│              auth.consoleSession(cookie)  ← 单一会话入口            │
│              → 写 sessions 表 (kind='console')                      │
│              → 返回 console cookie                                  │
└─────────────────────────────────────────────────────────────────────┘
           │
           ▼
┌─────────────────────────────────────────────────────────────────────┐
│              admin(ctx) 中间件（现有）                              │
│              → 验证 cookie → 检查 role=admin                        │
└─────────────────────────────────────────────────────────────────────┘
```

**核心原则**：账号密码只是"获取 session 的另一种方式"，登录成功后走与 SSO 完全相同的会话写入路径，不引入新认证机制。

## 4. 数据库设计

### 4.1 v7 migration

在 `apps/server/src/migrations.ts` 的 `MIGRATIONS` 数组末尾追加：

```js
{
  id: 7,
  statements: [
    `ALTER TABLE users ADD COLUMN password_hash TEXT`,
    `ALTER TABLE users ADD COLUMN password_updated_at BIGINT`,
  ],
}
```

**双驱动兼容性**：`ALTER TABLE ... ADD COLUMN` 在 SQLite 与 PostgreSQL 均支持；`TEXT` / `BIGINT` 为两者通用类型。无需条件分支。

**`password_hash` 为 NULL 的语义**：区分"从未设过密码"。SSO 用户、通讯录同步成员均为 NULL。只有显式设过密码的 admin 才有值。

### 4.2 密码哈希格式

自描述字符串，便于将来升级算法：

```
scrypt$N=16384,r=8,p=1$<salt-base64>$<hash-base64>
```

参数：`N=16384`（2^14）、`r=8`、`p=1`、salt 16 字节、`keylen=32`。单次约 50–100ms。

新增到 `apps/server/src/crypto.ts`：

```js
export function hashPassword(plain: string): string
export function verifyPassword(plain: string, stored: string): boolean  // 用 timingSafeEqual
```

## 5. API 设计

### 5.1 `GET /admin/api/setup-state`

```
鉴权：无
响应 200：{ needsSetup: boolean }
```

只返回布尔值，不泄露任何用户信息。

### 5.2 `POST /admin/api/setup`

首启创建首个管理员。

```
鉴权：无（仅在无 admin 时可用）
请求：{ name: string, email: string, password: string }
成功 200：{ ok: true } + Set-Cookie: console session
错误：
  409 already_initialized   已有 admin，引导页关闭
  400 invalid_name          姓名为空
  400 invalid_email         邮箱格式不合法
  400 weak_password         密码不满足策略
```

**实现步骤**：

1. 事务内检查管理员数量，>0 则 409
2. 事务内插入 user（`role='admin'`、`password_hash` 已计算、`password_updated_at=now`）
3. 提交事务
4. 调用 `auth.consoleSession(person)` 写会话并下发 cookie

第 4 步同时触发 bootstrap 自动关闭（见 §5.3），符合"首个真实管理员出现后初始令牌失效"的既有安全模型。

**并发保护**：检查与插入必须在同一事务内：

```sql
-- 事务内
SELECT COUNT(*) FROM users WHERE tenant_id = $1 AND role = 'admin'
-- > 0 → 409
INSERT INTO users (...) VALUES (...)
```

PostgreSQL 下为 SERIALIZABLE（`db.ts` 已设），SQLite 下为串行写，均可保证唯一。

### 5.3 `POST /admin/api/login`

```
鉴权：无
请求：{ email: string, password: string }
成功 200：{ ok: true } + Set-Cookie: console session
错误：
  401 invalid_credentials     邮箱不存在 或 密码错误（不区分）
  403 no_password             该账号未设置密码
  403 not_an_administrator    角色为 member（复用现有错误码）
  403 user_disabled           账号已停用
  429 too_many_attempts       连续失败被锁
```

**必须复用 `auth.consoleSession(person)` 写会话**（`auth.ts:284-294`），不要另写写入逻辑。原因：该函数内部已包含两个必要行为——

1. 拒绝 `role === 'member'` 并抛 `not_an_administrator`（这就是上面错误码的来源）
2. **自动关闭 bootstrap token**：当 `person.role === 'admin'` 登录时，把 `tenants.bootstrap_closed_at` 置为当前时间（`auth.ts:288-292`），使初始令牌永久失效

第 2 点意味着「首个管理员一旦用账号密码登录，bootstrap token 自动关闭」，无需额外代码。

**失败计数**：进程内 `Map<email, { count, lockedUntil }>`，与现有 `usedProofs`（`app.ts:188`）同类。连续 5 次失败锁 5 分钟；成功登录清零。

多实例部署时各实例独立计数——与现有 `usedProofs` 限制一致，记入已知限制。

### 5.4 `POST /admin/api/change-password`

```
鉴权：有效 console session
请求：{ currentPassword?: string, newPassword: string }
成功 200：{ ok: true } + 吊销该用户所有 console session
错误：
  401 invalid_credentials   当前密码错
  400 weak_password         新密码不满足策略
  403 read_only             非 admin
```

**注意错误码来源不同**：本节用 `read_only`，来自既有的 `admin()` 中间件（`app.ts:373`，对非 admin 的写操作抛此码）；而 §5.3 登录端点用 `not_an_administrator`，来自 `consoleSession`（`auth.ts:285`）。两者是既有代码的不同函数，实现时不要统一，否则会破坏现有前端 `describeError()` 的映射。

**`password_hash IS NULL` 的特例**：允许省略 `currentPassword`，视为"首次设置密码"。因为此时用户已通过 SSO 证明身份，且没有任何旧密码可比对。这解决了"已有 admin 首次设密码"的死锁，且不引入"管理员重置他人密码"的能力。

**成功后强制重新登录**：调用现有的 `auth.revokeUserSessions(userId)`（`auth.ts:339` 已导出）。

### 5.5 密码策略

服务端独立校验（前端校验仅作 UX）：

```js
function validatePasswordStrength(password) {
  // 至少 8 位
  // 至少 1 个大写、1 个小写、1 个数字
  // 不强制特殊字符
  // 返回 null 或错误原因
}
```

## 6. 前端设计

### 6.1 首启引导页（新建 `apps/console/page-setup.js`）

**触发**：`app.js` 初始化块（`:211-220`）在 401 时先查 `setup-state`：

```js
} catch (error) {
  if (error.status === 401) {
    const state = await api('GET', '/admin/api/setup-state')
    if (state.needsSetup) setup()   // 引导页
    else login()                     // 登录页
  }
}
```

**字段与实时校验**：

| 字段 | 校验 | 提示 |
|---|---|---|
| 姓名 | 非空 | 请填写姓名 |
| 邮箱 | `x@y.z` 格式 | 邮箱格式不正确 |
| 密码 | ≥8 位 + 大小写 + 数字 | 强度条：弱/中/强 |
| 确认密码 | 与密码一致 | 两次输入的密码不一致 |

**提交后**：`POST /admin/api/setup` → 服务端已下发 cookie → `location.hash = '#/overview'` → 重新走正常渲染。

### 6.2 登录页（重写 `app.js` 的 `login()`）

```
┌────────────────────────────────────┐
│  🐋 ··· 我                          │  ← 品牌 + 组织首字
│  登录 DSH Desktop Pro 控制台         │
│  我的组织 的管理控制台...            │
│                                    │
│  [邮箱________________]            │
│  [密码________________]            │
│  [        登录        ]            │
│                                    │
│  使用企业 SSO 登录 →                │  ← 次要链接，有 SSO 时才显示
│  ▾ 用初始管理员令牌                 │  ← 折叠区，保留现有能力
└────────────────────────────────────┘
```

**保留的现有入口**：
- SSO 按钮 → `/admin/login`（现有 `pages.ts` 选页）
- bootstrap token → 折叠区，保留现有 `POST /admin/api/session`

**错误展示**：密码框下方红色错误行，不用 toast。

**跳转**：成功后回到上次访问的页面（`location.hash` 已有记录机制，`app.js:179-182`）。

### 6.3 修改密码

**入口**：`app.js` 的 `shell()` 中头像下拉菜单（现有含"注册与分发"与"退出登录"，`app.js:80-83`），在"退出登录"上方插入。

**弹窗**：当前密码 / 新密码（带强度条）/ 确认新密码。

**成功后**：提示"密码已修改，请重新登录" → 调 `/admin/api/logout` → 回登录页。

### 6.4 密码强度条

基于满足的规则数量（大写 / 小写 / 数字）：

| 条件 | 强度 | 示意色 |
|---|---|---|
| < 8 位，或仅满足 1 项 | 弱 | 红 |
| ≥8 位 且 满足 2 项 | 中 | 橙 |
| ≥8 位 且 满足 3 项 | 强 | 绿 |
| ≥8 位 且 满足 3 项 + 特殊字符 | 强+ | 深绿 |

> 上表颜色仅为语义示意。实现时必须在 `style.css` 中以语义类或 CSS 变量定义（如 `.strength-weak` / `.strength-mid` / `.strength-strong`），业务代码不出现色值字面量——与项目既有的主题令牌要求一致。

**按钮禁用**：强度为"弱"或两次不一致时禁用提交。

### 6.5 i18n

`i18n.js` / `i18n-en.js` 新增约 20 条：

| key | 中文 | English |
|---|---|---|
| `设置管理员账号` | 设置管理员账号 | Create administrator account |
| `欢迎使用` | 欢迎使用 DSH Desktop Pro | Welcome to DSH Desktop Pro |
| `首次使用请先创建管理员账号` | 首次使用请先创建管理员账号 | Set up the first administrator to get started |
| `管理员姓名` | 管理员姓名 | Your name |
| `管理员邮箱` | 管理员邮箱 | Email |
| `设置密码` | 设置密码 | Password |
| `确认密码` | 确认密码 | Confirm password |
| `创建管理员并登录` | 创建管理员并登录 | Create and sign in |
| `密码强度` | 密码强度 | Password strength |
| `弱` / `中` / `强` | 弱 / 中 / 强 | Weak / Medium / Strong |
| `两次输入的密码不一致` | 两次输入的密码不一致 | Passwords do not match |
| `邮箱或密码不正确` | 邮箱或密码不正确 | Incorrect email or password |
| `该账号未设置密码` | 该账号未设置密码 | This account has no password |
| `仅管理员可登录控制台` | 仅管理员可登录控制台 | Administrators only |
| `该账号已被停用` | 该账号已被停用 | This account is disabled |
| `尝试次数过多` | 尝试次数过多，请稍后再试 | Too many attempts, try again later |
| `修改密码` | 修改密码 | Change password |
| `当前密码` | 当前密码 | Current password |
| `新密码` | 新密码 | New password |
| `密码已修改，请重新登录` | 密码已修改，请重新登录 | Password changed, sign in again |

## 7. 错误处理与审计

### 7.1 分层

| 层 | 做法 |
|---|---|
| 服务端 | `HttpError(status, code)`，`code` 为稳定字符串 |
| 传输 | `sendJson` 输出 `{ error: code, message?: text }` |
| 前端 | `api.js` 的 `describeError()` 映射表新增条目 |

### 7.2 不泄露信息

| 场景 | 对外返回 | 审计记录 |
|---|---|---|
| 邮箱不存在 | `401 invalid_credentials` | `login.refused`，detail 含尝试邮箱 |
| 密码错误 | `401 invalid_credentials` | 同上 |
| 账号无密码 | `403 no_password` | `login.refused`, reason=`no_password` |
| 角色为 member | `403 not_an_administrator` | `login.refused`, reason=`not_admin` |
| 账号停用 | `403 user_disabled` | `login.refused`, reason=`disabled` |
| 被锁定 | `429 too_many_attempts` | `console.login.locked` |

**前两种对外完全一致**（status、code、文案全同），仅在服务端审计日志区分，防止邮箱枚举。

### 7.3 审计事件

复用现有 `store.audit()`：

| 事件 | 触发 |
|---|---|
| `console.setup` | 首启创建管理员 |
| `console.login` | 成功登录（现有事件，detail 增 `method: 'password'`） |
| `login.refused` | 登录失败（detail.reason 区分） |
| `console.login.locked` | 触发账户锁定 |
| `console.password.changed` | 修改密码成功 |

审计 detail 中**永不写入密码明文或哈希**。

## 8. 安全考量

| 风险 | 缓解 |
|---|---|
| 密码明文传输 | 生产必须 HTTPS；`secureCookies` 按 `publicUrl` 自动决定 |
| 密码进日志 | 全链路不记录 `password`；不进 `console.log`、不进审计 detail |
| 时序攻击 | `timingSafeEqual` 比较；邮箱不存在时也跑一次 scrypt（固定假 hash）使耗时一致 |
| 暴力破解 | 5 次/5 分钟锁定；锁定期直接 429 不查库 |
| 彩虹表 | 每用户独立 16 字节随机 salt |
| 首启页滥用 | 仅当 admin 数为 0 时可用；创建后事务提交即永久关闭 |
| 并发创建 admin | 事务内检查+插入；PG SERIALIZABLE / SQLite 串行写 |
| CSRF | 现有 `crossSiteWrite()`（`app.ts:111-119`）覆盖所有 `/admin/api/*` POST，新端点自动受保护 |
| 会话固定 | 登录后生成全新 session id（现有 `createSession` 已如此） |

**CSRF 的注意点**：`POST /admin/api/login` 与 `/setup` 以 `/admin/api/` 开头，会被 `crossSiteWrite` 检查。因此登录请求的 `Origin` 必须与 `DSH_PUBLIC_URL` 一致。这与既有行为一致，但**本地调试时必须让 `DSH_PUBLIC_URL` 等于实际访问地址**（否则所有写操作 403）。

## 9. 测试计划

新增 `scripts/check-console-auth.mjs`，沿用现有契约测试风格（可参考 `check-server.mjs` 的 fixture 模式），并兼容 `DSH_CHECK_DATABASE_URL` 跑 PostgreSQL：

| 测试项 | 断言 |
|---|---|
| 首启引导 | 空库 `setup-state` → `needsSetup: true`；创建后 → `false` |
| 并发创建 | 两个并发 `POST /setup`，一个 200、一个 409 |
| 密码策略 | `12345678` → 400 `weak_password` |
| 登录成功 | 正确邮箱密码 → 200 + Set-Cookie |
| 失败不区分 | 错邮箱与错密码响应体完全相同 |
| 无密码账号 | SSO 用户尝试密码登录 → 403 `no_password` |
| member 被拒 | 普通成员 → 403 `not_an_administrator` |
| 停用账号 | `status=disabled` → 403 `user_disabled` |
| 锁定机制 | 连续 5 次失败 → 第 6 次 429；5 分钟后恢复 |
| bootstrap 自动关闭 | 首个 admin 用密码登录后，再调 `/admin/api/session` 用旧 token → 403 `bootstrap_closed` |
| 改密码 | 错当前密码 → 401；正确 → 200 且旧 session 失效 |
| 改密码后旧 cookie | `/admin/api/me` → 401；新密码可登录 |
| 首次设密码特例 | `password_hash IS NULL` 的 admin 可不传 currentPassword |
| 密码不进审计 | 查 `audit_events`，确认无明文密码 |

## 10. 向后兼容

| 场景 | 行为 |
|---|---|
| 现有部署升级 | v7 migration 自动加两列（NULL），现有用户无影响 |
| 现有 SSO 用户 | `password_hash` 为 NULL，继续 SSO 登录，无感知 |
| 现有 bootstrap token | 完全保留，`/admin/api/session` 不动。但首个 admin 用账号密码登录后会自动关闭（复用 `consoleSession` 既有行为），与 SSO 登录的语义一致 |
| 现有 devLogin | 完全保留，`/v1/auth/dev` 不动 |
| 已有 admin 的部署 | `setup-state` 返回 `false`，直接登录页，绝不出现引导页 |
| 已有 admin 首次设密码 | 头像菜单改密码，`currentPassword` 可省略（特例） |
| 唯一 admin 忘记密码 | 运维在数据库 `UPDATE users SET password_hash = NULL`，之后可重新走"首次设置"路径；写入运维文档 |
| 回滚 | 删除新增端点即可；`password_hash` 列留着无害（NULL） |

## 11. 改动清单

| 文件 | 改动 |
|---|---|
| `apps/server/src/migrations.ts` | +v7：users 加 `password_hash`、`password_updated_at` |
| `apps/server/src/crypto.ts` | +`hashPassword` / `verifyPassword`（scrypt） |
| `apps/server/src/auth.ts` | +`passwordLogin` / `setupAdmin` / `changePassword` / `validatePasswordStrength`；+失败计数 Map |
| `apps/server/src/app.ts` | +4 个路由：`setup-state` / `setup` / `login` / `change-password` |
| `apps/server/src/store.ts` | +`hasAnyAdmin()` / `setPassword()`（或就地 SQL） |
| `apps/console/page-setup.js` | 新建：首启引导页 |
| `apps/console/app.js` | `login()` 重写；初始化块加 `setup-state` 探测；头像菜单加"修改密码" |
| `apps/console/page-settings.js` | +修改密码弹窗 |
| `apps/console/style.css` | +强度条、错误行、弹窗样式（走语义令牌） |
| `apps/console/i18n.js` / `i18n-en.js` | +约 20 条文案 |
| `apps/console/api.js` | `describeError()` +新错误码映射 |
| `scripts/check-console-auth.mjs` | 新建：契约测试 |
| `docs/` 运维说明 | 补"唯一 admin 忘记密码"的数据库重置步骤 |

## 12. 已知限制

- 多实例部署时失败计数为进程内状态，各实例独立（与现有 `usedProofs` 一致）
- 无邮件找回密码，唯一 admin 忘记密码需运维介入数据库
- 不支持管理员重置他人密码
- 无密码历史与强制轮换
- 无 MFA
