# FlowCraft — 코드 투어 대비 문서

> **기준 커밋**: `main` @ `6aa5ba9`
> **작성일**: 2026-07-22
> 모든 코드 블록은 위 커밋에서 **그대로 복사한 실제 코드**다. 각 블록 상단에 `파일:라인`을 달았다. 확인하지 못한 것은 "확인 안 됨"으로 표기했다.
>
> ⚠️ **작성 경위 (중요, §6-1 참조)**: 이 문서 작성 직전 `closed-loop-hardening` 브랜치를 `main`으로 fast-forward 머지했다. 여기서 말하는 "main"은 **오늘 머지된 직후의 main**이다. 머지 이전 main(`65611ff`)에는 이 내용의 상당수가 없다.

---

## 1. 30초 오프닝

FlowCraft는 자연어 요청을 Flutter 앱으로 바꾸는 도구인데, **LLM이 Dart 코드를 직접 쓰지 않는 것**이 핵심 설계입니다. 에이전트들은 `AppState`라는 타입 정의된 JSON만 만들고, 컴파일 가능한 Dart는 결정적 생성기가 뽑습니다. 그 위에 생성 → 정적 검증 → 자동 수리 → 비평으로 이어지는 닫힌 루프를 씌워서, 검증에 실패하면 최대 2회까지 스스로 고치고 그래도 안 되면 이전 상태로 안전하게 후퇴합니다. 오늘은 그 루프가 실제로 코드에서 어떻게 강제되는지를 보여드리겠습니다.

---

## 2. 투어 동선 (5파일)

### ① 오케스트레이션 흐름 — `backend/src/services/agents/closed-loop-orchestrator.ts` (1074줄)

전체 루프의 단일 진입점. 이 파일 하나로 파이프라인 전체가 보입니다.

#### 1-1. 루프 캡 상수 — 파일 최상단에 4개가 모여 있음

```ts
// backend/src/services/agents/closed-loop-orchestrator.ts:34-37
const MAX_REPAIRS = 2;
const MAX_CRITIC_RELOOPS = 1;
const WALL_CLOCK_MS = 30_000;
const PER_REPAIR_BUDGET_MS = 9_000;
```

#### 1-2. 에이전트 7개 인스턴스화

```ts
// closed-loop-orchestrator.ts:90-107
constructor(apiKey: string, onEvent?: (e: PipelineEvent) => void, lang: Lang = 'ko') {
  this.clarifier = new ClarifierAgent(apiKey);
  this.widgetExtender = new WidgetExtenderAgent(apiKey);
  this.structureAgent = new StructureAgent(apiKey);
  this.designAgent = new DesignAgent(apiKey);
  this.repairAgent = new RepairAgent(apiKey);
  this.criticAgent = new CriticAgent(apiKey);
  this.plannerAgent = new PlannerAgent(apiKey);      // ← 7번째, Phase 5 전용 (§6-2)
  this.codeGenerator = new CodeGenerator();
  this.remoteAnalyzer = new RemoteAnalyzer(loadRemoteConfig());
  this.verifier = new CompositeVerifier(
    new StaticValidator(),
    this.remoteAnalyzer,
    sharedCache,
  );
  this.onEvent = onEvent;
  this.L = ORCHESTRATOR_LABELS[lang] ?? ORCHESTRATOR_LABELS.ko;
}
```

#### 1-3. `prepare()` — Clarify → Extend

```ts
// closed-loop-orchestrator.ts:207-237 (SSE 이벤트 방출 라인은 생략)
async prepare(prompt: string, currentState?: AppState): Promise<PrepareResult> {
  console.log(`[ClosedLoop] prepare: "${prompt.slice(0, 60)}..."`);

  const clarified = await this.clarifier.clarify(prompt, currentState);        // :212
  console.log(`[ClosedLoop] intent=${clarified.intent} widgets=[...]`);

  const added = await this.widgetExtender.ensureWidgets(clarified.requiredWidgets);  // :219

  const snap = widgetRegistry.cloneDefinitions();                              // :228
  return {
    clarified,
    intent: clarified.intent,
    baseState: currentState,
    registrySnapshot: snap,
    registryVersion: snap.registryVersion,
    requestId: randomUUID(),
  };
}
```

> `cloneDefinitions()`로 **레지스트리 스냅샷을 한 번 떠서** 이후 codegen/verify에 계속 넘깁니다. 루프 도중 레지스트리가 바뀌어도 한 요청 안에서는 일관됩니다.

#### 1-4. `generateForIntent()` — 인텐트 4분기, create는 병렬

```ts
// closed-loop-orchestrator.ts:249-277 (create 케이스, 이벤트 라인 생략)
switch (intent) {
  case 'create': {
    const [structure, design] = await Promise.all([          // :256  ← 병렬
      this.structureAgent.generate(enriched).then(r => { /* stageDone */ return r; }),
      this.designAgent.generate(clarified.designDirection || enriched).then(r => { ... }),
    ]);

    appState = AppStateSchema.parse({                        // :269  ← 병합 + 스키마 검증
      appName: structure.appName,
      theme: design.theme,
      screens: structure.screens,
      navigation: structure.navigation,
    });
    break;
  }
```

인텐트는 4종입니다:

```ts
// backend/src/services/agents/clarifier-agent.ts:5
export type Intent = 'create' | 'modifyStructure' | 'modifyDesign' | 'modifyBoth';
```

> ⚠️ 질문 대비: "create면 병렬"이 맞고, **`modifyBoth`도 병렬**입니다 (`:318`). `modifyStructure`(`:281`)와 `modifyDesign`(`:298`)은 단일 호출입니다.

#### 1-5. modify 인텐트의 결정적 복원 — 실제 사고를 막는 코드

```ts
// closed-loop-orchestrator.ts:342-354
// Preserve app identity on modify intents. The structure agent regenerates
// appName (and, for modifyStructure/Both, navigation) from a fresh LLM call,
// which would silently RENAME the app / reset its nav shell on a request that
// only asked to change content. Restore them deterministically from baseState.
if (intent !== 'create' && baseState) {
  appState = { ...appState!, appName: baseState.appName };
  if ((baseState.screens?.length ?? 0) <= 1) {
    appState.navigation = baseState.navigation;
  }
}
```

#### 1-6. 메인 루프 — GENERATE → CODEGEN → VERIFY → REPAIR×2 → CRITIC

```ts
// closed-loop-orchestrator.ts:403-440 (발췌)
// GENERATE
let appState: AppState;
try {
  appState = await this.generateForIntent(ctx);                                   // :406
} catch (e) {
  return handleGenerationThrow(e, currentState, this.codeGenerator, prepResult);  // :408
}

// CODEGEN
let code = this.codeGenerator.generate(appState, snap);                           // :414  ← LLM 없음

// VERIFY (attempt 0)
let verifyResult = await this.runVerify(appState, code, snap, registryVersion, requestId, 0);  // :420
attempts.push(makeAttemptRecord(0, 'initial', verifyResult, undefined, verifyDuration0));

if (verifyResult.ok) {
  return this.runCritic(appState, code, ctx, attempts, verifyResult.warnings, t0, 0);  // :427
}

const seen = new Set<string>([msKey(verifyResult.errors)]);                       // :432
let prevKey = msKey(verifyResult.errors);

let bestAppState = appState, bestCode = code;
let bestErrors = verifyResult.errors;
let bestScore = severityScore(verifyResult.errors);                               // :438

for (let repairAttempt = 1; repairAttempt <= MAX_REPAIRS; repairAttempt++) {      // :440
```

**호출 순서 요약 (전부 위 코드에서 확인됨)**

```
prepare()                          :207
  └ Clarifier.clarify()            :212
  └ WidgetExtender.ensureWidgets() :219
generateForIntent()                :241   ← intent 4분기
  └ create          → Promise.all([Structure.generate, Design.generate])  :256
  └ modifyStructure → Structure.modify()                                  :281
  └ modifyDesign    → Design.modify()                                     :298
  └ modifyBoth      → Promise.all([Structure.modify, Design.modify])      :318
  └ AppStateSchema.parse(...)                                             :269 등
CodeGenerator.generate()           :414   ← 결정적, LLM 없음
CompositeVerifier.verify()         :420
  └ ok  → runCritic()              :427
  └ !ok → repair loop ×2           :440
            └ Repair.repair()      :454
            └ 재-codegen           :484
            └ 재-verify            :489
            └ ok → runCritic()     :515
runCritic()                        :762
```

---

### ② 에이전트 하나 — `backend/src/services/agents/repair-agent.ts` (183줄)

Repair를 고른 이유: **"LLM이 코드를 못 쓰게 막는다"는 설계가 가장 선명한 곳**이라서.

#### 2-1. LLM 출력 스키마 = JSON 패치 배열 (Dart 문자열 아님)

