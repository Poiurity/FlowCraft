// ─────────────────────────────────────────────────────────────────────────────
// Action descriptors (E5) — the single source of truth per action type, the same
// move E0 made for widgets applied to the OTHER big lockstep surface.
//
// Today an action type is described implicitly across four places that must agree
// by hand: the ActionSchema enum (appstate.ts), actionExpression's switch
// (code-generator), checkAction (static-validator), and action-naming's
// INDEX_REQUIRED / bodyWouldEmit. Adding an action edits all of them, and the
// classifications drift (e.g. INDEX_REQUIRED was duplicated in two files).
//
// An ActionDescriptor captures the cross-layer facts in one record:
//   • emit  — how codegen lowers it (inline closure / named handler / (index)
//             handler / none), which also decides whether a handler method exists.
//   • fields — the Action fields this type reads (documentation + future generic
//             validation).
// The lockstep tests pin these against the existing enum + tables so this is a
// faithful superset before any consumer is routed through it.
// ─────────────────────────────────────────────────────────────────────────────

export type ActionEmit =
  | 'none'         // 'none' — no callback body
  | 'inline'       // a self-contained closure (navigate/pop/setValue/snackbar/dialog…)
  | 'handler'      // a named handler method: `_addItemTodos` (tear-off)
  | 'indexHandler';// a named handler taking an item index: `_removeItemTodos(index)`

export interface ActionDescriptor {
  type: string;
  emit: ActionEmit;
  /** Action fields this type reads (for validation/documentation). */
  fields: readonly string[];
}

export const ACTION_DESCRIPTORS: Record<string, ActionDescriptor> = {
  none: { type: 'none', emit: 'none', fields: [] },

  navigate: { type: 'navigate', emit: 'inline', fields: ['target'] },
  pop: { type: 'pop', emit: 'inline', fields: [] },

  addItem: { type: 'addItem', emit: 'handler', fields: ['listName', 'itemTemplate', 'valueFrom', 'clearFields'] },
  removeItem: { type: 'removeItem', emit: 'indexHandler', fields: ['listName'] },
  toggleItemField: { type: 'toggleItemField', emit: 'indexHandler', fields: ['listName', 'fieldName'] },

  increment: { type: 'increment', emit: 'handler', fields: ['fieldName'] },
  decrement: { type: 'decrement', emit: 'handler', fields: ['fieldName'] },

  setValue: { type: 'setValue', emit: 'inline', fields: ['fieldName', 'value'] },
  clearField: { type: 'clearField', emit: 'inline', fields: ['fieldName'] },

  showSnackBar: { type: 'showSnackBar', emit: 'inline', fields: ['message'] },
  showDialog: { type: 'showDialog', emit: 'inline', fields: ['title', 'message'] },
  submitForm: { type: 'submitForm', emit: 'inline', fields: ['message'] },
};

export function actionDescriptorFor(type: string): ActionDescriptor | null {
  return ACTION_DESCRIPTORS[type] ?? null;
}

/** Action types whose handler signature takes an item `index` (need item scope). */
export const INDEX_REQUIRED_TYPES: ReadonlySet<string> = new Set(
  Object.values(ACTION_DESCRIPTORS).filter(d => d.emit === 'indexHandler').map(d => d.type),
);

/** Whether this action type produces a named handler method (vs an inline closure). */
export function producesHandler(type: string): boolean {
  const d = ACTION_DESCRIPTORS[type];
  return !!d && (d.emit === 'handler' || d.emit === 'indexHandler');
}
