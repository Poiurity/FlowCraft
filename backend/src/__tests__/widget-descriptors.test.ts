import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  HARDCODED_DESCRIPTORS,
  descriptorFromRegistry,
  descriptorFor,
} from '../services/codegen-shared/widget-descriptors';
import { HARDCODED_NODE_TYPES } from '../services/verification/knowledge/known-widgets';
import {
  bindingPropsFor,
  HARDCODED_BIND_TYPES,
  TEXT_CONTENT_PROP,
} from '../services/codegen-shared/binding-props';
import type { WidgetDefinition } from '../services/widget-registry/types';

// ─────────────────────────────────────────────────────────────────────────────
// E0 lockstep: descriptors must faithfully reproduce the existing side-tables
// BEFORE E1/E2 route the live path through them. If any of these drift, the
// descriptor is no longer a safe superset and the migration would regress.
// ─────────────────────────────────────────────────────────────────────────────

describe('widget-descriptors (E0 source-of-truth)', () => {
  test('every hardcoded node type has exactly one descriptor (no missing / extra)', () => {
    assert.deepEqual(
      Object.keys(HARDCODED_DESCRIPTORS).sort(),
      [...HARDCODED_NODE_TYPES].sort(),
    );
  });

  test('each descriptor names itself consistently with its map key', () => {
    for (const [key, d] of Object.entries(HARDCODED_DESCRIPTORS)) {
      assert.equal(d.name, key, `descriptor key ${key} != name ${d.name}`);
      assert.equal(d.kind, 'hardcoded');
      assert.equal(d.emit, 'imperative');
    }
  });

  test('descriptor text-binding props reproduce bindingPropsFor() exactly', () => {
    for (const type of HARDCODED_NODE_TYPES) {
      const d = HARDCODED_DESCRIPTORS[type];
      const legacy = bindingPropsFor(type);
      assert.deepEqual(
        [...d.binding.textProps].sort(),
        [...legacy.textBindingProps].sort(),
        `textProps drift for '${type}'`,
      );
      assert.deepEqual(
        [...d.binding.varRefProps].sort(),
        [...legacy.varRefProps].sort(),
        `varRefProps drift for '${type}'`,
      );
    }
  });

  test('text descriptor carries the prop codegen actually renders (content)', () => {
    assert.ok(HARDCODED_DESCRIPTORS.text.binding.textProps.includes(TEXT_CONTENT_PROP));
  });

  test('descriptor boundTypes reproduce HARDCODED_BIND_TYPES exactly', () => {
    for (const type of HARDCODED_NODE_TYPES) {
      const d = HARDCODED_DESCRIPTORS[type];
      const legacy = HARDCODED_BIND_TYPES[type] ?? [];
      assert.deepEqual(
        [...d.binding.boundTypes].sort(),
        [...legacy].sort(),
        `boundTypes drift for '${type}'`,
      );
    }
  });

  test('only flex containers declare a list slot; single-child widgets declare one single slot', () => {
    assert.deepEqual(
      Object.values(HARDCODED_DESCRIPTORS)
        .filter(d => d.slots.some(s => s.kind === 'list'))
        .map(d => d.name)
        .sort(),
      ['column', 'row'],
    );
    for (const name of ['container', 'padding', 'sizedBox', 'card', 'center', 'expanded']) {
      const slots = HARDCODED_DESCRIPTORS[name].slots;
      assert.equal(slots.length, 1, `${name} should have one slot`);
      assert.equal(slots[0].kind, 'single');
    }
  });

  test('listView is the only itemTemplate carrier', () => {
    assert.deepEqual(
      Object.values(HARDCODED_DESCRIPTORS)
        .filter(d => d.slots.some(s => s.kind === 'itemTemplate'))
        .map(d => d.name),
      ['listView'],
    );
  });
});

describe('descriptorFromRegistry / descriptorFor', () => {
  const slider: WidgetDefinition = {
    name: 'slider', dartWidget: 'Slider', category: 'input',
    props: [{ name: 'max', dartParam: 'max', type: 'number', optional: true }],
    stateBinding: { valueProp: 'value', onChangedProp: 'onChanged', stateType: 'double' },
  };

  test('registry def lifts to a template descriptor with boundType from stateBinding', () => {
    const d = descriptorFromRegistry(slider);
    assert.equal(d.kind, 'registry');
    assert.equal(d.emit, 'template');
    assert.equal(d.dartWidget, 'Slider');
    assert.deepEqual([...d.binding.boundTypes], ['double']);
  });

  test('descriptorFor prefers the hardcoded table, then the registry snapshot', () => {
    const snap = {
      getDefinition: (t: string): WidgetDefinition | null => (t === 'slider' ? slider : null),
    };
    assert.equal(descriptorFor('text', snap)?.kind, 'hardcoded');
    assert.equal(descriptorFor('slider', snap)?.kind, 'registry');
    assert.equal(descriptorFor('bogus', snap), null);
  });
});