```ts
// backend/src/services/agents/repair-agent.ts:59-80
// §4.4 — simplified schema matching the design spec exactly.
const REPAIR_PARAMS = {
  type: 'object',
  required: ['patches', 'repairNotes', 'unrepairable'],
  properties: {
    patches: {
      type: 'array',
      description: 'Minimal patch set to resolve all listed errors.',
      items: {
        type: 'object',
        required: ['op', 'path'],
        properties: {
          op: { type: 'string', enum: ['set', 'remove', 'insert', 'insert-create'] },
          path: { type: 'string', description: 'Dot/bracket path into appState' },
          value: { description: 'New value for set/insert/insert-create; omit for remove' },
          index: { type: 'integer', description: 'Array position for insert; omit to append' },
        },
      },
    },
    repairNotes: { type: 'string', description: 'Brief explanation of changes.' },
    unrepairable: { type: 'boolean', description: 'True only when errors are logically contradictory.' },
  },
};
```

경로 형식도 프롬프트에 못박아 둡니다:

```
// repair-agent.ts:35-40 (시스템 프롬프트 내부)
PATH FORMAT: Dot/bracket notation into AppState.
Examples:
  "screens[0].screenState.variables[1].name"
  "screens[0].body.children[2].props.dataSource"
  "screens[0].appBar.actions[0].action.type"
```

#### 2-2. editablePaths — 수정 가능 경로 화이트리스트를 **코드가 계산**

```ts
// repair-agent.ts:82-108
// §6.10 — editablePaths: closure of error.location ∪ repairTargetPaths(error)
function computeEditablePaths(errors: ValidationError[]): string[] {
  const paths = new Set<string>();

  for (const e of errors) {
    const np = e.location?.nodePath;
    if (np) paths.add(np);

    // C3b appBar: open body + appBar for the screen so action can be moved
    if ((e.code === 'C3b' || e.code === 'C3b-collision') && np) {
      const m = np.match(/^(screens\[\d+\])/);
      if (m) { paths.add(`${m[1]}.body`); paths.add(`${m[1]}.appBar`); }
    }

    // C11 poison widget / C15 type mismatch: open screenState.variables so the
    // bound/mutated var can be retyped.
    if ((e.code === 'C11' || e.code === 'C15') && np) {
      const m = np.match(/^(screens\[\d+\])/);
      if (m) paths.add(`${m[1]}.screenState.variables`);
    }
  }

  // Fallback: allow all top-level AppState fields when errors carry no nodePath
  return paths.size > 0
    ? [...paths]
    : ['screens', 'appName', 'navigation', 'theme'];
}
```

**포인트**: 화이트리스트는 LLM이 정하는 게 아니라 **에러의 `nodePath`에서 기계적으로 유도**됩니다. 에러 코드별로 "이 코드는 이 경로도 열어줘야 고칠 수 있다"는 지식이 코드에 박혀 있습니다(C3b는 appBar/body, C11·C15는 변수 선언부).

#### 2-3. 적용 → 화이트리스트 밖 drop → 재검증 → 실패 시 원본 유지

```ts
// repair-agent.ts:155-182
const patches: RepairPatch[] = Array.isArray(out.patches) ? out.patches : [];
if (patches.length === 0) {
  console.warn('[RepairAgent] no patches produced');
  return { appState: input.appState, repairNotes: notes || 'no patches produced', unrepairable: false };
}

const editablePaths = computeEditablePaths(topErrors);              // :161
try {
  const { next, applied, dropped } = applyPatches(                  // :163  ← 밖의 패치는 drop
    input.appState as Record<string, unknown>,
    patches,
    editablePaths,
  );
  if (dropped.length > 0) {
    console.warn(`[RepairAgent] ${dropped.length} patch(es) dropped:`, ...);
  }
  const validated = AppStateSchema.parse(next);                     // :171  ← 다시 스키마 검증
  return {
    appState: validated,
    repairNotes: notes || `applied ${applied.length}/${patches.length} patch(es)`,
    unrepairable: false,
    _meta: { patchesApplied: applied.length, patchesDropped: dropped.length },
  } as RepairResult & { _meta: any };
} catch (e: any) {
  console.warn('[RepairAgent] patch application failed:', e.message);
  return { appState: input.appState, repairNotes: `patches rejected: ${notes}`, unrepairable: false };  // :180 원본 유지
}
```

또 LLM 호출 자체가 실패해도 원본을 유지합니다:

```ts
// repair-agent.ts:144-147
} catch (e: any) {
  console.error('[RepairAgent] callFunctionWithRetry failed:', e.message);
  return { appState: input.appState, repairNotes: `LLM call failed: ${e.message}`, unrepairable: false };
}
```

**핵심 멘트**: Repair는 "고쳐줘 → 코드 받기"가 아니라, **에러 위치에서 파생된 경로 안에서만** JSON 패치를 내게 하고 그 밖은 코드가 버립니다. 적용 결과가 스키마를 못 통과하면 통째로 폐기합니다. LLM이 상태를 망가뜨릴 수 있는 표면을 구조적으로 좁힌 겁니다.

---

### ③ Static validator — `backend/src/services/verification/static-validator.ts` (915줄)

#### 3-1. 검사 코드 개수 — **서로 다른 코드 리터럴 23개**

`err()`/`warn()` 호출로 **실제 방출되는 것만** 센 값입니다 (주석·문서 언급 제외).

```
C1  C2  C3a  C3b  C3b-collision  C4  C5  C6  C7  C8  C9  C10
C11 C12 C13  C14  C15  C16  C17  C18  C19  C20  C21
```

번호 계열로는 **C1–C21 (21계열)**, C3가 `C3a`/`C3b`/`C3b-collision`로 갈려 총 **23개 리터럴**.

방출 헬퍼는 딱 두 개뿐이라 세기 쉽습니다:

```ts
// static-validator.ts:897-915
function err(
  code: string,
  message: string,
  source: 'static' | 'remote' | 'orchestrator',
  context: Record<string, unknown>,
  location?: SourceLocation,
): ValidationError {
  return { code, severity: 'error', message, source, location, context };
}

function warn(
  code: string,
  message: string,
  source: 'static' | 'remote' | 'orchestrator',
  context: Record<string, unknown>,
  location?: SourceLocation,
): ValidationError {
  return { code, severity: 'warning', message, source, location, context };
}
```

- **C14는 warning 전용** (`:743`)
- **C8은 error/warning 양쪽** — error `:856`, warning `:462 :807 :817 :863`
- 나머지는 전부 error

> ⚠️ **문서 드리프트 주의**: 이 파일의 **헤더 주석이 낡았습니다.** 실제로는 C21까지 있는데 주석은 C14까지라고 씁니다. 면접에서 이 파일을 열면 첫 줄에 보이므로, 먼저 짚고 넘어가는 게 낫습니다.
> ```ts
> // static-validator.ts:1-3
> // Layer A — StaticValidator: pure TypeScript, no Dart SDK required.
> // Single-pass DFS over the post-sanitize AppState with a scope frame.
> // C1–C14 + C1-dotted + C3b-collision. See CLOSED_LOOP_DESIGN.md §1.2.
> ```

#### 3-2. 대표 검사 4개 — 전부 "생성될 Dart가 어떻게 깨지는지"를 메시지에 적어둠

**C5 — 미등록 위젯 (codegen이 조용히 삼키는 것을 차단)**

```ts
// static-validator.ts:240-251
if (!descriptor) {
  const allKnown = [
    ...HARDCODED_NODE_TYPES,
    ...Array.from(snap.values()).map(d => d.name),
  ];
  emit(err('C5', `Unknown widget type '${node.type}' — codegen silently emits SizedBox.shrink()`,
    'static',
    { unknownType: node.type, renderedAs: 'SizedBox.shrink', suggestion: nearestKnown(node.type, allKnown) },
    loc));
  // Skip C7/C8/C11 on unknown node
  this.walkChildrenOnly(node, frame, ctx, emit);
  return;
}
```

**C15 — 바인딩 타입 불일치 (생성될 Dart가 타입 에러)**

```ts
// static-validator.ts:395-407
if (typeof p[key] === 'string') {
  this.checkVarRef(p[key], key, frame, loc, emit);
  // C15 — boundTo state-var type must match the widget's expected bind type
  if (key === 'boundTo' && boundExpectedTypes) {
    const v = frame.varByName.get(p[key]);
    if (v && !boundExpectedTypes.includes(v.type)) {
      emit(err('C15', `Widget '${node.type}' is bound to '${p[key]}' (type '${v.type}'), but it requires ${boundExpectedTypes.join('|')} — the generated binding would be a Dart type error`,
        'static',
        { nodeType: node.type, boundTo: p[key], varType: v.type, expectedTypes: boundExpectedTypes, problem: 'bindTypeMismatch' },
        loc));
    }
  }
}
```

**C16 — navigate 타깃 미해결 (런타임 "no route" 크래시). 검증기와 codegen이 같은 리졸버를 공유**

