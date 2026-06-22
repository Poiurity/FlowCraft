import type { AppState, Screen, StateVariable, ScreenState } from '../models/appstate.js';
import type { WidgetNode } from '../models/appstate.js';
import { widgetRegistry } from './widget-registry/registry-manager.js';
import type { WidgetDefinition } from './widget-registry/types.js';
import type { RegistrySnapshot } from './verification/types.js';
import { resolveColor, namedColor as namedColorShared } from './codegen-shared/color-table.js';
import { TEXT_CONTENT_PROP } from './codegen-shared/binding-props.js';
import { resolveNavRoute, buildScreenIdToRoute } from './codegen-shared/nav-resolve.js';
import { collectScreenActions } from './codegen-shared/action-naming.js';
import { resolveComputed, resolveVisibleWhen } from './codegen-shared/expr.js';
import { descriptorFor, type DescriptorLookup } from './codegen-shared/widget-descriptors.js';

/** A value is a renderable child node if it carries a string `type`. */
function isWidgetNode(v: any): v is WidgetNode {
  return !!v && typeof v === 'object' && typeof v.type === 'string';
}

/**
 * Deterministic Flutter code generator.
 * Given the same AppState, always produces the same Dart code.
 * Supports both StatelessWidget (static UI) and StatefulWidget (interactive UI).
 */
export class CodeGenerator {
  private currentScreenVars: StateVariable[] = [];
  // Optional registry snapshot — additive param so all current callers are unaffected.
  private registry: RegistrySnapshot | null = null;
  // screenId → route, used to resolve navigate targets (shared with the validator).
  private screenIdToRoute = new Map<string, string>();

  generate(state: AppState, registry?: RegistrySnapshot): string {
    this.registry = registry ?? null;
    this.screenIdToRoute = buildScreenIdToRoute(state.screens);
    const lines: string[] = [];

    lines.push("import 'package:flutter/material.dart';");
    lines.push('');
    lines.push('void main() {');
    lines.push('  runApp(const MyApp());');
    lines.push('}');
    lines.push('');
    lines.push(this.generateAppWidget(state));

    for (const screen of state.screens) {
      lines.push('');
      lines.push(this.generateScreen(screen, state));
    }

    return lines.join('\n');
  }

  // ── App widget ──

  private generateAppWidget(state: AppState): string {
    const { theme, navigation, screens, appName } = state;
    const L: string[] = [];

    L.push('class MyApp extends StatelessWidget {');
    L.push('  const MyApp({super.key});');
    L.push('');
    L.push('  @override');
    L.push('  Widget build(BuildContext context) {');
    L.push('    double r(double s) => s * MediaQuery.sizeOf(context).width / 375;');
    L.push('    return MaterialApp(');
    L.push(`      title: '${this.esc(appName)}',`);
    L.push('      debugShowCheckedModeBanner: false,');
    L.push('      theme: ThemeData(');
    L.push(`        colorSchemeSeed: ${this.color(theme.primaryColor)},`);
    L.push(`        brightness: ${theme.brightness === 'dark' ? 'Brightness.dark' : 'Brightness.light'},`);
    L.push('        useMaterial3: true,');
    if (theme.fontFamily) L.push(`        fontFamily: '${this.esc(theme.fontFamily)}',`);
    if (theme.scaffoldBackgroundColor) L.push(`        scaffoldBackgroundColor: ${this.color(theme.scaffoldBackgroundColor)},`);

    if (theme.appBarTheme) {
      const a = theme.appBarTheme;
      const parts: string[] = [];
      if (a.backgroundColor) parts.push(`backgroundColor: ${this.color(a.backgroundColor)}`);
      if (a.foregroundColor) parts.push(`foregroundColor: ${this.color(a.foregroundColor)}`);
      if (a.elevation !== undefined) parts.push(`elevation: ${a.elevation}`);
      if (a.centerTitle !== undefined) parts.push(`centerTitle: ${a.centerTitle}`);
      if (a.titleFontSize || a.titleFontWeight) {
        const ts: string[] = [];
        if (a.titleFontSize) ts.push(`fontSize: r(${a.titleFontSize})`);
        if (a.titleFontWeight) ts.push(`fontWeight: ${this.fontWeight(a.titleFontWeight)}`);
        parts.push(`titleTextStyle: TextStyle(${ts.join(', ')})`);
      }
      if (parts.length > 0) L.push(`        appBarTheme: AppBarTheme(${parts.join(', ')}),`);
    }

    if (theme.cardTheme) {
      const c = theme.cardTheme;
      const parts: string[] = [];
      if (c.elevation !== undefined) parts.push(`elevation: ${c.elevation}`);
      if (c.color) parts.push(`color: ${this.color(c.color)}`);
      if (c.shadowColor) parts.push(`shadowColor: ${this.color(c.shadowColor)}`);
      if (c.borderRadius !== undefined) parts.push(`shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(${c.borderRadius}))`);
      if (parts.length > 0) L.push(`        cardTheme: CardThemeData(${parts.join(', ')}),`);
    }

    if (theme.elevatedButtonTheme) {
      const b = theme.elevatedButtonTheme;
      const sp: string[] = [];
      if (b.backgroundColor) sp.push(`backgroundColor: WidgetStatePropertyAll(${this.color(b.backgroundColor)})`);
      if (b.foregroundColor) sp.push(`foregroundColor: WidgetStatePropertyAll(${this.color(b.foregroundColor)})`);
      if (b.elevation !== undefined) sp.push(`elevation: WidgetStatePropertyAll(${b.elevation})`);
      if (b.borderRadius !== undefined) sp.push(`shape: WidgetStatePropertyAll(RoundedRectangleBorder(borderRadius: BorderRadius.circular(${b.borderRadius})))`);
      if (b.fontSize) sp.push(`textStyle: WidgetStatePropertyAll(TextStyle(fontSize: r(${b.fontSize})))`);
      if (b.minimumSize) {
        const w = b.minimumSize.width || 0;
        const h = b.minimumSize.height || 48;
        sp.push(`minimumSize: WidgetStatePropertyAll(Size(${w > 0 ? `r(${w})` : 'double.infinity'}, r(${h})))`);
      }
      if (b.padding) {
        const h = b.padding.horizontal || 16;
        const v = b.padding.vertical || 8;
        sp.push(`padding: WidgetStatePropertyAll(EdgeInsets.symmetric(horizontal: r(${h}), vertical: r(${v})))`);
      }
      if (sp.length > 0) L.push(`        elevatedButtonTheme: ElevatedButtonThemeData(style: ButtonStyle(${sp.join(', ')})),`);
    }

    if (theme.inputTheme) {
      const inp = theme.inputTheme;
      const parts: string[] = [];
      if (inp.filled) parts.push('filled: true');
      if (inp.fillColor) parts.push(`fillColor: ${this.color(inp.fillColor)}`);
      if (inp.borderRadius !== undefined) {
        parts.push(`border: OutlineInputBorder(borderRadius: BorderRadius.circular(${inp.borderRadius}))`);
        parts.push(`enabledBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(${inp.borderRadius})${inp.borderColor ? `, borderSide: BorderSide(color: ${this.color(inp.borderColor)})` : ''})`);
        if (inp.focusedBorderColor) {
          parts.push(`focusedBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(${inp.borderRadius}), borderSide: BorderSide(color: ${this.color(inp.focusedBorderColor)}, width: 2))`);
        }
      } else {
        if (inp.borderColor) parts.push(`enabledBorder: OutlineInputBorder(borderSide: BorderSide(color: ${this.color(inp.borderColor)}))`);
        if (inp.focusedBorderColor) parts.push(`focusedBorder: OutlineInputBorder(borderSide: BorderSide(color: ${this.color(inp.focusedBorderColor)}, width: 2))`);
      }
      if (inp.labelFontSize) parts.push(`labelStyle: TextStyle(fontSize: r(${inp.labelFontSize}))`);
      if (parts.length > 0) L.push(`        inputDecorationTheme: InputDecorationTheme(${parts.join(', ')}),`);
    }

    if (theme.textTheme) {
      const tt = theme.textTheme;
      const entries: string[] = [];
      if (tt.headlineFontSize || tt.headlineColor) {
        const p: string[] = [];
        if (tt.headlineFontSize) p.push(`fontSize: r(${tt.headlineFontSize})`);
        if (tt.headlineColor) p.push(`color: ${this.color(tt.headlineColor)}`);
        entries.push(`headlineMedium: TextStyle(${p.join(', ')})`);
      }
      if (tt.bodyFontSize || tt.bodyColor) {
        const p: string[] = [];
        if (tt.bodyFontSize) p.push(`fontSize: r(${tt.bodyFontSize})`);
        if (tt.bodyColor) p.push(`color: ${this.color(tt.bodyColor)}`);
        entries.push(`bodyMedium: TextStyle(${p.join(', ')})`);
      }
      if (tt.labelFontSize) entries.push(`labelLarge: TextStyle(fontSize: r(${tt.labelFontSize}))`);
      if (entries.length > 0) L.push(`        textTheme: TextTheme(${entries.join(', ')}),`);
    }

    L.push('      ),');

    if ((navigation.type === 'bottomNav' || navigation.type === 'tabs') && navigation.bottomNavItems) {
      L.push('      home: const MainNavigation(),');
    } else {
      L.push(`      initialRoute: '${navigation.initialRoute}',`);
      L.push('      routes: {');
      for (const s of screens) {
        L.push(`        '${s.route}': (context) => const ${s.name}(),`);
      }
      L.push('      },');
    }

    L.push('    );');
    L.push('  }');
    L.push('}');

    if (navigation.type === 'bottomNav' && navigation.bottomNavItems) {
      L.push('');
      L.push(this.generateBottomNav(state));
    } else if (navigation.type === 'tabs' && navigation.bottomNavItems) {
      L.push('');
      L.push(this.generateTabsScaffold(state));
    }

    return L.join('\n');
  }

