// ─────────────────────────────────────────────────────────────────────────────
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
// This module is purely ADDITIVE: nothing on the live path imports it yet. The
// lockstep tests (widget-descriptors.test.ts) pin these descriptors against the
// existing side-tables, proving they are a faithful superset BEFORE E1 routes the
// validator and codegen through them and deletes the redundant tables.
// ─────────────────────────────────────────────────────────────────────────────

import type { StateVarType } from './binding-props.js';
import type { WidgetDefinition } from '../widget-registry/types.js';

/** How a child slot is shaped on the node. */
export type SlotKind =
  | 'single'        // node.props[name] OR node.children[0] is one WidgetNode (container, card, center…)
  | 'list'          // node.children is a list of WidgetNodes (column, row)
  | 'itemTemplate'; // node.props.itemBuilder / children[0] is a per-item template (listView)

export interface SlotDef {
  /** Prop key the child lives under, or 'children' for the children array. */
  name: string;
  kind: SlotKind;
}

export interface BindingDef {
  /** Prop keys whose string value may contain {{var}} / {{item.field}} bindings. */
  textProps: readonly string[];
  /** Prop keys that are a direct state-variable reference (boundTo). */
  varRefProps: readonly string[];
  /** State-var types this widget's boundTo accepts ([] = no typed two-way binding). */
  boundTypes: readonly StateVarType[];
}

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

// Default binding shape mirrors binding-props.DEFAULT_BINDING_PROPS so that any
// widget not listing its own text props still gets the legacy [text,label]/[boundTo].
const DEFAULT_TEXT: readonly string[] = ['text', 'label'];
const VARREF: readonly string[] = ['boundTo'];

function binding(
  textProps: readonly string[] = DEFAULT_TEXT,
  boundTypes: readonly StateVarType[] = [],
): BindingDef {
  return { textProps, varRefProps: VARREF, boundTypes };
}

const NO_SLOTS: readonly SlotDef[] = [];
const SINGLE = (name: string): SlotDef[] => [{ name, kind: 'single' }];

// ── The 18 hardcoded widgets, described declaratively ────────────────────────
// `emit: 'imperative'` records that code-generator still owns the lowering (style
// merging, flex-fix, item iteration, validator chains). The descriptor still
// fully describes the widget's STRUCTURE so the validator can be generic.

export const HARDCODED_DESCRIPTORS: Record<string, WidgetDescriptor> = {
  // Display
  text: {
    name: 'text', kind: 'hardcoded', category: 'display', emit: 'imperative',
    slots: NO_SLOTS, events: [],
    // text interpolates {{...}} from `content` (TEXT_CONTENT_PROP) + legacy text/label.
    binding: binding(['content', 'text', 'label']),
  },

  // Input
  button: {
    name: 'button', kind: 'hardcoded', category: 'input', emit: 'imperative',
    slots: NO_SLOTS, events: ['action'], binding: binding(),
  },
  textField: {
    name: 'textField', kind: 'hardcoded', category: 'input', emit: 'imperative',
    slots: NO_SLOTS, events: [],
    binding: binding(['hint', 'text', 'label'], ['string', 'int', 'double']),
  },
  checkbox: {
    name: 'checkbox', kind: 'hardcoded', category: 'input', emit: 'imperative',
    slots: NO_SLOTS, events: [], binding: binding(DEFAULT_TEXT, ['bool']),
  },
  switch: {
    name: 'switch', kind: 'hardcoded', category: 'input', emit: 'imperative',
    slots: NO_SLOTS, events: [], binding: binding(DEFAULT_TEXT, ['bool']),
  },
  dropdown: {
    name: 'dropdown', kind: 'hardcoded', category: 'input', emit: 'imperative',
    slots: NO_SLOTS, events: [], binding: binding(DEFAULT_TEXT, ['string']),
  },
  radioGroup: {
    name: 'radioGroup', kind: 'hardcoded', category: 'input', emit: 'imperative',
    slots: NO_SLOTS, events: [], binding: binding(DEFAULT_TEXT, ['string']),
  },

  // List
  listView: {
    name: 'listView', kind: 'hardcoded', category: 'layout', emit: 'imperative',
    slots: [{ name: 'itemBuilder', kind: 'itemTemplate' }], events: [], binding: binding(),
  },
  listTile: {
    name: 'listTile', kind: 'hardcoded', category: 'layout', emit: 'imperative',
    slots: [
      { name: 'title', kind: 'single' },
      { name: 'subtitle', kind: 'single' },
      { name: 'leading', kind: 'single' },
      { name: 'trailing', kind: 'single' },
    ],
    events: ['onTap', 'onDismissed', 'action'], binding: binding(),
  },

  // Layout
  column: {
    name: 'column', kind: 'hardcoded', category: 'layout', emit: 'imperative',
    slots: [{ name: 'children', kind: 'list' }], events: [], binding: binding(),
  },
  row: {
    name: 'row', kind: 'hardcoded', category: 'layout', emit: 'imperative',
    slots: [{ name: 'children', kind: 'list' }], events: [], binding: binding(),
  },
  container: {
    name: 'container', kind: 'hardcoded', category: 'layout', emit: 'imperative',
    slots: SINGLE('child'), events: [], binding: binding(),
  },
  padding: {
    name: 'padding', kind: 'hardcoded', category: 'layout', emit: 'imperative',
    slots: SINGLE('child'), events: [], binding: binding(),
  },
  sizedBox: {
    name: 'sizedBox', kind: 'hardcoded', category: 'layout', emit: 'imperative',
    slots: SINGLE('child'), events: [], binding: binding(),
  },
  card: {
    name: 'card', kind: 'hardcoded', category: 'layout', emit: 'imperative',
    slots: SINGLE('child'), events: [], binding: binding(),
  },
  center: {
    name: 'center', kind: 'hardcoded', category: 'layout', emit: 'imperative',
    slots: SINGLE('child'), events: [], binding: binding(),
  },
  expanded: {
    name: 'expanded', kind: 'hardcoded', category: 'layout', emit: 'imperative',
    slots: SINGLE('child'), events: [], binding: binding(),
  },
};