```ts
// static-validator.ts:563-572
// C16 — navigate target must resolve to a screen id or route (shares the
// exact resolver codegen uses, so a certified navigate cannot crash at runtime).
if (a.type === 'navigate') {
  if (a.target && resolveNavRoute(a.target, frame.screenIdToRoute) === NAV_UNRESOLVED) {
    emit(err('C16', `navigate target '${a.target}' does not resolve to any screen id or route`,
      'static',
      { actionType: 'navigate', target: a.target, problem: 'navTargetUnresolved',
        knownRoutes: [...frame.screenIdToRoute.values()], knownScreenIds: [...frame.screenIdToRoute.keys()] },
      loc));
  }
```

**C21 — 레지스트리 위젯 필수 prop 누락 (Dart 필수 인자 누락)**

```ts
// static-validator.ts:833-845
for (const propDef of def.props ?? []) {
  if (propDef.optional) continue;
  if (propDef.defaultValue !== undefined) continue; // codegen fills the default
  const val = node.props?.[propDef.name];
  if (val === undefined || val === null) {
    emit(err('C21', `Registry widget '${def.name}' is missing required prop '${propDef.name}' (${propDef.type}) — codegen would omit a required '${def.dartWidget}' argument`,
      'static',
      { defName: def.name, dartWidget: def.dartWidget, propName: propDef.name,
        propType: propDef.type, problem: 'requiredPropMissing' },
      loc));
  }
}
```

#### 3-3. 스코프 프레임 — 단일 패스 DFS가 문맥을 들고 다님

```ts
// static-validator.ts:26-40
interface Frame {
  screen: Screen;
  screenIdx: number;
  varNames: Set<string>;
  varByName: Map<string, StateVariable>;
  inItemScope: boolean;                   // listView item 스코프 안인가 (C4)
  dataSourceList: string | null;
  itemFields: Set<string> | null;
  declaredHandlers: Set<string>;          // C3b
  handlerCollisions: Set<string>;
  nodePath: string;                       // ← 이게 Repair의 editablePaths가 됨
  parentType: string | null;              // C6 (Expanded 위치 검사)
  screenIdToRoute: Map<string, string>;   // for navigate target resolution (C16)
}
```

> `nodePath`가 여기서 만들어져 에러에 실리고, 그게 §2-2의 `computeEditablePaths`로 흘러갑니다. **검증 → 수리가 경로로 이어지는 게 이 설계의 핵심 연결고리**입니다.

검사 함수 진입점: `validateScreen :108`, `walk :216`, `validateBindings :372`, `checkAction :550`, `checkC7 :765`, `checkRequiredProps :824`.

#### 3-4. 2계층 구조 — Layer A는 항상, Layer B는 A 통과 시에만

```ts
// backend/src/services/verification/composite-verifier.ts:16-43
async verify(appState: AppState, code: string, ctx: VerifyContext): Promise<AnalyzeResult> {
  const t0 = Date.now();

  // 1. Cache check (§2.6 composite key). The key is suffixed by whether Layer B
  // is available NOW, so a static-only (B-skipped) verdict can never be served
  // to a request that should run B once B has recovered.
  const remoteAvailable = this.remoteV.isAvailable();
  const cacheKey = buildCacheKey(appState, ctx.registryVersion) + (remoteAvailable ? ':B1' : ':B0');
  const cached = this.cache.get(cacheKey);
  if (cached) return cached;

  // 2. Layer A always runs
  const a = await this.staticV.verify(appState, code, ctx);          // :28

  // 3. Short-circuit: run Layer B only if A passed
  if (!a.ok || !remoteAvailable) {                                    // :31
    const result = { ...a, cacheKey, durationMs: Date.now() - t0 };
    this.cache.set(cacheKey, result);
    return result;
  }

  const b = await this.remoteV.verify(appState, code, ctx);           // :37

  if (b.source === 'static-only-degraded') {
    const result = { ...a, source: 'static' as const, durationMs: Date.now() - t0 };
    // Do NOT cache degraded
    return result;
  }
```

> 캐시 키에 `:B1`/`:B0`을 붙이는 이유가 주석에 있습니다 — B가 죽어 있을 때 내린 "static만 보고 OK" 판정이, B가 살아난 뒤 요청에 재사용되면 안 되기 때문입니다.

#### 3-5. ⚠️ 정직성 — Layer B는 기본 실행에서 **꺼져 있음**

```ts
// backend/src/services/verification/remote-config.ts:1, 11-13
// Layer B gating — env-driven. Default deployment has no DART_SERVICES_URL → Layer B dormant.
export function loadRemoteConfig(): RemoteConfig | null {
  const url = process.env.DART_SERVICES_URL;
  if (!url) return null;                      // ← 환경변수 없으면 null
```

```ts
// backend/src/services/verification/remote-analyzer.ts:32-36
isAvailable(): boolean {
  if (!this.config) return false;             // ← config가 null → 항상 false
  if (Date.now() < this.breakerOpenUntil) return false;
  return true;
}
```

즉 `DART_SERVICES_URL`이 없으면 **실제 `dart analyze`는 한 번도 안 돕니다.** 보장 범위는 "23개 정적 검사 + Zod 스키마 통과"까지입니다.

(참고: 서킷 브레이커도 있습니다 — `BREAKER_THRESHOLD = 3`, `BREAKER_COOLDOWN_MS = 60_000` at `remote-analyzer.ts:25-26`)

---

### ④ 결정적 codegen — `backend/src/services/code-generator.ts` (1444줄)

#### 4-1. 계약이 클래스 주석에 명시

```ts
// backend/src/services/code-generator.ts:18-30
/**
 * Deterministic Flutter code generator.
 * Given the same AppState, always produces the same Dart code.
 * Supports both StatelessWidget (static UI) and StatefulWidget (interactive UI).
 */
export class CodeGenerator {
  private currentScreenVars: StateVariable[] = [];
  // Optional registry snapshot — additive param so all current callers are unaffected.
  private registry: RegistrySnapshot | null = null;
  // screenId → route, used to resolve navigate targets (shared with the validator).
  private screenIdToRoute = new Map<string, string>();

  generate(state: AppState, registry?: RegistrySnapshot): string {
```

#### 4-2. 유일한 공개 진입점 — 전체가 문자열 조립, LLM 호출 없음

```ts
// code-generator.ts:30-49
generate(state: AppState, registry?: RegistrySnapshot): string {
  this.registry = registry ?? null;
  this.screenIdToRoute = buildScreenIdToRoute(state.screens);
  const lines: string[] = [];

  lines.push("import 'package:flutter/material.dart';");
  lines.push('');
  lines.push('void main() {');
  lines.push('  runApp(const MyApp());');
  lines.push('}');
  lines.push('');
  lines.push(this.generateAppWidget(state));

  for (const screen of state.screens) {
    lines.push('');
    lines.push(this.generateScreen(screen, state));
  }

  return lines.join('\n');
}
```

#### 4-3. 디스크립터가 **단일 디스패치 오라클** — 검증기와 공유

```ts
// code-generator.ts:569-593
private renderNode(node: WidgetNode, state: AppState, indent: number): string {
  const pad = ' '.repeat(indent);

  // customCode is the Phase 5 escape hatch — it has no descriptor.
  if (node.type === 'customCode') return this.wCustomCode(node, indent);

  // The descriptor (E0) is the single dispatch oracle, shared with the
  // validator: it decides whether a node renders via a hand-written imperative
  // emitter, the generic declarative renderer, or not at all. Keeping the
  // routing decision in one place is what stops codegen and validator from
  // disagreeing about which path a widget takes.
  const snap: DescriptorLookup = this.registry ?? widgetRegistry;
  const descriptor = descriptorFor(node.type, snap);
  if (!descriptor) {
    // Unknown type — the validator already fired C5; emit a harmless placeholder.
    return `${pad}const SizedBox.shrink()`;
  }

  if (descriptor.emit === 'template') {
    const def = snap.getDefinition(node.type);
    if (def) return this.renderFromDefinition(def, node, state, indent);
    return `${pad}const SizedBox.shrink()`;
  }

  return this.emitImperative(node.type, node, state, indent);
}
```

같은 `descriptorFor()`를 검증기도 import합니다:

```ts
// static-validator.ts:15
import { descriptorFor, type BindingDef } from '../codegen-shared/widget-descriptors';
```

#### 4-4. imperative 방출기 17개