  private generateTabsScaffold(state: AppState): string {
    const items = state.navigation.bottomNavItems || [];
    const L: string[] = [];

    L.push('class MainNavigation extends StatelessWidget {');
    L.push('  const MainNavigation({super.key});');
    L.push('  @override');
    L.push('  Widget build(BuildContext context) {');
    L.push('    return DefaultTabController(');
    L.push(`      length: ${items.length},`);
    L.push('      child: Scaffold(');
    L.push('        appBar: AppBar(');
    L.push(`          title: const Text('${this.esc(state.appName)}'),`);
    L.push('          bottom: TabBar(tabs: [');
    for (const item of items) {
      L.push(`            Tab(icon: Icon(${this.icon(item.icon)}), text: '${this.esc(item.label)}'),`);
    }
    L.push('          ]),');
    L.push('        ),');
    L.push('        body: TabBarView(children: [');
    for (const item of items) {
      const screen = state.screens.find(s => s.id === item.screenId);
      if (screen) L.push(`          ${screen.name}(),`);
    }
    L.push('        ]),');
    L.push('      ),');
    L.push('    );');
    L.push('  }');
    L.push('}');
    return L.join('\n');
  }

  private generateBottomNav(state: AppState): string {
    const items = state.navigation.bottomNavItems || [];
    const L: string[] = [];

    L.push('class MainNavigation extends StatefulWidget {');
    L.push('  const MainNavigation({super.key});');
    L.push('  @override');
    L.push('  State<MainNavigation> createState() => _MainNavigationState();');
    L.push('}');
    L.push('');
    L.push('class _MainNavigationState extends State<MainNavigation> {');
    L.push('  int _currentIndex = 0;');
    L.push('  final List<Widget> _pages = const [');
    for (const item of items) {
      const screen = state.screens.find(s => s.id === item.screenId);
      if (screen) L.push(`    ${screen.name}(),`);
    }
    L.push('  ];');
    L.push('');
    L.push('  @override');
    L.push('  Widget build(BuildContext context) {');
    L.push('    double r(double s) => s * MediaQuery.sizeOf(context).width / 375;');
    L.push('    return Scaffold(');
    L.push('      body: _pages[_currentIndex],');
    L.push('      bottomNavigationBar: NavigationBar(');
    L.push('        selectedIndex: _currentIndex,');
    L.push('        onDestinationSelected: (i) => setState(() => _currentIndex = i),');
    L.push('        destinations: [');
    for (const item of items) {
      L.push(`          NavigationDestination(icon: Icon(${this.icon(item.icon)}), label: '${this.esc(item.label)}'),`);
    }
    L.push('        ],');
    L.push('      ),');
    L.push('    );');
    L.push('  }');
    L.push('}');
    return L.join('\n');
  }

  // ── Screen ──

  private generateScreen(screen: Screen, state: AppState): string {
    this.currentScreenVars = screen.screenState?.variables || [];
    // A form needs a mutable GlobalKey<FormState>, which a const StatelessWidget
    // can't hold — so a form-bearing screen is always stateful.
    const isStateful = (!!screen.screenState && screen.screenState.variables.length > 0)
      || this.screenNeedsForm(screen);

    if (isStateful) {
      return this.generateStatefulScreen(screen, state);
    }
    return this.generateStatelessScreen(screen, state);
  }

  // A screen needs a Form when it has validated fields or a submitForm action.
  private screenNeedsForm(screen: Screen): boolean {
    if (collectScreenActions(screen).some((a: any) => a?.type === 'submitForm')) return true;
    let found = false;
    const walk = (node: any) => {
      if (found || !node || typeof node !== 'object') return;
      if (node.type === 'textField' && Array.isArray(node.props?.validators) && node.props.validators.length) {
        found = true; return;
      }
      for (const v of Object.values(node.props || {})) {
        if (v && typeof v === 'object' && 'type' in (v as any)) walk(v);
      }
      if (Array.isArray(node.children)) node.children.forEach(walk);
    };
    walk(screen.body);
    return found;
  }

  private generateStatelessScreen(screen: Screen, state: AppState): string {
    const L: string[] = [];
    L.push(`class ${screen.name} extends StatelessWidget {`);
    L.push(`  const ${screen.name}({super.key});`);
    L.push('');
    L.push('  @override');
    L.push('  Widget build(BuildContext context) {');
    L.push('    double r(double s) => s * MediaQuery.sizeOf(context).width / 375;');
    L.push('    return Scaffold(');
    if (screen.backgroundColor) L.push(`      backgroundColor: ${this.color(screen.backgroundColor)},`);
    if (screen.appBar) L.push(this.appBarCode(screen.appBar, 6));
    L.push(`      body: ${this.widget(screen.body, state, 6).trim()},`);
    if (screen.fab) L.push(this.fabCode(screen.fab, 6));
    L.push('    );');
    L.push('  }');
    L.push('}');
    return L.join('\n');
  }

  private generateStatefulScreen(screen: Screen, state: AppState): string {
    const ss = screen.screenState!;
    const vars = ss.variables;
    const L: string[] = [];

    L.push(`class ${screen.name} extends StatefulWidget {`);
    L.push(`  const ${screen.name}({super.key});`);
    L.push('  @override');
    L.push(`  State<${screen.name}> createState() => _${screen.name}State();`);
    L.push('}');
    L.push('');
    L.push(`class _${screen.name}State extends State<${screen.name}> {`);

    const needsForm = this.screenNeedsForm(screen);
    if (needsForm) L.push('  final _formKey = GlobalKey<FormState>();');

    // State variable declarations
    for (const v of vars) {
      L.push(`  ${this.dartVarDeclaration(v)}`);
    }

    // TextEditingControllers for variables that can be bound to TextFields
    const textBindableTypes = new Set(['string', 'int', 'double']);
    const controllerVars = vars.filter(v => textBindableTypes.has(v.type));
    for (const v of controllerVars) {
      L.push(`  final _${v.name}Controller = TextEditingController();`);
    }

    // dispose
    if (controllerVars.length > 0) {
      L.push('');
      L.push('  @override');
      L.push('  void dispose() {');
      for (const v of controllerVars) {
        L.push(`    _${v.name}Controller.dispose();`);
      }
      L.push('    super.dispose();');
      L.push('  }');
    }

    // Action handler methods
    L.push('');
    L.push(...this.generateActionHandlers(screen, vars));

    // build method
    L.push('');
    L.push('  @override');
    L.push('  Widget build(BuildContext context) {');
    L.push('    double r(double s) => s * MediaQuery.sizeOf(context).width / 375;');
    L.push('    return Scaffold(');
    if (screen.backgroundColor) L.push(`      backgroundColor: ${this.color(screen.backgroundColor)},`);
    if (screen.appBar) L.push(this.appBarCode(screen.appBar, 6));
    const stBody = this.widget(screen.body, state, 6).trim();
    L.push(`      body: ${needsForm ? `Form(key: _formKey, child: ${stBody})` : stBody},`);
    if (screen.fab) L.push(this.fabCode(screen.fab, 6));
    L.push('    );');
    L.push('  }');
    L.push('}');
    return L.join('\n');
  }

