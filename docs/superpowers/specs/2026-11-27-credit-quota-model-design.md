# 积分额度模型改造 · 设计文档（审查修正版）

- 日期：2026-11-27
- 状态：待实现
- 项目：dsh-desktop-pro / apps/server + apps/console
- 参考：MonkeyCode 积分模型（`MonkeyCode/monkeyai/backend/internal/billing/`）
- 审查报告：`code-review-report-20261127-1109.md`

## 1. 背景与目标

### 现状

模型计费目前基于金额（元）：

- `CatalogModel.prices`：每模型独立定价（元/百万 Token）。
- `costOf(tokens, prices)`：计算微元金额（scale=1e6）。
- `gateway_requests.cost_micros`：记录请求费用。
- `quotas.metric='cost'`：费用额度。
- 未登记模型和未定价模型可以正常统计 Token，但不计费用。

### 目标

1. 采用两层积分模型：全局基础汇率 × 模型倍率。
2. 新请求以积分计量；控制台、额度和 CSV 导出以积分为主。
3. 保留现有事后统计、额度周期、范围和阻断/降级行为。
4. **不把旧金额数值改名为积分**：旧费用数据与旧费用额度保持原语义，新积分从零开始记账。

### 非目标（YAGNI）

- 不做预扣、结算、回滚钱包。
- 不做流水账本、积分充值或购买。
- 不做周期积分发放；因此不引入 `root_credits`、`cycle` 等无消费者的配置。
- 不做全局计费开关；避免与模型启用状态混淆。
- 不支持 SQLite；目标数据库仅为 PostgreSQL。

## 2. 修正后的关键决策

| 决策点 | 选择 | 理由 |
|---|---|---|
| 超额阻断 | 接受轻微超支 | 保留现有事后统计模型 |
| 积分模型 | 基础汇率 × 模型倍率 | 基础汇率只维护一处 |
| 默认基础汇率 | 输入 100、缓存 20、输出 400 积分/百万 Token | 沿用参考实现的默认值 |
| 现有模型倍率 | 1.0 | 不推断不同模型的业务价格 |
| 历史金额 | 原样保留，不改名、不换算 | 防止金额被误读为积分 |
| 历史费用额度 | 保持 `metric='cost'` 和原 `amount`，作为旧版额度继续工作 | 不静默改变阻断阈值 |
| 新积分额度 | 只聚合新写入的 `credits_micro` | 历史金额行不会进入积分统计 |
| 未登记模型 | 不计积分 | 保留现有免费/未定价行为 |
| 主动不计积分的模型 | `multiplier IS NULL` | 与默认 1.0 明确区分 |
| 积分精度 | 微积分整数，scale=1e6 | 避免浮点累计误差 |
| 控制台语言 | 只新增中文文案 | 控制台已固定为中文 |
| 数据库 | PostgreSQL | 本地开发同样连接远程 PostgreSQL |

## 3. 架构与数据流

```text
全局 Policy                         模型目录
Input=100                           multiplier=1.0 / 10.0 / NULL
Cached=20                                  │
Output=400                                 │
       │                                   │
       └───────────────┬───────────────────┘
                       ▼
          creditOf(tokens, policy, multiplier)
                       │
                       ▼
       gateway_requests.credits_micro（新列）

旧 prices ── costOf() ──> cost_micros（保留原列）
                           仅用于旧版费用额度及历史对账

新积分额度：SUM(credits_micro)
旧费用额度：SUM(cost_micros)
两者互不转换、互不混算。
```

请求完成后的记账顺序：

1. 完成模型白名单与额度检查。
2. 若发生额度降级，先把当前目录项替换为 fallback 模型。
3. 使用**最终选中的目录项**读取积分倍率，计算 `creditsMicro`。
4. 若该目录项仍有旧版价格，同时计算 `costMicros`，让旧费用额度在过渡期继续工作。
5. 一次写入请求记录；写失败仍按现有机制停止转发。