```ts
// code-generator.ts:596-623
// Imperative emitter table — the hand-written lowerings the declarative format
// cannot yet express (style merging, flex-fix, item iteration, validator chains).
// Reached only for descriptors with emit:'imperative', so every node.type here
// is guaranteed to be one of the 17 hardcoded widgets.
private emitImperative(type: string, node: WidgetNode, state: AppState, indent: number): string {
  switch (type) {
    case 'text': return this.wText(node, indent);
    case 'button': return this.wButton(node, indent);
    case 'column': return this.wFlex('Column', node, state, indent);
    case 'row': return this.wFlex('Row', node, state, indent);
    case 'container': return this.wContainer(node, state, indent);
    case 'padding': return this.wPadding(node, state, indent);
    case 'sizedBox': return this.wSizedBox(node, state, indent);
    case 'card': return this.wCard(node, state, indent);
    case 'listView': return this.wListView(node, state, indent);
    case 'textField': return this.wTextField(node, indent);
    case 'center': return this.wCenter(node, state, indent);
    case 'expanded': return this.wExpanded(node, state, indent);
    case 'checkbox': return this.wCheckbox(node, indent);
    case 'listTile': return this.wListTile(node, state, indent);
    case 'switch': return this.wSwitch(node, indent);
    case 'dropdown': return this.wDropdown(node, indent);
    case 'radioGroup': return this.wRadioGroup(node, indent);
    default: return `${' '.repeat(indent)}const SizedBox.shrink()`;
  }
}
```

#### 4-5. 디스크립터가 무엇을 담는가 — 이 파일의 헤더가 설계 동기를 그대로 설명

```ts
// backend/src/services/codegen-shared/widget-descriptors.ts:1-22
// Widget descriptors — the single source of truth per widget (E0).
//
// Today the system has TWO sources of truth that must agree by hand:
//   • code-generator.ts   (JSON node → Dart)        — a switch over node.type
//   • static-validator.ts (JSON node → ok/errors)   — if (node.type === 'X') …
// plus scattered side-tables (binding-props.ts BINDING_PROPS / HARDCODED_BIND_TYPES,
// known-widgets.ts, flex-rules.ts). Every new widget edits 4–7 of these in lockstep,
// and drift between them is the documented root cause of nearly every compile bug.
//
// A WidgetDescriptor captures, in ONE place, everything both layers need to know
// about a widget: its slots (child composition), its bindable props, the state-var
// types its boundTo accepts, which props carry actions, and HOW it lowers to Dart
// (a declarative `template` for simple widgets, or `imperative` pointing at a
// hand-written emitter for the irreducibly-complex ones like button/listView).
//
// This module is the LIVE dispatch oracle: static-validator (C5/binding/C15) and
// code-generator (renderNode) both call descriptorFor(). The lockstep tests
// (widget-descriptors.test.ts) pin these descriptors against the remaining
// side-tables so the two layers cannot drift about a widget.
```

```ts
// widget-descriptors.ts:49-61
export interface WidgetDescriptor {
  name: string;
  kind: 'hardcoded' | 'registry';
  category: 'input' | 'display' | 'layout';
  /** Flutter class — present for registry widgets and known for imperative ones. */
  dartWidget?: string;
  /** 'imperative' → a hand-written emitter in code-generator owns the lowering. */
  emit: 'imperative' | 'template';
  slots: readonly SlotDef[];
  binding: BindingDef;
  /** Prop keys that accept an Action object (button.action, listTile.onTap …). */
  events: readonly string[];
}
```

디스크립터 실제 항목 예시:

```ts
// widget-descriptors.ts:83-90
export const HARDCODED_DESCRIPTORS: Record<string, WidgetDescriptor> = {
  // Display
  text: {
    name: 'text', kind: 'hardcoded', category: 'display', emit: 'imperative',
    slots: NO_SLOTS, events: [],
    // text interpolates {{...}} from `content` (TEXT_CONTENT_PROP) + legacy text/label.
    binding: binding(['content', 'text', 'label']),
  },
```

#### 4-6. 위젯 어휘 — 런타임에서 실측한 값

```
$ node --require tsx/cjs -e "…allRenderableTypes(snap)…"

총 렌더 가능 타입: 24
  ├ hardcoded / imperative : 17
  │   text button textField checkbox switch dropdown radioGroup listView
  │   listTile column row container padding sizedBox card center expanded
  └ registry / template    :  7
      image icon divider circularProgressIndicator linearProgressIndicator
      spacer slider
registryVersion: f1e79c550224
```

---

### ⑤ 테스트 — `backend/src/__tests__/` (14개 파일)

#### 5-1. 러너는 jest가 아니라 node 내장 테스트 러너

```json
// backend/package.json:10
"test": "node --require tsx/cjs --test src/**/*.test.ts",
```

> ⚠️ 실수 방지: `npx jest`로 돌리면 전 스위트가 파싱 실패합니다(프로젝트에 jest 설정이 없음). 반드시 `npm test`.

#### 5-2. 실행 결과 (실제 실행함)

```
$ cd backend && npm test

# tests 252
# suites 74
# pass 251
# fail 0
# cancelled 0
# skipped 1
# todo 0
# duration_ms 480.951417
```

#### 5-3. skip 1건의 정체 — Layer B 비활성과 같은 이유

```ts
// backend/src/__tests__/remote-analyzer.test.ts:223-231
// Live integration — skipped unless DART_SERVICES_URL is set.
test('B-live: real dart-services round-trip', { skip: !process.env.DART_SERVICES_URL }, async () => {
  const ra = new RemoteAnalyzer();
  assert.equal(ra.isAvailable(), true, 'DART_SERVICES_URL is set → should be available');
  const code = "import 'package:flutter/material.dart';\nvoid main() { runApp(const Text('hi')); }";
  const result = await ra.verify(minimalState(), code, makeCtx());
  assert.ok(['remote', 'static-only-degraded'].includes(result.source), `unexpected source: ${result.source}`);
});
```

#### 5-4. 보여줄 테스트 — `descriptor-agreement.test.ts` (68줄)

확장성 주장의 근거입니다. 위젯마다 테스트를 쓰는 대신 **불변식 하나를 전 위젯에 대해** 돌립니다.

```ts
// backend/src/__tests__/descriptor-agreement.test.ts:14-23
// ─────────────────────────────────────────────────────────────────────────────
// E4 — ONE universal property test, run for EVERY widget the LLM may emit, that
// pins the core invariant instead of per-widget twin tests:
//
//   LLM vocabulary  ==  descriptor set  ==  codegen-renderable  ==  validator-accepted
//
// If a widget is added (descriptor or registry def) it flows through all four
// automatically; if any view drifts, a case here fails. No per-widget edits.
// ─────────────────────────────────────────────────────────────────────────────
```

```ts
// descriptor-agreement.test.ts:40-68
describe('E4: LLM vocabulary == descriptor-renderable set', () => {
  test('getAllWidgetNames() is exactly the descriptor set (hardcoded + registry)', () => {
    assert.deepEqual(widgetRegistry.getAllWidgetNames().sort(), vocab);
  });

  test('every hardcoded descriptor is imperative; every registry one is template', () => {
    for (const d of Object.values(HARDCODED_DESCRIPTORS)) assert.equal(d.emit, 'imperative', d.name);
    for (const def of snap.values()) {
      assert.equal(descriptorFor(def.name, snap)?.emit, 'template', def.name);
    }
  });
});

describe('E4: per-widget agreement (descriptor resolves, validator accepts)', () => {
  for (const type of vocab) {
    test(`${type}: descriptor resolves and a bare node never fires C5 (unknown type)`, async () => {
      assert.ok(descriptorFor(type, snap), `descriptorFor('${type}') must resolve`);

      const result = await new StaticValidator().verify(appWithNode({ type, props: {} }), '', ctx());
      const c5 = result.errors.filter(e => e.code === 'C5');
      assert.equal(c5.length, 0, `'${type}' must be renderable (no C5), got ${c5.map(e => e.message).join('; ')}`);
    });

    test(`${type}: codegen dispatches it (no throw, produces a build method)`, () => {
      const code = new CodeGenerator().generate(appWithNode({ type, props: {} }), snap);
      assert.ok(code.includes('Widget build('), `'${type}' codegen should produce a widget tree`);
    });
  }
});
```

> **왜 좋은 테스트인가**: `for (const type of vocab)` — 위젯을 추가하면 테스트를 **안 고쳐도** 자동으로 케이스가 늘어납니다. 위젯 24개 × 2 케이스가 여기서 나옵니다.

---

## 3. 핵심 설계 결정 3가지

### 결정 1 — 에이전트는 typed state를 만들고, Dart는 결정적 생성기가 만든다

**무엇을**: 어떤 에이전트도 Dart 문자열을 반환하지 않습니다.

```ts
// 에이전트 반환 타입 — 전부 구조화된 데이터
// clarifier-agent.ts:7-12
export interface ClarifiedRequirement {
  enrichedPrompt: string;
  designDirection: string;
  requiredWidgets: string[];
  intent: Intent;
}
```

```
StructureAgent.generate() → StructureResult       // structure-agent.ts:253, 인터페이스 :7
DesignAgent.generate()    → DesignResult          // design-agent.ts:119,   인터페이스 :4
WidgetExtenderAgent.ensureWidgets() → string[]    // widget-extender-agent.ts:74
RepairAgent.repair()      → RepairResult (JSON 패치 적용 결과)  // repair-agent.ts:111
CriticAgent.critique()    → CriticVerdict         // critic-agent.ts:72
```

