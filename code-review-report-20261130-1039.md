# Code Review Report

**Branch:** `fea/develop_1126`
**Base:** `origin/fea/develop_1126` (no `master`/`origin/master` in this repository)
**Range:** `origin/fea/develop_1126...HEAD`
**Reviewed at:** 2026-11-30 10:39 (+08:00)
**Changed files:** 25 (16 code, 9 docs/scripts)
**Conclusion:** Conditional pass — no correctness blocker in the credit logic itself; two operational blockers and one upgrade-path test gap should be resolved before merge.

## 1. Requirement Context

- Source: provided — `docs/superpowers/specs/2026-11-27-credit-quota-model-design.md` (the reviewed and amended design), plus `docs/superpowers/plans/2026-11-27-credit-quota-model.md` and `docs/superpowers/reviews/credit-quota-model-20261127.md`.
- Goal: replace yuan-based model pricing with a two-layer credit model (global rates × per-model multiplier), keep historical money values untouched, record credits only for successful requests, and present credits throughout the console.
- Limitation: the spec is the only acceptance source; there is no separate PRD. Behaviour is judged against the spec's own decision table and its "review closure" table (section 13).

## 2. Overall Assessment

- Overall: **8**/10
- Correctness: **9**/10 — unit handling, history preservation, and metric immutability are all carefully done and well pinned by tests.
- Security: **7**/10 — no injection or authorization bypass found; a destructive test script is reachable from the build chain, and there is a pre-existing committed credential out of this range.
- Reliability: **7**/10 — fail-closed accounting is correct, but a pricing-calculation error discards the metering row and can escalate to a gateway-wide refusal.
- Maintainability: **8**/10 — small focused modules, honest comments; a few dead exports and one misplaced import.
- Tests: **6**/10 — 95 assertions cover the calculation and runtime paths well; the actual upgrade scenario, the credit refusal wording, and policy authorization are unasserted.

## 3. Scope

| Status | File |
| --- | --- |
| A | `apps/server/src/decimal.ts` |
| A | `apps/server/src/policy.ts` |
| M | `apps/server/src/migrations.ts` |
| M | `apps/server/src/store.ts` |
| M | `apps/server/src/metering.ts` |
| M | `apps/server/src/proxy.ts` |
| M | `apps/server/src/app.ts` |
| M | `apps/console/format.js` |
| M | `apps/console/api.js` |
| M | `apps/console/app.js` |
| M | `apps/console/page-models.js` |
| M | `apps/console/page-quotas.js` |
| M | `apps/console/page-settings.js` |
| M | `apps/console/page-usage.js` |
| M | `apps/console/page-overview.js` |
| M | `apps/console/page-members.js` |
| A | `scripts/check-credits.mjs` |
| M | `scripts/check-gateway.mjs` |
| M | `scripts/demo-enterprise.mjs` |
| M | `package.json` |
| M | `docs/enterprise.zh.md` |
| M | `docs/development.zh.md` |
| A | `docs/superpowers/specs/2026-11-27-credit-quota-model-design.md` |
| A | `docs/superpowers/plans/2026-11-27-credit-quota-model.md` |
| A | `docs/superpowers/reviews/credit-quota-model-20261127.md` |

## 4. Findings

### Major-1: Packaging now hard-requires a PostgreSQL database

- Severity: Major
- Location: `package.json:44` and `package.json:45` (`pack`, `dist`); `scripts/check-credits.mjs:75`
- Problem: `check:credits` throws when `DSH_CHECK_DATABASE_URL` is absent, and it was inserted into both the `pack` and `dist` chains. A plain local or CI packaging run that previously needed no external database now exits 1 before reaching `electron-builder`.
- Impact: release builds break for anyone without a PostgreSQL instance; the failure appears mid-chain after 24 other checks have already run, which makes it look like an unrelated regression.
- Trigger: `npm run pack` with no `DSH_CHECK_DATABASE_URL`.
- Evidence: `npm run check:credits` without the variable exits 1 with `Set DSH_CHECK_DATABASE_URL to an empty PostgreSQL database named dsh_test_*`. With the variable set against an empty `dsh_test_*` database the same command exits 0.
- Recommendation: choose deliberately — either (a) keep the hard gate and provision the database in CI plus a documented local prerequisite (already partly done in `docs/development.zh.md`), or (b) make the script print a loud skip line and exit 0 when the variable is missing, and run it as a separate required CI job. Do not leave the current state implicit.