  // ── Action handlers ──

  private generateActionHandlers(screen: Screen, vars: StateVariable[]): string[] {
    const L: string[] = [];
    // body + fab + appBar (shared with the validator's handler oracle).
    const actions = collectScreenActions(screen);

    const seen = new Set<string>();

    for (const a of actions) {
      if (!a || a.type === 'navigate' || a.type === 'pop' || a.type === 'none') continue;
      const key = `${a.type}_${a.listName || ''}_${a.fieldName || ''}_${a.valueFrom || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const methodName = this.actionMethodName(a);

      if (a.type === 'addItem' && a.listName) {
        const listVar = vars.find(v => v.name === a.listName);
        if (listVar?.type === 'itemList' && a.itemTemplate) {
          L.push(`  void ${methodName}() {`);
          L.push('    setState(() {');
          const templateParts: string[] = [];
          for (const [k, v] of Object.entries(a.itemTemplate)) {
            if (typeof v === 'string' && v.startsWith('{{') && v.endsWith('}}')) {
              const varName = v.slice(2, -2).trim();
              templateParts.push(`'${k}': _${varName}`);
            } else if (typeof v === 'boolean') {
              templateParts.push(`'${k}': ${v}`);
            } else if (typeof v === 'number') {
              templateParts.push(`'${k}': ${v}`);
            } else {
              templateParts.push(`'${k}': '${this.esc(String(v))}'`);
            }
          }
          // Validation: don't add if the primary text field is empty
          const textField = Object.entries(a.itemTemplate).find(([_, v]) =>
            typeof v === 'string' && v.startsWith('{{') && v.endsWith('}}')
          );
          if (textField) {
            const srcVar = (textField[1] as string).slice(2, -2).trim();
            L.push(`      if (_${srcVar}.trim().isEmpty) return;`);
          }
          L.push(`      _${a.listName}.add({${templateParts.join(', ')}});`);
          // Clear fields after add — only string vars have a controller and an
          // assignable '' (C15 flags non-string entries for repair).
          if (a.clearFields) {
            for (const f of a.clearFields) {
              if (vars.find(v => v.name === f)?.type !== 'string') continue;
              L.push(`      _${f} = '';`);
              L.push(`      _${f}Controller.clear();`);
            }
          }
          L.push('    });');
          L.push('  }');
        } else if (listVar?.type === 'stringList') {
          const srcVar = a.valueFrom || '';
          L.push(`  void ${methodName}() {`);
          L.push('    setState(() {');
          if (srcVar) {
            L.push(`      if (_${srcVar}.trim().isEmpty) return;`);
            L.push(`      _${a.listName}.add(_${srcVar});`);
            L.push(`      _${srcVar} = '';`);
            L.push(`      _${srcVar}Controller.clear();`);
          }
          L.push('    });');
          L.push('  }');
        }
        L.push('');
      }

      if (a.type === 'removeItem' && a.listName) {
        L.push(`  void ${methodName}(int index) {`);
        L.push('    setState(() {');
        L.push(`      _${a.listName}.removeAt(index);`);
        L.push('    });');
        L.push('  }');
        L.push('');
      }

      if (a.type === 'toggleItemField' && a.listName && a.fieldName) {
        L.push(`  void ${methodName}(int index) {`);
        L.push('    setState(() {');
        L.push(`      _${a.listName}[index]['${a.fieldName}'] = !(_${a.listName}[index]['${a.fieldName}'] as bool);`);
        L.push('    });');
        L.push('  }');
        L.push('');
      }

      if (a.type === 'increment' && a.fieldName) {
        L.push(`  void ${methodName}() {`);
        L.push(`    setState(() => _${a.fieldName}++);`);
        L.push('  }');
        L.push('');
      }

      if (a.type === 'decrement' && a.fieldName) {
        L.push(`  void ${methodName}() {`);
        L.push(`    setState(() => _${a.fieldName}--);`);
        L.push('  }');
        L.push('');
      }
    }

    return L;
  }

  private collectActions(node: WidgetNode): any[] {
    const results: any[] = [];
    if (node.props?.action) results.push(node.props.action);
    if (node.props?.onToggle) results.push(node.props.onToggle);
    if (node.props?.onDismissed) results.push(node.props.onDismissed);
    if (node.props?.onTap) results.push(node.props.onTap);
    if (node.props?.onSubmit) results.push(node.props.onSubmit);

    // Traverse widget nodes embedded in props (listTile's leading/title/trailing/subtitle, itemBuilder)
    for (const val of Object.values(node.props || {})) {
      if (val && typeof val === 'object' && 'type' in val && typeof val.type === 'string') {
        results.push(...this.collectActions(val as WidgetNode));
      }
    }

    if (node.children) {
      for (const child of node.children) {
        results.push(...this.collectActions(child));
      }
    }
    return results;
  }

  private actionMethodName(a: any): string {
    const parts = [a.type as string];
    if (a.listName) parts.push(a.listName);
    if (a.fieldName) parts.push(a.fieldName);
    return '_' + parts.map((p, i) => i === 0 ? p : p.charAt(0).toUpperCase() + p.slice(1)).join('');
  }

  // ── Variable declarations ──

  private dartVarDeclaration(v: StateVariable): string {
    switch (v.type) {
      case 'string':
        return `String _${v.name} = '${this.esc(String(v.initialValue ?? ''))}';`;
      case 'int':
        return `int _${v.name} = ${v.initialValue ?? 0};`;
      case 'double':
        return `double _${v.name} = ${v.initialValue ?? 0.0};`;
      case 'bool':
        return `bool _${v.name} = ${v.initialValue ?? false};`;
      case 'stringList': {
        const init = Array.isArray(v.initialValue) ? v.initialValue : [];
        if (init.length === 0) return `final List<String> _${v.name} = [];`;
        const elems = init.map(s => `'${this.esc(String(s ?? ''))}'`).join(', ');
        return `final List<String> _${v.name} = [${elems}];`;
      }
      case 'itemList': {
        const init = Array.isArray(v.initialValue) ? v.initialValue : [];
        if (init.length === 0) return `final List<Map<String, dynamic>> _${v.name} = [];`;
        const fieldType = new Map((v.itemFields ?? []).map(f => [f.name, f.type]));
        const rows = init.map((row: any) => {
          const pairs = Object.entries(row ?? {}).map(
            ([k, val]) => `'${k}': ${this.coerceMapValue(val, fieldType.get(k))}`,
          );
          return `{${pairs.join(', ')}}`;
        }).join(', ');
        return `final List<Map<String, dynamic>> _${v.name} = [${rows}];`;
      }
      default:
        return `dynamic _${v.name};`;
    }
  }

  // Coerce a seeded map value by its declared field type, falling back to the
  // JS runtime type when the field is undeclared. The list is Map<String,dynamic>
  // so any literal is valid Dart; coercion keeps `item['x'] as bool/int` casts safe.
  private coerceMapValue(val: any, type?: string): string {
    if (type === 'int' || type === 'double' || type === 'bool' || type === 'string') {
      return this.coerceLiteral(val, type);
    }
    if (typeof val === 'boolean' || typeof val === 'number') return String(val);
    return `'${this.esc(String(val ?? ''))}'`;
  }

  // ── Widget code generation ──

  private widget(node: WidgetNode, state: AppState, indent: number): string {
    const rendered = this.renderNode(node, state, indent);
    const vw = node.props?.visibleWhen;
    if (vw) {
      const pred = resolveVisibleWhen(vw, (n: string) => this.currentScreenVars.find(v => v.name === n)?.type);
      if (pred) {
        const pad = ' '.repeat(indent);
        const cp = ' '.repeat(indent + 2);
        return `${pad}Visibility(\n${cp}visible: ${pred.dart},\n${cp}child: ${rendered.trim()},\n${pad})`;
      }
    }
    return rendered;
  }

  private renderNode(node: WidgetNode, state: AppState, indent: number): string {
    const pad = ' '.repeat(indent);

    // customCode is the Phase 5 escape hatch — it has no descriptor.
    if (node.type === 'customCode') return this.wCustomCode(node, indent);

    // The descriptor (E0) is the single dispatch oracle, shared with the
    // validator: it decides whether a node renders via a hand-written imperative
    // emitter, the generic declarative renderer, or not at all. Keeping the
    // routing decision in one place is what stops codegen and validator from
    // disagreeing about which path a widget takes.
    const snap: DescriptorLookup = this.registry ?? widgetRegistry;
    const descriptor = descriptorFor(node.type, snap);
    if (!descriptor) {
      // Unknown type — the validator already fired C5; emit a harmless placeholder.
      return `${pad}const SizedBox.shrink()`;
    }

    if (descriptor.emit === 'template') {
      const def = snap.getDefinition(node.type);
      if (def) return this.renderFromDefinition(def, node, state, indent);
      return `${pad}const SizedBox.shrink()`;
    }

    return this.emitImperative(node.type, node, state, indent);
  }

  // Imperative emitter table — the hand-written lowerings the declarative format
  // cannot yet express (style merging, flex-fix, item iteration, validator chains).
  // Reached only for descriptors with emit:'imperative', so every node.type here
  // is guaranteed to be one of the 17 hardcoded widgets.
  private emitImperative(type: string, node: WidgetNode, state: AppState, indent: number): string {
    switch (type) {
      case 'text': return this.wText(node, indent);
      case 'button': return this.wButton(node, indent);
      case 'column': return this.wFlex('Column', node, state, indent);
      case 'row': return this.wFlex('Row', node, state, indent);
      case 'container': return this.wContainer(node, state, indent);
      case 'padding': return this.wPadding(node, state, indent);
      case 'sizedBox': return this.wSizedBox(node, state, indent);
      case 'card': return this.wCard(node, state, indent);
      case 'listView': return this.wListView(node, state, indent);
      case 'textField': return this.wTextField(node, indent);
      case 'center': return this.wCenter(node, state, indent);
      case 'expanded': return this.wExpanded(node, state, indent);
      case 'checkbox': return this.wCheckbox(node, indent);
      case 'listTile': return this.wListTile(node, state, indent);
      case 'switch': return this.wSwitch(node, indent);
      case 'dropdown': return this.wDropdown(node, indent);
      case 'radioGroup': return this.wRadioGroup(node, indent);
      default: return `${' '.repeat(indent)}const SizedBox.shrink()`;
    }
  }

  // ── Generic renderer for registry-defined widgets ──

  private renderFromDefinition(def: WidgetDefinition, node: WidgetNode, state: AppState, indent: number): string {
    const pad = ' '.repeat(indent);
    const cp = ' '.repeat(indent + 2);
    const parts: string[] = [];

    // State binding (e.g., Slider value/onChanged)
    if (def.stateBinding && node.props.boundTo) {
      const varName = node.props.boundTo;
      parts.push(`${def.stateBinding.valueProp}: _${varName}`);
      parts.push(`${def.stateBinding.onChangedProp}: (v) => setState(() => _${varName} = v)`);
    }

    for (const propDef of def.props) {
      const value = node.props[propDef.name];
      if (value === undefined && propDef.optional) continue;

      const resolved = value ?? propDef.defaultValue;
      if (resolved === undefined) continue;

      const dartValue = this.convertPropValue(resolved, propDef.type);

      if (propDef.dartParam === '') {
        // Positional argument (e.g., Image.network('url'), Icon(Icons.star))
        parts.unshift(dartValue);
      } else {
        parts.push(`${propDef.dartParam}: ${dartValue}`);
      }
    }

    // E2 — composition slots: a declarative widget can now wrap children.
    for (const slot of def.slots ?? []) {
      const fromProp = node.props?.[slot.name];
      if (slot.kind === 'single') {
        const child = isWidgetNode(fromProp) ? fromProp : node.children?.[0];
        if (child) {
          parts.push(`${slot.dartParam}: ${this.widget(child, state, indent + 2).trim()}`);
        }
      } else {
        const list: WidgetNode[] = Array.isArray(fromProp)
          ? fromProp.filter(isWidgetNode)
          : (slot.name === 'children' ? (node.children ?? []) : []);
        if (list.length > 0) {
          const kids = list.map(c => this.widget(c, state, indent + 4)).join(',\n');
          parts.push(`${slot.dartParam}: [\n${kids},\n${cp}]`);
        }
      }
    }

    // E2.3 — events: lower an Action under a recognized prop key into the widget's
    // Dart callback. actionExpression yields a tear-off / closure identical to the
    // button path; collectScreenActions already harvested it so the handler exists.
    for (const ev of def.events ?? []) {
      const action = node.props?.[ev.name];
      if (action && typeof action === 'object') {
        parts.push(`${ev.dartParam}: ${this.actionExpression(action, indent + 2)}`);
      }
    }

    if (parts.length === 0) {
      return `${pad}${def.dartWidget}()`;
    }

    if (parts.length <= 2 && parts.every(p => p.length < 40)) {
      return `${pad}${def.dartWidget}(${parts.join(', ')})`;
    }

    return `${pad}${def.dartWidget}(\n${cp}${parts.join(`,\n${cp}`)},\n${pad})`;
  }

  private convertPropValue(value: any, type: string): string {
    switch (type) {
      case 'number': return String(value);
      case 'size': return `r(${value})`;
      case 'string': return this.interpolateString(String(value));
      case 'bool': return String(value);
      case 'color': return this.color(String(value));
      case 'icon': return this.icon(String(value));
      case 'edgeInsets': return this.edgeInsets(value);
      default: return String(value);
    }
  }

  // ── customCode escape hatch (Phase 5) ─────────────────────────────────────

  private wCustomCode(node: WidgetNode, indent: number): string {
    const pad = ' '.repeat(indent);
    const GATE_OPEN =
      process.env.FLOWCRAFT_PHASE5 === '1' && process.env.FLOWCRAFT_CUSTOMCODE === '1';

    if (!GATE_OPEN || !node.props?.custom?.dart) {
      // Gate closed or no dart fragment — emit silent placeholder (C14 warns about this)
      return `${pad}const SizedBox.shrink()`;
    }

    const custom = node.props.custom;
    const dart = String(custom.dart);
    const stateDeps: string[] = Array.isArray(custom.interface?.stateDeps) ? custom.interface.stateDeps : [];
    const cp = ' '.repeat(indent + 2);
    const cpp = ' '.repeat(indent + 4);

    const lines: string[] = [`${pad}Builder(`];
    lines.push(`${cp}builder: (context) {`);
    for (const dep of stateDeps) {
      lines.push(`${cpp}final _dep_${dep} = _${dep};`);
    }
    lines.push(`${cpp}return (${dart});`);
    lines.push(`${cp}},`);
    lines.push(`${pad})`);
    return lines.join('\n');
  }

  // ── Shared binding interpolation ──

  /**
   * Lower a possibly-{{binding}} string into a Dart string literal (incl. quotes).
   * Shared by wText AND the declarative template renderer (convertPropValue) so a
   * registry widget's string prop interpolates bindings identically — one lowering,
   * no drift. Literal segments are esc()'d (apostrophe / backslash / $) so bound
   * text can't terminate or mis-interpolate the generated Dart string.
   */
  private interpolateString(content: string): string {
    if (!(content.includes('{{') && content.includes('}}'))) {
      return `'${this.esc(content)}'`;
    }
    const re = /\{\{(.+?)\}\}/g;
    let out = '';
    let last = 0;
    let m: RegExpExecArray | null;
    const lookup = (n: string) => this.currentScreenVars.find(v => v.name === n)?.type;
    while ((m = re.exec(content)) !== null) {
      out += this.esc(content.slice(last, m.index));
      const trimmed = m[1].trim();
      if (trimmed === 'item') out += `\${item}`;
      else if (trimmed.startsWith('item.')) out += `\${item['${trimmed.slice(5)}']}`;
      else {
        const computed = resolveComputed(trimmed, lookup);
        out += computed ? `\${${computed.dart}}` : `\${_${trimmed}}`;
      }
      last = m.index + m[0].length;
    }
    out += this.esc(content.slice(last));
    return `'${out}'`;
  }

  // ── Hardcoded widgets (complex logic) ──

  private wText(n: WidgetNode, ind: number): string {
    const pad = ' '.repeat(ind);
    const p = n.props;
    const content = String(p[TEXT_CONTENT_PROP] ?? '');

    // Data binding: {{variable}} / {{item.field}} (shared with template props).
    const contentExpr = this.interpolateString(content);

    const parts: string[] = [contentExpr];

    // Build a SINGLE TextStyle. A static style and a conditional decoration must
    // share one `style:` arg — emitting two is a duplicate-named-argument error.
    const styleArgs: string[] = [];
    if (p.style) {
      if (p.style.fontSize) styleArgs.push(`fontSize: r(${p.style.fontSize})`);
      if (p.style.fontWeight) styleArgs.push(`fontWeight: ${this.fontWeight(p.style.fontWeight)}`);
      if (p.style.color) styleArgs.push(`color: ${this.color(p.style.color)}`);
      if (p.style.fontStyle === 'italic') styleArgs.push('fontStyle: FontStyle.italic');
      if (p.style.letterSpacing) styleArgs.push(`letterSpacing: r(${p.style.letterSpacing})`);
      // A conditional decoration overrides any static one.
      if (p.style.decoration && !p.conditionalDecoration) {
        styleArgs.push(`decoration: ${this.textDecoration(p.style.decoration)}`);
      }
    }
    if (p.conditionalDecoration) {
      const cd = p.conditionalDecoration;
      styleArgs.push(`decoration: (item['${cd.field}'] as bool? ?? false) ? TextDecoration.lineThrough : TextDecoration.none`);
    }
    if (styleArgs.length > 0) parts.push(`style: TextStyle(${styleArgs.join(', ')})`);

    if (p.textAlign) parts.push(`textAlign: TextAlign.${p.textAlign}`);
    if (p.maxLines) parts.push(`maxLines: ${p.maxLines}`);

    return `${pad}Text(${parts.join(', ')})`;
  }

  private wButton(n: WidgetNode, ind: number): string {
    const pad = ' '.repeat(ind);
    const cp = ' '.repeat(ind + 2);
    const p = n.props;
    const variant = p.variant || 'elevated';
    const wName = variant === 'text' ? 'TextButton'
      : variant === 'outlined' ? 'OutlinedButton'
      : variant === 'icon' ? 'IconButton'
      : 'ElevatedButton';

    const onPressed = this.actionExpression(p.action, ind + 2);

    if (variant === 'icon') {
      const parts = [`onPressed: ${onPressed}`, `icon: Icon(${this.icon(p.icon || 'circle')})`];
      if (p.iconSize) parts.push(`iconSize: r(${p.iconSize})`);
      if (p.color) parts.push(`color: ${this.color(p.color)}`);
      return `${pad}IconButton(\n${cp}${parts.join(`,\n${cp}`)},\n${pad})`;
    }

    const btnParts: string[] = [`onPressed: ${onPressed}`];

    const styleParts: string[] = [];
    if (p.backgroundColor) styleParts.push(`backgroundColor: WidgetStatePropertyAll(${this.color(p.backgroundColor)})`);
    if (p.foregroundColor) styleParts.push(`foregroundColor: WidgetStatePropertyAll(${this.color(p.foregroundColor)})`);
    if (p.borderRadius !== undefined) styleParts.push(`shape: WidgetStatePropertyAll(RoundedRectangleBorder(borderRadius: BorderRadius.circular(${p.borderRadius})))`);
    if (p.elevation !== undefined) styleParts.push(`elevation: WidgetStatePropertyAll(${p.elevation})`);
    if (p.fontSize) styleParts.push(`textStyle: WidgetStatePropertyAll(TextStyle(fontSize: r(${p.fontSize})))`);
    if (p.minimumSize) {
      const w = p.minimumSize.width || 0;
      const h = p.minimumSize.height || 48;
      styleParts.push(`minimumSize: WidgetStatePropertyAll(Size(${w > 0 ? `r(${w})` : 'double.infinity'}, r(${h})))`);
    }
    if (p.padding) {
      const h = p.padding.horizontal || 16;
      const v = p.padding.vertical || 8;
      styleParts.push(`padding: WidgetStatePropertyAll(EdgeInsets.symmetric(horizontal: r(${h}), vertical: r(${v})))`);
    }
    if (styleParts.length > 0) btnParts.push(`style: ButtonStyle(${styleParts.join(', ')})`);

    let child: string;
    if (p.icon) {
      child = `Row(mainAxisSize: MainAxisSize.min, children: [Icon(${this.icon(p.icon)}), const SizedBox(width: 8), Text('${this.esc(p.label || 'Button')}')])`;
    } else {
      child = `Text('${this.esc(p.label || 'Button')}')`;
    }
    btnParts.push(`child: ${child}`);

    return `${pad}${wName}(\n${cp}${btnParts.join(`,\n${cp}`)},\n${pad})`;
  }

  private wImage(n: WidgetNode, ind: number): string {
    const pad = ' '.repeat(ind);
    const p = n.props;
    const parts = [`'${this.esc(p.src || 'https://via.placeholder.com/150')}'`];
    if (p.width) parts.push(`width: r(${p.width})`);
    if (p.height) parts.push(`height: r(${p.height})`);
    if (p.fit) parts.push(`fit: BoxFit.${p.fit}`);
    return `${pad}Image.network(${parts.join(', ')})`;
  }

  private wIcon(n: WidgetNode, ind: number): string {
    const pad = ' '.repeat(ind);
    const p = n.props;
    const parts = [this.icon(p.name || 'star')];
    if (p.size) parts.push(`size: ${p.size}`);
    if (p.color) parts.push(`color: ${this.color(p.color)}`);
    return `${pad}Icon(${parts.join(', ')})`;
  }

  private wFlex(type: string, n: WidgetNode, state: AppState, ind: number): string {
    const pad = ' '.repeat(ind);
    const cp = ' '.repeat(ind + 2);
    const p = n.props;
    const parts: string[] = [];

    if (p.mainAxisAlignment) parts.push(`mainAxisAlignment: MainAxisAlignment.${p.mainAxisAlignment}`);
    if (p.crossAxisAlignment) parts.push(`crossAxisAlignment: CrossAxisAlignment.${p.crossAxisAlignment}`);

    const children = (n.children || []).map(c => {
      const fixed = this.fixFlexChild(type, c);
      return this.widget(fixed, state, ind + 4);
    });
    parts.push(`children: [\n${children.join(',\n')},\n${cp}]`);

    return `${pad}${type}(\n${cp}${parts.join(`,\n${cp}`)},\n${pad})`;
  }

  /**
   * Fixes common Flutter layout issues by wrapping children appropriately.
   * Returns the (possibly wrapped) WidgetNode.
   */
  private fixFlexChild(parentType: string, child: WidgetNode): WidgetNode {
    if (child.type === 'expanded' || child.type === 'spacer') return child;

    const SCROLLABLE = new Set(['listView', 'gridView']);
    const NEEDS_WIDTH_CONSTRAINT = new Set(['textField']);
    const FLEX_TYPES = new Set(['column', 'row']);

    // Column children: scrollables need Expanded to get bounded height
    if (parentType === 'Column' && SCROLLABLE.has(child.type)) {
      return { type: 'expanded', props: {}, children: [child] };
    }

    // Column children: nested Column/Row with Expanded children needs wrapping
    if (parentType === 'Column' && child.type === 'column' && this.hasExpandedChild(child)) {
      return { type: 'expanded', props: {}, children: [child] };
    }

    // Row children: TextField needs Expanded (no intrinsic width)
    if (parentType === 'Row' && NEEDS_WIDTH_CONSTRAINT.has(child.type)) {
      return { type: 'expanded', props: {}, children: [child] };
    }

    // Row children: nested Row with Expanded children needs wrapping
    if (parentType === 'Row' && child.type === 'row' && this.hasExpandedChild(child)) {
      return { type: 'expanded', props: {}, children: [child] };
    }

    // Row children: vertical ListView needs bounded height+width
    if (parentType === 'Row' && child.type === 'listView' && child.props.scrollDirection !== 'horizontal') {
      return { type: 'expanded', props: {}, children: [child] };
    }

    return child;
  }

  private hasExpandedChild(node: WidgetNode): boolean {
    return (node.children || []).some(c => c.type === 'expanded' || c.type === 'spacer');
  }

  /**
   * Unwraps Expanded/Spacer from a child that's NOT inside a Flex widget.
   * Expanded only works as a direct child of Column/Row/Flex — elsewhere it crashes.
   */
  private unwrapExpandedIfNeeded(child: WidgetNode): WidgetNode {
    if (child.type === 'expanded' && child.children?.[0]) {
      return child.children[0];
    }
    if (child.type === 'spacer') {
      return { type: 'sizedBox', props: { height: 16 } };
    }
    return child;
  }

  private wContainer(n: WidgetNode, state: AppState, ind: number): string {
    const pad = ' '.repeat(ind);
    const cp = ' '.repeat(ind + 2);
    const p = n.props;
    const parts: string[] = [];

    if (p.width) parts.push(`width: r(${p.width})`);
    if (p.height) parts.push(`height: r(${p.height})`);
    if (p.padding) parts.push(`padding: ${this.edgeInsets(p.padding)}`);
    if (p.margin) parts.push(`margin: ${this.edgeInsets(p.margin)}`);
    if (p.alignment) parts.push(`alignment: Alignment.${p.alignment}`);
    if (p.decoration) parts.push(`decoration: ${this.boxDecoration(p.decoration)}`);
    else if (p.color) parts.push(`color: ${this.color(p.color)}`);
    if (n.children?.[0]) {
      const child = this.unwrapExpandedIfNeeded(n.children[0]);
      parts.push(`child: ${this.widget(child, state, ind + 2).trim()}`);
    }
    if (parts.length === 0) {
      return `${pad}Container()`;
    }
    return `${pad}Container(\n${cp}${parts.join(`,\n${cp}`)},\n${pad})`;
  }

  private wPadding(n: WidgetNode, state: AppState, ind: number): string {
    const pad = ' '.repeat(ind);
    const cp = ' '.repeat(ind + 2);
    const parts = [`padding: ${this.edgeInsets(n.props.padding || { all: 8 })}`];
    if (n.children?.[0]) {
      const child = this.unwrapExpandedIfNeeded(n.children[0]);
      parts.push(`child: ${this.widget(child, state, ind + 2).trim()}`);
    }
    return `${pad}Padding(\n${cp}${parts.join(`,\n${cp}`)},\n${pad})`;
  }

  private wSizedBox(n: WidgetNode, state: AppState, ind: number): string {
    const pad = ' '.repeat(ind);
    const p = n.props;
    const parts: string[] = [];
    if (p.width) parts.push(`width: r(${p.width})`);
    if (p.height) parts.push(`height: r(${p.height})`);
    if (n.children?.[0]) {
      const child = this.unwrapExpandedIfNeeded(n.children[0]);
      parts.push(`child: ${this.widget(child, state, ind + 2).trim()}`);
    }
    return `${pad}SizedBox(${parts.join(', ')})`;
  }

  private wCard(n: WidgetNode, state: AppState, ind: number): string {
    const pad = ' '.repeat(ind);
    const cp = ' '.repeat(ind + 2);
    const p = n.props;
    const parts: string[] = [];
    if (p.elevation !== undefined) parts.push(`elevation: ${p.elevation}`);
    if (p.margin) parts.push(`margin: ${this.edgeInsets(p.margin)}`);
    if (p.color) parts.push(`color: ${this.color(p.color)}`);
    if (p.shadowColor) parts.push(`shadowColor: ${this.color(p.shadowColor)}`);
    if (p.borderRadius !== undefined) parts.push(`shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(${p.borderRadius}))`);
    if (n.children?.[0]) {
      const child = this.unwrapExpandedIfNeeded(n.children[0]);
      parts.push(`child: ${this.widget(child, state, ind + 2).trim()}`);
    }
    if (parts.length === 0) {
      return `${pad}Card()`;
    }
    return `${pad}Card(\n${cp}${parts.join(`,\n${cp}`)},\n${pad})`;
  }

  private wListView(n: WidgetNode, state: AppState, ind: number): string {
    const pad = ' '.repeat(ind);
    const cp = ' '.repeat(ind + 2);
    const p = n.props;

    // Data-bound ListView.builder
    if (p.dataSource) {
      const parts: string[] = [];
      parts.push(`itemCount: _${p.dataSource}.length`);
      if (p.padding) parts.push(`padding: ${this.edgeInsets(p.padding)}`);
      if (p.scrollDirection === 'horizontal') parts.push('scrollDirection: Axis.horizontal');

      // itemBuilder
      if (p.itemBuilder) {
        const itemWidget = this.widget(p.itemBuilder as WidgetNode, state, ind + 8).trim();
        parts.push(`itemBuilder: (context, index) {\n${cp}    final item = _${p.dataSource}[index];\n${cp}    return ${itemWidget};\n${cp}  }`);
      } else if (n.children?.[0]) {
        const itemWidget = this.widget(n.children[0], state, ind + 8).trim();
        parts.push(`itemBuilder: (context, index) {\n${cp}    final item = _${p.dataSource}[index];\n${cp}    return ${itemWidget};\n${cp}  }`);
      }

      return `${pad}ListView.builder(\n${cp}${parts.join(`,\n${cp}`)},\n${pad})`;
    }

    // Static ListView (shrinkWrap for safety when nested)
    const parts: string[] = [];
    parts.push('shrinkWrap: true');
    parts.push('physics: const ClampingScrollPhysics()');
    if (p.scrollDirection === 'horizontal') parts.push('scrollDirection: Axis.horizontal');
    if (p.padding) parts.push(`padding: ${this.edgeInsets(p.padding)}`);
    const children = (n.children || []).map(c => this.widget(c, state, ind + 4));
    parts.push(`children: [\n${children.join(',\n')},\n${cp}]`);
    return `${pad}ListView(\n${cp}${parts.join(`,\n${cp}`)},\n${pad})`;
  }

  private wTextField(n: WidgetNode, ind: number): string {
    const pad = ' '.repeat(ind);
    const cp = ' '.repeat(ind + 2);
    const p = n.props;
    const parts: string[] = [];

    const decParts: string[] = [];
    if (p.label) decParts.push(`labelText: '${this.esc(p.label)}'`);
    if (p.hint) decParts.push(`hintText: '${this.esc(p.hint)}'`);
    if (p.prefixIcon) decParts.push(`prefixIcon: Icon(${this.icon(p.prefixIcon)})`);
    decParts.push('border: const OutlineInputBorder()');
    parts.push(`decoration: InputDecoration(${decParts.join(', ')})`);

    if (p.obscureText) parts.push('obscureText: true');

    // Data binding
    if (p.boundTo) {
      parts.push(`controller: _${p.boundTo}Controller`);
      const varDef = this.currentScreenVars.find(v => v.name === p.boundTo);
      const varType = varDef?.type || 'string';
      if (varType === 'int') {
        parts.push(`onChanged: (v) => setState(() => _${p.boundTo} = int.tryParse(v) ?? 0)`);
        parts.push(`keyboardType: TextInputType.number`);
      } else if (varType === 'double') {
        parts.push(`onChanged: (v) => setState(() => _${p.boundTo} = double.tryParse(v) ?? 0.0)`);
        parts.push(`keyboardType: TextInputType.number`);
      } else {
        parts.push(`onChanged: (v) => setState(() => _${p.boundTo} = v)`);
      }
    }

    // Validation → TextFormField with a validator + inline autovalidation.
    const hasValidators = Array.isArray(p.validators) && p.validators.length > 0;

    // Submit action (TextField → onSubmitted, TextFormField → onFieldSubmitted)
    if (p.onSubmit) {
      const methodName = this.actionMethodName(p.onSubmit);
      parts.push(`${hasValidators ? 'onFieldSubmitted' : 'onSubmitted'}: (_) => ${methodName}()`);
    }

    if (hasValidators) {
      parts.push(this.buildFieldValidator(p.validators));
      parts.push('autovalidateMode: AutovalidateMode.onUserInteraction');
      return `${pad}TextFormField(\n${cp}${parts.join(`,\n${cp}`)},\n${pad})`;
    }

    return `${pad}TextField(\n${cp}${parts.join(`,\n${cp}`)},\n${pad})`;
  }

  // Lowers a textField `validators` array to a Dart `validator:` callback.
  private buildFieldValidator(validators: any[]): string {
    const checks: string[] = [];
    for (const v of validators) {
      if (!v || typeof v !== 'object') continue;
      if (v.rule === 'required') {
        checks.push(`if (value == null || value.isEmpty) return '${this.esc(v.message || 'Required')}';`);
      } else if (v.rule === 'email') {
        checks.push(`if (value != null && value.isNotEmpty && !RegExp(r'^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$').hasMatch(value)) return '${this.esc(v.message || 'Enter a valid email')}';`);
      } else if (v.rule === 'minLength') {
        const n = Number(v.value) || 0;
        checks.push(`if ((value?.length ?? 0) < ${n}) return '${this.esc(v.message || `Must be at least ${n} characters`)}';`);
      }
    }
    return `validator: (value) { ${checks.join(' ')} return null; }`;
  }

  private wDropdown(n: WidgetNode, ind: number): string {
    const pad = ' '.repeat(ind);
    const cp = ' '.repeat(ind + 2);
    const p = n.props;
    const options: any[] = Array.isArray(p.options) ? p.options : [];
    const bound = p.boundTo;
    const items = options.map(o =>
      `${cp}  DropdownMenuItem(value: '${this.esc(String(o?.value ?? ''))}', child: Text('${this.esc(String(o?.label ?? o?.value ?? ''))}')),`,
    ).join('\n');
    const parts: string[] = [];
    parts.push(`decoration: InputDecoration(${p.label ? `labelText: '${this.esc(p.label)}', ` : ''}border: const OutlineInputBorder())`);
    if (bound) parts.push(`value: _${bound}.isEmpty ? null : _${bound}`);
    parts.push(`items: [\n${items}\n${cp}]`);
    if (bound) parts.push(`onChanged: (v) => setState(() => _${bound} = v ?? '')`);
    return `${pad}DropdownButtonFormField<String>(\n${cp}${parts.join(`,\n${cp}`)},\n${pad})`;
  }

  private wRadioGroup(n: WidgetNode, ind: number): string {
    const pad = ' '.repeat(ind);
    const cp = ' '.repeat(ind + 2);
    const p = n.props;
    const options: any[] = Array.isArray(p.options) ? p.options : [];
    const bound = p.boundTo;
    const groupValue = bound ? `_${bound}` : `''`;
    const onChanged = bound ? `(v) => setState(() => _${bound} = v ?? '')` : `(v) {}`;
    const tiles = options.map(o =>
      `${cp}  RadioListTile<String>(title: Text('${this.esc(String(o?.label ?? o?.value ?? ''))}'), value: '${this.esc(String(o?.value ?? ''))}', groupValue: ${groupValue}, onChanged: ${onChanged}),`,
    ).join('\n');
    return `${pad}Column(\n${cp}children: [\n${tiles}\n${cp}],\n${pad})`;
  }

  private wCheckbox(n: WidgetNode, ind: number): string {
    const pad = ' '.repeat(ind);
    const p = n.props;

    // Bound to an item field in a list (used inside itemBuilder context)
    if (p.boundToItemField) {
      const onChanged = p.onToggle
        ? `(_) => ${this.actionMethodName(p.onToggle)}(index)`
        : 'null';
      return `${pad}Checkbox(\n${pad}  value: item['${p.boundToItemField}'] as bool? ?? false,\n${pad}  onChanged: ${onChanged},\n${pad})`;
    }

    // Bound to a simple bool state variable
    if (p.boundTo) {
      return `${pad}Checkbox(\n${pad}  value: _${p.boundTo},\n${pad}  onChanged: (v) => setState(() => _${p.boundTo} = v ?? false),\n${pad})`;
    }

    return `${pad}Checkbox(value: ${p.value ?? false}, onChanged: null)`;
  }

  private wSwitch(n: WidgetNode, ind: number): string {
    const pad = ' '.repeat(ind);
    const p = n.props;
    if (p.boundTo) {
      return `${pad}Switch(\n${pad}  value: _${p.boundTo},\n${pad}  onChanged: (v) => setState(() => _${p.boundTo} = v),\n${pad})`;
    }
    return `${pad}Switch(value: ${p.value ?? false}, onChanged: null)`;
  }

  private wListTile(n: WidgetNode, state: AppState, ind: number): string {
    const pad = ' '.repeat(ind);
    const cp = ' '.repeat(ind + 2);
    const p = n.props;
    const parts: string[] = [];

    if (p.title) parts.push(`title: ${this.widget(p.title as WidgetNode, state, 0).trim()}`);
    if (p.subtitle) parts.push(`subtitle: ${this.widget(p.subtitle as WidgetNode, state, 0).trim()}`);
    if (p.leading) parts.push(`leading: ${this.widget(p.leading as WidgetNode, state, 0).trim()}`);
    if (p.trailing) parts.push(`trailing: ${this.widget(p.trailing as WidgetNode, state, 0).trim()}`);

    if (p.onTap) {
      parts.push(`onTap: ${this.actionExpression(p.onTap, ind + 2)}`);
    }

    if (parts.length === 0) {
      parts.push(`title: Text('')`);
    }

    // Dismissible wrapper
    if (p.onDismissed) {
      const methodName = this.actionMethodName(p.onDismissed);
      const inner = `ListTile(\n${cp}${parts.join(`,\n${cp}`)},\n${pad})`;
      return `${pad}Dismissible(\n${cp}key: ValueKey(index),\n${cp}onDismissed: (_) => ${methodName}(index),\n${cp}background: Container(color: Colors.red, alignment: Alignment.centerRight, padding: const EdgeInsets.only(right: 16), child: const Icon(Icons.delete, color: Colors.white)),\n${cp}child: ${inner},\n${pad})`;
    }

    return `${pad}ListTile(\n${cp}${parts.join(`,\n${cp}`)},\n${pad})`;
  }

  private wCenter(n: WidgetNode, state: AppState, ind: number): string {
    const pad = ' '.repeat(ind);
    if (n.children?.[0]) {
      const unwrapped = this.unwrapExpandedIfNeeded(n.children[0]);
      const child = this.widget(unwrapped, state, ind + 2).trim();
      return `${pad}Center(\n${' '.repeat(ind + 2)}child: ${child},\n${pad})`;
    }
    return `${pad}const Center()`;
  }

  private wExpanded(n: WidgetNode, state: AppState, ind: number): string {
    const pad = ' '.repeat(ind);
    const cp = ' '.repeat(ind + 2);
    const parts: string[] = [];
    if (n.props.flex) parts.push(`flex: ${n.props.flex}`);
    if (n.children?.[0]) parts.push(`child: ${this.widget(n.children[0], state, ind + 2).trim()}`);
    if (parts.length === 0) {
      return `${pad}Expanded(child: SizedBox.shrink())`;
    }
    return `${pad}Expanded(\n${cp}${parts.join(`,\n${cp}`)},\n${pad})`;
  }

  private wDivider(n: WidgetNode, ind: number): string {
    const pad = ' '.repeat(ind);
    const p = n.props;
    const parts: string[] = [];
    if (p.height) parts.push(`height: r(${p.height})`);
    if (p.thickness) parts.push(`thickness: r(${p.thickness})`);
    if (p.color) parts.push(`color: ${this.color(p.color)}`);
    return `${pad}Divider(${parts.join(', ')})`;
  }

  // ── Action expression ──

  private actionExpression(action: any, ind: number): string {
    if (!action) return '() {}';
    const pad = ' '.repeat(ind);

    const methodName = this.actionMethodName(action);
    const INDEX_REQUIRED = new Set(['removeItem', 'toggleItemField']);

    switch (action.type) {
      case 'navigate': {
        // Resolve via the shared resolver: screenId → route, literal route, or a
        // sentinel the validator (C16) flags rather than a silent wrong guess.
        const route = resolveNavRoute(action.target || '', this.screenIdToRoute);
        return `() => Navigator.pushNamed(context, '${route}')`;
      }
      case 'pop':
        return '() => Navigator.pop(context)';
      case 'removeItem':
      case 'toggleItemField':
        return `() => ${methodName}(index)`;
      case 'addItem':
      case 'increment':
      case 'decrement':
        return `${methodName}`;
      case 'setValue':
        return this.setValueClosure(action);
      case 'clearField':
        return this.clearFieldClosure(action);
      case 'showSnackBar':
        return `() => ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('${this.esc(String(action.message ?? ''))}')))`;
      case 'showDialog': {
        const titlePart = action.title ? `title: Text('${this.esc(String(action.title))}'), ` : '';
        return `() => showDialog(context: context, builder: (ctx) => AlertDialog(${titlePart}content: Text('${this.esc(String(action.message ?? ''))}'), actions: [TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('OK'))]))`;
      }
      case 'submitForm':
        return `() { if (_formKey.currentState?.validate() ?? false) { ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('${this.esc(String(action.message ?? 'Submitted'))}'))); } }`;
      default:
        return '() {}';
    }
  }

  // Inline closures (no named handler) — avoids any undeclared-method risk.
  private setValueClosure(a: any): string {
    const field = a.fieldName;
    if (!field) return '() {}';
    const targetType = this.currentScreenVars.find(v => v.name === field)?.type ?? 'string';
    const valExpr = a.valueFrom ? `_${a.valueFrom}` : this.coerceLiteral(a.value, targetType);
    return `() => setState(() => _${field} = ${valExpr})`;
  }

  private clearFieldClosure(a: any): string {
    const targets: string[] = Array.isArray(a.clearFields) && a.clearFields.length
      ? a.clearFields
      : (a.fieldName ? [a.fieldName] : []);
    if (targets.length === 0) return '() {}';
    const stmts: string[] = [];
    for (const f of targets) {
      const t = this.currentScreenVars.find(v => v.name === f)?.type ?? 'string';
      if (t === 'stringList' || t === 'itemList') {
        stmts.push(`_${f}.clear();`);            // final list — reset in place
      } else {
        const empty = t === 'int' ? '0' : t === 'double' ? '0.0' : t === 'bool' ? 'false' : `''`;
        stmts.push(`_${f} = ${empty};`);
        if (t === 'string' || t === 'int' || t === 'double') stmts.push(`_${f}Controller.clear();`);
      }
    }
    return `() => setState(() { ${stmts.join(' ')} })`;
  }

  private coerceLiteral(value: any, type: string): string {
    switch (type) {
      case 'int': { const n = parseInt(value, 10); return String(Number.isFinite(n) ? n : 0); }
      case 'double': { const n = parseFloat(value); if (!Number.isFinite(n)) return '0.0'; return Number.isInteger(n) ? n.toFixed(1) : String(n); }
      case 'bool': return value === true || value === 'true' ? 'true' : 'false';
      default: return `'${this.esc(String(value ?? ''))}'`;
    }
  }

  // ── AppBar / FAB ──

  private appBarCode(ab: any, ind: number): string {
    const pad = ' '.repeat(ind);
    const cp = ' '.repeat(ind + 2);
    const L: string[] = [];
    L.push(`${pad}appBar: AppBar(`);
    L.push(`${cp}title: Text('${this.esc(ab.title)}'),`);
    if (ab.centerTitle !== undefined) L.push(`${cp}centerTitle: ${ab.centerTitle},`);
    if (ab.backgroundColor) L.push(`${cp}backgroundColor: ${this.color(ab.backgroundColor)},`);
    if (ab.foregroundColor) L.push(`${cp}foregroundColor: ${this.color(ab.foregroundColor)},`);
    if (ab.elevation !== undefined) L.push(`${cp}elevation: ${ab.elevation},`);
    if (ab.titleFontSize || ab.titleFontWeight) {
      const ts: string[] = [];
      if (ab.titleFontSize) ts.push(`fontSize: r(${ab.titleFontSize})`);
      if (ab.titleFontWeight) ts.push(`fontWeight: ${this.fontWeight(ab.titleFontWeight)}`);
      L.push(`${cp}titleTextStyle: TextStyle(${ts.join(', ')}),`);
    }
    if (ab.actions?.length > 0) {
      L.push(`${cp}actions: [`);
      for (const a of ab.actions) {
        L.push(`${cp}  IconButton(icon: Icon(${this.icon(a.icon)}), onPressed: ${this.actionExpression(a.action, ind + 4)}),`);
      }
      L.push(`${cp}],`);
    }
    L.push(`${pad}),`);
    return L.join('\n');
  }

  private fabCode(fab: any, ind: number): string {
    const pad = ' '.repeat(ind);
    const onPressed = this.actionExpression(fab.action, ind + 2);
    if (fab.label) {
      return `${pad}floatingActionButton: FloatingActionButton.extended(\n${pad}  onPressed: ${onPressed},\n${pad}  icon: Icon(${this.icon(fab.icon)}),\n${pad}  label: Text('${this.esc(fab.label)}'),\n${pad}),`;
    }
    return `${pad}floatingActionButton: FloatingActionButton(\n${pad}  onPressed: ${onPressed},\n${pad}  child: Icon(${this.icon(fab.icon)}),\n${pad}),`;
  }

  // ── Helpers ──

  private color(hex: string): string {
    return resolveColor(hex);
  }

  private namedColor(name: string): string | null {
    return namedColorShared(name);
  }

  private icon(name: string): string {
    return `Icons.${name}`;
  }

  private fontWeight(w: string): string {
    const m: Record<string, string> = {
      normal: 'FontWeight.normal', bold: 'FontWeight.bold',
      w100: 'FontWeight.w100', w200: 'FontWeight.w200', w300: 'FontWeight.w300',
      w400: 'FontWeight.w400', w500: 'FontWeight.w500', w600: 'FontWeight.w600',
      w700: 'FontWeight.w700', w800: 'FontWeight.w800', w900: 'FontWeight.w900',
    };
    return m[w] || 'FontWeight.normal';
  }

  private textDecoration(d: string): string {
    const m: Record<string, string> = {
      none: 'TextDecoration.none', underline: 'TextDecoration.underline',
      lineThrough: 'TextDecoration.lineThrough', overline: 'TextDecoration.overline',
    };
    return m[d] || 'TextDecoration.none';
  }

  private edgeInsets(e: any): string {
    if (!e) return 'EdgeInsets.zero';
    if (e.all !== undefined) return `EdgeInsets.all(r(${e.all}))`;
    if (e.horizontal !== undefined || e.vertical !== undefined) {
      const h = e.horizontal ? `horizontal: r(${e.horizontal})` : '';
      const v = e.vertical ? `vertical: r(${e.vertical})` : '';
      return `EdgeInsets.symmetric(${[h, v].filter(Boolean).join(', ')})`;
    }
    const t = e.top || 0, b = e.bottom || 0, l = e.left || 0, rv = e.right || 0;
    if (t === b && l === rv && t === l) return `EdgeInsets.all(r(${t}))`;
    if (t === b && l === rv) return `EdgeInsets.symmetric(horizontal: r(${l}), vertical: r(${t}))`;
    return `EdgeInsets.only(${[t ? `top: r(${t})` : '', b ? `bottom: r(${b})` : '', l ? `left: r(${l})` : '', rv ? `right: r(${rv})` : ''].filter(Boolean).join(', ')})`;
  }

  private boxDecoration(d: any): string {
    const parts: string[] = [];
    if (d.color && !d.gradient) parts.push(`color: ${this.color(d.color)}`);
    if (d.borderRadius !== undefined) parts.push(`borderRadius: BorderRadius.circular(${d.borderRadius})`);
    if (d.border) {
      const bp: string[] = [];
      if (d.border.color) bp.push(`color: ${this.color(d.border.color)}`);
      if (d.border.width) bp.push(`width: ${d.border.width}`);
      parts.push(`border: Border.all(${bp.join(', ')})`);
    }
    if (d.boxShadow) {
      const s = d.boxShadow;
      const sp: string[] = [];
      sp.push(`color: ${this.color(s.color || '#000000')}.withOpacity(0.2)`);
      if (s.blurRadius !== undefined) sp.push(`blurRadius: ${s.blurRadius}`);
      if (s.spreadRadius !== undefined) sp.push(`spreadRadius: ${s.spreadRadius}`);
      if (s.offsetX !== undefined || s.offsetY !== undefined) sp.push(`offset: Offset(${s.offsetX || 0}, ${s.offsetY || 0})`);
      parts.push(`boxShadow: [BoxShadow(${sp.join(', ')})]`);
    }
    if (d.gradient) {
      const g = d.gradient;
      const colors = (g.colors || []).map((c: string) => this.color(c)).join(', ');
      if (g.type === 'radial') {
        parts.push(`gradient: RadialGradient(colors: [${colors}])`);
      } else {
        const begin = g.begin ? `Alignment.${g.begin}` : 'Alignment.topLeft';
        const end = g.end ? `Alignment.${g.end}` : 'Alignment.bottomRight';
        parts.push(`gradient: LinearGradient(begin: ${begin}, end: ${end}, colors: [${colors}])`);
      }
    }
    return `BoxDecoration(${parts.join(', ')})`;
  }

  private esc(s: string): string {
    // Escape for a Dart string literal: backslash, apostrophe, and '$' (which
    // would otherwise start interpolation). '$' becomes a single-backslash '\$'
    // so currency text renders cleanly instead of leaking a literal backslash.
    return s
      .replace(/\\/g, '\\\\')
      .replace(/'/g, "\\'")
      .replace(/\$/g, () => '\\$');
  }
}
