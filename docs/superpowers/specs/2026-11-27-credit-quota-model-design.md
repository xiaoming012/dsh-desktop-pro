# 积分额度模型改造 · 设计文档

- 日期：2026-11-27
- 状态：待实现
- 项目：dsh-desktop-pro / apps/server + apps/console
- 参考：MonkeyCode 积分模型（`MonkeyCode/monkeyai/backend/internal/billing/`）

## 1. 背景与目标

### 现状

dsh-desktop-pro 的模型计费目前基于**金额**（元）：

- `CatalogModel.prices`：每模型独立定价（元/百万 Token）
- `costOf(tokens, prices)`：计算费用（微元，scale=1e6）
- `gateway_requests.cost_micros`：记录每请求费用
- `quotas.metric='cost'`：额度按费用统计

### 目标

参考 MonkeyCode 的积分模型，改为**积分制**：

1. **两层积分模型**：基础汇率（全局 Policy）× 模型倍率（每模型 multiplier）
2. **计量单位**：从"元"改为"积分"
3. **保持现有额度模型**：事后统计、周期/范围/动作不变
4. **全部替换**：模型编辑、额度页、用量分析、CSV 导出全部改为积分

### 非目标（YAGNI）

- ❌ 预扣/结算/回滚（MonkeyCode 的严格钱包模型）—— 保持现有事后统计
- ❌ 流水账本（credit_ledger_entries）—— 不需要逐笔记账
- ❌ 积分充值/购买 —— 只做发放和消耗
- ❌ SQLite 兼容 —— 只支持 PostgreSQL

## 2. 关键决策

| 决策点 | 选择 | 理由 |
|---|---|---|
| 超额阻断 | 接受轻微超支 | 保持现有事后统计模型，改动最小 |
| 积分模型 | 两层（基础汇率 × 倍率） | MonkeyCode 已验证，改基础汇率只改一处 |
| 基础汇率默认值 | Input=100, Cached=20, Output=400 | 沿用 MonkeyCode 的经验值 |
| 模型倍率默认值 | 全部 1.0 | 不猜测业务需求，管理员后续自己调 |
| 前端展示 | 全部替换为积分 | 概念统一，不混淆 |
| 额度指标 | `cost` 改名为 `credits` | 语义清晰，一次性迁移 |
| 用量分析 | 费用列改为积分列 | 包括 CSV 导出 |
| 积分精度 | 6 位小数（scale=1e6） | 与现有 cost_micros 一致 |
| 额度周期 | 不扩展 | 保持现有 minute/5h/day/week/month |
| 数据库 | 只支持 PostgreSQL | 本地开发也连远程 PostgreSQL |

## 3. 架构

### 3.1 两层积分模型

```
┌─────────────────────────────────────────┐
│  第一层：基础汇率（全局 Policy）         │
│  Input:  100 积分/百万 Token             │
│  Cached:  20 积分/百万 Token             │
│  Output: 400 积分/百万 Token             │
└──────────────┬──────────────────────────┘
               │
               ▼ 乘上
┌─────────────────────────────────────────┐
│  第二层：模型倍率（每模型 multiplier）   │
│  DeepSeek:  1x                           │
│  GPT-4:     10x                          │
│  Claude:    20x                          │
└──────────────┬──────────────────────────┘
               │
               ▼ 得到
┌─────────────────────────────────────────┐
│  实际积分消耗                            │
│  = (input×100 + cached×20 + output×400) │
│    × multiplier                          │
└─────────────────────────────────────────┘
```

### 3.2 数据流

```
模型配置                          额度检查                        记账
    │                                │                              │
    ▼                                ▼                              ▼
┌─────────────┐              ┌──────────────┐              ┌──────────────┐
│ 模型目录    │              │ 额度规则     │              │ 请求完成     │
│ multiplier  │              │ metric=credits│             │ 实际 tokens  │
└──────┬──────┘              └──────┬───────┘              └──────┬───────┘
       │                            │                              │
       ▼                            ▼                              ▼
┌─────────────┐              ┌──────────────┐              ┌──────────────┐
│ 基础汇率    │              │ 查询已用积分 │              │ creditOf()   │
│ Policy      │──────────────│ (SUM)        │              │ 计算积分     │
│ Input=100   │              │              │              │              │
│ Output=400  │              │ 超额 → 429   │              │              │
└──────┬──────┘              └──────┬───────┘              └──────┬───────┘
       │                            │                              │
       │                            │                              ▼
       │                            │                       ┌──────────────┐
       │                            │                       │ 写 credits   │
       │                            │                       │ _micro 列    │
       │                            │                       └──────────────┘
       │                            │                              │
       └────────────────────────────┴──────────────────────────────┘
                                    │
                                    ▼
                          ┌──────────────────┐
                          │ 用量分析/额度页  │
                          │ 显示积分         │
                          └──────────────────┘
```