모든 결과는 `AppStateSchema.parse()`를 통과해야 다음 단계로 갑니다 (`closed-loop-orchestrator.ts:269`, `repair-agent.ts:171`). Dart 생성은 `CodeGenerator.generate()` 한 곳뿐입니다 (`code-generator.ts:30`).

**왜 이 선택인가** (설계 근거 — 측정치 주장 아님):

1. **검증 가능한 표면이 생긴다.** JSON 트리 위에서는 "이 변수가 선언됐나", "이 navigate 타깃이 존재하나"를 평범한 TypeScript로 짤 수 있습니다. 자유 형식 Dart 문자열이었다면 Dart 파서가 필요했을 겁니다. 실제로 §2-③의 검사 23개는 전부 AppState 트리 순회 코드입니다. 파일 첫 줄이 그걸 명시합니다 — `// Layer A — StaticValidator: pure TypeScript, no Dart SDK required.`

2. **수리가 국소적이 된다.** 에러가 `screens[0].body.children[2].props.dataSource` 같은 경로를 갖기 때문에 "이 경로 아래에서만 고쳐라"를 **코드로 강제**할 수 있습니다 (§2-2의 `computeEditablePaths`). 코드 문자열이었다면 "이 줄만 고쳐"를 기계적으로 강제할 방법이 마땅치 않습니다.

3. **결정성이 확보된다.** 같은 AppState면 같은 Dart가 나오므로(`code-generator.ts:18-22`) 캐시(`verification-cache.ts`)와 골든 테스트(`golden.test.ts`)가 성립합니다.

> ⚠️ 면접에서 **하지 말 것**: "그래서 컴파일 성공률이 N% 올랐다"류의 수치 주장. 레포에 그 측정 결과가 없고, 기본 실행에서는 Layer B(진짜 `dart analyze`)가 꺼져 있습니다(§3-5). **"컴파일 가능성을 구조적으로 좁히는 설계"까지가 방어 가능한 선**입니다.

### 결정 2 — 실패는 예외가 아니라 등급이 있는 결과다

루프는 성공/실패 이분법이 아니라 `finalState`를 반환합니다.

```ts
// closed-loop-orchestrator.ts:855, 866-875
const finalState = verdict.recommendation === 'warn' ? 'SUCCESS_WITH_WARNINGS' : 'SUCCESS';
...
return {
  appState, code,
  outcome: 'success',
  finalState,
  verified: true,
  degraded: false,
  warnings: allWarnings,
  fidelity: verdict.fidelityScore,
  attempts,
};
```

degrade할 때 **무엇으로 후퇴할지**가 코드에 분기돼 있습니다:

```ts
// closed-loop-orchestrator.ts:899-912
private doDegradeFull(
  bestAppState: AppState,
  bestCode: string,
  bestErrors: ValidationError[],
  prepResult: PrepareResult,
  currentState: AppState | undefined,
  reason: string,
  attempts: AttemptRecord[],
): LoopResult {
  if (currentState) {
    return this.degradePrior(currentState, prepResult, reason, attempts);   // 이전 상태로
  }
  return this.degrade(bestAppState, bestCode, bestErrors, reason, attempts); // 최선 후보로
}
```

**"가장 덜 심각한"의 기준이 에러 개수가 아니라 심각도 가중치**라는 게 포인트입니다.

```ts
// backend/src/services/verification/severity.ts (전문)
// Severity weighting for "best candidate" selection in the repair loop.
//
// The loop ships its lowest-scoring (most-compilable) candidate when it degrades.
// Ranking by raw error COUNT can ship a state with one hard compile error over a
// state with two errors that still compile. Weighting compile-FATAL codes far
// above compile-but-degraded ones makes degrade pick the genuinely-better state.

import type { ValidationError } from './types';

// Codes whose generated Dart still COMPILES (degraded UI / runtime issue), so a
// residual one is far preferable to a hard compile error.
//   C5  → unknown widget renders SizedBox.shrink()
//   C6  → Expanded outside Flex is a layout/runtime issue, not a compile error
//   C8  → implausible prop value (already warning-severity, listed for safety)
const COMPILES_DEGRADED = new Set(['C5', 'C6', 'C8']);

const FATAL_WEIGHT = 100;
const DEGRADED_WEIGHT = 1;

/** Total severity weight of the error-level entries (lower = more shippable). */
export function severityScore(errors: ValidationError[]): number {
  let score = 0;
  for (const e of errors) {
    if (e.severity !== 'error') continue;
    score += COMPILES_DEGRADED.has(e.code) ? DEGRADED_WEIGHT : FATAL_WEIGHT;
  }
  return score;
}
```

루프 안에서 후보를 갱신하는 지점:

```ts
// closed-loop-orchestrator.ts:536-545
// Keep the most-compilable candidate by severity weight (compile-fatal
// errors outrank compile-but-degraded ones), so degrade never ships a
// worse-but-fewer-errors state.
const curScore = severityScore(verifyResult.errors);
if (curScore < bestScore) {
  bestAppState = appState;
  bestCode = code;
  bestErrors = verifyResult.errors;
  bestScore = curScore;
}
```

> 100 대 1 가중치라, **하드 컴파일 에러 1개 > 컴파일되는 에러 99개**입니다. 개수로 줄 세우면 안 되는 이유가 주석에 그대로 적혀 있습니다.

### 결정 3 — Critic의 판정은 모델이 아니라 코드가 내린다

```ts
// backend/src/services/agents/critic-agent.ts:1-9
// §6 — CriticAgent: intent fidelity scoring, post-VERIFY.
// Runs ONLY after VERIFY.ok===true. Never blocks a passing verification.
// Deterministic recommendation: model proposes scores/features; code decides the outcome.

import { BaseAgent } from './base-agent';
import type { CriticInput, CriticVerdict, CriticRecommendation } from '../verification/types';

const PASS_THRESHOLD = 85;
const WARN_THRESHOLD = 65;
```

```ts
// critic-agent.ts:101-124
// §6.3 — deterministic recommendation override (model proposes; code decides)
const coreMissing = ((raw.missingFeatures ?? []) as any[])
  .filter(f => f.severity === 'core').length;
const score: number = typeof raw.fidelityScore === 'number' ? raw.fidelityScore : 0;

let recommendation: CriticRecommendation;
if (coreMissing === 0 && score >= PASS_THRESHOLD) {
  recommendation = 'pass';
} else if (coreMissing === 0 && score >= WARN_THRESHOLD) {
  recommendation = 'warn';
} else if (coreMissing >= 1 && input.attempt === 0) {
  recommendation = 'reloop';
} else {
  recommendation = 'warn';   // reloop budget spent
}

return {
  fidelityScore: score,
  recommendation,
  missingFeatures: raw.missingFeatures ?? [],
  extraFeatures: raw.extraFeatures ?? [],
  summary: raw.summary ?? '',
  reloopFeedback: recommendation === 'reloop' ? (raw.reloopFeedback ?? '') : undefined,
};
```

**LLM은 `fidelityScore`와 `missingFeatures`만 제안하고, `recommendation`은 이 if/else가 결정합니다.** 모델이 "reloop 해줘"라고 우겨도 무시됩니다.

reloop이 2회 이상 불가능한 이유가 **두 겹**입니다 — 규칙 자체가 `input.attempt === 0`을 요구하고(`:111`), 오케스트레이터도 별도로 막습니다:

```ts
// closed-loop-orchestrator.ts:825
if (verdict.recommendation === 'reloop' && criticAttempt < MAX_CRITIC_RELOOPS) {
```

프롬프트에도 한 번 더 박아둡니다:

```ts
// critic-agent.ts:74-76
const reloopNote = input.attempt > 0
  ? ' A reloop was already attempted — your recommendation cannot be "reloop" again.'
  : '';
```

---

## 4. 예상 꼬리질문 5개 + 코드 근거

### Q1. "Repair가 2번 다 실패하면 어떻게 됩니까?"

`for` 루프가 `MAX_REPAIRS`(=2)를 다 쓰고 빠져나오면 마지막 줄에서 degrade합니다.

```ts
// closed-loop-orchestrator.ts:546-551
  }   // ← for 루프 끝

  return this.doDegradeFull(
    bestAppState, bestCode, bestErrors, prepResult, currentState, 'budget_exhausted', attempts,
  );
}
```

`doDegradeFull`(§3-결정2에 전문)이 `currentState` 유무로 갈립니다.

**(a) 이전 상태가 있으면 — 그대로 되돌림**

```ts
// closed-loop-orchestrator.ts:926-944
private degradePrior(
  priorState: AppState,
  prepResult: PrepareResult | undefined,
  reason: string,
  attempts: AttemptRecord[],
): LoopResult {
  const snap = prepResult?.registrySnapshot ?? widgetRegistry.cloneDefinitions();
  const code = this.codeGenerator.generate(priorState, snap);   // 이전 상태로 코드 재생성
  return {
    appState: priorState, code,
    outcome: 'degrade-prior',
    finalState: 'DEGRADED',
    verified: false,
    degraded: true,
    degradeReason: reason,
    warnings: [D0_WARNING],
    attempts,
  };
}
```