### Major-2: A build command can drop a database schema

- Severity: Major
- Location: `scripts/check-credits.mjs:89-90`
- Problem: the contract script begins with `DROP SCHEMA public CASCADE` / `CREATE SCHEMA public`, resetting the target database. The only guard is that the database name starts with `dsh_test_`. Because Major-1 wires this script into `pack`/`dist`, a build command is now capable of wiping a database.
- Impact: a shared or staging database whose name happens to match the prefix is destroyed by `npm run pack`. There is no confirmation prompt and no dry run.
- Trigger: `DSH_CHECK_DATABASE_URL` pointing at any database named `dsh_test_*` that holds data someone cares about.
- Recommendation: keep the destructive reset but make it harder to trigger accidentally — for example require an extra opt-in variable (e.g. `DSH_CHECK_DATABASE_ALLOW_RESET=1`) in addition to the name prefix, or create and drop its own schema (`dsh_check_credits`) instead of resetting `public`. At minimum, refuse to run when `pack`/`dist` is the caller and the variable was not set by CI.

### Major-3: The upgrade path is never exercised by any test

- Severity: Major
- Location: `scripts/check-credits.mjs:89-92` and `scripts/check-credits.mjs:214`
- Problem: every suite migrates an **empty** schema and only then inserts fixtures. Migration 8's two backfill behaviours therefore have no regression cover:
  1. pre-existing `catalog_models` rows receiving `multiplier = 1000000`;
  2. pre-existing `gateway_requests` rows keeping `cost_micros` and receiving `credits_micro = NULL`.
- Impact: if the column default were dropped or the statement reordered, every already-registered model would silently become "unpriced" and the whole tenant would accrue zero credits, with no failing test. This is precisely the class of defect the earlier design review flagged as Critical-2, and it is now the least-covered part of the change.
- Trigger: deploying this branch onto an installation that already has models and usage history — i.e. the real deployment.
- Evidence: the contract proved correct when probed manually against the target engine — existing rows receive `1000000` and history keeps `cost_micros` with `credits_micro` NULL — but no committed assertion pins it.
- Recommendation: add a case that migrates to v7 on a populated schema, inserts a model and a costed request, then applies v8 and asserts both backfills. Since the current script always resets, a separate fixture (or a "migrate up to N" helper) is needed.

### Major-4: A pricing error discards the metering row and can refuse the whole gateway

- Severity: Major
- Location: `apps/server/src/proxy.ts:247-251`; `apps/server/src/metering.ts:161-170`; `apps/server/src/proxy.ts:79-88`
- Problem: `creditOf` throws `RangeError` on unsafe or out-of-range input. That call happens inside `recordPrepared`'s prepare callback, so the throw is treated exactly like a failed database write: `metering.record` is never reached, the request row is not written at all, and `unrecorded` increments. Three consecutive occurrences make the next request return 503 `metering_unavailable` for every user.
- Impact: two problems at once. (a) A request whose usage is perfectly well known disappears from usage history, so the "usage is complete" promise breaks. (b) A pricing/configuration problem becomes a platform-wide outage instead of a local anomaly.
- Trigger: a computed credit value above `Number.MAX_SAFE_INTEGER`. Reachable only with extreme inputs — for example the maximum policy rate (`1e12` micro-credits per million tokens, allowed by `validatePolicyPatch`), a `1000×` multiplier, and roughly nine million prompt tokens in one request (the gateway accepts up to 32 MB bodies, so this is improbable but not impossible).
- Recommendation: separate "cannot compute a price" from "cannot write the record". Compute credits defensively (catch the `RangeError`, log it with the model and token counts, persist the row with `creditsMicro: null`), and let only genuine database failures feed the fail-closed counter. This keeps usage complete and confines a bad rate to the affected requests.

### Minor-5: Every policy read attempts a write