## 4. 数据库设计

### 4.1 v8 migration

在 `apps/server/src/migrations.ts` 末尾追加：

```js
{
  id: 8,
  statements: [
    // ---- 1. 新增全局 Policy 表（基础汇率） ----
    `CREATE TABLE billing_policy (
      tenant_id TEXT PRIMARY KEY,
      input_credits_per_million BIGINT NOT NULL DEFAULT 100000000,    -- 100 积分（scale=1e6）
      cached_credits_per_million BIGINT NOT NULL DEFAULT 20000000,    -- 20 积分
      output_credits_per_million BIGINT NOT NULL DEFAULT 400000000,   -- 400 积分
      root_credits BIGINT NOT NULL DEFAULT 10000000000,               -- 每周发放 10000 积分
      cycle TEXT NOT NULL DEFAULT 'weekly',                           -- daily/weekly/monthly
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at BIGINT NOT NULL
    )`,

    // ---- 2. 模型表加 multiplier 字段 ----
    `ALTER TABLE catalog_models ADD COLUMN multiplier BIGINT NOT NULL DEFAULT 1000000`,  -- 1.0（scale=1e6）

    // ---- 3. 请求表：cost_micros → credits_micro ----
    `ALTER TABLE gateway_requests RENAME COLUMN cost_micros TO credits_micro`,

    // ---- 4. 额度表：metric='cost' → 'credits' ----
    `UPDATE quotas SET metric = 'credits' WHERE metric = 'cost'`,

    // ---- 5. 用量日汇总表同步改名 ----
    `ALTER TABLE gateway_usage RENAME COLUMN cost_micros TO credits_micro`,
  ],
}
```

### 4.2 字段说明

**`billing_policy` 表**：

| 字段 | 类型 | 默认值 | 含义 |
|---|---|---|---|
| `tenant_id` | TEXT | PK | 租户隔离 |
| `input_credits_per_million` | BIGINT | 100000000 | 输入 100 积分/百万 Token（scale=1e6） |
| `cached_credits_per_million` | BIGINT | 20000000 | 缓存 20 积分/百万 Token（scale=1e6） |
| `output_credits_per_million` | BIGINT | 400000000 | 输出 400 积分/百万 Token（scale=1e6） |
| `root_credits` | BIGINT | 10000000000 | 每周发放 10000 积分（scale=1e6） |
| `cycle` | TEXT | 'weekly' | 发放周期 |
| `enabled` | INTEGER | 1 | 是否启用计费（1=启用，0=禁用） |
| `updated_at` | BIGINT | now | 更新时间（Unix 毫秒时间戳） |

**注意**：所有积分相关字段都用 BIGINT 存微积分（scale=1e6），避免浮点误差。例如 100 积分存为 100000000。

**`catalog_models.multiplier`**：

| 字段 | 类型 | 默认值 | 含义 |
|---|---|---|---|
| `multiplier` | BIGINT | 1000000 | 模型倍率（1.0 = 1000000） |

**为什么 BIGINT 而非 REAL**：与积分精度一致（6 位小数），避免浮点误差。

### 4.3 已有数据的处理

| 场景 | 处理 |
|---|---|
| 现有模型 | `multiplier` 默认 1.0（所有模型同价） |
| 现有额度 | `metric='cost'` 自动改为 `'credits'` |
| 现有请求记录 | `cost_micros` 自动改名为 `credits_micro`，数值不变 |
| 无 Policy 记录 | 首次访问时自动创建默认 Policy（见 store.ts） |

## 5. 核心计算逻辑

### 5.1 积分计算函数