/** Lift a registry WidgetDefinition into a descriptor (declarative emit path). */
export function descriptorFromRegistry(def: WidgetDefinition): WidgetDescriptor {
  const boundTypes = def.stateBinding?.stateType
    ? [def.stateBinding.stateType as StateVarType]
    : [];
  // E2: registry defs may now declare composition slots; lift them so both the
  // validator (child recursion) and codegen (child emission) see the same shape.
  const slots: SlotDef[] = (def.slots ?? []).map(s => ({ name: s.name, kind: s.kind }));
  // E2.2: the template renderer interpolates {{bindings}} in string props, so the
  // validator MUST check those same props for undeclared refs — otherwise a
  // {{missing}} would lower to an undeclared Dart var. Every string prop is a
  // text-binding site; keeping this list equal to what codegen interpolates is
  // what preserves the compile guarantee for registry widgets.
  const stringProps = def.props.filter(p => p.type === 'string').map(p => p.name);
  return {
    name: def.name,
    kind: 'registry',
    category: def.category,
    dartWidget: def.dartWidget,
    emit: 'template',
    slots,
    binding: binding([...DEFAULT_TEXT, ...stringProps], boundTypes),
    events: (def.events ?? []).map(e => e.name),
  };
}

export interface DescriptorLookup {
  getDefinition(type: string): WidgetDefinition | null;
}

export interface DescriptorSource extends DescriptorLookup {
  values(): IterableIterator<WidgetDefinition>;
}

/**
 * The complete set of widget type names the system can render = hardcoded
 * descriptors + every registry def in the snapshot. This is the SINGLE source the
 * LLM's allowed-widget vocabulary should equal (E4): if a type is here it has a
 * descriptor, so codegen can dispatch it and the validator won't fire C5. The
 * universal agreement test pins getAllWidgetNames() to this set.
 */
export function allRenderableTypes(snapshot: DescriptorSource): string[] {
  const names = new Set<string>(Object.keys(HARDCODED_DESCRIPTORS));
  for (const def of snapshot.values()) names.add(def.name);
  return [...names].sort();
}

/**
 * Unified descriptor lookup: hardcoded table first, then a descriptor lifted from
 * the registry snapshot. Returns null for genuinely unknown types (→ C5).
 */
export function descriptorFor(
  nodeType: string,
  snapshot: DescriptorLookup,
): WidgetDescriptor | null {
  const hard = HARDCODED_DESCRIPTORS[nodeType];
  if (hard) return hard;
  const def = snapshot.getDefinition(nodeType);
  return def ? descriptorFromRegistry(def) : null;
}