## 4. 数据库设计（修正版）

### 4.1 v8 migration

在 `apps/server/src/migrations.ts` 的 `MIGRATIONS` 数组末尾追加：

```ts
{
  id: 8,
  statements: [
    // 全局基础汇率。数值单位均为微积分/百万 Token。
    `CREATE TABLE billing_policy (
      tenant_id TEXT PRIMARY KEY,
      input_credits_per_million BIGINT NOT NULL DEFAULT 100000000,
      cached_credits_per_million BIGINT NOT NULL DEFAULT 20000000,
      output_credits_per_million BIGINT NOT NULL DEFAULT 400000000,
      updated_at BIGINT NOT NULL
    )`,

    // NULL 表示该模型主动不计积分；已有模型的默认值是 1.0。
    `ALTER TABLE catalog_models ADD COLUMN multiplier BIGINT DEFAULT 1000000`,
    `ALTER TABLE catalog_models ADD CONSTRAINT catalog_models_multiplier_check
      CHECK (multiplier IS NULL OR multiplier > 0)`,

    // 新积分写入独立列。cost_micros 原样保留，禁止改名或直接换算。
    `ALTER TABLE gateway_requests ADD COLUMN credits_micro BIGINT`,
  ],
}
```

v8 **不包含**以下操作：

- 不修改 `gateway_usage`：该表只有请求数和 Token 字段，没有费用列。
- 不修改旧 `cost_micros`。
- 不修改旧额度的 `metric='cost'` 或 `amount`。
- 不删除旧模型的 `input_price`、`output_price`、`cache_read_price`：它们在过渡期用于旧费用额度和回滚兼容。

### 4.2 字段说明

`billing_policy`：

| 字段 | 类型 | 默认值 | 含义 |
|---|---|---|---|
| `tenant_id` | TEXT | 主键 | 每租户一条 Policy |
| `input_credits_per_million` | BIGINT | 100000000 | 输入 100 积分/百万 Token |
| `cached_credits_per_million` | BIGINT | 20000000 | 缓存 20 积分/百万 Token |
| `output_credits_per_million` | BIGINT | 400000000 | 输出 400 积分/百万 Token |
| `updated_at` | BIGINT | 无 | 最后修改的 Unix 毫秒时间戳 |

以上三个价格字段均存微积分，例如 100 积分存为 `100000000`。

`catalog_models.multiplier`：

| 值 | 含义 |
|---|---|
| `1000000` | 1.0 倍，已有模型和新模型的默认值 |
| 其他正整数 | 按 scale=1e6 表示倍率，如 0.5 倍为 `500000` |
| `NULL` | 主动不计积分，用量仍统计 |

`gateway_requests.credits_micro`：

- 仅新版记账路径写入。
- 旧记录的该列为 NULL，不进入积分合计。
- `status='ok'` 才计入积分额度，沿用现有规则。
- 未登记、主动不计积分或请求失败的行保持 NULL。

### 4.3 历史数据切换规则

| 数据 | 升级后行为 |
|---|---|
| 旧 `cost_micros` | 数值和字段名均不变 |
| 旧 `quotas.metric='cost'` | 原样保留，不按积分重解释 |
| 旧费用额度 `amount` | 原样保留 |
| 新积分记录 | 写 `credits_micro`，不写旧记录回填 |
| 新积分额度 | 只 SUM 非 NULL 的 `credits_micro` |
| 有旧价格的模型 | 过渡期双写 `cost_micros` 和 `credits_micro` |
| 无旧价格的模型 | `cost_micros` 为 NULL，只写积分 |

这保证升级前后金额账目不变，同时让新积分账目有清晰起点，无需假设“1 积分等于多少元”。

## 5. 核心计算逻辑

### 5.1 Policy 类型

