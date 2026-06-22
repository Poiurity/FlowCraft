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

export interface WidgetDefinition {
  name: string;
  dartWidget: string;
  category: 'input' | 'display' | 'layout';
  props: PropDefinition[];
  stateBinding?: StateBindingDefinition;
  slots?: SlotDefinition[];
}
