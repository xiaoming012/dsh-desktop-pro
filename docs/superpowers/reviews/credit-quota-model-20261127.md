# Code Review Report

**Branch:** fea/develop_1126
**Base:** origin/fea/develop_1126
**Range:** origin/fea/develop_1126...HEAD (1cc7aa0)
**Reviewed at:** 2026-11-27 11:09:50 +08:00
**Changed files:** 1
**Conclusion:** Do not merge / do not implement this spec as-is

## 1. Requirement Context

- Source: requirements and decisions were provided in the preceding brainstorming conversation; no standalone PRD or issue link was supplied.
- Goal: replace yuan-based model pricing and quotas with credits, using a global base rate multiplied by a per-model multiplier, while retaining the existing post-hoc usage accounting and quota windows/actions.
- Scope of this review: only `docs/superpowers/specs/2026-11-27-credit-quota-model-design.md`; no product implementation is present in the reviewed range.

## 2. Overall Assessment

- Overall: 4/10
- Correctness: 3/10
- Security: 6/10
- Reliability: 2/10
- Maintainability: 5/10
- Tests: 4/10

The two-layer model is understandable, but the migration and accounting contract are not implementable safely as written. Two defects can respectively abort server startup and silently corrupt the meaning of historical billing/quota data.

## 3. Scope

| Status | File |
| --- | --- |
| A | docs/superpowers/specs/2026-11-27-credit-quota-model-design.md |

## 4. Findings

### Critical-1: Migration renames a column that does not exist

- Severity: Critical
- Location: `docs/superpowers/specs/2026-11-27-credit-quota-model-design.md:L143-L145`; rollback repeats it at `L478-L479`.
- Evidence: `gateway_usage` is created with only `tenant_id`, `user_id`, `day`, `requests`, `prompt_tokens`, and `completion_tokens` in `apps/server/src/migrations.ts:L70-L72`. There is no `cost_micros` column.
- Problem: v8 runs `ALTER TABLE gateway_usage RENAME COLUMN cost_micros TO credits_micro`.
- Impact: PostgreSQL raises `column "cost_micros" does not exist`; the migration transaction rolls back. Since application startup invokes migrations before listening, the upgraded server cannot start.
- Trigger: every existing installation that reaches v8.
- Recommendation: delete both the v8 statement and its rollback statement. If daily aggregates later need credits, add a correctly named new column and define its backfill and read/write semantics separately. Add a migration test against a database populated through v7.

### Critical-2: Historical money values are silently reinterpreted as credits

- Severity: Critical
- Location: `docs/superpowers/specs/2026-11-27-credit-quota-model-design.md:L138-L141`, `L174-L181`, and `L489-L498`.
- Problem: the spec renames `cost_micros` to `credits_micro` while explicitly saying values stay unchanged, and changes `quotas.metric` from `cost` to `credits` without converting `quotas.amount`.
- Impact: the same integer changes units from micro-yuan to micro-credits. Historical spend, current quota usage, and existing quota thresholds therefore acquire incorrect values. This is silent semantic corruption in an accounting path; it also affects usage sums, CSV exports, and blocking decisions after upgrade.
- Trigger: any installation with existing request or cost-quota rows.
- Recommendation: choose and document one explicit cutover policy before implementation. Preferred: retain `cost_micros` for pre-cutover history, add a separate nullable `credits_micro` for new records, and make credit quotas start from a defined cutover timestamp. Alternatively, define and test a deterministic conversion for both historical requests and quota amounts. Never rename values without either converting them or excluding them from credit aggregates.

### Major-3: The proposed accounting snippet calls nonexistent APIs and loses fallback-model pricing

- Severity: Major
- Location: `docs/superpowers/specs/2026-11-27-credit-quota-model-design.md:L282-L299`.
- Evidence: the store exports no `model()` method (`apps/server/src/store.ts:L322-L328`). Model lookup belongs to the metering service (`apps/server/src/metering.ts:L269-L272`). In the proxy, `entry` is a `CatalogModel`, which has no `model` property (`apps/server/src/metering.ts:L106-L118`).
- Problem: `store.model(entry.model)` is invalid on both the receiver and argument. Separately, a quota fallback replaces the active catalog entry at `apps/server/src/proxy.ts:L176-L179`; a fresh lookup by the originally requested name can bill the wrong model.
- Impact: the proposed accounting path cannot compile/work as written, and naive implementation can apply the original model's multiplier after a fallback to another model.
- Recommendation: use the already selected `entry.multiplier` after fallback resolution; no additional lookup is needed. If an entry is absent, preserve the existing unpriced behavior rather than inventing a multiplier. Specify that credits always use the model that actually served the request.