在 `apps/server/src/metering.ts` 中，将 `costOf` 替换为 `creditOf`：

```ts
/**
 * 积分计算：两层模型（基础汇率 × 模型倍率）。
 * 
 * @param tokens 实际 Token 用量
 * @param policy 全局基础汇率（从 billing_policy 读）
 * @param multiplier 模型倍率（从 catalog_models.multiplier 读，scale=1e6）
 * @returns 微积分（scale=1e6），未定价模型返回 null
 */
export function creditOf(
  tokens: Tokens,
  policy: Policy,
  multiplier: number
): number | null {
  if (!policy.enabled) return null
  
  // 缓存命中回退到输入价
  const cacheReadPrice = policy.cachedCreditsPerMillion ?? policy.inputCreditsPerMillion
  
  // 基础积分 = (input × Input + cached × Cached + output × Output) / 1e6
  const base = Math.round(
    (tokens.input * policy.inputCreditsPerMillion +
     tokens.cacheRead * cacheReadPrice +
     tokens.output * policy.outputCreditsPerMillion) / MILLION
  )
  
  // 应用模型倍率（multiplier 是 scale=1e6 的整数）
  return Math.round(base * multiplier / MILLION)
}
```

**示例**：
- DeepSeek Chat（multiplier=1.0）：1000 input + 500 output → (1000×100 + 500×400)/1e6 × 1.0 = **0.3 积分**
- GPT-4（multiplier=10.0）：同样用量 → **3 积分**
- 缓存命中示例：1000 input（含 800 cached）+ 500 output → (200×100 + 800×20 + 500×400)/1e6 × multiplier = **0.236 积分 × multiplier**

### 5.2 Policy 数据结构

```ts
/** 全局基础汇率：所有模型共享的计费标准。 */
export interface Policy {
  inputCreditsPerMillion: number    // scale=1e6，如 100 积分 = 100000000
  cachedCreditsPerMillion: number   // scale=1e6
  outputCreditsPerMillion: number   // scale=1e6
  rootCredits: number               // 每周发放额度，scale=1e6
  cycle: 'daily' | 'weekly' | 'monthly'
  enabled: boolean
}

/** 默认 Policy（与 MonkeyCode 一致）。 */
export const DEFAULT_POLICY: Policy = {
  inputCreditsPerMillion: 100_000_000,    // 100 积分
  cachedCreditsPerMillion: 20_000_000,    // 20 积分
  outputCreditsPerMillion: 400_000_000,   // 400 积分
  rootCredits: 10_000_000_000,            // 10000 积分
  cycle: 'weekly',
  enabled: true,
}
```

### 5.3 模型目录结构调整

```ts
export interface CatalogModel {
  id: string
  name: string
  upstreamId: string
  upstreamModel: string
  /** 模型倍率（scale=1e6，1.0 = 1000000）。替代原有的 prices 字段。 */
  multiplier: number
  contextWindow: number | null
  tags: string[]
  recommended: boolean
  enabled: boolean
  updatedAt: number
}
```

**移除**：`prices: { input, output, cacheRead }` 字段。所有模型的价格现在由全局 Policy + multiplier 共同决定。

### 5.4 额度指标改名

```ts
export const METRICS = ['tokens', 'credits', 'requests'] as const
export type Metric = typeof METRICS[number]

function metricSql(metric: Metric): string {
  if (metric === 'tokens') return "SUM(CASE WHEN status = 'ok' THEN input_tokens + cache_read_tokens + output_tokens ELSE 0 END)"
  if (metric === 'credits') return "SUM(CASE WHEN status = 'ok' THEN COALESCE(credits_micro, 0) ELSE 0 END)"
  return "SUM(CASE WHEN status <> 'refused' THEN 1 ELSE 0 END)"
}
```

### 5.5 记账逻辑修改

在 `apps/server/src/proxy.ts` 中：

```ts
// 读取模型倍率
const model = await store.model(entry.model)
const multiplier = model?.multiplier ?? MILLION  // 默认 1.0

// 读取全局 Policy
const policy = await store.policy()

// 计算积分
const credits = creditOf(tokens, policy, multiplier)

// 写入 credits_micro 列
await metering.record({ ...entry, creditsMicro: credits })
```