- Severity: Minor
- Location: `apps/server/src/store.ts:311-318`; called per successful request from `apps/server/src/proxy.ts:248`
- Problem: `policy()` runs `INSERT ... ON CONFLICT (tenant_id) DO NOTHING` followed by `SELECT` on every call, including the per-request hot path in the gateway accounting.
- Impact: two statements where one read would do, on the busiest path in the server; it also makes an otherwise read-only operation require a writable connection (a read-only replica would fail on `GET /admin/api/policy`).
- Evidence: measured on the target engine, five `policy()` calls produced `n_tup_ins` delta 0, so there is no heap bloat — the cost is the extra statement and round trip, not storage.
- Recommendation: `SELECT` first and only insert when the row is missing (still idempotent, still race-safe with the existing `ON CONFLICT`), or memoise the policy per process with the `updated_at` value as the invalidation key.

### Minor-6: `uncredited` reports all pre-upgrade history as uncredited

- Severity: Minor
- Location: `apps/server/src/metering.ts:389`; rendered at `apps/console/page-usage.js:59`
- Problem: `uncredited` counts every successful row whose `credits_micro` is NULL, which is exactly the entire history of an upgraded tenant.
- Impact: on the first day after upgrade the usage page shows a large warning-toned "另有 N 次请求未计积分" for the selected range. The number is literally true but reads as a defect, and it competes with the number it should qualify.
- Trigger: any deployment with existing successful requests.
- Recommendation: keep the honest count but reduce alarm — label it as "历史/未计价请求" (or split pre-cutover rows by `credits_micro IS NULL AND cost_micros IS NOT NULL`), or only surface it when the range contains post-cutover rows. The operator docs already explain it; the KPI tone does not.

### Minor-7: The credit refusal message is executed but never asserted

- Severity: Minor
- Location: `apps/server/src/proxy.ts:170-174`; `scripts/check-gateway.mjs:194-198`
- Problem: `check-gateway.mjs` creates a credits quota that blocks, so the new `what` branch runs, but the suite asserts only the status and `error.type`, never the wording. The new contract `scripts/check-credits.mjs` contains no `429` assertion at all.
- Impact: a regression that rendered a credit limit as "N requests" — the exact defect an earlier review caught — would pass every gate.
- Recommendation: assert the message for a credits quota (it should contain `credits` and the decimal value, and must not contain `requests`), ideally in the new contract where the numbers are already pinned.

### Minor-8: Policy authorization is untested

- Severity: Minor
- Location: `apps/server/src/app.ts:846-855`
- Problem: `GET` uses `admin(ctx, false)` and `PUT` uses `admin(ctx)`. The intent (auditors read, only administrators write) is correct, but no test exercises either half for this route.
- Impact: a future refactor that flips `admin(ctx, false)` to `admin(ctx)` on the `PUT`, or drops the `false`, changes who may read or change billing rates with no failing test.
- Recommendation: add an auditor fixture asserting `GET` 200 and `PUT` 403 `read_only` for `/admin/api/policy`.

### Minor-9: `price()` is now dead code

- Severity: Minor
- Location: `apps/console/format.js:31` (export `price`)
- Problem: the model table was the only consumer and now shows a multiplier instead; no call site remains in `apps/console`.
- Impact: misleading surface for the next reader, who may assume prices are still a supported console concept.
- Recommendation: remove `price()`, or keep it only if legacy prices will return to a console surface — in which case comment why.

### Suggestion-10: `import` statement placed after declarations

- Severity: Suggestion
- Location: `apps/server/src/policy.ts:17`
- Problem: `import { HttpError }` sits after the interfaces and constants. It is legal (imports are hoisted) and lint accepts it, but it is the only file in the server package written this way.
- Recommendation: move it to the top with the other imports when the file is next touched.

### Suggestion-11: Dead fallback expression in the decimal parsers

- Severity: Suggestion
- Location: `apps/server/src/decimal.ts:18`; `apps/console/format.js:96`
- Problem: `BigInt((match[2] ?? '').padEnd(6, '0') || '0')` — `padEnd` always returns six characters, so `|| '0'` can never be reached.
- Impact: none functionally; it invites a reader to look for a case that does not exist.
- Recommendation: drop the `|| '0'` in both places.

### Suggestion-12: The policy ceiling permits a silent 10,000× typo