```ts
export interface Policy {
  inputCreditsPerMillion: number
  cachedCreditsPerMillion: number
  outputCreditsPerMillion: number
  updatedAt: number
}

export const DEFAULT_POLICY_RATES = {
  inputCreditsPerMillion: 100_000_000,
  cachedCreditsPerMillion: 20_000_000,
  outputCreditsPerMillion: 400_000_000,
} as const
```

`store.policy()` 在租户尚无记录时创建默认行并返回。懒创建必须幂等：使用 `INSERT ... ON CONFLICT (tenant_id) DO NOTHING` 后读取，不能让两个并发首次请求产生主键冲突。`store.updatePolicy()` 只更新显式提交的字段，省略字段保持原值。

### 5.2 Token 口径

直接复用现有 `Tokens` 合约，不改变字段含义：

- `tokens.input` 已经是**未命中缓存的输入 Token**，不是总输入。
- `tokens.cacheRead` 是缓存命中部分。
- `tokens.output` 是输出 Token。

`tokensFrom()` 继续作为唯一的原始 usage 解析入口（`apps/server/src/metering.ts:74-91`），现有 `check-gateway.mjs` 已锁定该行为。因此积分公式为：

```text
credits = tokens.input × Input + tokens.cacheRead × Cached + tokens.output × Output
```

**不得再次减去 cacheRead。** 例如上游总输入 1000、其中缓存 800 时，现有对象是 `{ input: 200, cacheRead: 800, output: 500, reasoning: 0 }`，计算结果才是 0.236 积分。

原始 usage 的非法值沿用 `tokensFrom()` 现有归零、取整和缓存上限处理，不在 `creditOf` 另造一套原始响应校验。`creditOf` 只对已经规范化的 `Tokens` 做防御性检查：三个计数必须是非负安全整数。若未来要拒绝而非清洗非法上游用量，必须单独修改 `tokensFrom()` 的合约并同步现有 costOf 与测试，不属于本期改造。

### 5.3 积分计算

```ts
/**
 * 返回微积分整数。multiplier 为 NULL 表示主动不计积分。
 * 全程使用 bigint，只在最后四舍五入一次。
 */
export function creditOf(
  tokens: Tokens,
  policy: Policy,
  multiplier: number | null,
): number | null {
  if (multiplier === null) return null

  const counts = [tokens.input, tokens.cacheRead, tokens.output]
  const rates = [
    policy.inputCreditsPerMillion,
    policy.cachedCreditsPerMillion,
    policy.outputCreditsPerMillion,
  ]
  if (![...counts, ...rates, multiplier].every(Number.isSafeInteger)) {
    throw new RangeError('credit_amount_out_of_range')
  }
  if (counts.some(value => value < 0) || rates.some(value => value <= 0) || multiplier <= 0) {
    throw new RangeError('invalid_credit_input')
  }
  const input = BigInt(tokens.input)
  const cached = BigInt(tokens.cacheRead)
  const output = BigInt(tokens.output)
  const numerator =
    input * BigInt(policy.inputCreditsPerMillion)
    + cached * BigInt(policy.cachedCreditsPerMillion)
    + output * BigInt(policy.outputCreditsPerMillion)

  const scaled = numerator * BigInt(multiplier)
  const denominator = 1_000_000n * 1_000_000n
  let result = scaled / denominator
  const remainder = scaled % denominator
  if (remainder * 2n >= denominator) result += 1n
  if (result > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('credit_amount_out_of_range')
  }
  return Number(result)
}
```

示例：

- 1000 输入 + 500 输出，1.0 倍：300000 微积分，即 0.3 积分。
- 同样用量，10.0 倍：3000000 微积分，即 3 积分。
- 1000 输入（其中 800 缓存）+ 500 输出，1.0 倍：236000 微积分，即 0.236 积分。

### 5.4 记账调用（修正）

在 `apps/server/src/proxy.ts` 中复用已选中的 `entry`，不新增 `store.model()`。现有 `recorded()` 增加一个可选的异步 prepare 回调；回调和 `metering.record()` 必须位于**同一个 try/catch** 内：