## 6. API 设计

### 6.1 新增 Policy 管理端点

```ts
// ---------- 基础汇率配置 ----------

/** 读取全局基础汇率。 */
router.get('/admin/api/policy', async (ctx) => {
  await admin(ctx, false)  // 审计员也可读
  const policy = await store.policy()
  sendJson(ctx.res, 200, policy)
})

/** 更新全局基础汇率（仅管理员）。 */
router.put('/admin/api/policy', async (ctx) => {
  const me = await admin(ctx)  // 写操作，审计员 read_only
  const body = await readJson(ctx.req) as Partial<Policy>
  
  // 校验：所有字段必须是正整数
  if (body.inputCreditsPerMillion !== undefined && body.inputCreditsPerMillion <= 0) {
    throw new HttpError(400, 'invalid_policy')
  }
  // ... 其他字段类似
  
  const updated = await store.updatePolicy(body)
  await store.audit({ 
    actorType: 'admin', 
    actorId: me.id, 
    action: 'policy.updated', 
    detail: body 
  })
  sendJson(ctx.res, 200, updated)
})
```

## 7. 前端改动

### 7.1 模型编辑页（`page-models.js`）

**改动**：
- 删除"价格"字段组（input/output/cacheRead 三个输入框）
- 新增"积分倍率"字段（单个数字输入框）

```js
// 原代码
field(t('价格（元/百万 Token）'), h('div', { class: 'field-row' },
  field(t('输入'), priceInput),
  field(t('输出'), priceOutput),
  field(t('缓存命中'), priceCacheRead)
))

// 新代码
field(t('积分倍率'), multiplierInput, 
  t('相对于基础汇率的倍数。例如：1 = 基础价，10 = 10 倍基础价。'))
```

**校验**：
- 必须 > 0
- 支持小数（如 0.5 表示半价）
- 默认 1.0

### 7.2 额度页（`page-quotas.js`）

**改动**：
- 统计指标下拉框：`费用` → `积分`
- 上限输入框：单位从"元"改为"积分"
- 提示文案：`按模型目录里的价格计算` → `按基础汇率和模型倍率计算`

```js
// 原代码
const METRIC_LABEL = { tokens: 'Token', cost: '费用（元）', requests: '请求数' }

// 新代码
const METRIC_LABEL = { tokens: 'Token', credits: '积分', requests: '请求数' }
```

### 7.3 用量分析页（`page-usage.js`）

**改动**：
- 表格列"费用"改为"积分"
- 数值格式化：`cost_micros / 1e6` → `credits_micro / 1e6`
- CSV 导出列名：`费用（元）` → `积分`

```js
// 原代码
{ label: t('费用（元）'), cell: row => formatCost(row.costMicros) }

// 新代码
{ label: t('积分'), cell: row => formatCredits(row.creditsMicro) }
```

### 7.4 新增基础汇率配置页

**位置**：控制台"系统设置"里新增"计费配置"标签页。

**表单**：

```
┌────────────────────────────────────┐
│  基础汇率配置                       │
│                                    │
│  输入 Token 价格                   │
│  [100] 积分/百万 Token             │
│                                    │
│  缓存命中价格                      │
│  [20] 积分/百万 Token              │
│                                    │
│  输出 Token 价格                   │
│  [400] 积分/百万 Token             │
│                                    │
│  每周发放额度                      │
│  [10000] 积分                      │
│                                    │
│  发放周期                          │
│  [每周 ▾]                          │
│                                    │
│  [ ] 启用计费                      │
│                                    │
│  [保存]                            │
└────────────────────────────────────┘
```

## 8. 测试计划

新增 `scripts/check-credits.mjs` 契约测试：

| 测试项 | 断言 |
|---|---|
| 默认 Policy | 首次访问返回默认值（Input=100, Cached=20, Output=400） |
| Policy 更新 | 修改后保存，重新读取验证 |
| 积分计算 | DeepSeek（1x）：1000 input + 500 output → 0.3 积分 |
| 积分计算 | GPT-4（10x）：同样用量 → 3 积分 |
| 积分计算 | 缓存命中：cached=100 → 按 Cached 价计算 |
| 未定价模型 | `enabled=false` → credits=null |
| 额度检查 | `metric=credits` 正确聚合 `credits_micro` |
| 额度阻断 | 超额返回 429 |
| 额度降级 | 超额切换到 fallback 模型 |
| 数据迁移 | 现有 `cost_micros` 自动改名为 `credits_micro` |
| 数据迁移 | 现有 `quotas.metric='cost'` 自动改为 `'credits'` |
| 模型倍率 | 现有模型 multiplier=1.0 |