- Severity: Suggestion
- Location: `apps/server/src/policy.ts:31`
- Problem: rates up to `1e12` are accepted. The shipped default is `1e8`, so a single extra four digits multiplies every tenant's credit consumption by 10,000 with no confirmation and no audit warning beyond the ordinary `policy.updated` event.
- Recommendation: either lower the ceiling to a clearly purposeful maximum, or have the console warn when a submitted rate differs from the current one by more than an order of magnitude.

### Suggestion-13: Historical cost is no longer visible in the console

- Severity: Suggestion
- Location: `apps/console/page-usage.js`, `apps/console/page-overview.js`, `apps/console/page-members.js`
- Problem: every cost figure was replaced by credits, so an existing deployment can only see historical money in the CSV export or in legacy quota rows.
- Impact: intentional per the spec and documented in `docs/enterprise.zh.md`, but operators retaining cost-based reconciliation lose an in-product view during the transition.
- Recommendation: consider a temporary "legacy cost" measure in the usage page's measure switch (reading `costMicros`, which the API still returns), removed once the transition ends.

### Suggestion-14: `ADD CONSTRAINT` narrows future engine portability

- Severity: Suggestion
- Location: `apps/server/src/migrations.ts:196`
- Problem: `apps/server/src/db.ts` documents a deliberately narrow SQL subset "so other relational databases can be added later". `ALTER TABLE ... ADD CONSTRAINT` is outside that subset conceptually even though it runs on both current engines.
- Recommendation: enforce the multiplier range in `saveModel` alone (already done via `parseScaledDecimal`) and drop the constraint, or record the portability exception in the db module's comment.

## 5. Test Recommendations

1. Add a populated-database upgrade case for migration 8 (Major-3): v7 schema + one model + one costed request, then migrate and assert `multiplier = 1000000`, `cost_micros` unchanged, and `credits_micro IS NULL`.
2. Assert the credits refusal message (Minor-7): status, `error.type`, and wording that names credits with the decimal value and never says `requests`.
3. Assert policy authorization (Minor-8): auditor `GET` 200, auditor `PUT` 403 `read_only`.
4. Pin the credit-quota edit round-trip at the API level for a legacy cost quota with micro-unit residue (1 micro-yuan stays 1) — currently only the UI path and one contract assertion cover it.
5. Consider a test that a `RangeError` from `creditOf` still produces a usage row once Major-4 is addressed.

## 6. Verification

| Command | Result | Notes |
| --- | --- | --- |
| `git diff --check origin/fea/develop_1126...HEAD` | pass | no whitespace errors |
| `npm run check:credits` (with `dsh_test_*` database) | pass | 3 checkpoints; intentional `billing_policy` rename traces on stderr |
| `npm run check:credits` (no database) | fail by design | exit 1 — evidence for Major-1 |
| `node scripts/check-gateway.mjs` | pass | 11 checkpoints, including the credits limit blocking |
| `node scripts/check-server.mjs` | pass | 13 checkpoints |
| `node scripts/check-console-auth.mjs` | pass | 5 checkpoints |
| `npm run lint` | pass | 0 warnings, 0 errors, 229 files |
| `npm run typecheck` | pass | no output |
| Manual probe: migration 8 backfill on existing rows | pass | existing models get `1000000`; history keeps `cost_micros`, gets `credits_micro` NULL (Major-3 is a coverage gap, not a behaviour bug) |
| Manual probe: five `policy()` calls | pass | `n_tup_ins` delta 0 — no heap writes, so Minor-5 is a round-trip concern only |

Browser verification of the console (model multiplier editor, credit rates, quota units, credit usage views) was performed separately in Chromium against a temporary SQLite instance: 20 checks passed, no console errors. That verification is not part of the committed gate.

## 7. Uncommitted Changes

None. `git status --porcelain` is empty; no untracked files were reviewed.

## 8. Coverage Log

### apps/server/src/decimal.ts
- Hunks reviewed: 1 (whole file)
- Changed lines covered: yes
- Notes: guards empty/negative/exponent/>6-decimal input; bigint only. See Suggestion-11.

### apps/server/src/policy.ts
- Hunks reviewed: 1 (whole file)
- Changed lines covered: yes
- Notes: validation order gives `empty_patch` and `invalid_policy` distinct codes; bounds check is safe-integer first. See Suggestion-10, Suggestion-12.

