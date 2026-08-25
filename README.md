# FESUN Quality Control v1.1.1

CRM / Store / MOS / Platform 的可信开发验收内核。它不是第五个业务系统；候选测试负责操作，受保护机器代码负责取证、复判和阻止虚假通过。

## 可信链路

```text
Bug Packet（来源与 Oracle hash）
  → 风险 max(声明, diff, 关键词, 系统范围)
  → 目标身份线上观测（verify-target-identity.ts，先证明"打对了"再开跑）
  → candidate Playwright（官方 report + supporting attachment）
  → trusted read-only GET Oracle / CF-2 replay
  → Packet / Evidence / Execution / Mutation / Weak Assertion Gates
  → verdict-gate.ts（唯一裁判）
  → acceptance-gate / final-verdict（唯一 Required Check）
```

PASS 必须同时满足来源、Schema、完整 SHA provenance、严格类型 Oracle、证据源数量、测试结果、Run2 新数据、反事实和脊柱要求。`PARTIAL/BLOCKED/FAIL` 的 `merge_allowed` 恒为 false。

## 本地验证

```bash
npm ci
npm run verify
```

`verify` 执行 ESLint、严格 TypeScript、脊柱/Workflow 校验、覆盖率门槛、完整 CLI 攻击自测和 high 级供应链审计。攻击自测覆盖：伪造 verdict、错误 provenance、错误 Oracle、0 tests、production URL、运行期业务代码 mutation，以及"量错系统"家族（缺身份观测、打得通但打错栈、自报 ok、对端无指纹、跨 Packet 复用身份证明）。

## 目标身份：为什么"打得通"不等于"打对了"

同一台机器上并存两套长得一样的 ERP 栈时，可达性只能证明"有东西应答了"，不能证明"应答的是目标系统"。此前 `provenance.environment_id` 来自 caller 传入的 `QC_ENVIRONMENT_ID`，evidence-gate 拿它和 Packet 的 `expected_environment_id` 比对——两边都是声明，声明比声明恒真，整场运行量错系统时门禁依然全绿。

`scripts/verify-target-identity.ts` 是唯一在链路上**观测**目标身份的地方：候选 base URL 走与 Oracle 相同的 allowlist / production 守卫，用**不带凭据**的 GET 读取环境指纹 header（`environment_id_header`，默认 `x-fesun-environment`），落 `artifacts/target-identity.json`。evidence-gate 把每条证据绑定到这次观测，缺产物、指纹不符、跨 Packet 复用一律 fail closed。非 2xx 同样算有效身份证明——401/404 也能证明"是谁在应答"；缺 header 才算身份不明。

业务侧只需在 staging 的所有响应上回一个稳定的环境指纹 header，且**四套系统取值互不相同**。

## 目录

- `policies/`：冻结验收、证据、反事实、执行策略。
- `schemas/`：Packet、Evidence、Verdict、Counterfactual、Execution、Spine/Impact Schema。
- `scripts/`：风险、取证、反事实、门禁、地图和自测。
- `reporters/`：将候选 attachment 封装为 provenance-bound Evidence Event。
- `spine/`：脊柱、代码影响、Owner。
- `examples/`：Store FAST / STANDARD / CROSS_SYSTEM 三样板。
- `.github/workflows/`：PR/main/Nightly/on-demand/Release 五层 CI。
- `templates/`：四系统 Caller 与分层回归模板。
- `docs/`：执行 Spec、零遗漏台账、外部设置真账和运维说明。

## 接入边界

业务仓库从 `templates/adapters/` 复制对应 Caller，只能用经过审查的完整 40 位 QC commit；禁止 `@main`、tag、动态 `qc_ref` 和 `secrets: inherit`。真实 Environment、只读账号与 Ruleset 按 `docs/GITHUB_SETUP.md` 配置并保留真账。

v1.1 已冻结；只接受脚本缺陷修复、系统适配器和 spine/contract 增量。当前按用户指令完全跳过双总控接入。