```ts
await recorded({ ...record, tokens }, async () => {
  // 只有成功的请求写积分。上游错误、流中断和拒绝行均为 NULL。
  const policy = ok && entry !== undefined ? await store.policy() : null
  const creditsMicro = ok && entry !== undefined && policy !== null
    ? creditOf(tokens, policy, entry.multiplier)
    : null

  // 旧费用维持当前行为，包括现有错误行的记账语义，不随积分规则改变。
  const costMicros = entry === undefined ? null : costOf(tokens, {
    input: entry.prices.input === null ? null : Math.round(entry.prices.input * 1_000_000),
    output: entry.prices.output === null ? null : Math.round(entry.prices.output * 1_000_000),
    cacheRead: entry.prices.cacheRead === null ? null : Math.round(entry.prices.cacheRead * 1_000_000),
  })
  return { costMicros, creditsMicro }
})
```

`recorded()` 的责任扩展为：执行 prepare → 写请求记录 → 成功后清零 `unrecorded`。Policy 读取失败、积分计算失败或写入失败都在同一 catch 中记录日志并递增 `unrecorded`，连续 3 次后沿用现有 503 `metering_unavailable` 停止转发。不得在 prepare 外层再包一个会吞掉异常的调用。

旧价格到微元的转换沿用当前 proxy 中的内联逻辑，不新增转换helper；不得把旧价格换算成积分。

fallback 后 `entry` 已指向实际使用的模型，因此倍率来自实际服务模型，而非最初请求的模型。

**旧费用额度的覆盖边界**：双写只对仍保留旧价格的模型继续累计旧费用。没有旧价格的新模型不会被旧费用额度覆盖，因此部署时必须为每个仍受旧费用额度约束的模型保留旧价格，或先建立并验证对应的积分额度。运维文档必须明确这一点，不能把“旧额度保留”误解为自动覆盖未来新增的所有模型。

## 6. 数据合同与额度行为

### 6.1 同时保留旧字段和新增字段

`RequestRecord`、用量汇总和查询结果采用：

```ts
costMicros: number | null       // 旧版费用，过渡期保留
creditsMicro: number | null     // 新版积分
```

`CatalogModel` 同时保留：

```ts
multiplier: number | null       // 新积分倍率
prices: { input: number | null; output: number | null; cacheRead: number | null }  // 旧费用，仅供兼容
```

新控制台主视图只展示积分；旧字段用于旧费用额度、历史核对和回滚。所有读写方在同一次变更中更新，不允许只改数据库列名而漏掉 API 映射。

### 6.2 额度指标

内部类型在过渡期支持四种：

```ts
export type Metric = 'tokens' | 'credits' | 'requests' | 'cost'
```

- `cost`：旧版费用额度，只读历史语义和已有规则，不再作为新建额度的选项。
- `credits`：新版积分额度，新建向导的选项之一。
- 新建 `metric='cost'` 返回 `400 legacy_metric`；已有 cost 额度允许查看、修改和删除，避免运维被困住。

聚合 SQL 明确分离：

```ts
if (metric === 'cost') {
  return "SUM(CASE WHEN status = 'ok' THEN COALESCE(cost_micros, 0) ELSE 0 END)"
}
if (metric === 'credits') {
  return "SUM(CASE WHEN status = 'ok' THEN COALESCE(credits_micro, 0) ELSE 0 END)"
}
```

额度的周期、范围、80% 预警、阻断和 fallback 规则不变。

### 6.3 额度创建与编辑的单位规则

**metric 不可变。** 已有额度的 PATCH 不允许修改 metric；任何不同值都返回 `400 metric_immutable`。需要换指标时必须删除旧额度并新建，不能在 cost 与 credits 之间复用原 amount。其他指标改为 cost 也按 `legacy_metric` 处理。

`saveQuota` 的入库规则：

