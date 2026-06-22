import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { runLearningGate, buildWidgetProbe } from '../services/widget-registry/learning-gate';
import type { WidgetDefinition } from '../services/widget-registry/types';

// E3 — the learning gate every runtime-learned widget def must pass before use.

const tooltipDef: WidgetDefinition = {
  name: 'tip', dartWidget: 'Tooltip', category: 'display',
  props: [{ name: 'message', dartParam: 'message', type: 'string', optional: false }],
  slots: [{ name: 'child', dartParam: 'child', kind: 'single' }],
};

const iconButtonDef: WidgetDefinition = {
  name: 'iconButton', dartWidget: 'IconButton', category: 'input',
  props: [], slots: [{ name: 'icon', dartParam: 'icon', kind: 'single' }],
  events: [{ name: 'action', dartParam: 'onPressed' }],
};

describe('learning gate: static audit tier (C7/C11)', () => {
  test('a clean, allowlisted def passes', async () => {
    const gate = await runLearningGate(tooltipDef);
    assert.equal(gate.ok, true, gate.problems.join('; '));
  });

  test('a def whose dartWidget is not on the allowlist is rejected', async () => {
    const bad: WidgetDefinition = {
      name: 'fancy', dartWidget: 'FancyNonexistentWidget', category: 'display',
      props: [{ name: 'x', dartParam: 'x', type: 'string', optional: true }],
    };
    const gate = await runLearningGate(bad);
    assert.equal(gate.ok, false);
    assert.ok(gate.problems.some(p => /allowlist/i.test(p)), gate.problems.join('; '));
  });
});

describe('learning gate: probe tier catches what the static audit misses', () => {
  test('a def with an unrecognized event key passes audit but fails the probe (C7)', async () => {
    // auditRegistry does not inspect events; the probe runs the full validator,
    // whose checkC7 rejects an event prop key the action collector cannot harvest.
    const bad: WidgetDefinition = {
      name: 'badbtn', dartWidget: 'IconButton', category: 'input',
      props: [], events: [{ name: 'whenClicked', dartParam: 'onPressed' }],
    };
    const gate = await runLearningGate(bad);
    assert.equal(gate.ok, false);
    assert.ok(gate.problems.some(p => p.startsWith('C7')), gate.problems.join('; '));
  });

  test('a slot+event def is accepted by the probe', async () => {
    const gate = await runLearningGate(iconButtonDef);
    assert.equal(gate.ok, true, gate.problems.join('; '));
  });
});

describe('buildWidgetProbe', () => {
  test('synthesizes a minimal app that exercises props, slots, and events', () => {
    const probe = buildWidgetProbe(iconButtonDef);
    const body: any = probe.screens[0].body;
    assert.equal(body.type, 'iconButton');
    assert.ok(body.props.action, 'wires an action for the event');
    assert.ok(body.props.icon || (body.children && body.children.length), 'wires the slot child');
  });

  test('fills required props and declares a bound var for stateBinding', () => {
    const slider: WidgetDefinition = {
      name: 'slider', dartWidget: 'Slider', category: 'input',
      props: [{ name: 'max', dartParam: 'max', type: 'number', optional: false }],
      stateBinding: { valueProp: 'value', onChangedProp: 'onChanged', stateType: 'double' },
    };
    const probe = buildWidgetProbe(slider);
    const body: any = probe.screens[0].body;
    assert.equal(body.props.max, 1, 'fills the required prop with a typed sample');
    assert.equal(body.props.boundTo, 'probeVal');
    assert.deepEqual(probe.screens[0].screenState?.variables.map(v => v.type), ['double']);
  });
});