### apps/server/src/migrations.ts
- Hunks reviewed: 1
- Changed lines covered: yes
- Notes: purely additive; confirmed it touches neither `cost_micros` nor `gateway_usage` nor `quotas.metric`. See Suggestion-14.

### apps/server/src/store.ts
- Hunks reviewed: 2
- Changed lines covered: yes
- Notes: `updatePolicy` builds column names from a fixed map and values as parameters — no injection surface. See Minor-5.

### apps/server/src/metering.ts
- Hunks reviewed: 8
- Changed lines covered: yes
- Notes: `creditOf` uses bigint throughout with a single final half-up rounding; `METRICS` keeps `cost` so legacy quotas still aggregate; `metricSql` separates the two money columns; `saveQuota` refuses metric changes in both directions; `saveModel` keeps legacy prices and only writes `multiplier` when supplied.

### apps/server/src/proxy.ts
- Hunks reviewed: 4
- Changed lines covered: yes
- Notes: prepare callback sits inside the same try/catch as the write, so policy reads and calculation share the fail-closed counter (correct per spec); credits are gated on `ok` alone; legacy cost still computed for failed requests. See Major-4, Minor-7.

### apps/server/src/app.ts
- Hunks reviewed: 3
- Changed lines covered: yes
- Notes: CSV header/row widened from 22 to 23 columns with `credits` before `legacy_cost_yuan`; existing injection escaping and BOM untouched; policy routes reuse the shared `admin()` helper. See Minor-8.

### apps/console/format.js
- Hunks reviewed: 1
- Changed lines covered: yes
- Notes: `creditInput` round-trips scaled integers exactly (no float multiplication); `yuan` is retained for legacy quota display only.

### apps/console/api.js
- Hunks reviewed: 1
- Changed lines covered: yes
- Notes: five new error codes mapped; `invalid_policy` copy describes decimal input, matching the wire format.

### apps/console/app.js
- Hunks reviewed: 2
- Changed lines covered: yes
- Notes: `#/billing` route and nav entry only; no auth logic added client-side.

### apps/console/page-models.js
- Hunks reviewed: 4
- Changed lines covered: yes
- Notes: the dialog validates the multiplier before sending but deliberately omits `prices`, which is what preserves legacy prices server-side; unpriced is a distinct checkbox state, not an empty field.

### apps/console/page-quotas.js
- Hunks reviewed: 3
- Changed lines covered: yes
- Notes: new quotas cannot select `old cost`; editing disables the metric control; the wire keeps the decimal string (the scaled integer would be re-multiplied by `parseScaledDecimal`) — the comment records exactly that trap.

### apps/console/page-settings.js
- Hunks reviewed: 1
- Changed lines covered: yes
- Notes: three rate fields convert via `parseCreditInput`; auditors get disabled inputs and no save button; `busy` surfaces validation errors as toasts.

### apps/console/page-usage.js
- Hunks reviewed: 4
- Changed lines covered: yes
- Notes: default measure is credits; `yuan` is gone from the file; the trend tooltip and request-detail column both read credits. See Minor-6, Suggestion-13.

### apps/console/page-overview.js
- Hunks reviewed: 1
- Changed lines covered: yes
- Notes: single stat swap to credits.

### apps/console/page-members.js
- Hunks reviewed: 2
- Changed lines covered: yes
- Notes: figures and per-model column read credits; legacy quota rows still format through `quotaAmount`.

### scripts/check-credits.mjs
- Hunks reviewed: whole file (structure, guards, all assertion groups)
- Changed lines covered: yes
- Notes: 95 assertions; guards the database name before connecting; resets the schema (Major-2); never migrates populated data (Major-3). Contains no credentials.

### scripts/check-gateway.mjs
- Hunks reviewed: 1
- Changed lines covered: yes
- Notes: one quota moved from cost to credits; the legacy `costMicros === 3000` assertion is preserved, which is the evidence that cost accounting still works.

### scripts/demo-enterprise.mjs
- Hunks reviewed: 2
- Changed lines covered: yes
- Notes: demo quotas moved to credits and demo records now carry a real `creditsMicro` computed by `creditOf` with the default rates; the script is not part of any gate.

### package.json
- Hunks reviewed: 2
- Changed lines covered: yes
- Notes: `check:credits` added to `scripts` and to both packaging chains. See Major-1.