### Major-4: Existing unpriced and uncatalogued model behavior is not preserved or consciously replaced

- Severity: Major
- Location: `docs/superpowers/specs/2026-11-27-credit-quota-model-design.md:L198-L217`, `L249-L267`, and `L428-L441`.
- Evidence: current proxy accounting assigns `null` cost to uncatalogued models and `costOf` returns `null` when required prices are absent (`apps/server/src/proxy.ts:L231-L237`, `apps/server/src/metering.ts:L95-L100`). The model editor explicitly supports unpriced models (`apps/console/page-models.js:L125`, `L146`).
- Problem: removing per-model prices without defining an unpriced state changes existing behavior. Defaulting a missing multiplier to 1x may start charging previously free/unpriced calls. The test "`enabled=false` → credits=null" is also ambiguous: model `enabled=false` currently rejects the call, while `policy.enabled=false` disables credit calculation globally.
- Impact: unexpected charges and changed quota behavior for existing models; ambiguous acceptance criteria.
- Recommendation: add a behavior matrix covering: uncatalogued model, catalogued model with multiplier, deliberately unpriced model, disabled model, and globally disabled billing. Preserve the existing rule unless a product change is explicitly approved. Distinguish `model.enabled` from `policy.enabled` in names and tests.

### Major-5: The rename plan omits required API, export, and console consumers

- Severity: Major
- Location: `docs/superpowers/specs/2026-11-27-credit-quota-model-design.md:L282-L299`, `L378-L391`, and the change list at `L511-L528`.
- Evidence: additional affected code includes `RequestRecord.costMicros` (`apps/server/src/metering.ts:L133-L154`), summary `costMicros` (`apps/server/src/metering.ts:L337-L348`), the CSV column `cost_yuan` and source `cost_micros` (`apps/server/src/app.ts:L856-L875`), shared formatters and metric labels (`apps/console/format.js:L23-L32`, `L60-L68`), overview totals (`apps/console/page-overview.js:L57`), and member detail totals (`apps/console/page-members.js:L307-L320`).
- Problem: changing only the listed files leaves mixed `costMicros`/`creditsMicro` and `cost_micros`/`credits_micro` contracts. The stated CSV change also targets the wrong actual header: it is `cost_yuan`, not a Chinese header.
- Impact: blank/NaN values, stale yuan labels, broken charts and CSV columns, and runtime errors after a partial rename.
- Recommendation: define the external response schema explicitly and enumerate every reader/writer. Either keep old response fields as deprecated aliases for one release or update all consumers atomically. Change CSV to a stable field such as `credits`, sourced from `credits_micro`, and include it in the server change list.

### Major-6: Credit quota errors will be reported as request limits

- Severity: Major
- Location: the metric rename at `docs/superpowers/specs/2026-11-27-credit-quota-model-design.md:L269-L280`; no corresponding proxy-message change is specified.
- Evidence: `apps/server/src/proxy.ts:L170` formats only `cost`, `tokens`, and otherwise falls through to `requests`.
- Problem: after `metric='credits'`, the branch for yuan is skipped and the fallback appends `" requests"` to a micro-credit integer.
- Impact: users blocked by a credit quota receive a materially false reason and amount.
- Recommendation: specify a `credits` branch that divides the stored amount by 1e6 and labels it credits, plus a regression assertion for the 429 body.

### Major-7: Policy update validation is incomplete

- Severity: Major
- Location: `docs/superpowers/specs/2026-11-27-credit-quota-model-design.md:L315-L334`.
- Problem: the only concrete check is `inputCreditsPerMillion <= 0`; the remaining fields are represented by a comment. There is no complete rule for non-finite numbers, fractional scaled values, negative values, the `cycle` enum, or `enabled` booleans.
- Impact: malformed policy data can enter the billing path, producing NaN/negative charges or invalid cycles. Partial updates also need merge semantics rather than accidental clearing of omitted fields.
- Recommendation: define per-field validation and unknown-key handling for every policy field, require safe integers within documented bounds, validate `cycle` against `daily|weekly|monthly`, require `enabled` to be boolean, and test partial updates plus every rejection path.

