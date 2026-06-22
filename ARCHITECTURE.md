# FlowCraft 아키텍처 문서

> 자연어로 앱을 설명하면 Flutter 코드를 자동 생성하고, **검증하고, 스스로 고치는** AI 기반 앱 빌더

---

## 목차

1. [핵심 아이디어](#1-핵심-아이디어)
2. [시스템 전체 구조](#2-시스템-전체-구조)
3. [데이터 흐름 상세](#3-데이터-흐름-상세)
4. [AppState: 단일 진실 원천](#4-appstate-단일-진실-원천)
5. [멀티 에이전트 + 폐루프 오케스트레이션](#5-멀티-에이전트--폐루프-오케스트레이션)
6. [코드 생성기와 디스크립터 엔진](#6-코드-생성기와-디스크립터-엔진)
7. [위젯 레지스트리와 런타임 학습](#7-위젯-레지스트리와-런타임-학습)
8. [검증: Layer A / Layer B와 보증의 경계](#8-검증-layer-a--layer-b와-보증의-경계)
9. [프론트엔드](#9-프론트엔드)
10. [디렉터리 구조](#10-디렉터리-구조)
11. [핵심 설계 원칙](#11-핵심-설계-원칙)

---

## 1. 핵심 아이디어

FlowCraft의 가장 중요한 설계 원칙은 두 문장으로 요약됩니다:

> **① AI는 절대 코드를 직접 생성하지 않는다. AI는 구조화된 JSON 모델(AppState)만 생성하고, 코드는 결정론적 코드 생성기가 만든다.**
>
> **② 생성된 모든 앱은 전달 전에 검증되고, 오류가 있으면 자동으로 수리(repair)된다.**

①이 존재하는 이유:

| AI가 코드를 직접 생성하면 | AppState를 거치면 |
|---|---|
| 매번 다른 코드가 나옴 | 같은 AppState → 항상 같은 코드 (순수 함수) |
| 문법 오류 빈발 | 코드 생성기가 보장하는 정상 문법 |
| 부분 수정이 불가능 | 구조/디자인 별도 수정 가능 |
| 디버깅 어려움 | JSON을 보면 문제를 즉시 파악 |

②는 ①만으로 부족한 부분을 메웁니다. AppState가 스키마상 올바르더라도 *의미상* 깨진 코드(미선언 변수 바인딩, 잘못된 위젯 중첩, 끊긴 내비게이션 등)를 만들 수 있기 때문에, 코드 생성 뒤 **정적 검증기(StaticValidator)**가 이를 잡고 **RepairAgent**가 자동 수리합니다.

```
┌─────────────┐     ┌────────────┐     ┌─────────────┐     ┌────────────┐
│  사용자 입력  │───▶│ AI Agents   │───▶│   AppState   │───▶│ CodeGen    │
│ "투두앱 만들어"│     │ (JSON 생성)  │     │  (JSON 모델) │     │(결정론적변환)│
└─────────────┘     └────────────┘     └─────────────┘     └─────┬──────┘
                                                                  ▼
        SUCCESS ◀── 통과 ──┐                              ┌──────────────┐
                          │                              │   Verify     │
        DEGRADE ◀─ 수리실패 ─┤◀── RepairAgent ◀── 오류 ──── │ (Layer A/B)  │
                          │   (AppState 패치, 최대 2회)      └──────────────┘
                  Critic 평가(통과 후)
```

---

## 2. 시스템 전체 구조

```
┌──────────────────────────────────────────────────────────────────────┐
│                      Frontend (React + Vite + TS)                     │
│  ChatPanel · PipelineSpine(Activity) · WorkspaceTabs(Activity/        │
│  Preview/Code/State) · DeviceFrame · DartPadEmbed · LanguageToggle    │
│       │   POST /api/generate/stream (SSE) ─ 또는 ─ POST /api/generate  │
└───────┼──────────────────────────────────────────────────────────────┘
        ▼
┌──────────────────────────────────────────────────────────────────────┐
│                      Backend (Node.js + Express)                      │
│                                                                       │
│  ┌──────────────── ClosedLoopOrchestrator ────────────────────────┐   │
│  │  prepare()                                                      │   │
│  │   ① Clarifier ─▶ intent 분류 + 프롬프트 보강 + 필요 위젯 목록     │   │
│  │   ② WidgetExtender ─▶ 미지 위젯을 학습 게이트로 검증 후 스테이징   │   │
│  │  generateForIntent()                                            │   │
│  │   ③ Structure ∥ ④ Design ─▶ (병렬) 화면/상태/액션 + 테마        │   │
│  │      = AppState  (modify 시 appName/navigation 보존)             │   │
│  │  ───── 폐루프 ─────────────────────────────────────────────     │   │
│  │   ⑤ CodeGenerator ─▶ main.dart                                  │   │
│  │   ⑥ Verify (CompositeVerifier: Layer A 항상 + Layer B 가능 시)   │   │
│  │   ⑦ 오류 → RepairAgent (AppState 패치) → 재검증  (최대 2회)       │   │
│  │      진동/무진전/시간초과 → 가장 컴파일 가능한 후보로 DEGRADE      │   │
│  │   ⑧ 통과 → CriticAgent (의도충실도 점수, 최대 1회 재생성)         │   │
│  └─────────────────────────────────────────────────────────────────┘  │
│         │                          │                    │              │
│   AppStateDiffer            ChangeExplainer        LoopTelemetry       │
│   (이전↔현재)              (변경→Changelog)        (degrade/repair율)   │
└───────┼───────────────────────────────────────────────────────────────┘
        ▼
 { appState, code, changelog, fidelity, finalState, degraded, attempts[] }
  + SSE 경로에서는 단계마다 PipelineEvent 스트리밍
```

핵심 차이(구버전 대비): 파이프라인은 `{appState, code, changelog}`에서 끝나지 않고 **검증 → 수리 → 비평(critic) → 성공/저하(degrade)** 폐루프를 돈 뒤에야 응답합니다. 응답에는 `fidelity`(의도충실도), `finalState`(`SUCCESS`/`DEGRADED`), `attempts[]`(시도별 오류코드) 등 루프 결과가 포함됩니다.

---

## 3. 데이터 흐름 상세

"할 일 목록이 있는 투두 앱 만들어줘"의 전체 흐름:

### Step 1 · 요청

```
POST /api/generate/stream   (기본, SSE 스트리밍)
Body: { "prompt": "할 일 목록이 있는 투두 앱 만들어줘", "sessionId": null, "lang": "ko" }
```

### Step 2 · prepare(): Clarify + Extend

```
① Clarifier (gpt-4o-mini)
   → { intent: "create",
       enrichedPrompt: "...newTask(string), tasks(itemList) 변수 필요...",
       designDirection: "깔끔하고 모던, 밝은 테마",
       requiredWidgets: [] }
② WidgetExtender
   requiredWidgets가 비어있으므로 스킵
   (있었다면: 정의 생성 → runLearningGate 통과 시에만 in-memory 스테이징)
```

### Step 3 · generateForIntent(): Structure ∥ Design

```
③ Structure (gpt-4o)  ∥  ④ Design (gpt-4o-mini)     ← intent=create면 병렬
   Structure → { appName, screens[], navigation }
   Design    → { theme }
   두 결과를 결정론적으로 병합 → AppState
   (modify 계열이면 baseState의 appName/navigation을 복원해 정체성 보존)
```

### Step 4 · 폐루프: CodeGen → Verify → Repair → Critic

```
⑤ CodeGenerator.generate(appState) → main.dart (문자열)
⑥ CompositeVerifier.verify(appState)
      Layer A(StaticValidator)는 항상 실행 → C1–C21 검사
      Layer B(RemoteAnalyzer)는 DART_SERVICES_URL 설정 시에만 실제 dart analyze
⑦ 오류가 있으면 RepairAgent가 AppState에 JSON 패치 → 재검증 (최대 2회)
      같은 오류 반복(무진전)·왕복(진동)·시간초과 시 가장 컴파일 가능한 후보로 DEGRADE
⑧ 검증 통과 후 CriticAgent가 의도충실도(0–100) 채점
      핵심 기능 누락 시 1회 재생성(reloop), 통과/경고면 그대로 SUCCESS
```

### Step 5 · Changelog + 응답

```
diffAppState(이전, 현재) → ChangeReport
explainChanges(ChangeReport) → Changelog (summary / changes / usageTips, lang에 맞춰 현지화)
```

```json
{
  "sessionId": "abc12345",
  "appState": { ... },
  "code": "import 'package:flutter/material.dart';\n...",
  "changelog": { "summary": "...", "changes": [...], "usageTips": [...] },
  "fidelity": 92,
  "finalState": "SUCCESS",
  "degraded": false,
  "degradeReason": null,
  "attempts": [ { "attempt": 0, "source": "initial", "ok": true, "errorCodes": [], "durationMs": 120 } ]
}
```

SSE 경로(`/api/generate/stream`)에서는 각 단계가 `PipelineEvent`로 실시간 스트리밍되어 Activity 탭에 에이전트별 추론·결정이 표시되고, 마지막에 위 `result`가 전달됩니다.

---

## 4. AppState: 단일 진실 원천

AppState는 앱의 **모든 것**을 표현하는 JSON 모델입니다(`models/appstate.ts`의 Zod 스키마). AI가 생성하는 것도 이것이고, 코드 생성기가 읽는 것도, 검증기가 검사하는 것도 이것입니다.

### 전체 구조

```
AppState
├── appName: string
├── theme            ← 색상, brightness, 타이포그래피, 컴포넌트별 테마(appBar/card/button/input/text)
├── screens: Screen[]
│   └── Screen { id, name(PascalCase=Dart 클래스명), route, appBar?, body:WidgetNode,
│                fab?, screenState?:{ variables: StateVariable[] } }
└── navigation { type:"stack"|"bottomNav"|"tabs", initialRoute, bottomNavItems? }
```

### WidgetNode (재귀 구조)

```
WidgetNode { type: string, props: object, children?: WidgetNode[] }
```

`type`은 닫힌 enum이 아니라 문자열이며, **그 시점의 레지스트리 스냅샷에 존재하는 위젯**으로 LLM 프롬프트 스키마가 제한됩니다(§7). `props`는 위젯별 속성(예: `boundTo`, `content`, `options`, `validators`, `visibleWhen`, `action`)을 담습니다.

### StateVariable

```
StateVariable { name, type:"string"|"int"|"double"|"bool"|"stringList"|"itemList",
                initialValue?(시드 리터럴 허용), itemFields?:[{name,type}] }
```

### 지원 액션 목록 (13종)

액션 타입은 `ActionSchema` enum과 `codegen-shared/action-descriptors.ts`의 **단일 소스**(ACTION_DESCRIPTORS)로 정의됩니다.

| 액션 | 용도 | 주요 파라미터 |
|---|---|---|
| `addItem` | 리스트에 아이템 추가 | listName, itemTemplate, clearFields |
| `removeItem` | 리스트에서 아이템 삭제 | listName |
| `toggleItemField` | 아이템 필드 토글 | listName, fieldName |
| `increment` / `decrement` | 숫자 변수 ±1 | fieldName |
| `setValue` | 변수에 리터럴 대입 | fieldName, value |
| `clearField` | 변수 초기화 | fieldName |
| `navigate` / `pop` | 화면 이동 / 뒤로 | target / - |
| `showSnackBar` | 스낵바 표시 | message |
| `showDialog` | 다이얼로그 표시 | title, message |
| `submitForm` | 폼 검증 후 제출 | message |
| `none` | 동작 없음 | - |

각 디스크립터는 `emit` 종류(`inline` 클로저 / `handler` 명명 메서드 / `indexHandler` `(index)` / `none`)를 선언하며, `INDEX_REQUIRED`/핸들러 생성 여부가 여기서 파생됩니다.

---

## 5. 멀티 에이전트 + 폐루프 오케스트레이션

### 왜 나눴나?

단일 AI에게 모든 것을 맡기면 프롬프트가 비대해지고, "디자인만 변경" 요청에 구조까지 바뀌는 오류가 나며, 역할별 최적 모델을 쓸 수 없습니다. 분리하면 역할 집중으로 정확도가 오르고, "디자인만 변경" 시 Structure를 호출하지 않아 구조가 보존되며, 병렬 실행이 가능합니다.

### 에이전트

| 에이전트 | 모델 | 역할 |
|---|---|---|
| **ClarifierAgent** | gpt-4o-mini | intent(`create`/`modifyStructure`/`modifyDesign`/`modifyBoth`) 분류, 프롬프트 보강, 필요 위젯 목록 |
| **WidgetExtenderAgent** | gpt-4o-mini | 레지스트리에 없는 위젯의 정의 생성 → 학습 게이트(§7) 통과 시 스테이징 |
| **StructureAgent** | gpt-4o | 화면 구조, 상태 변수, 액션, 위젯 트리 생성 |
| **DesignAgent** | gpt-4o-mini | theme(색상/타이포/컴포넌트 테마)만 생성·수정 |
| **PlannerAgent** | gpt-4o | (Phase 5, 게이트) 다화면 요청을 세그먼트로 분해 + 내비 그래프 |
| **RepairAgent** | gpt-4o-mini → gpt-4o | 검증 오류를 고치는 JSON 패치 op 생성(2차 시도에 모델 상향) |
| **CriticAgent** | gpt-4o-mini | 검증 통과 후 의도충실도 채점, pass/warn/reloop 권고 |

모든 에이전트는 `BaseAgent`(구조화 function calling + 재시도 + 모델 폴백 + 검증 훅)를 상속합니다. **ClosedLoopOrchestrator**가 전체 폐루프를 조율하고 SSE로 `PipelineEvent`를 방출합니다. 공개 진입점은 `prepare()`(clarify+extend) → `generateForIntent()`(structure/design 병합) → `run()`(폐루프 전체)입니다.

### intent별 실행 흐름

```
create:          Clarifier → Extender → [Structure ∥ Design] → 폐루프
modifyStructure: Clarifier → Extender → Structure (기존 theme 유지) → 폐루프
modifyDesign:    Clarifier →            Design   (기존 screens 유지) → 폐루프
modifyBoth:      Clarifier → Extender → [Structure ∥ Design] → 폐루프
```

> 구버전 문서의 "MVP는 반드시 1개 화면, navigate 금지"는 더 이상 사실이 아닙니다. stack/bottomNav/tabs 내비게이션과 `navigate` 액션은 1급 기능이며(검증 코드 C16이 대상 해석을 보증), 다화면 분해는 PlannerAgent(Phase 5)가 담당합니다.

### 폐루프 보증 (요약)

- **최대 2회 수리** / **30초 벽시계 예산**(남은 시간 9초 미만이면 새 수리 시작 안 함)
- **진동·무진전 감지**: 오류 멀티셋(키 `code@nodePath`)이 반복/왕복하면 중단하고 DEGRADE
- **심각도 가중 최선 후보**: DEGRADE는 *가장 컴파일 가능한* 후보를 보냄(컴파일 치명 코드가 컴파일 가능-저하 코드보다 큰 가중). 절대 검증 실패한 진행 중 상태를 보내지 않음
- **degrade-prior**: 이전 유효 상태가 있고 생성이 실패하면 이전 상태를 그대로 반환(세션 상태 미덮어쓰기)
- 즉 응답이 `DEGRADED`여도 **항상 Layer-A 유효한 AppState**이며, 절대 조용한 실패가 아님

---

## 6. 코드 생성기와 디스크립터 엔진

### 역할

`CodeGenerator`는 AppState JSON을 입력받아 **항상 동일한** Flutter/Dart 코드를 출력하는 순수 TypeScript 로직입니다(AI 아님). 같은 AppState ⇒ 같은 `main.dart`.

### 위젯 디스패치: 단일 디스크립터 오라클

핵심 변경: 코드 생성기와 검증기는 **같은 `WidgetDescriptor`**(`codegen-shared/widget-descriptors.ts`의 `descriptorFor()`)를 통해 위젯을 디스패치합니다. 디스크립터 하나가 위젯의 **렌더 가능성, 바인딩 prop, `boundTo` 타입, emit 경로(명령형 vs 선언형)**를 결정하므로, 두 레이어가 한 위젯에 대해 의견이 갈릴 수 없습니다. 단일 property test(`descriptor-agreement.test.ts`)가 *LLM 어휘 == 디스크립터 집합 == 코드생성가능 == 검증수용*을 모든 위젯에 대해 고정합니다.

```
renderNode(node):
  descriptor = descriptorFor(node.type)        // 하드코딩 17종 ∪ 레지스트리 스냅샷
  if !descriptor      → SizedBox.shrink()       // (검증기는 이미 C5 발화)
  if emit == template → renderFromDefinition()   // 선언형 범용 렌더러
  else                → emitImperative()         // 손으로 짠 전용 에미터
```

### A. 명령형 에미터 (하드코딩 17종)

`text, button, textField, checkbox, switch, dropdown, radioGroup, listView, listTile, column, row, container, padding, sizedBox, card, center, expanded`

선언형 포맷으로 표현하기 어려운 불가피한 로직 때문에 손으로 유지합니다:
- `wText()`: `{{var}}`/`{{item.field}}` 바인딩, 조건부 스타일
- `wButton()`: variant(elevated/text/outlined/icon), ButtonStyle 병합
- `wTextField()`: 컨트롤러 + 타입별 파싱(int/double) + 폼 validator 체인
- `wListView()`: `ListView.builder` + itemBuilder + Dismissible
- `wFlex()`: Column/Row에서 자동 `Expanded` 래핑(`fixFlexChild`)

> `divider`는 하드코딩이 아니라 **레지스트리** 위젯입니다(구버전 문서의 오분류). `dropdown`/`radioGroup`은 하드코딩에 포함됩니다.

### B. 선언형 범용 렌더러 (레지스트리/학습 위젯)

`renderFromDefinition()`이 `WidgetDefinition`을 해석해 Dart를 생성합니다. 이 경로는 이제 하드코딩과 **표현력 parity**에 도달했습니다:
- **scalar props** — 타입별 변환(number/string/bool/color/icon/edgeInsets)
- **stateBinding** — 양방향 바인딩(예: Slider value/onChanged)
- **slots** — 자식 합성(`single`/`list`); 하드코딩 전용이던 children 래핑을 선언형으로
- **{{binding}} 보간** — string prop의 `{{var}}`를 `wText`와 **같은** `interpolateString()`으로 lower
- **events** — `action`/`onTap` 등 prop의 Action을 위젯 콜백으로(`actionExpression`)

```jsonc
// WidgetDefinition (slots/events 포함)
{ "name":"rating", "dartWidget":"RatingBar", "category":"input",
  "props":[{ "name":"max", "dartParam":"max", "type":"number", "optional":true }],
  "slots":[{ "name":"child", "dartParam":"child", "kind":"single" }],
  "events":[{ "name":"action", "dartParam":"onRatingUpdate" }],
  "stateBinding":{ "valueProp":"rating", "onChangedProp":"onRatingUpdate", "stateType":"double" } }
```

### 반응형 사이징

모든 크기는 `r()`로 화면 너비에 비례 스케일됩니다: `double r(double s) => s * MediaQuery.sizeOf(context).width / 375;` (기준 375px).

### 방어적 코드 생성

| 상황 | 방어 로직 |
|---|---|
| 빈 Card/Container | `Card()` / `Container()` |
| 빈 Expanded | `Expanded(child: SizedBox.shrink())` |
| Column 안의 ListView | 자동 `Expanded` 래핑 |
| Padding 안의 Expanded | `Expanded` 자동 제거 |
| int/double 변수에 TextField | `int.tryParse`/`double.tryParse` |
| `{{item}}` 바인딩 | 로컬 변수 `item`으로 변환 |

> 참고: 이 방어 로직은 *렌더링*을 견고하게 하지만 컴파일을 *증명*하지는 않습니다. 컴파일 보증의 정확한 경계는 §8을 참조하세요.

---

## 7. 위젯 레지스트리와 런타임 학습

### 개념

모든 위젯을 코드 생성기에 하드코딩하면 새 위젯마다 코드를 고쳐야 합니다. 레지스트리는 위젯 정의를 JSON으로 분리해 **새 위젯 추가 = 디스크립터 1개**가 되도록 합니다 — 코드생성 switch나 검증기 분기를 손대지 않습니다.

### 구조

```
widget-registry/
├── types.ts            ← WidgetDefinition / PropDefinition / SlotDefinition / EventDefinition
├── registry.json       ← 위젯 정의 저장소 (현재: image, icon, divider,
│                          circularProgressIndicator, linearProgressIndicator, spacer, slider)
├── registry-manager.ts ← 로드/스테이징/커밋/스냅샷
└── learning-gate.ts    ← 런타임 학습 위젯 검증 게이트
```

### WidgetDefinition 스키마

```typescript
interface WidgetDefinition {
  name: string;            // AppState 위젯 타입 (e.g. "slider")
  dartWidget: string;      // Flutter 클래스 (C11 안전 허용목록에 있어야 함)
  category: 'input'|'display'|'layout';
  props: PropDefinition[]; // { name, dartParam(""이면 positional), type, optional, defaultValue? }
  stateBinding?: { valueProp, onChangedProp, stateType };
  slots?:  SlotDefinition[];   // { name, dartParam, kind:'single'|'list' }   ← 자식 합성
  events?: EventDefinition[];  // { name, dartParam }                          ← Action 콜백
}
```

`descriptorFromRegistry()`가 이를 디스크립터로 들어올리면, 선언형 렌더러(§6.B)와 검증기(자식 재귀, 바인딩/`boundTo` 타입, C21 필수 prop 검사)가 **자동으로** 인식합니다.

### 런타임 학습 흐름과 게이트

```
① 사용자: "별점이 있는 앱 만들어줘"
② Clarifier: requiredWidgets: ["rating"]
③ WidgetExtender: 레지스트리에 없음 → AI에게 WidgetDefinition 생성 요청
④ runLearningGate(def):
     (a) 정적 감사  — C7(구조) + C11(허용목록)
     (b) probe      — 위젯을 실제로 쓰는 최소 앱을 합성해 검증기로 통과 확인
     통과해야만 widgetRegistry.stageDefinition(def)   ← in-memory만, 디스크 미기록
⑤ Structure Agent: 이제 "rating" 타입 사용 가능
⑥ CodeGenerator: renderFromDefinition()으로 생성
```

> 구버전 문서의 "registry.json에 영구 저장(영구)"은 사실이 아닙니다. 학습 위젯은 **게이트를 통과한 경우에만 in-memory로 스테이징**되며, 디스크 영속화(`commitDefinition`)는 별도 단계입니다. 이는 검증 안 된/포이즌 정의가 영구 오염되는 것을 막습니다.
>
> 주의: 학습 게이트의 probe는 현재 Layer A로 동작합니다. Layer A는 정의의 *자기 일관성*은 보지만 prop 이름·타입이 **실제 Flutter 생성자**와 맞는지는 알 수 없습니다 — 게이트의 완전한 건전성은 Layer B(§8) 활성화에 의존합니다.

---

## 8. 검증: Layer A / Layer B와 보증의 경계

검증은 하나의 `Verifier` 인터페이스, 두 구현, 하나의 합성으로 구성됩니다.

| | Layer A — StaticValidator | Layer B — RemoteAnalyzer |
|---|---|---|
| 구현 | 순수 TypeScript (SDK 불필요) | 호스팅된 dart-services에 실제 `dart analyze` |
| 실행 | **항상** | `DART_SERVICES_URL` 설정 시에만(현재 기본 휴면) |
| 검사 | AppState로 *판정 가능한* 구조 오류 C1–C21 | 실제 컴파일러만 아는 오류 |

`CompositeVerifier`는 Layer A를 항상 돌리고, A가 통과하고 B가 가용할 때만 B를 돌려 결과를 병합합니다. B 가용 여부는 캐시 키에 접혀 들어가(`:B1`/`:B0`) 정적-단독 판정이 B 복구 후 재사용되지 않습니다. B 실패 시 회로 차단기로 보호합니다.

### 검증 오류 코드 (C1–C21, 발췌)

- **바인딩/스코프** C1(미선언 변수·미지원 멤버접근), C2(dataSource), C4(item 스코프), C15(타입 불일치)
- **위젯/레이아웃** C5(미지 위젯), C6(flex/템플릿), C7(레지스트리 정의 결함), C8(prop 타당성·경고), C11(dartWidget 허용목록), C21(레지스트리 필수 prop 누락)
- **액션/핸들러** C3a, C3b(핸들러 미선언), C16(navigate 해석)
- **식별자/구조** C9, C10, C12
- **타입/데이터/폼** C13·C14(customCode), C17(시드 타입), C18(visibleWhen), C19·C20(폼)

### ★ 보증의 정확한 경계 (반드시 이해할 것)

> **Layer A가 `ok=true`를 반환해도 그것이 "컴파일됨"을 의미하지 않습니다.** Layer A는 자신이 *모델링한* 오류 클래스로부터의 자유를 보증할 뿐입니다. 다음은 실제 Flutter 컴파일러로만 결정 가능하며 **Layer B가 닫습니다**:
>
> - 존재하지 않는 Flutter 위젯 / 생성자 시그니처 불일치
> - Dart 타입 오류 (예: 레지스트리 위젯의 string prop에 잘못된 타입 값, 환각된 prop)
> - Flutter API 오용
>
> **Layer B가 켜지면 보증은 end-to-end 컴파일**이 됩니다. **Layer A 단독이면 순수 정적 모델이 줄 수 있는 가장 강한 보증**이며 — 그 이상은 아닙니다. 폐루프는 절대 Layer-A 무효 상태를 조용히 보내지 않지만(저하 후 `finalState` 표시), Layer-A 유효성이 곧 컴파일 가능성은 아니라는 점을 기억하세요.

### 텔레메트리

`GET /api/loop-stats`가 outcome/finalState/degradeReason/degradeRate 등 폐루프 결과를 읽기 전용으로 노출합니다(제어 흐름에 영향 없음).

---

## 9. 프론트엔드

### 기술 스택

- **React + Vite + TypeScript**, **i18n**(한국어/English 런타임 토글), **SSE** 스트리밍
- DartPad iframe 미리보기

### 구성

```
frontend/src/
├── App.tsx                 # 레이아웃 + 파이프라인 상태 + SSE 소비
├── components/
│   ├── ChatPanel           # 채팅 + DoneSummaryCard + LoopStatusChip
│   ├── PipelineSpine       # Activity 탭의 단계별 진행(에이전트 thinking/결정)
│   ├── StageNode/StageCard/ForkJoinLanes/PipelineRail  # 단계 시각화
│   ├── RepairLoop/CriticCard                            # 수리/비평 표시
│   ├── WorkspaceTabs        # Activity / Preview / Code / State 4탭
│   ├── DeviceFrame          # phone/tablet/desktop 베젤 + 재생성 오버레이
│   ├── DartPadEmbed/CodeView/AppStateViewer            # 미리보기/코드/상태
│   └── LanguageToggle       # 한/EN
├── state/                  # pipelineReducer + PipelineContext
├── hooks/                  # usePipelinePlayer (이벤트 재생/스킵)
├── services/               # api(SSE 클라이언트), replay-engine, pipeline-events
└── i18n/                   # KO/EN 사전 + LanguageContext
```

### 스트리밍 소비

기본 경로는 `generateStream(prompt, sessionId, onEvent)`로 SSE를 열어 `PipelineEvent`를 리듀서에 실시간 디스패치합니다. SSE 실패 시 `generateFromPrompt` + replay로 폴백합니다. 단계 라벨은 언어 중립으로 저장되어 토글 시 즉시 전환됩니다(생성 시점 카운트 라벨 제외).

DartPad iframe은 탭 전환 시 DOM에서 제거하지 않고 숨겨, 매번 재초기화로 느려지는 것을 피합니다.

---

## 10. 디렉터리 구조

```
FlowCraft/
├── backend/
│   ├── src/
│   │   ├── index.ts                       # Express 서버 진입점
│   │   ├── models/appstate.ts             # AppState Zod 스키마
│   │   ├── routes/api.ts                  # REST + SSE(/generate/stream) + /loop-stats
│   │   └── services/
│   │       ├── agents/                    # clarifier, widget-extender, structure, design,
│   │       │                              #   planner, repair, critic,
│   │       │                              #   closed-loop-orchestrator, pipeline-labels
│   │       ├── codegen-shared/            # 단일 소스 디스크립터 + 매니페스트:
│   │       │                              #   widget-descriptors, action-descriptors,
│   │       │                              #   binding-props, nav-resolve, expr, action-naming,
│   │       │                              #   color-table, known-icons, flex-rules
│   │       ├── verification/              # static-validator, composite-verifier,
│   │       │                              #   remote-analyzer, verification-cache, severity,
│   │       │                              #   loop-telemetry, registry-audit, knowledge/
│   │       ├── widget-registry/           # registry-manager, registry.json, learning-gate, types
│   │       ├── code-generator.ts          # AppState → Dart (디스크립터 디스패치)
│   │       ├── appstate-manager.ts        # 세션별 AppState 저장
│   │       ├── appstate-differ.ts         # 이전/현재 비교
│   │       └── change-explainer.ts        # 변경 → 현지화 Changelog
│   └── src/__tests__/                     # 14개 테스트 파일 (252 tests)
├── frontend/                              # React UI (§9)
├── docs/
│   ├── CLOSED_LOOP_DESIGN.md              # 검증-수리 폐루프 설계
│   └── UI_REDESIGN_PLAN.md                # Activity 탭 / 파이프라인 스파인 UI 계획
├── README.md
└── ARCHITECTURE.md                        # ← 이 문서
```

---

## 11. 핵심 설계 원칙

### 1. AI와 코드 생성의 완전 분리
AI는 AppState(JSON)만, 코드 생성기는 결정론적 변환만. AI의 비결정성은 AppState 생성 단계에만 존재하고 그 이후는 순수 함수입니다.

### 2. 단일 진실 원천 (디스크립터)
위젯과 액션은 각각 `widget-descriptors`/`action-descriptors`의 디스크립터 하나로 기술되고, 코드 생성기와 검증기가 **같은 디스크립터를 소비**합니다. 새 위젯/액션 추가가 여러 파일을 lockstep으로 수정하게 만들던 드리프트를 구조적으로 차단합니다. property/lockstep 테스트가 합의를 고정합니다.

### 3. 검증된 출력, 정직한 보증
모든 앱은 전달 전 검증되고 수리됩니다. Layer A는 AppState로 판정 가능한 오류를, Layer B(가용 시)는 실제 컴파일 오류를 닫습니다. 보증의 경계는 정직하게 명시됩니다(§8).

### 4. 점진적 수정과 안전한 저하
기존 AppState 기반으로 구조/디자인을 선택적으로 수정하고, 폐루프가 실패하면 *가장 컴파일 가능한* 후보 또는 이전 유효 상태로 저하해 절대 조용한 실패를 보내지 않습니다.

### 5. 다층 방어
Zod 스키마 검증 → BaseAgent 정규화 → StaticValidator(C1–C21) → RepairAgent 수리 → (가용 시) Layer B 실제 분석 → 안전한 저하.
