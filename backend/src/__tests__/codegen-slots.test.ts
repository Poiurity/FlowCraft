// E2 — declarative composition slots. A registry widget can now wrap children
// via def.slots, so child composition no longer forces a widget to be hardcoded.
// Substring-level assertions (CI-safe); the generated Dart is also spot-checked
// with a real `dart analyze` out-of-band when output shape changes.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { StaticValidator } from '../services/verification/static-validator';
import { CodeGenerator } from '../services/code-generator';
import { widgetRegistry } from '../services/widget-registry/registry-manager';
import type { AppState } from '../models/appstate';
import type { VerifyContext, RegistrySnapshot } from '../services/verification/types';
import type { WidgetDefinition } from '../services/widget-registry/types';

function snapWith(def: WidgetDefinition): RegistrySnapshot {
  const base = widgetRegistry.cloneDefinitions();
  const extra = new Map<string, WidgetDefinition>([[def.name, def]]);
  return {
    values(): IterableIterator<WidgetDefinition> {
      return (function* () { yield* base.values(); yield* extra.values(); })();
    },
    hasWidget(t: string): boolean { return t === def.name || base.hasWidget(t); },
    getDefinition(t: string): WidgetDefinition | null { return extra.get(t) ?? base.getDefinition(t); },
    hardcodedWidgets: base.hardcodedWidgets,
    registryVersion: base.registryVersion + '-' + def.name,
  };
}

function appWith(body: any, vars: any[] = []): AppState {
  return {
    appName: 'Slots',
    theme: { primaryColor: '#2196F3', brightness: 'light' },
    navigation: { type: 'stack', initialRoute: '/' },
    screens: [{ id: 'home', name: 'Home', route: '/', body, screenState: { variables: vars } }],
  } as AppState;
}

const wrapDef: WidgetDefinition = {
  name: 'wrap', dartWidget: 'Wrap', category: 'layout',
  props: [{ name: 'spacing', dartParam: 'spacing', type: 'number', optional: true }],
  slots: [{ name: 'children', dartParam: 'children', kind: 'list' }],
};

const badgeDef: WidgetDefinition = {
  name: 'badge', dartWidget: 'Badge', category: 'display',
  props: [{ name: 'label', dartParam: 'label', type: 'string', optional: true }],
  slots: [{ name: 'child', dartParam: 'child', kind: 'single' }],
};

