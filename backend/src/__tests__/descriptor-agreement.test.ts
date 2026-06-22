import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { CodeGenerator } from '../services/code-generator';
import { StaticValidator } from '../services/verification/static-validator';
import { widgetRegistry } from '../services/widget-registry/registry-manager';
import {
  allRenderableTypes,
  descriptorFor,
  HARDCODED_DESCRIPTORS,
} from '../services/codegen-shared/widget-descriptors';
import type { AppState } from '../models/appstate';
import type { VerifyContext } from '../services/verification/types';

// ─────────────────────────────────────────────────────────────────────────────
// E4 — ONE universal property test, run for EVERY widget the LLM may emit, that
// pins the core invariant instead of per-widget twin tests:
//
//   LLM vocabulary  ==  descriptor set  ==  codegen-renderable  ==  validator-accepted
//
// If a widget is added (descriptor or registry def) it flows through all four
// automatically; if any view drifts, a case here fails. No per-widget edits.
// ─────────────────────────────────────────────────────────────────────────────

const snap = widgetRegistry.cloneDefinitions();
const vocab = allRenderableTypes(snap);

function ctx(): VerifyContext {
  return { registryVersion: snap.registryVersion, registrySnapshot: snap, source: 'live', requestId: 'agree', attempt: 0 };
}

function appWithNode(node: any): AppState {
  return {
    appName: 'Agree',
    theme: { primaryColor: '#2196F3', brightness: 'light' },
    navigation: { type: 'stack', initialRoute: '/' },
    screens: [{ id: 'home', name: 'Home', route: '/', body: node, screenState: { variables: [] } }],
  } as AppState;
}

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
