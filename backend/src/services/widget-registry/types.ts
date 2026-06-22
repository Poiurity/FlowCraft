export interface PropDefinition {
  name: string;
  dartParam: string;
  type: 'number' | 'string' | 'bool' | 'color' | 'icon' | 'edgeInsets';
  optional: boolean;
  defaultValue?: any;
}

export interface StateBindingDefinition {
  valueProp: string;
  onChangedProp: string;
  stateType: string;
}

/**
 * A child-composition slot — what lets a declarative widget wrap other widgets
 * (the #1 reason widgets used to stay hardcoded). `single` lowers to one Dart
 * child param; `list` lowers to a `[...]` of children. The child WidgetNode(s)
 * live under `node.props[name]` (single) or `node.children` when name==='children'.
 */
export interface SlotDefinition {
  name: string;       // prop key the child(ren) live under ('children' → node.children)
  dartParam: string;  // Dart named parameter, e.g. 'child' / 'children'
  kind: 'single' | 'list';
}

/**
 * An interaction slot — what lets a declarative widget fire an Action. The Action
 * lives under `node.props[name]`, where `name` MUST be one of the action keys the
 * shared collector already harvests (action|onTap|onSubmit|onToggle|onDismissed),
 * so the handler the codegen emits is the same one the validator expects (C3b).
 */
export interface EventDefinition {
  name: string;       // node prop key carrying the Action (a recognized action key)
  dartParam: string;  // Dart callback parameter, e.g. 'onPressed' / 'onTap'
}

export interface WidgetDefinition {
  name: string;
  dartWidget: string;
  category: 'input' | 'display' | 'layout';
  props: PropDefinition[];
  stateBinding?: StateBindingDefinition;
  slots?: SlotDefinition[];
  events?: EventDefinition[];
}