describe('codegen: list slot composes node.children', () => {
  test('Wrap renders children array with both nodes', () => {
    const snap = snapWith(wrapDef);
    const code = new CodeGenerator().generate(appWith({
      type: 'wrap', props: { spacing: 8 },
      children: [
        { type: 'text', props: { content: 'A' } },
        { type: 'text', props: { content: 'B' } },
      ],
    }), snap);
    assert.ok(code.includes('Wrap('), 'emits Wrap');
    assert.ok(code.includes('spacing: 8'), 'emits scalar prop');
    assert.ok(/children:\s*\[/.test(code), 'emits children list');
    assert.ok(code.includes("'A'") && code.includes("'B'"), 'composes both child Texts');
  });
});

describe('codegen: single slot composes a child', () => {
  test('Badge renders child from props.child', () => {
    const snap = snapWith(badgeDef);
    const code = new CodeGenerator().generate(appWith({
      type: 'badge', props: { label: '9', child: { type: 'text', props: { content: 'inbox' } } },
    }), snap);
    assert.ok(code.includes('Badge('), 'emits Badge');
    assert.ok(code.includes("label: '9'"), 'emits scalar prop');
    assert.ok(/child:\s*Text\(/.test(code), 'composes child widget under child:');
    assert.ok(code.includes("'inbox'"), 'child text content present');
  });

  test('Badge falls back to children[0] when props.child absent', () => {
    const snap = snapWith(badgeDef);
    const code = new CodeGenerator().generate(appWith({
      type: 'badge', props: { label: '1' },
      children: [{ type: 'text', props: { content: 'fallback' } }],
    }), snap);
    assert.ok(/child:\s*Text\(/.test(code));
    assert.ok(code.includes("'fallback'"));
  });
});

describe('validator: slot children are walked (C1 fires inside a slot)', () => {
  const validator = new StaticValidator();
  function ctx(def: WidgetDefinition): VerifyContext {
    const snap = snapWith(def);
    return { registryVersion: snap.registryVersion, registrySnapshot: snap, source: 'live', requestId: 'slots', attempt: 0 };
  }

  test('undeclared binding inside a slot child still fires C1', async () => {
    const state = appWith({
      type: 'wrap', props: {},
      children: [{ type: 'text', props: { content: '{{missing}}' } }],
    });
    const result = await validator.verify(state, '', ctx(wrapDef));
    assert.ok(result.errors.some(e => e.code === 'C1'), 'validator must recurse into slot children');
  });
});

// E2.2 — {{binding}} interpolation in declarative template string props.

const labelDef: WidgetDefinition = {
  name: 'tip', dartWidget: 'Tooltip', category: 'display',
  props: [{ name: 'message', dartParam: 'message', type: 'string', optional: false }],
  slots: [{ name: 'child', dartParam: 'child', kind: 'single' }],
};

describe('codegen: template string props interpolate {{bindings}}', () => {
  test('registry string prop lowers {{count}} to ${_count}, not a literal', () => {
    const snap = snapWith(labelDef);
    const code = new CodeGenerator().generate(appWith({
      type: 'tip', props: { message: 'You have {{count}}', child: { type: 'text', props: { content: 'x' } } },
    }, [{ name: 'count', type: 'int', initialValue: 0 }]), snap);
    assert.ok(code.includes('You have ${_count}'), 'must interpolate the binding');
    assert.ok(!code.includes('{{count}}'), 'must not emit a literal {{...}}');
  });
});

describe('validator: template string-prop bindings are checked (compile guarantee)', () => {
  const validator = new StaticValidator();
  function ctx(def: WidgetDefinition): VerifyContext {
    const snap = snapWith(def);
    return { registryVersion: snap.registryVersion, registrySnapshot: snap, source: 'live', requestId: 'tb', attempt: 0 };
  }
  test('undeclared {{missing}} in a registry string prop fires C1', async () => {
    const state = appWith({
      type: 'tip', props: { message: '{{missing}}', child: { type: 'text', props: { content: 'x' } } },
    });
    const result = await validator.verify(state, '', ctx(labelDef));
    assert.ok(result.errors.some(e => e.code === 'C1'),
      `validator must check string-prop bindings, got ${result.errors.map(e => e.code).join(',')}`);
  });
  test('declared var in a registry string prop is clean', async () => {
    const state = appWith({
      type: 'tip', props: { message: '{{count}}', child: { type: 'text', props: { content: 'x' } } },
    }, [{ name: 'count', type: 'int', initialValue: 0 }]);
    const result = await validator.verify(state, '', ctx(labelDef));
    assert.equal(result.errors.filter(e => e.code === 'C1').length, 0);
  });
});

// E2.3 — events: declarative widgets fire Actions via a recognized action key.

const iconButtonDef: WidgetDefinition = {
  name: 'iconButton', dartWidget: 'IconButton', category: 'input',
  props: [],
  slots: [{ name: 'icon', dartParam: 'icon', kind: 'single' }],
  events: [{ name: 'action', dartParam: 'onPressed' }],
};

describe('codegen: template events lower to a Dart callback', () => {
  test('IconButton emits onPressed tear-off and the handler is generated', () => {
    const snap = snapWith(iconButtonDef);
    const code = new CodeGenerator().generate(appWith({
      type: 'iconButton',
      props: { action: { type: 'increment', fieldName: 'count' }, icon: { type: 'icon', props: { name: 'add' } } },
    }, [{ name: 'count', type: 'int', initialValue: 0 }]), snap);
    assert.ok(/IconButton\(/.test(code), 'emits IconButton');
    assert.ok(/onPressed:\s*_incrementCount/.test(code), 'wires the action tear-off');
    assert.ok(code.includes('void _incrementCount()'), 'the handler method is generated');
    assert.ok(/icon:\s*Icon\(/.test(code), 'composes the icon slot');
  });
});

describe('validator: a malformed event def fires C7', () => {
  const validator = new StaticValidator();
  test('event prop name outside the recognized action keys is rejected', async () => {
    const badDef: WidgetDefinition = {
      name: 'badbtn', dartWidget: 'IconButton', category: 'input',
      props: [], events: [{ name: 'whenClicked', dartParam: 'onPressed' }],
    };
    const snap = snapWith(badDef);
    const ctx: VerifyContext = { registryVersion: snap.registryVersion, registrySnapshot: snap, source: 'live', requestId: 'c7', attempt: 0 };
    const state = appWith({ type: 'badbtn', props: { whenClicked: { type: 'pop' } } });
    const result = await validator.verify(state, '', ctx);
    assert.ok(result.errors.some(e => e.code === 'C7'),
      `expected C7 for unrecognized event key, got ${result.errors.map(e => e.code).join(',')}`);
  });
});