| metric | 外部输入 | 数据库存储 |
|---|---|---|
| `credits` | 十进制积分，最多 6 位小数 | 微积分整数，乘以 1e6 |
| `cost`（仅旧额度编辑） | 十进制元，最多 6 位小数 | 微元整数，乘以 1e6 |
| `tokens` / `requests` | 正整数 | 原整数，不缩放 |

实现要求：

- credits 和旧 cost 共用同一个十进制解析器，禁止直接依赖二进制浮点乘法。
- 输入可以是十进制字符串；为兼容现有客户端也可接收有限 number，但必须先转为十进制文本再校验。
- 负数、0、NaN、Infinity、超过 6 位小数和缩放后超出 `Number.MAX_SAFE_INTEGER` 的值均返回 `400 invalid_amount`。
- 数据库读出的微积分/微元是安全整数；前端编辑时反向除以 1e6，并按十进制格式化，不能用 `toFixed` 后再隐式转回造成双精度误差。
- 新建积分额度的测试必须断言“输入 100 积分 → `amount=100000000`”，并覆盖小数与 PATCH 不改单位的情况。

### 6.4 429 错误文案

`apps/server/src/proxy.ts` 必须分别处理：

- `cost`：按微元转为元，显示旧费用额度。
- `credits`：按微积分转为积分，显示积分额度。
- `tokens`、`requests`：保持现有行为。

新增回归测试，确保积分额度不会被误报为 requests，且显示值不是未除以 1e6 的微积分整数。

### 6.5 CSV 导出

服务端 `GET /admin/api/usage/export` 同步修改：

- 新增 `credits` 列，值由 `credits_micro / 1e6` 得到，保留 6 位小数；NULL 导出空字符串。
- 原 `cost_yuan` 改名为 `legacy_cost_yuan`，值仍来自 `cost_micros / 1e6`，用于旧账目对账。
- 控制台导出说明写清两个列的含义；主界面不再以费用为分析维度。

这是一次明确的 CSV 合同变更，部署说明中必须提示已有对账脚本调整列名。

## 7. Policy 与模型 API 校验

### 7.1 Policy 端点

- `GET /admin/api/policy`：管理员和审计员可读。
- `PUT /admin/api/policy`：仅管理员可写；审计员得到 `403 read_only`。

PUT 接受以下可选字段，且至少提交一个：

- `inputCreditsPerMillion`
- `cachedCreditsPerMillion`
- `outputCreditsPerMillion`

每个字段必须满足：

- JSON number。
- `Number.isSafeInteger(value)`。
- 范围为 `1..1_000_000_000_000`（含边界）。

其他规则：

- 未知字段返回 `400 invalid_policy`。
- 空对象返回 `400 empty_patch`。
- 省略字段保持原值，不会被清空或恢复默认值。
- 更新成功后写 `policy.updated` 审计事件，detail 只含提交的 Policy 字段。

### 7.2 模型倍率

`saveModel` 的 `multiplier` 规则：

- `undefined`：编辑时保持原值；新建时为 1000000（1.0 倍）。
- `null`：主动不计积分。
- 其他值：必须是 `1..1_000_000_000` 范围内的安全整数，对应 0.000001 至 1000 倍。

前端以小数字符串输入，按十进制字符串拆分到 6 位小数，禁止直接用浮点乘法生成存储值。超过 6 位小数、非有限数、0、负数均拒绝。

### 7.3 行为矩阵

| 场景 | 转发 | 积分 |
|---|---|---|
| 未登记模型 | 按现有规则走默认上游 | NULL，不计积分 |
| 已登记，multiplier=1.0 | 正常 | 基础积分 |
| 已登记，multiplier=10.0 | 正常 | 基础积分 ×10 |
| 已登记，multiplier=NULL | 正常 | 不计积分 |
| 模型 enabled=false | 拒绝 403 model_disabled | 无新计费 |
| fallback 到另一个模型 | 转发到 fallback | 使用 fallback 模型倍率 |
| 请求失败或流中断 | 按现有错误路径 | 不进入成功积分合计 |