**(b) 없으면 — 최선 후보를 내보내되 실패를 숨기지 않음**

```ts
// closed-loop-orchestrator.ts:946-963
private degrade(
  appState: AppState,
  code: string,
  errors: ValidationError[],
  reason: string,
  attempts: AttemptRecord[],
): LoopResult {
  return {
    appState, code,
    outcome: 'degrade',
    finalState: 'DEGRADED',
    verified: false,
    degraded: true,
    degradeReason: reason,
    warnings: [D0_WARNING, ...errors],   // ← 남은 에러 전부 노출
    attempts,
  };
}
```

`D0` 경고의 실체:

```ts
// closed-loop-orchestrator.ts:968-973
const D0_WARNING: ValidationError = {
  code: 'D0',
  severity: 'warning',
  message: 'This response was degraded; the displayed app may not reflect your latest request.',
  source: 'orchestrator',
};
```

**그리고 API 레이어가 세션 상태를 덮어쓰지 않습니다** — 실패한 생성이 기존 앱을 오염시키지 않는 지점:

```ts
// backend/src/routes/api.ts:64-67
// §4.3: degrade-prior means the prior state is already stored — do not overwrite.
if (result.outcome !== 'degrade-prior') {
  stateManager.setState(sessionId, result.appState);
}
```

### Q2. "Critic이 throw하면?"

**pass로 간주하고 성공 처리합니다 (fail-open).**

```ts
// closed-loop-orchestrator.ts:775-791
this.stageActive('critic', undefined, this.L.criticActive);
const criticT0 = Date.now();
let verdict: CriticVerdict;
try {
  verdict = await this.criticAgent.critique({
    originalPrompt: ctx.originalPrompt,
    enrichedPrompt: ctx.clarified.enrichedPrompt,
    intent: ctx.intent,
    factSheet: makeFactSheet(appState),
    codeSample: code,
    attempt: criticAttempt,
  });
} catch (e) {
  console.warn('[ClosedLoop] critic threw, treating as pass:', e);
  this.stageDone('critic', Date.now() - criticT0, this.L.criticSkip);
  return this.succeed(appState, code, warnings, attempts);
}
```

**설계 의도로 설명할 것**: Critic은 **품질 게이트지 정합성 게이트가 아닙니다.** 정합성은 이미 verify가 통과시킨 상태입니다 — critic은 `verifyResult.ok`인 경로에서만 호출됩니다(`:427`, `:515`). 파일 헤더에도 명시돼 있습니다:

```ts
// critic-agent.ts:2
// Runs ONLY after VERIFY.ok===true. Never blocks a passing verification.
```

즉 critic 인프라 장애 때문에 **이미 검증된 결과를 버리는 건 순손실**이라 fail-open을 택했습니다.

같은 사상이 reloop 실패에도 적용됩니다:

```ts
// closed-loop-orchestrator.ts:831-852
let reloopAppState: AppState;
try {
  reloopAppState = await this.generateForIntent(ctx, verdict.reloopFeedback);
} catch (e) {
  console.warn('[ClosedLoop] reloop generate threw, keeping current');
  return this.succeed(appState, code, warnings, attempts);          // 원본 유지
}

const reloopCode = this.codeGenerator.generate(reloopAppState, ctx.registrySnapshot);
const reResult = await this.runVerify(...);
attempts.push(makeAttemptRecord(attempts.length, 'repair', reResult, undefined, criticDurationMs));

if (reResult.ok) {
  return this.runCritic(reloopAppState, reloopCode, ctx, attempts, reResult.warnings, t0, criticAttempt + 1);
}
console.warn('[ClosedLoop] reloop failed verify — keeping original');
return this.succeed(appState, code, warnings, attempts);            // 원본 유지
```

> **reloop은 절대 상태를 악화시킬 수 없습니다.** 재생성 결과가 verify를 통과해야만 채택됩니다.

### Q3. "두 에이전트가 충돌하는 상태를 만들면 어떻게 됩니까?"

**충돌이 구조적으로 불가능하도록 필드 소유권을 나눴습니다.** 병렬로 도는 건 Structure와 Design뿐이고, 병합 지점에서 겹치는 필드가 없습니다.

```ts
// closed-loop-orchestrator.ts:256-274
const [structure, design] = await Promise.all([
  this.structureAgent.generate(enriched).then(r => { ... return r; }),
  this.designAgent.generate(clarified.designDirection || enriched).then(r => { ... return r; }),
]);

appState = AppStateSchema.parse({
  appName:    structure.appName,      // ← Structure 소유
  theme:      design.theme,           // ← Design 소유
  screens:    structure.screens,      // ← Structure 소유
  navigation: structure.navigation,   // ← Structure 소유
});
```

Design이 반환하는 것은 `theme` 하나뿐입니다:

```ts
// design-agent.ts:4 (인터페이스), :119 / :129 (메서드)
export interface DesignResult { theme: Theme; ... }
async generate(prompt: string): Promise<DesignResult>
async modify(prompt: string, currentTheme: Theme): Promise<DesignResult>
```

**병합이 last-write-wins 스프레드가 아니라 필드별 명시 지정**이고, 그 결과를 다시 Zod로 파싱합니다. 두 에이전트가 같은 필드를 다투는 상황 자체가 만들어지지 않습니다.

**한 단계 더** — modify 인텐트에서는 §1-5의 결정적 복원 로직이 Structure가 넘본 필드를 되돌립니다. 주석에 사고 시나리오가 그대로 적혀 있습니다(`:342-348`): Structure는 매 호출마다 `appName`/`navigation`을 새로 만들어내므로, "내용만 바꿔줘"에 앱 이름이 조용히 바뀌는 사고가 납니다. 그래서 baseState에서 복원합니다.

### Q4. "무한 루프는 어떻게 막습니까?"

가드 5종. 전부 `_runCore`(`:384-551`) 안에 있습니다.

**(a) wall_clock — 예산을 미리 빼고 선제 중단**

```ts
// closed-loop-orchestrator.ts:441-446
if (Date.now() - t0 + PER_REPAIR_BUDGET_MS > WALL_CLOCK_MS) {
  console.warn('[ClosedLoop] wall_clock — not enough budget for another repair');
  return this.doDegradeFull(
    bestAppState, bestCode, bestErrors, prepResult, currentState, 'wall_clock', attempts,
  );
}
```

> 30초 타임아웃이 아니라 **9초 예산을 미리 빼고 판단**합니다. 수리를 시작해놓고 중간에 잘리는 게 아니라, 끝낼 수 없으면 아예 시작하지 않습니다.

**(b) unrepairable — Repair가 스스로 포기 선언**

```ts
// closed-loop-orchestrator.ts:467-481
if (repairResult.unrepairable) {
  console.warn('[ClosedLoop] unrepairable');
  const last = attempts[attempts.length - 1];
  last.repair = {
    unrepairable: true,
    repairNotes: repairResult.repairNotes,
    patchesApplied: 0,
    patchesDropped: 0,
  };
  const repairDuration = Date.now() - tRepair;
  this.emitRepair(repairAttempt, true, 0, 0, issuesBefore, issuesBefore, repairDuration);
  return this.doDegradeFull(
    bestAppState, bestCode, bestErrors, prepResult, currentState, 'unrepairable', attempts,
  );
}
```

**(c) no_progress / oscillation**

```ts
// closed-loop-orchestrator.ts:518-534
const curKey = msKey(verifyResult.errors);

if (curKey === prevKey) {
  console.warn('[ClosedLoop] no_progress');
  return this.doDegradeFull(
    bestAppState, bestCode, bestErrors, prepResult, currentState, 'no_progress', attempts,
  );
}
if (seen.has(curKey)) {
  console.warn('[ClosedLoop] oscillation');
  return this.doDegradeFull(
    bestAppState, bestCode, bestErrors, prepResult, currentState, 'oscillation', attempts,
  );
}

seen.add(curKey);
prevKey = curKey;
```

**(d) budget_exhausted** — Q1 참조 (`:548`)

**핵심은 `msKey` — 위치 인식 멀티셋**

```ts
// closed-loop-orchestrator.ts:39-49
// ── Oscillation guard — §3.2 (location-aware) ────────────────────────────────

function msKey(errors: ValidationError[]): string {
  const freq: Record<string, number> = {};
  for (const e of errors) {
    if (e.severity !== 'error') continue;
    const id = `${e.code}@${e.location?.nodePath ?? ''}`;
    freq[id] = (freq[id] ?? 0) + 1;
  }
  return Object.keys(freq).sort().map(k => `${k}:${freq[k]}`).join('|');
}
```

