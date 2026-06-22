import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTION_DESCRIPTORS,
  INDEX_REQUIRED_TYPES,
  producesHandler,
} from '../services/codegen-shared/action-descriptors';
import { INDEX_REQUIRED, declaredHandlerMethods } from '../services/codegen-shared/action-naming';
import { ActionSchema } from '../models/appstate';
import type { Screen, StateVariable } from '../models/appstate';

// ─────────────────────────────────────────────────────────────────────────────
// E5 lockstep: the action descriptors must faithfully reproduce the scattered
// action tables (the schema enum, INDEX_REQUIRED, the handler oracle) BEFORE any
// consumer is routed through them.
// ─────────────────────────────────────────────────────────────────────────────

describe('action-descriptors (E5 source-of-truth)', () => {
  test('descriptor set is exactly the ActionSchema enum', () => {
    const enumValues = (ActionSchema.shape.type as any).options as string[];
    assert.deepEqual(Object.keys(ACTION_DESCRIPTORS).sort(), [...enumValues].sort());
  });

  test('each descriptor names itself consistently with its map key', () => {
    for (const [k, d] of Object.entries(ACTION_DESCRIPTORS)) assert.equal(d.type, k);
  });

  test('INDEX_REQUIRED (action-naming) is derived from the indexHandler descriptors', () => {
    assert.deepEqual([...INDEX_REQUIRED].sort(), [...INDEX_REQUIRED_TYPES].sort());
    assert.deepEqual([...INDEX_REQUIRED_TYPES].sort(), ['removeItem', 'toggleItemField']);
  });
});

// Each handler-producing action, with the favorable data bodyWouldEmit needs.
const SAMPLE: Record<string, { action: any; vars: StateVariable[] }> = {
  addItem: { action: { type: 'addItem', listName: 'todos', itemTemplate: { text: 'x' } },
    vars: [{ name: 'todos', type: 'itemList', initialValue: [], itemFields: [{ name: 'text', type: 'string' }] }] },
  removeItem: { action: { type: 'removeItem', listName: 'todos' },
    vars: [{ name: 'todos', type: 'itemList', initialValue: [], itemFields: [] }] },
  toggleItemField: { action: { type: 'toggleItemField', listName: 'todos', fieldName: 'done' },
    vars: [{ name: 'todos', type: 'itemList', initialValue: [], itemFields: [{ name: 'done', type: 'bool' }] }] },
  increment: { action: { type: 'increment', fieldName: 'count' }, vars: [{ name: 'count', type: 'int', initialValue: 0 }] },
  decrement: { action: { type: 'decrement', fieldName: 'count' }, vars: [{ name: 'count', type: 'int', initialValue: 0 }] },
  navigate: { action: { type: 'navigate', target: '/' }, vars: [] },
  pop: { action: { type: 'pop' }, vars: [] },
  setValue: { action: { type: 'setValue', fieldName: 'count', value: 1 }, vars: [{ name: 'count', type: 'int', initialValue: 0 }] },
  clearField: { action: { type: 'clearField', fieldName: 'name' }, vars: [{ name: 'name', type: 'string', initialValue: '' }] },
  showSnackBar: { action: { type: 'showSnackBar', message: 'hi' }, vars: [] },
  showDialog: { action: { type: 'showDialog', message: 'hi' }, vars: [] },
  submitForm: { action: { type: 'submitForm', message: 'ok' }, vars: [] },
  none: { action: { type: 'none' }, vars: [] },
};

function screenWith(action: any): Screen {
  return {
    id: 'home', name: 'Home', route: '/',
    body: { type: 'button', props: { label: 'Go', action } },
  } as Screen;
}

describe('E5: emit kind agrees with the real handler oracle (action-naming)', () => {
  for (const [type, d] of Object.entries(ACTION_DESCRIPTORS)) {
    test(`${type}: declaredHandlerMethods emits a handler iff producesHandler (emit=${d.emit})`, () => {
      const sample = SAMPLE[type];
      assert.ok(sample, `missing sample for ${type}`);
      const { declared } = declaredHandlerMethods(screenWith(sample.action), sample.vars);
      assert.equal(declared.size > 0, producesHandler(type),
        `${type}: handler oracle (${declared.size}) disagrees with descriptor emit '${d.emit}'`);
    });
  }
});