本期没有 `policy.enabled`，不存在“全局禁用计费”的隐含分支。

## 8. 前端改动

### 8.1 模型目录

- 列表显示“积分倍率”，如 `1×`、`10×`；NULL 显示“未计积分”。
- 编辑表单用“积分倍率”替代价格输入组，并提供“此模型不计积分”的明确选项。
- 新建模型默认 1.0 倍。
- 旧价格字段不在新界面暴露，但服务端仍保留兼容数据。

### 8.2 额度页

- 新建额度只提供 Token、积分、请求数。
- 旧 cost 额度标注“旧版费用额度”，仍可修改或删除。
- 积分上限、已用量和预警都以积分为单位，支持 6 位小数。
- 相关提示改为“按基础汇率和实际服务模型的倍率计算”。

### 8.3 用量分析与概览

- 默认分析指标改为积分，主图、占比、成员排行、模型排行都读取 `creditsMicro`。
- 主界面不再把旧 cost 作为默认指标；旧费用额度页面除外。
- 未计积分请求单独计数，不再显示“没有定价”的旧费用提示。
- 概览页、成员详情页、用量明细页同步改为积分字段。

### 8.4 基础汇率配置

控制台“系统设置”新增“积分汇率”标签页，只包含：

- 输入 Token 价格（积分/百万 Token）。
- 缓存命中价格（积分/百万 Token）。
- 输出 Token 价格（积分/百万 Token）。

不出现每周发放额度、发放周期或启用计费开关。保存失败展示具体字段错误，成功后刷新 Policy。

### 8.5 必须同步更新的消费者

除上述页面外，变更清单必须包含：

- `apps/console/format.js`：新增积分格式化，旧元格式化仅供旧费用额度。
- `apps/console/page-overview.js`：概览读取积分汇总。
- `apps/console/page-members.js`：成员用量和额度读取积分，同时能展示旧费用额度。
- `apps/console/page-usage.js`：指标、图表、占比、明细均改用积分。
- `apps/console/page-settings.js`：记录说明和汇率配置。
- `apps/console/api.js`：新增错误码与 CSV 合同说明。
- `apps/server/src/app.ts`：CSV 导出和汇总响应。

## 9. 测试计划

新增 `scripts/check-credits.mjs`，并在 PostgreSQL 上运行；SQLite 不再是本功能的支持目标。

### 9.1 计算与记账

- 用 `tokensFrom({ prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 800 }, ... })` 断言得到 `input=200`、`cacheRead=800`，再断言积分为 236000 微积分；不得把 input 再减一次。
- 1 倍、10 倍、0.5 倍、小数精度与四舍五入边界。
- 缓存 Token 不重复计费；零 Token、原始非法 usage 的现有清洗行为、非安全整数和超大结果。
- 未登记模型、multiplier=NULL、模型禁用、请求失败、流中断；错误/中断行的 `credits_micro` 必须为 NULL，旧 cost 行为独立保持。
- fallback 后使用实际服务模型倍率。
- 双写时旧费用值保持原计算结果，新积分值独立正确。
- Policy 读取失败、creditOf 失败和 record 写入失败都经过同一记账 catch，逐一断言 `unrecorded` 递增，连续第三次后下一请求返回 503。

### 9.2 迁移与历史数据

- 从填充过数据的 v7 PostgreSQL 库升级：有/无旧费用、NULL 费用、旧费用额度、空表。
- v8 后 `gateway_usage` 结构和数据完全不变。
- 旧 `cost_micros` 和旧额度 `amount` 完全不变。
- 积分合计不包含升级前的行；新积分额度从 0 开始。
- 旧费用额度仍按原语义聚合和阻断。
- migration 重复启动保持幂等；应用回滚保留 additive schema 和积分历史，再次升级不重复执行 v8。
- 应用回滚前导出并删除新版 credits 额度，旧应用不会把 credits 误读为 requests；重新升级后可恢复配置。