에러를 개수로 비교하지 않고 `코드@nodePath` 빈도 멀티셋을 정렬 문자열로 만듭니다. 그래서:
- "에러 3개 → **다른** 에러 3개" = 진전으로 인정 (계속 진행)
- "**같은 위치의 같은** 에러 3개" = 정체로 판정 (`no_progress`)
- "A상태 → B상태 → **다시 A상태**" = 진동으로 판정 (`oscillation`, `seen` 집합이 기억)

| 가드 | 조건 | 위치 |
|---|---|---|
| `wall_clock` | `Date.now() - t0 + PER_REPAIR_BUDGET_MS > WALL_CLOCK_MS` | `:441-446` |
| `unrepairable` | Repair가 논리적 모순 선언 | `:467-481` |
| `no_progress` | `curKey === prevKey` | `:520-525` |
| `oscillation` | `seen.has(curKey)` | `:526-531` |
| `budget_exhausted` | 루프가 `MAX_REPAIRS`회 소진 | `:548-550` |

### Q5. "prior-state fallback은 항상 됩니까?"

**아니오. `currentState`가 있을 때만입니다.** 두 군데 모두 같은 조건입니다.

**(a) 루프 내부 degrade** — `doDegradeFull :908`의 `if (currentState)` (Q1에 전문)

**(b) 생성 단계 throw** — 되돌릴 게 없으면 **예외를 그대로 던집니다**

```ts
// closed-loop-orchestrator.ts:975-998
function handleGenerationThrow(
  err: unknown,
  currentState: AppState | undefined,
  codeGenerator: CodeGenerator,
  prepResult?: PrepareResult,
): LoopResult {
  const degradable = currentState != null;          // ← 여기가 조건
  if (degradable) {
    const reason = err instanceof StructureEmptyError ? 'structure_empty' : 'degrade-prior';
    const snap = prepResult?.registrySnapshot ?? widgetRegistry.cloneDefinitions();
    return {
      appState: currentState,
      code: codeGenerator.generate(currentState, snap),
      outcome: 'degrade-prior',
      finalState: 'DEGRADED',
      verified: false,
      degraded: true,
      degradeReason: reason,
      warnings: [D0_WARNING],
      attempts: [],
    };
  }
  throw err;                                        // ← prior 없으면 그대로 전파
}
```

그 예외가 500으로 변환되는 지점:

```ts
// backend/src/routes/api.ts:126-129
} catch (err: any) {
  console.error('Generate error:', err);
  res.status(500).json({ error: err.message || '서버 내부 오류가 발생했습니다' });
}
```

**즉 최초 생성(첫 프롬프트)에서 생성 단계가 throw하면 500이 나갑니다.** 한계로 인정하고 이렇게 설명하세요 — "빈 앱 shell로 후퇴시키는 선택지도 있었지만, 사용자가 요청한 적 없는 가짜 앱을 보여주는 것보다 실패를 드러내는 쪽을 택했습니다."

---

## 5. 프리뷰 = DartPad (확인됨)

```tsx
// frontend/src/components/DeviceFrame.tsx:12
const DARTPAD_URL = 'https://dartpad.dev/embed-flutter.html?theme=dark&split=0&run=false';
```

```tsx
// DeviceFrame.tsx:120-128
<iframe
  ref={iframeRef}
  src={DARTPAD_URL}
  onLoad={handleIframeLoad}
  className="device-frame__iframe"
  allow="clipboard-write"
  sandbox="allow-scripts allow-same-origin allow-popups allow-forms"
  title={L.device.iframeTitle}
/>
```

```tsx
// DeviceFrame.tsx:57-64
const handleOpenDartPad = () => {
  const target = lastGoodCodeRef.current || code || '';
  if (!target) return;
  window.open(
    `https://dartpad.dev/?sample=flutter&code=${encodeURIComponent(target)}`,
    '_blank'
  );
};
```

- 별도 컴포넌트도 존재: `frontend/src/components/DartPadEmbed.tsx:13`, `:44`
- 탭 위치: `frontend/src/App.tsx:144` 주석 — `{/* Preview tab — Device Frame + DartPad */}`

**로컬 Flutter 툴체인 없이 브라우저에서 실행**됩니다.

> ⚠️ URL의 `run=false`는 **자동 실행을 끈다**는 뜻입니다. "자동으로 돌아간다"고 말하지 마세요.
> 참고로 `lastGoodCodeRef`를 쓰는 걸 보면 재생성 중에도 직전 정상 코드를 유지하는 처리가 있습니다(`:58`).

---

## 6. 정직성 경계 — 반드시 지킬 것

### 6-1. 이 문서의 main은 "오늘 머지된 main"이다

조사 시작 시점 상태:

```
$ git branch --show-current
closed-loop-hardening              ← main이 아니었음

$ git status --porcelain
(비어 있음 — 워킹트리는 깨끗)

$ git rev-list --left-right --count main...HEAD
0	19                             ← main에 없는 커밋 19개
```

사용자 판단으로 fast-forward 머지 실행:

```
$ git switch main && git merge --ff-only closed-loop-hardening
Updating 65611ff..6aa5ba9
Fast-forward
 70 files changed, 9193 insertions(+), 1223 deletions(-)
```

- **push 하지 않음.** 로컬 `main`이 `origin/main`보다 19 앞서 있음
- 되돌리려면: `git reset --hard 65611ff`

면접에서 레포를 열 때 **띄우는 브랜치가 `main`(=`6aa5ba9`)인지 확인**하세요. `origin/main`(예: GitHub 링크)을 보여주면 이 문서 내용이 **거기엔 없습니다.** 머지된 19개 커밋에 descriptor 엔진, learning gate, Phase 5, SSE 파이프라인, 테스트 증가분이 전부 들어 있습니다.

### 6-2. 에이전트는 6개가 아니라 7개다 (그리고 `Orchestrator`는 살아 있다)

**확인된 에이전트 클래스 7개** (전부 `backend/src/services/agents/`):

| # | 클래스 | 파일:라인 | 표준 경로에서 실행? |
|---|---|---|---|
| 1 | `ClarifierAgent` | `clarifier-agent.ts` | ✅ 항상 |
| 2 | `WidgetExtenderAgent` | `widget-extender-agent.ts:73` | ✅ 항상 |
| 3 | `StructureAgent` | `structure-agent.ts:252` | ✅ 인텐트에 따라 |
| 4 | `DesignAgent` | `design-agent.ts:118` | ✅ 인텐트에 따라 |
| 5 | `RepairAgent` | `repair-agent.ts:110` | ✅ 검증 실패 시 |
| 6 | `CriticAgent` | `critic-agent.ts` | ✅ 검증 통과 시 |
| 7 | **`PlannerAgent`** | `planner-agent.ts` (256줄) | ❌ **Phase 5 전용** |

`PlannerAgent`는 인스턴스화는 항상 되지만(`closed-loop-orchestrator.ts:97`), 실행되려면 **세 조건이 모두** 참이어야 합니다:

```ts
// closed-loop-orchestrator.ts:395-398
const FEATURE_PHASE5 = process.env.FLOWCRAFT_PHASE5 === '1' && this.remoteAnalyzer.isAvailable();
if (FEATURE_PHASE5 && prepResult.intent === 'create') {
  return this.runPhase5(prompt, currentState, prepResult, t0);
}
```

`isAvailable()`은 `DART_SERVICES_URL`이 없으면 false이므로(§3-5), **기본 실행에서 Planner는 절대 안 돕니다.** "에이전트 6개"라고 말해도 되지만, 물어보면 "7번째는 플래그 뒤에 있다"고 답하세요.

---

**`Orchestrator` 클래스 — "레거시"라고만 말하면 부정확합니다.**

여전히 라우터에 연결돼 있고 실행될 수 있습니다:

```ts
// backend/src/routes/api.ts:2, 28-30
import { Orchestrator } from '../services/agents/orchestrator';
...
function getOrchestrator(): Orchestrator {
  return new Orchestrator(getApiKey());
}
```

```ts
// api.ts:55-58, 105-107
// Phase 3: enforce mode uses closed-loop orchestrator.
if (mode === 'enforce') {
  const loopOrch = getClosedLoopOrchestrator(lang);
  const result = await loopOrch.run(prompt, currentState ?? undefined);
  ...
}