## 9. 迁移策略

### 阶段 1：部署新版本（含 v8 migration）

服务端启动时自动执行 v8 migration。

### 阶段 2：验证迁移

```bash
# 检查表结构
docker compose exec postgres psql -U dsh -d dsh -c "\d catalog_models"
docker compose exec postgres psql -U dsh -d dsh -c "\d gateway_requests"
docker compose exec postgres psql -U dsh -d dsh -c "\d quotas"

# 检查数据
docker compose exec postgres psql -U dsh -d dsh -c "SELECT COUNT(*) FROM quotas WHERE metric='cost'"  # 应为 0
docker compose exec postgres psql -U dsh -d dsh -c "SELECT COUNT(*) FROM quotas WHERE metric='credits'"  # 应为旧数据数量
```

### 阶段 3：配置基础汇率

管理员登录控制台 → 系统设置 → 计费配置：
- 确认默认值（Input=100, Cached=20, Output=400）
- 按需调整

### 阶段 4：调整模型倍率

管理员逐个模型设置倍率。

### 回滚策略

如果迁移出问题：

```sql
-- 回滚列名
ALTER TABLE gateway_requests RENAME COLUMN credits_micro TO cost_micros;
ALTER TABLE gateway_usage RENAME COLUMN credits_micro TO cost_micros;
UPDATE quotas SET metric = 'cost' WHERE metric = 'credits';

-- 删除新表
DROP TABLE IF EXISTS billing_policy;

-- 删除 multiplier 列（PostgreSQL 支持）
ALTER TABLE catalog_models DROP COLUMN multiplier;
```

## 10. 向后兼容

| 场景 | 行为 |
|---|---|
| 现有部署升级 | v8 migration 自动执行，现有数据自动迁移 |
| 现有模型 | multiplier=1.0，价格由全局 Policy 决定 |
| 现有额度 | metric='cost' 自动改为 'credits' |
| 现有请求记录 | cost_micros 自动改名为 credits_micro |
| 现有 CSV 导出 | 列名从"费用（元）"改为"积分" |
| 回滚 | 见上文回滚策略 |

## 11. 已知限制

| 限制 | 说明 |
|---|---|
| 多实例部署 | Policy 缓存需同步（现有 store 机制已处理） |
| 价格变更 | 修改基础汇率不影响历史记录（已记账的积分不变） |
| 倍率变更 | 修改模型倍率不影响历史记录（已记账的积分不变） |
| 精度 | 6 位小数（scale=1e6），与现有 cost_micros 一致 |
| 数据库 | 只支持 PostgreSQL，不支持 SQLite |
| 超额阻断 | 接受轻微超支（并发请求可能让实际用量略超额度，文档已知限制） |

## 12. 改动清单

| 文件 | 改动 |
|---|---|
| `apps/server/src/migrations.ts` | +v8：积分相关迁移 |
| `apps/server/src/metering.ts` | `costOf` → `creditOf`，Metric=cost → credits，CatalogModel.prices → multiplier |
| `apps/server/src/store.ts` | +Policy CRUD |
| `apps/server/src/app.ts` | +Policy 管理端点 |
| `apps/server/src/proxy.ts` | 记账时调用 creditOf |
| `apps/console/page-models.js` | 模型编辑：价格 → 倍率 |
| `apps/console/page-quotas.js` | 额度：费用 → 积分 |
| `apps/console/page-usage.js` | 用量：费用列 → 积分列 |
| `apps/console/page-settings.js` | 新增：基础汇率配置 |
| `apps/console/api.js` | describeError + 额度文案 |
| `apps/console/i18n.js` / `i18n-en.js` | 新文案 |
| `apps/console/style.css` | 积分相关样式 |
| `scripts/check-credits.mjs` | 新建：契约测试 |
| `package.json` | `check:credits` script |