### 9.3 额度与 API

- 积分额度阻断和 fallback，断言 429 的数值、单位和错误类型。
- 旧费用额度仍显示元，不会落入 requests 分支。
- 新建 cost 额度返回 `legacy_metric`；已有 cost 额度可修改/删除。
- PATCH 修改任何已有额度的 metric 都返回 `metric_immutable`，特别是 cost↔credits；删除后新建是唯一换指标路径。
- 新建/编辑 credits 额度执行十进制安全缩放：100 积分存为 100000000，0.000001 积分存为 1；覆盖非整数、超精度、0、负数和超安全整数。
- tokens/requests 保持整数且不缩放。
- Policy 默认值、部分更新、每字段上下界、非整数、未知字段、空对象、租户隔离和审计员只读。
- CSV 同时包含 `credits` 和 `legacy_cost_yuan`，NULL 与数值格式正确。

### 9.4 控制台

- 模型、额度、概览、成员、用量和设置页面字段一致。
- 新建/编辑/未计积分模型的完整流程。
- 积分与旧费用不会混排或串字段。

## 10. 部署、验证与回滚

### 10.1 部署前

1. 备份 PostgreSQL。
2. 记录现有费用额度，供管理员确认过渡期行为。
3. 确认部署包包含本功能全部读写方更新。

### 10.2 部署后

1. 确认 v8 只新增 Policy 表、multiplier 和 credits_micro。
2. 确认 `gateway_usage` 未变化。
3. 确认旧 `cost_micros`、旧额度 metric 和 amount 未变化。
4. 在控制台确认基础汇率，再按需设置模型倍率。
5. 创建一条小额积分测试额度，发送测试请求，核对积分、429 文案、CSV 和审计事件。
6. 确认旧费用额度在过渡期仍按原规则工作。

### 10.3 回滚

**正常回滚只回滚应用镜像，不回滚数据库结构。** v8 全是 additive schema，旧应用可忽略新增表和列：

- 保留 `billing_policy`、`catalog_models.multiplier`、`gateway_requests.credits_micro`。
- 保留 `schema_migrations` 中 id=8 的记录；再次启动新版不会重复执行，也不会因列已删除而跳过 v8。
- 不删除任何积分请求历史，回滚后再次升级仍能读取同一份数据。
- 旧 `cost_micros`、旧费用额度和旧价格字段均保持原样。

**先处理新版额度配置**：旧应用不认识 `metric='credits'`，会错误落入 requests 分支。因此应用回滚前必须导出全部 credits 额度配置，再从 quotas 中删除这些新额度；重新升级后按导出恢复。旧 cost/tokens/requests 额度不动。该配置导出/删除/恢复步骤必须写入运维 runbook 并测试。

不支持随手执行 `DROP COLUMN` / `DROP TABLE` 的物理回滚。若合规要求必须物理移除，需另行制定停机方案：完整备份、导出积分历史和 Policy/倍率/积分额度、删除结构、删除 id=8 迁移标记、再次升级后恢复数据。本期不提供该破坏性路径作为默认操作。

## 11. 向后兼容与限制

| 项目 | 行为 |
|---|---|
| 历史费用记录 | 原字段原值保留 |
| 旧费用额度 | 继续有效，控制台标为旧版 |
| 新建积分额度 | 不含任何升级前历史用量 |
| 旧模型价格列 | 过渡期保留，供旧费用和回滚使用 |
| 对外 CSV | `cost_yuan` 改为 `legacy_cost_yuan`，新增 `credits`；属明确合同变更 |
| 控制台语言 | 本期只提供中文文案 |
| 价格/倍率变更 | 不追溯修改已写入的历史费用或积分 |
| 超额阻断 | 仍允许现有并发窗口造成轻微超支 |
| 多实例 | Policy 读取/缓存必须按现有 store 机制同步；失败不得返回其他租户配置 |
| 数据库 | 仅支持 PostgreSQL |