// shadow / off — use original orchestrator.
const orchestrator = getOrchestrator();
const { appState: newState } = await orchestrator.process(prompt, currentState);
```

**그리고 기본값이 `off`입니다:**

```ts
// backend/src/services/verification/shadow-verifier.ts:16-21
export function getVerifyMode(): VerifyMode {
  const v = (process.env.VERIFY_MODE ?? '').toLowerCase();
  if (v === 'shadow') return 'shadow';
  if (v === 'enforce') return 'enforce';
  return 'off';                                  // ← 환경변수 없으면 여기
}
```

이 경로에는 **verify도 repair도 critic도 없습니다:**

```ts
// backend/src/services/agents/orchestrator.ts:22-46 (전체 흐름)
async process(prompt: string, currentState?: AppState): Promise<{...}> {
  // 1. Clarify + Classify intent (single LLM call)
  const clarified = await this.clarifier.clarify(prompt, currentState);
  const intent = clarified.intent;

  // 2. Extend: ensure all required widgets exist in registry
  const added = await this.widgetExtender.ensureWidgets(clarified.requiredWidgets);

  // 3. Execute agents based on intent
  let appState: AppState;
  switch (intent) {
    case 'create': {
      const [structure, design] = await Promise.all([...]);
      appState = this.merge(structure, design);
      break;
    }
    ...
  }
  return { appState, intent, clarified };        // ← 끝. 검증 없음
}
```

**다만 프론트엔드는 SSE 경로를 먼저 시도합니다:**

```tsx
// frontend/src/App.tsx:50-57
// Phase 2: try SSE stream first; fall back to single-shot + replay
let result;
try {
  result = await generateStream(prompt, sessionId, emitEvent, lang);
} catch (sseErr) {
  console.warn('[App] SSE failed, falling back to single-shot:', sseErr);
  result = await generateFromPrompt(prompt, sessionId, lang);
}
```

그리고 그 SSE 엔드포인트는 `VERIFY_MODE`와 **무관하게 항상** 닫힌 루프를 씁니다:

```ts
// api.ts:136-137 (docstring) + :164
 * Falls back to enforce-mode behavior regardless of VERIFY_MODE
 * (callers that need non-SSE output use POST /api/generate instead).
...
const loopOrch = new ClosedLoopOrchestrator(getApiKey(), write, resolveLang(lang));
```

> **정확한 한 문장**: "UI에서 쓰는 스트리밍 경로(`/api/generate/stream`)는 항상 닫힌 루프를 탄다. 비스트리밍 `POST /api/generate`는 `VERIFY_MODE=enforce`일 때만 닫힌 루프를 타고, 기본값 `off`에서는 구 `Orchestrator`로 빠진다."
>
> `backend/.env`에는 `OPENAI_API_KEY`만 있고 `VERIFY_MODE`는 설정돼 있지 않습니다. **데모 전에 `VERIFY_MODE=enforce`를 걸어두는 걸 권합니다** — SSE가 실패해 폴백되면 검증 없는 경로로 조용히 빠지기 때문입니다.

### 6-3. 이력서의 구 에이전트명 ↔ 현재 코드

이력서에 **Orchestrator, Planning, UI, Logic, Diff, Stability**로 적혀 있다면, 현재 코드와 이름이 일치하는 것은 **하나도 없습니다.** 먼저 인정하고 매핑을 제시하세요.

| 이력서 이름 | 현재 코드 | 근거 |
|---|---|---|
| Orchestrator | `ClosedLoopOrchestrator` (구 `Orchestrator`도 잔존) | `closed-loop-orchestrator.ts:72` / `orchestrator.ts:9` |
| Planning | `ClarifierAgent` (인텐트 분류 + 프롬프트 보강). 다중 화면 분할은 `PlannerAgent` | `clarifier-agent.ts:5` / `planner-agent.ts` |
| UI | `DesignAgent` — **theme만** 담당 | `design-agent.ts:118`, 병합 `:270` |
| Logic | `StructureAgent` — 화면/상태/액션 | `structure-agent.ts:252` (376줄) |
| Diff | **에이전트 아님.** 순수 함수로 강등 | `appstate-differ.ts:47` / `change-explainer.ts:122` |
| Stability | **에이전트 아님.** 검증+수리 루프 전체가 그 역할 | `static-validator.ts`, `composite-verifier.ts`, 루프 `:440-546` |

Diff가 LLM 없는 순수 함수라는 증거:

```ts
// backend/src/services/appstate-differ.ts:47-59
export function diffAppState(
  oldState: AppState | undefined,
  newState: AppState
): ChangeReport {
  if (!oldState) {
    return {
      isNewApp: true,
      themeChanges: [],
      screensAdded: newState.screens.map(summarizeScreen),
      screensRemoved: [],
      screensModified: [],
    };
  }
```

```ts
// backend/src/services/change-explainer.ts:122-129
export function explainChanges(report: ChangeReport, appName: string, lang: Lang = 'ko'): Changelog {
  const s = STRINGS[lang] ?? STRINGS.ko;
  if (report.isNewApp) {
    return explainNewApp(report, appName, s);
  }
  return explainModification(report, appName, s);
}
```

> **강점으로 프레이밍하는 법**: "초기엔 관심사마다 에이전트를 하나씩 뒀는데, 만들다 보니 Diff와 Stability는 **LLM이 필요 없는 일**이었습니다. 결정적 코드로 내리니 테스트 가능해졌고, 남은 에이전트는 진짜 판단이 필요한 곳에만 뒀습니다." — 위 두 함수에 API 호출이 한 줄도 없다는 게 근거입니다.

### 6-4. 말하면 안 되는 것 (근거 없음)

- ❌ **"컴파일 성공률 N%" / "에러 N% 감소"** — 측정 결과가 레포에 없음. **확인 안 됨.**
- ❌ **"생성된 앱이 항상 컴파일된다"** — 기본 실행에서 Layer B(실제 `dart analyze`)가 꺼져 있음(§3-5). 보장 범위는 "23개 정적 검사 + Zod 스키마 통과"까지.
- ❌ **"DartPad에서 자동 실행된다"** — 임베드 URL이 `run=false` (§5).
- ❌ 사용자 수, 응답 시간 벤치마크 — **확인 안 됨.**
- ⚠️ **"테스트 252개"** — 맞지만 **전부 백엔드**입니다. 프론트엔드 테스트는 **확인 안 됨** (`frontend/`에 테스트 러너 설정 없음).
- ⚠️ **static-validator.ts 헤더 주석이 낡음** (C14까지라고 적혀 있으나 실제 C21까지). 파일 열면 바로 보이니 먼저 짚으세요.

---

## 7. 화면공유 안전 점검 (실행 완료)

| 점검 | 결과 |
|---|---|
| `backend/.env`가 git에 추적되는가 | ✅ **추적 안 됨** (`git ls-files --error-unmatch` 실패) |
| `.gitignore`에 `.env` 포함 | ✅ `.gitignore:3` |
| `.env`에 들어 있는 키 | `OPENAI_API_KEY` **1개뿐** |
| 추적된 소스에 하드코딩된 키 (`sk-…`, `AKIA…`, `ghp_…`) | ✅ **0건** (`git grep` 결과 없음) |
| 워킹트리 상태 | 깨끗 |

```
// .gitignore:1-5
node_modules/
dist/
.env
*.log
.DS_Store
```

**그래도 공유 전에 할 것:**
1. `backend/.env`를 **에디터 탭에서 닫아두세요.** 파일은 로컬에 실재하고 실키가 들어 있습니다.
2. 터미널 스크롤백에 키가 찍혀 있지 않은지 확인 (`npm run dev` 로그에 키를 찍는지는 **확인 안 됨**).
3. 데모하면 API 비용 발생. 모델은 `gpt-4o-mini` 기준:
   ```ts
   // repair-agent.ts:142
   { model: 'gpt-4o-mini', fallbackModel: 'gpt-4o', maxRetries: 1, temperature: 0.05 },
   // critic-agent.ts:98
   { model: 'gpt-4o-mini', maxRetries: 1, temperature: 0 },
   ```

---

## 8. 1분 치트시트

```
캡 상수      MAX_REPAIRS=2  MAX_CRITIC_RELOOPS=1  WALL_CLOCK=30s  PER_REPAIR=9s
             → closed-loop-orchestrator.ts:34-37

순서         clarify(:212) → extend(:219) → [structure ∥ design](:256) → merge(:269)
             → codegen(:414) → verify(:420) → repair×2(:440) → critic(:762)

가드         wall_clock(:441)  unrepairable(:467)  no_progress(:520)
             oscillation(:526)  budget_exhausted(:548)   ※ msKey(:41) 위치 인식

후퇴         prior 있을 때만 degradePrior(:908). 없으면 best-candidate degrade(:946).
             severityScore: FATAL=100 / DEGRADED=1 (severity.ts)
             생성 throw + prior 없음 → 그대로 500 (:997 → api.ts:128)

Critic       모델은 점수만 제안, 판정은 코드 (critic-agent.ts:106-115)
             PASS≥85 / WARN≥65 / reloop은 attempt==0일 때만
             throw → pass 취급 (orchestrator :787)

검사 코드    23개 리터럴 / C1–C21 계열 — static-validator.ts (헤더 주석은 낡음)
위젯 어휘    24 = imperative 17 + template 7 — widget-descriptors.ts
테스트       252개, 251 pass, 0 fail, 1 skip — npm test (jest 아님)
프리뷰       DartPad iframe, run=false — DeviceFrame.tsx:12

함정         에이전트 7개(Planner는 플래그 뒤). Orchestrator 살아있음
             (VERIFY_MODE 기본 off → /api/generate는 구 경로).
             main은 오늘 ff-머지됨, origin/main엔 없음.
```