### docs/enterprise.zh.md
- Hunks reviewed: 2
- Changed lines covered: yes
- Notes: new credit, upgrade, export and rollback sections; the rollback text is honest that the console has no quota export and points at the audit log; it correctly warns that an old build would enforce a credits quota as a requests quota.

### docs/development.zh.md
- Hunks reviewed: 1
- Changed lines covered: yes
- Notes: documents the empty `dsh_test_*` prerequisite and that the SQLite gates must run without the variable.

### docs/superpowers/specs/2026-11-27-credit-quota-model-design.md
- Hunks reviewed: entire document (compare with implementation)
- Changed lines covered: yes
- Notes: section 13's closure table matches the code for every row I could verify; the `credits_micro`/legacy split, the immutable metric rule, and the "successful only" rule are all implemented as written.

### docs/superpowers/plans/2026-11-27-credit-quota-model.md
- Hunks reviewed: structure and all task/verification steps
- Changed lines covered: yes
- Notes: the plan is documentation of the process, not shipped behaviour; its stated totals match the committed assertions.

### docs/superpowers/reviews/credit-quota-model-20261127.md
- Hunks reviewed: whole file
- Changed lines covered: yes
- Notes: archived prior review; consistent with the amendments now in the spec.

## Out-of-scope observation

A tracked helper script outside this range contains a committed database connection string with a password. It is not introduced by this branch and is not reproduced here. Since it is already in history, rotating the credential and reading the value from the environment is advisable regardless of this review.

## 9. Resolution (fixes applied after this review)

All fourteen findings were fixed in the follow-up commit. Verification for each is by the command or probe named in the last column.

| Finding | Change | Verified by |
| --- | --- | --- |
| Major-1 | `check-credits` prints a skip line and exits 0 without `DSH_CHECK_DATABASE_URL`; `DSH_REQUIRE_CREDITS_DB=1` makes it an error for CI | ran both modes: exit 0 and exit 1 |
| Major-2 | rebuilding an existing database requires `DSH_CHECK_DATABASE_RESET=1`; otherwise the script refuses and names the tables it found | ran against a populated database: refused; with the flag: rebuilt |
| Major-3 | added a v7→v8 upgrade case: drops the v8 shape, inserts a model and a costed request, re-migrates, asserts the multiplier backfill, unchanged `cost_micros`, NULL `credits_micro`, and created default rates | `✓ an existing database upgrades without rewriting history` |
| Major-4 | the proxy catches a pricing `RangeError`, logs it, and records the request with `creditsMicro: null`; only policy reads and writes feed the fail-closed counter | contract run: 20M-token request returns 200, row present with NULL credits |
| Minor-5 | `store.policy()` reads first and only inserts when the row is missing | code inspection plus the concurrent-creation assertion |
| Minor-6 | the KPI wording names unpriced models and pre-upgrade history; the warning tone only applies when credits also exist | console source assertion and browser run |
| Minor-7 | the contract asserts the credit refusal message contains `0.000001 credits` and never `requests` | contract run |
| Minor-8 | the contract asserts an auditor may `GET` the policy (200) and may not `PUT` it (403 `read_only`) | contract run |
| Minor-9 | removed the unused `price()` exporter; a static assertion keeps it gone | contract run |
| Suggestion-10 | `HttpError` import moved to the top of `policy.ts` | lint and typecheck |
| Suggestion-11 | removed the unreachable `|| '0'` in both decimal parsers | eslint/oxlint and contract run |
| Suggestion-12 | the billing page asks for confirmation when a rate changes by 10× or more | browser run: 1.2× saves directly, 16× asks, cancel keeps the old value, confirm saves |
| Suggestion-13 | the usage page offers a `旧版费用` measure reading `costMicros`, with a callout explaining it is for pre-upgrade records | browser run: measure present and explains itself, no console errors |
| Suggestion-14 | recorded the `CHECK` constraint as a documented exception to the portable SQL subset in `db.ts` | comment only |

Residual risk after the fixes: the upgrade case simulates v7 by removing the v8 artifacts rather than migrating a genuinely old database, so it pins the SQL behaviour but not a real deployment's schema drift. The billing confirmation is a UI guard only; a direct API call can still set any rate within the ceiling.