## 12. 改动清单

| 文件 | 改动 |
|---|---|
| `apps/server/src/migrations.ts` | v8：新增 Policy、nullable multiplier、独立 credits_micro；不碰 gateway_usage 和旧额度 |
| `apps/server/src/metering.ts` | creditOf、Policy 类型、双字段记账、积分/旧费用聚合、模型读写 |
| `apps/server/src/store.ts` | Policy 读取、懒创建、部分更新、租户隔离 |
| `apps/server/src/app.ts` | Policy API、CSV 导出、完整汇总响应 |
| `apps/server/src/proxy.ts` | 使用最终 entry 的倍率，双写积分/旧费用，正确 429 文案 |
| `apps/console/page-models.js` | 倍率编辑与未计积分选项 |
| `apps/console/page-quotas.js` | 积分额度、旧费用额度兼容、正确单位 |
| `apps/console/page-usage.js` | 全部分析维度和明细改读积分 |
| `apps/console/page-overview.js` | 概览积分汇总 |
| `apps/console/page-members.js` | 成员积分用量和旧额度展示 |
| `apps/console/page-settings.js` | 三项积分汇率配置 |
| `apps/console/format.js` | 积分格式化与标签，旧费用仅用于旧额度 |
| `apps/console/api.js` | 新错误码映射 |
| `apps/console/style.css` | 积分配置及倍率样式，仅使用语义颜色变量 |
| `scripts/check-credits.mjs` | PostgreSQL 契约测试 |
| `package.json` | `check:credits`，并接入打包检查链 |
| `docs/enterprise.zh.md` | 新积分语义、旧费用过渡、CSV 合同变更、回滚说明 |

## 13. 审查问题关闭对照

| 审查项 | 修正结果 |
|---|---|
| Critical-1 | 删除对不存在 `gateway_usage.cost_micros` 的所有操作，并新增 v7→v8 测试 |
| Critical-2 | 旧费用不改名不换算；新增独立积分列；旧额度原样保留 |
| Major-3 | 移除不存在的 `store.model(entry.model)`；直接使用 fallback 后的 entry |
| Major-4 | 明确未登记、主动不计积分、模型禁用和 fallback 的完整行为矩阵 |
| Major-5 | 补齐请求类型、汇总、CSV、概览、成员页和共享格式化器 |
| Major-6 | 明确 credits 的 429 单位与回归测试 |
| Major-7 | 完整定义 Policy 与 multiplier 校验、部分更新、未知字段和空对象行为 |
| Minor-8 | bigint 一次最终舍入，明确非法输入与超范围处理 |
| Minor-9 | 删除无消费者的 root_credits、cycle、enabled 配置 |
| Suggestion-10 | 本期只做中文控制台文案 |
| 行尾空格 | 本文档写入后必须通过 `git diff --check` |
| 二次复核：Token 口径 | 保持 `Tokens.input` 为非缓存输入；不再扣减或比较缓存；原始 usage 清洗仍归 tokensFrom |
| 二次复核：运行期单位重解释 | 所有已有额度 metric 不可变；cost 与 credits 不可通过 PATCH 互换 |
| 二次复核：额度入库缩放 | credits 与旧 cost 均明确按 1e6 十进制安全缩放，含编辑反向格式化与边界测试 |
| 二次复核：失败请求积分 | 只有 ok 请求计算并写 credits_micro；旧 cost 的错误行行为不变 |
| 二次复核：异常失败闭环 | Policy 读取、creditOf 和 record 写入纳入同一记账 catch 与 unrecorded 机制 |
| 二次复核：回滚数据安全 | 默认仅回滚应用、保留 additive schema；先导出/删除新版 credits 额度，禁止默认 DROP 积分历史 |
