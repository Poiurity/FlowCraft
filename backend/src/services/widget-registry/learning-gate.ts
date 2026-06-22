// ─────────────────────────────────────────────────────────────────────────────
// Learning gate (E3) — what a runtime-learned widget definition must pass before
// the system trusts it. Until now WidgetExtenderAgent staged LLM-authored defs
// with no gate, so a malformed/unsupported def could be used unverified (the
// registry-audit isLearningCandidate() existed but was never called).
//
// Two tiers, mirroring the app's own verification:
//   1. STATIC audit  (isLearningCandidate: C7 structure + C11 allowlist) — cheap,
//      always run, no infra.
//   2. PROBE         — synthesize a minimal app that actually USES the widget and
//      run it through a verifier. Layer A (StaticValidator) runs here now and
//      catches in-context failures (slots/events/required props). A real-compile
//      verifier (Layer B / dart analyze) plugs into the same `verify` slot when
//      available — fail-closed: a def that can't be verified is not trusted.
// ─────────────────────────────────────────────────────────────────────────────

import type { WidgetDefinition } from './types.js';
import type { AppState, WidgetNode } from '../../models/appstate.js';
import type { AnalyzeResult, VerifyContext, RegistrySnapshot } from '../verification/types.js';
import { StaticValidator } from '../verification/static-validator.js';
import { isLearningCandidate } from '../verification/registry-audit.js';
import { widgetRegistry } from './registry-manager.js';

export interface GateResult {
  ok: boolean;
  problems: string[];
}

/** A sample value for a prop, by declared type — enough to exercise codegen. */
function sampleProp(type: string): any {
  switch (type) {
    case 'number': case 'size': return 1;
    case 'string': return 'probe';
    case 'bool': return true;
    case 'color': return '#000000';
    case 'icon': return 'star';
    case 'edgeInsets': return { all: 8 };
    default: return 'probe';
  }
}

const STATE_TYPE_MAP: Record<string, string> = {
  String: 'string', string: 'string', int: 'int', double: 'double', bool: 'bool',
};

/**
 * Synthesize the smallest AppState that USES the candidate widget with its
 * required props, a bound state var (if it declares stateBinding), an action (if
 * it declares events), and a child (if it declares slots). Deterministic — no
 * randomness — so the gate verdict is reproducible.
 */
export function buildWidgetProbe(def: WidgetDefinition): AppState {
  const props: Record<string, any> = {};
  for (const p of def.props ?? []) {
    if (!p.optional && p.defaultValue === undefined) props[p.name] = sampleProp(p.type);
  }

  const variables: any[] = [];
  if (def.stateBinding) {
    const t = STATE_TYPE_MAP[def.stateBinding.stateType] ?? 'string';
    variables.push({ name: 'probeVal', type: t, initialValue: sampleProp(t === 'string' ? 'string' : t === 'bool' ? 'bool' : 'number') });
    props.boundTo = 'probeVal';
  }

  // First event → a handler-free action (pop) so the probe needs no extra wiring.
  for (const ev of def.events ?? []) { props[ev.name] = { type: 'pop' }; break; }

  // First slot → a trivial child / children list.
  const childText: WidgetNode = { type: 'text', props: { content: 'probe' } };
  let children: WidgetNode[] | undefined;
  for (const slot of def.slots ?? []) {
    if (slot.kind === 'list' || slot.name === 'children') children = [childText];
    else props[slot.name] = childText;
    break;
  }

  const node: WidgetNode = { type: def.name, props, ...(children ? { children } : {}) };
  return {
    appName: 'WidgetProbe',
    theme: { primaryColor: '#2196F3', brightness: 'light' } as any,
    navigation: { type: 'stack', initialRoute: '/' } as any,
    screens: [{ id: 'home', name: 'Home', route: '/', body: node, screenState: { variables } }],
  } as AppState;
}

/** An ephemeral snapshot that resolves the candidate def on top of the registry. */
function probeSnapshot(def: WidgetDefinition): RegistrySnapshot {
  const base = widgetRegistry.cloneDefinitions();
  return {
    values(): IterableIterator<WidgetDefinition> {
      return (function* () { yield* base.values(); yield def; })();
    },
    hasWidget(t: string): boolean { return t === def.name || base.hasWidget(t); },
    getDefinition(t: string): WidgetDefinition | null { return t === def.name ? def : base.getDefinition(t); },
    hardcodedWidgets: base.hardcodedWidgets,
    registryVersion: base.registryVersion + '-probe',
  };
}

/** Optional Layer-B style verifier: runs real analysis on generated Dart. */
export type ProbeVerify = (state: AppState, ctx: VerifyContext) => Promise<AnalyzeResult>;

/**
 * Run the full learning gate on a candidate definition. Static audit first
 * (cheap, decisive), then probe the widget in a minimal app through `verify`
 * (defaults to Layer A). Returns ok only if every tier is clean.
 */
export async function runLearningGate(
  def: WidgetDefinition,
  verify?: ProbeVerify,
): Promise<GateResult> {
  const audit = isLearningCandidate(def);
  if (!audit.ok) return { ok: false, problems: audit.problems };

  const state = buildWidgetProbe(def);
  const snap = probeSnapshot(def);
  const ctx: VerifyContext = {
    registryVersion: snap.registryVersion,
    registrySnapshot: snap,
    source: 'live',
    requestId: `probe-${def.name}`,
    attempt: 0,
  };

  const run = verify ?? ((s, c) => new StaticValidator().verify(s, '', c));
  const result = await run(state, ctx);
  if (!result.ok) {
    return { ok: false, problems: result.errors.map(e => `${e.code}: ${e.message}`) };
  }
  return { ok: true, problems: [] };
}