### Minor-8: The arithmetic needs an integer-safe formula and explicit bounds

- Severity: Minor
- Location: `docs/superpowers/specs/2026-11-27-credit-quota-model-design.md:L198-L217`.
- Problem: the implementation rounds the base amount before applying the multiplier, causing avoidable rounding drift for fractional rates/multipliers. JavaScript `number` also exceeds safe-integer precision once large token counts, scaled rates, and scaled multipliers are multiplied together.
- Impact: small systematic billing drift; incorrect results for extreme but accepted configurations.
- Recommendation: specify a bigint/rational formula with one final rounding step, or define conservative maxima for token counts, rates, and multipliers and reject values outside them. Include fractional-multiplier and near-boundary tests.

### Minor-9: Unused grant fields conflict with the stated scope

- Severity: Minor
- Location: `docs/superpowers/specs/2026-11-27-credit-quota-model-design.md:L128-L130`, `L229-L246`.
- Problem: `root_credits`, `cycle`, and their TypeScript counterparts describe periodic credit grants, but the design explicitly excludes a wallet/ledger and contains no grant creation path. Quota periods already live in `quotas.period`.
- Impact: dead configuration and misleading operator UI/documentation.
- Recommendation: remove grant-only fields from this change, or add the actual grant semantics and tests. Do not expose "weekly credit grant" as though it changes quota windows.

### Suggestion-10: Align copy work with the now Chinese-only console

- Severity: Suggestion
- Location: `docs/superpowers/specs/2026-11-27-credit-quota-model-design.md:L511-L528`.
- Problem: the change list includes new `i18n-en.js` copy, but the console has since been fixed to Chinese-only.
- Recommendation: keep new UI copy Chinese-only in this change unless multilingual support is intentionally retained.

## 5. Test Recommendations

Before approval, require a PostgreSQL-backed contract test that covers:

1. Migration from a populated v7 schema, repeated startup/idempotency, and a rollback rehearsal.
2. Historical cost rows and cost quotas under the chosen cutover policy, including zero rows, nonzero rows, NULL costs, and in-window/out-of-window records.
3. Credit calculation at 1x, 10x, and fractional multipliers; cached tokens; zero tokens; and precision/overflow boundaries.
4. Uncatalogued, deliberately unpriced, disabled, fallback-selected, and globally unbilled models.
5. Credits quota blocking and fallback, including the exact 429 error body and units.
6. Policy read defaults, partial update, tenant isolation, every invalid field, and audit records without sensitive values.
7. Console overview/member/usage/quota pages and CSV export using one consistent credit schema.

The PostgreSQL run should be mandatory for this change, not optional, because it is the only supported target and migration 8 is the highest-risk part.

## 6. Verification

| Command | Result | Notes |
| --- | --- | --- |
| `git diff --check origin/fea/develop_1126...HEAD` | fail | Trailing whitespace in the spec at lines 192, 204, 207, 214, 319, 325, 327-331, and 354. |
| Product build/tests | not run | No product implementation is present in the reviewed range; this is a design-only review. |
| Source cross-checks | pass | Verified table definitions, store exports, proxy accounting/fallback, quota formatting, CSV export, and console readers against the current tree. |

## 7. Uncommitted Changes

- None. The working tree was clean at review time.
- Untracked visual-brainstorm artifacts are excluded by `.gitignore` and were not reviewed.

## 8. Coverage Log

### docs/superpowers/specs/2026-11-27-credit-quota-model-design.md
- Hunks reviewed: 1/1 (entire new file, 528 lines)
- Changed lines covered: yes
- Notes: requirements, architecture, migration SQL, calculation, API, console changes, tests, rollout/rollback, compatibility, and change list were reviewed. Source cross-checks were performed against `apps/server/src/{migrations,metering,store,proxy,app}.ts` and relevant console modules.

## Bottom Line

Do not approve or implement this spec until Critical-1 and Critical-2 are resolved and the accounting/API contract is made complete. The recommended direction remains viable: preserve post-hoc accounting, use global rates plus per-model multipliers, and make the credit cutover explicit rather than reinterpreting old money values.
