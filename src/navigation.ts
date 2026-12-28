import ts from 'typescript'
import {localChecker} from './analysis'
import {requestFact} from './request-fact'
import {NodeTypes} from '@vue/compiler-dom'
import {vueSource,type VueSource} from './vue-source'

export type NavigationEntry = { path: string; line: number; label: string }
type Resolve = (from: string, specifier: string) => string | undefined

type ImportFact = { specifier: string; defaultLocal?: string; named: Map<string, string>; namespace?: string }
type ImportBinding = { specifier: string; imported?: string }
type CallFact = { local?:number; name: string; root?: string; line: number }
type RequestFact = { line: number; callee: string; endpoint?: string }
type FunctionFact = { pos:number; name: string; line: number; calls: CallFact[]; requests: RequestFact[] }
type RouteReadFact = { kind: 'query' | 'params'; key?: string; line: number; dynamic?: boolean }
type ComponentRef = { line: number; raw: string; kind: 'specifier' | 'router-view' | 'unresolved'; specifier?: string; localName?: string; lazy: boolean; viewName?: string }
type RedirectFact = { line: number; raw: string; target?: { kind: 'name' | 'path' | 'auto'; value: string } }
type GuardRef = { line: number; raw: string; callbackName?: string; reads: RouteReadFact[] }
type RouteRecord = { file: string; line: number; fullPath: string; name?: string; alias: string[]; components: ComponentRef[]; redirect?: RedirectFact; beforeEnter: GuardRef[]; children: RouteRecord[]; parent?: RouteRecord }
type RouterConfigFact = { file: string; line: number; routeSpecifier?: string }
type InitFact = { kind: string; line: number; calls: CallFact[]; requests: RequestFact[] }
type WatchFact = { line: number; routeKind: string; calls: CallFact[]; requests: RequestFact[]; immediate: boolean }
type ComponentGuardFact = { line: number; name: string; callbackName?: string; reads: RouteReadFact[] }
type GlobalGuardFact = { file: string; line: number; kind: string; callbackName?: string; reads: RouteReadFact[] }
type FileFacts = { path: string; imports: ImportFact[]; routes: RouteRecord[]; routerConfigs: RouterConfigFact[]; functions: Map<string, FunctionFact[]>; defaultFunction?: FunctionFact; globals: GlobalGuardFact[]; initHooks: InitFact[]; routeWatchers: WatchFact[]; componentGuards: ComponentGuardFact[]; reads: RouteReadFact[]; topLevelRequests: RequestFact[]; setup: boolean }
type ScriptBlock = { ast: ts.SourceFile; loc: (offset: number) => number; setup: boolean }

function lineLocator(text: string) {
  const starts = [0]
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1)
  return (offset: number) => {
    let low = 0
    let high = starts.length - 1
    while (low <= high) {
      const mid = (low + high) >> 1
      if (starts[mid] <= offset) low = mid + 1
      else high = mid - 1
    }
    return Math.max(1, high + 1)
  }
}

function short(text: string, max = 60) {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length <= max ? clean : clean.slice(0, max - 1) + '…'
}

function unwrap(expr: ts.Expression): ts.Expression {
  let node = expr
  for (;;) {
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node)) {
      node = node.expression
      continue
    }
    return node
  }
}

function stringValue(expr: ts.Expression | undefined): string | undefined {
  if (!expr) return
  const node = unwrap(expr)
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  return
}

function propertyNameText(name: ts.PropertyName | undefined): string | undefined {
  if (!name) return
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text
  return
}

function findProperty(obj: ts.ObjectLiteralExpression, name: string) {
  for (const prop of obj.properties) {
    if (ts.isSpreadAssignment(prop)) continue
    if (propertyNameText(prop.name) === name) return prop
  }
  return
}

function propExpression(prop: ts.ObjectLiteralElementLike): ts.Expression | undefined {
  if (ts.isPropertyAssignment(prop)) return prop.initializer
  if (ts.isShorthandPropertyAssignment(prop)) return prop.name
  return
}

function objectPropertyExpression(obj: ts.ObjectLiteralExpression, name: string) {
  const prop = findProperty(obj, name)
  return prop && propExpression(prop)
}

// 无任何路由、读取、初始化、请求或组件挂载信号的文件不必进入 TypeScript 解析。
const NAV_SIGNAL = /\b(?:createRouter|addRoute|useRoute|useRouter|\$route|onMounted|onBeforeMount|onActivated|watchEffect|watch|beforeRouteEnter|beforeRouteUpdate|beforeRouteLeave|onBeforeRouteEnter|onBeforeRouteUpdate|onBeforeRouteLeave|beforeEach|beforeResolve|afterEach|created|mounted|activated|defineAsyncComponent|fetch|axios|ofetch|\$fetch|request)\b|\.(?:query|params)\b|\b(?:component|components|children|redirect|beforeEnter|routes)\s*:|\bpath\s*:\s*['"]\/|(?:get|post|put|patch|delete|request|fetch|send)\s*\(\s*['"]\/|\burl\s*:\s*['"]\/|\.(?:get|post|put|patch|delete)\s*\(|\bexport\s+(?:async\s+)?function\s+(?:get|load|fetch|query|request|send|create|update|remove|delete)\w*\s*\(/

function isFunctionNode(node: ts.Node): node is ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.MethodDeclaration {
  return ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)
}

function functionBody(node: ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.MethodDeclaration): ts.Node | undefined {
  return node.body
}

function findDynamicImportSpec(node: ts.Node): string | undefined {
  let found: string | undefined
  function walk(current: ts.Node) {
    if (found) return
    if (ts.isCallExpression(current) && current.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const spec = stringValue(current.arguments[0])
      if (spec) {
        found = spec
        return
      }
    }
    ts.forEachChild(current, walk)
  }
  walk(node)
  return found
}

function rootIdentifier(node: ts.Expression): string | undefined {
  let current: ts.Expression = unwrap(node)
  for (;;) {
    if (ts.isIdentifier(current)) return current.text
    if (ts.isPropertyAccessExpression(current)) {
      current = unwrap(current.expression)
      continue
    }
    if (ts.isElementAccessExpression(current)) {
      current = unwrap(current.expression)
      continue
    }
    return
  }
}

function normalizePath(raw: string) {
  let value = raw.trim()
  if (!value) return '/'
  if (!value.startsWith('/')) value = '/' + value
  value = value.replace(/\/+/g, '/')
  if (value.length > 1 && value.endsWith('/')) value = value.slice(0, -1)
  return value
}

function joinRoutePath(parent: string | undefined, raw: string) {
  if (!parent) return normalizePath(raw)
  if (raw.startsWith('/')) return normalizePath(raw)
  if (!raw) return normalizePath(parent)
  return normalizePath(parent + '/' + raw)
}

function routeParams(pattern: string) {
  const names: string[] = []
  const namesSeen = new Set<string>()
  for (const segment of pattern.split('/')) {
    let index = 0
    while (index < segment.length) {
      if (segment[index] !== ':') {
        index++
        continue
      }
      index++
      let start = index
      while (index < segment.length && /[A-Za-z0-9_$]/.test(segment[index])) index++
      const name = segment.slice(start, index)
      if (!name) continue
      if (!namesSeen.has(name)) {
        namesSeen.add(name)
        names.push(name)
      }
      if (segment[index] === '(') {
        let depth = 1
        index++
        while (index < segment.length && depth > 0) {
          if (segment[index] === '(') depth++
          else if (segment[index] === ')') depth--
          index++
        }
      }
      if ('?*+'.includes(segment[index] ?? '')) index++
    }
  }
  return names
}

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function paramSegment(segment: string): { name: string; pattern: string; modifier: string; rest: string } | undefined {
  if (!segment.startsWith(':')) return
  let index = 1
  const start = index
  while (index < segment.length && /[A-Za-z0-9_$]/.test(segment[index])) index++
  const name = segment.slice(start, index)
  if (!name) return
  let pattern = '[^/]+'
  if (segment[index] === '(') {
    const patternStart = index + 1
    let depth = 0
    while (index < segment.length) {
      if (segment[index] === '(') depth++
      else if (segment[index] === ')') {
        depth--
        if (depth === 0) break
      }
      index++
    }
    if (segment[index] === ')') {
      pattern = segment.slice(patternStart, index) || '[^/]+'
      index++
    }
  }
  let modifier = ''
  if ('?*+'.includes(segment[index] ?? '')) {
    modifier = segment[index]
    index++
  }
  return { name, pattern, modifier, rest: segment.slice(index) }
}

function segmentRegExp(segment: string) {
  let source = ''
  let index = 0
  while (index < segment.length) {
    if (segment[index] === ':') {
      const parsed = paramSegment(segment.slice(index))
      if (parsed) {
        const inner = parsed.pattern || '[^/]+'
        source += parsed.modifier === '?' ? `(?:${inner})?` : parsed.modifier === '*' ? `(?:${inner})*` : parsed.modifier === '+' ? `(?:${inner})+` : inner
        index += segment.slice(index).length - parsed.rest.length
        continue
      }
    }
    source += escapeRegExp(segment[index])
    index++
  }
  return source
}

function routeRegExp(pattern: string): RegExp {
  const normalized = normalizePath(pattern)
  if (normalized === '/') return /^\/$/
  const segments = normalized.slice(1).split('/')
  let source = ''
  for (const segment of segments) {
    const whole = paramSegment(segment)
    if (whole && whole.rest === '') {
      const inner = whole.pattern || '[^/]+'
      if (whole.modifier === '?') {
        source += `(?:/${inner})?`
        continue
      }
      if (whole.modifier === '*') {
        source += inner === '.*' ? `(?:/${inner})?` : `(?:/${inner})*`
        continue
      }
      if (whole.modifier === '+') {
        source += `/${inner === '[^/]+' ? '.+' : inner}`
        continue
      }
      source += `/${inner}`
      continue
    }
    if (segment === '' && segments.length === 1) {
      source += '/'
      continue
    }
    source += '/' + segmentRegExp(segment)
  }
  try {
    return new RegExp('^' + source + '$')
  } catch {
    return /$^/
  }
}

function normalizeTarget(target: string) {
  let value = target.trim()
  const quoted = /^(['"`])([\s\S]*)\1$/.exec(value)
  if (quoted) value = quoted[2].trim()
  return value
}

function normalizeTargetPath(target: string) {
  let value = target.split('#')[0].split('?')[0]
  if (!value.startsWith('/')) value = '/' + value
  return normalizePath(value)
}

// 索引只持有位置；检查器随本次解析的语法树一起释放。
const checkers=new WeakMap<ts.SourceFile,ts.TypeChecker>()
function declaration(id:ts.Identifier){
  const file=id.getSourceFile()
  let checker=checkers.get(file)
  if(!checker)checkers.set(file,checker=localChecker(file))
  return checker.getSymbolAtLocation(id)?.declarations?.[0]
}
function rootKey(id:ts.Identifier){
  const decl=declaration(id)
  return decl?id.text+'@'+decl.getStart():id.text
}
function accessPath(node: ts.Expression, scoped=false): { root: string; members: string[]; dynamic: boolean } | undefined {
  const expr = unwrap(node)
  if (ts.isIdentifier(expr)) return { root: scoped?rootKey(expr):expr.text, members: [], dynamic: false }
  if (expr.kind === ts.SyntaxKind.ThisKeyword) return { root: 'this', members: [], dynamic: false }
  if (ts.isCallExpression(expr) && isUseRouteShape(expr)) return { root: '$route', members: [], dynamic: false }
  if (ts.isPropertyAccessExpression(expr)) {
    const base = accessPath(expr.expression, scoped)
    if (!base) return
    return { root: base.root, members: [...base.members, expr.name.text], dynamic: base.dynamic }
  }
  if (ts.isElementAccessExpression(expr)) {
    const base = accessPath(expr.expression, scoped)
    if (!base) return
    const arg = unwrap(expr.argumentExpression)
    if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
      return { root: base.root, members: [...base.members, arg.text], dynamic: base.dynamic }
    }
    return { root: base.root, members: [...base.members, ''], dynamic: true }
  }
  return
}

function isUseRouteShape(call: ts.CallExpression) {
  return ts.isIdentifier(call.expression) && call.expression.text === 'useRoute'
}

function importBinding(imports: ImportFact[], local: string): ImportBinding | undefined {
  for (let i = imports.length - 1; i >= 0; i--) {
    const item = imports[i]
    if (item.defaultLocal === local) return { specifier: item.specifier, imported: 'default' }
    if (item.namespace === local) return { specifier: item.specifier }
    const imported = item.named.get(local)
    if (imported) return { specifier: item.specifier, imported }
  }
  return
}

function importAllowed(imports: ImportFact[], local: string, allowed: string[]) {
  const binding = importBinding(imports, local)
  if (!binding) return true
  return allowed.includes(binding.specifier)
}

function analyzeAccess(
  path: { root: string; members: string[]; dynamic: boolean },
  routeNames: Set<string>,
  aliases: Map<string, 'query' | 'params'>,
  extraRoots?: Set<string>,
): RouteReadFact | undefined {
  const direct = (start: number): RouteReadFact | undefined => {
    const kind = path.members[start]
    if (kind !== 'query' && kind !== 'params') return
    const hasKey = path.members.length > start + 1
    const rawKey = hasKey ? path.members[start + 1] : undefined
    if (hasKey && rawKey === '') return { kind, line: 0, dynamic: true }
    return { kind, key: rawKey, line: 0 }
  }
  if (path.root === '$route') return direct(0)
  if (path.root === 'this' && path.members[0] === '$route') return direct(1)
  if (routeNames.has(path.root) || extraRoots?.has(path.root)) return direct(0)
  const alias = aliases.get(path.root)
  if (alias) {
    if (!path.members.length) return
    const rawKey = path.members[0]
    return { kind: alias, key: rawKey === '' ? undefined : rawKey, line: 0, dynamic: rawKey === '' }
  }
  return
}

function isChainExtension(node: ts.Node) {
  const parent = node.parent
  return Boolean(parent && (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node)
}

function collectGuardReads(
  root: ts.Node,
  loc: (offset: number) => number,
  routeNames: Set<string>,
  extraRoots: Set<string>,
) {
  const reads: RouteReadFact[] = []
  const aliases = new Map<string, 'query' | 'params'>()
  function walk(node: ts.Node) {
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && !isChainExtension(node)) {
      const path = accessPath(node)
      const info = path && analyzeAccess(path, routeNames, aliases, extraRoots)
      if (info) reads.push({ ...info, line: loc(node.getStart()) })
    }
    ts.forEachChild(node, walk)
  }
  walk(root)
  return reads
}

function extractCallsAndRequests(
  root: ts.Node,
  loc: (offset: number) => number,
  skipNested: boolean,
) {
  const calls: CallFact[] = []
  const requests: RequestFact[] = []
  function inspectCall(call: ts.CallExpression) {
    if (call.expression.kind === ts.SyntaxKind.ImportKeyword) return
    const callee = call.expression
    const path = accessPath(callee)
    const line = loc(call.getStart())
    if (path) {
      const property = path.members.length ? path.members[path.members.length - 1] : path.root
      const decl=ts.isIdentifier(callee)?declaration(callee):undefined
      const local=decl&&!ts.isImportSpecifier(decl)&&!ts.isImportClause(decl)
        ?(ts.isVariableDeclaration(decl)&&decl.initializer?unwrap(decl.initializer):decl).getStart():undefined
      calls.push({ local, name: property, root: path.members.length || path.root === 'this' ? path.root : undefined, line })
    } else {
      calls.push({ name: short(callee.getText(), 40), line })
    }
    const request = detectRequest(call, loc)
    if (request) requests.push(request)
  }
  function walk(node: ts.Node, isRoot: boolean) {
    if (!isRoot && skipNested) {
      if (ts.isFunctionDeclaration(node)) return
      if (ts.isFunctionExpression(node) && node.name) return
      if (ts.isMethodDeclaration(node)) return
      if (ts.isVariableDeclaration(node) && node.initializer && isFunctionNode(unwrap(node.initializer))) return
      if (ts.isPropertyAssignment(node) && isFunctionNode(unwrap(node.initializer))) return
    }
    if (ts.isCallExpression(node)) inspectCall(node)
    ts.forEachChild(node, child => walk(child, false))
  }
  walk(root, true)
  return { calls, requests }
}

function detectRequest(call: ts.CallExpression, loc: (offset: number) => number): RequestFact | undefined {
  const request = requestFact(call)
  if (!request) return
  const {callee,endpoint} = request
  return {line:loc(call.getStart()), callee, endpoint:short(endpoint ?? call.arguments[0].getText(),60)}
}

function createFileFacts(path: string): FileFacts {
  return {
    path,
    imports: [],
    routes: [],
    routerConfigs: [],
    functions: new Map(),
    globals: [],
    initHooks: [],
    routeWatchers: [],
    componentGuards: [],
    reads: [],
    topLevelRequests: [],
    setup: false,
  }
}

function addFunctionFact(facts: FileFacts, name: string, node: ts.Node, line: number, loc: (offset: number) => number): FunctionFact {
  const body = isFunctionNode(node) ? functionBody(node) : node
  const { calls, requests } = body ? extractCallsAndRequests(body, loc, true) : { calls: [], requests: [] }
  const fact: FunctionFact = { pos:node.getStart(), name, line, calls, requests }
  const list = facts.functions.get(name)
  if (list) list.push(fact)
  else facts.functions.set(name, [fact])
  return fact
}

function parseFile(filePath: string, text: string, parsed?: VueSource): FileFacts {
  const facts = createFileFacts(filePath)
  const globalLine = lineLocator(text)
  const scripts: ScriptBlock[] = []
  const templateBlocks: { source: string; loc: (offset: number) => number }[] = []

  if (filePath.endsWith('.vue')) {
    const vue = parsed ?? vueSource(text)
    for (const child of vue.tree.children) {
      if (child.type !== NodeTypes.ELEMENT) continue
      if (child.tag === 'script') {
        const body = child.children[0]
        if (!body || body.type !== NodeTypes.TEXT) continue
        const base = body.loc.start.offset
        const ast = vue.script(child)!
        const setup = child.props.some(prop => prop.type === NodeTypes.ATTRIBUTE && prop.name === 'setup')
        scripts.push({ ast, loc: offset => globalLine(base + offset), setup })
      } else if (child.tag === 'template') {
        const base = child.loc.start.offset
        templateBlocks.push({ source: child.loc.source, loc: offset => globalLine(base + offset) })
      }
    }
  } else {
    const ast = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true)
    scripts.push({ ast, loc: offset => globalLine(offset), setup: false })
  }
  if (!scripts.length) return facts
  facts.setup = scripts.some(script => script.setup)

  // 阶段 1：收集导入。
  for (const script of scripts) {
    const { ast } = script
    function visitImports(node: ts.Node) {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const clause = node.importClause
        if (clause && !clause.isTypeOnly) {
          const named = new Map<string, string>()
          if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
            for (const element of clause.namedBindings.elements) {
              if (element.isTypeOnly) continue
              named.set(element.name.text, (element.propertyName ?? element.name).text)
            }
          }
          const namespace = clause.namedBindings && ts.isNamespaceImport(clause.namedBindings) ? clause.namedBindings.name.text : undefined
          if (clause.name || named.size || namespace) {
            facts.imports.push({ specifier: node.moduleSpecifier.text, defaultLocal: clause.name?.text, named, namespace })
          }
        }
      }
      ts.forEachChild(node, visitImports)
    }
    visitImports(ast)
  }

  const loaders = new Map<string, string>()
  const aliases = new Map<string, string>()

  // 阶段 2：函数、loader 与局部别名。
  for (const script of scripts) {
    const { ast, loc } = script
    const seenNodes = new WeakSet<ts.Node>()
    function addNamedFunction(name: string, node: ts.Node, line: number) {
      if (seenNodes.has(node)) return
      seenNodes.add(node)
      addFunctionFact(facts, name, node, line, loc)
    }
    function visitFunctions(node: ts.Node) {
      if (ts.isFunctionDeclaration(node) && node.name) {
        addNamedFunction(node.name.text, node, loc(node.name.getStart()))
        if (node.modifiers?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)) facts.defaultFunction = facts.functions.get(node.name.text)?.at(-1)
        const spec = findDynamicImportSpec(node)
        if (spec) loaders.set(node.name.text, spec)
      } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const init = unwrap(node.initializer)
        if (isFunctionNode(init)) addNamedFunction(node.name.text, init, loc(node.name.getStart()))
        if (ts.isIdentifier(init)) aliases.set(node.name.text, init.text)
        const spec = findDynamicImportSpec(node.initializer)
        if (spec) loaders.set(node.name.text, spec)
      } else if (ts.isPropertyAssignment(node) && node.name && propertyNameText(node.name) && node.initializer) {
        const init = unwrap(node.initializer)
        if (isFunctionNode(init)) addNamedFunction(propertyNameText(node.name)!, init, loc(node.name.getStart()))
        if (ts.isIdentifier(init)) aliases.set(propertyNameText(node.name)!, init.text)
        const spec = findDynamicImportSpec(node.initializer)
        if (spec) loaders.set(propertyNameText(node.name)!, spec)
      } else if (ts.isMethodDeclaration(node) && node.name && propertyNameText(node.name)) {
        addNamedFunction(propertyNameText(node.name)!, node, loc(node.name.getStart()))
      } else if (ts.isExportAssignment(node) && !node.isExportEquals) {
        const expr = unwrap(node.expression)
        if (isFunctionNode(expr)) {
          const name = expr.name?.text ?? 'default'
          if (!seenNodes.has(expr)) {
            seenNodes.add(expr)
            facts.defaultFunction = addFunctionFact(facts, name, expr, loc(expr.getStart()), loc)
          }
        } else if (ts.isIdentifier(expr)) {
          const target = aliases.get(expr.text) ?? expr.text
          const list = facts.functions.get(target)
          if (list?.length === 1) facts.defaultFunction = list[0]
        }
      }
      ts.forEachChild(node, visitFunctions)
    }
    visitFunctions(ast)
  }
  for (const [name, target] of aliases) {
    let current = target
    const visited = new Set([name])
    while (aliases.has(current) && !visited.has(current)) {
      visited.add(current)
      current = aliases.get(current)!
    }
    aliases.set(name, current)
  }

  // 阶段 3：路由记录、createRouter 与路由变量。
  const routeContext = {
    filePath,
    imports: facts.imports,
    loaders,
    aliases,
    routerNames: new Set<string>(),
  }
  for (const script of scripts) {
    extractRoutes(script, facts, routeContext)
  }

  // 阶段 4：路由对象名称与别名，供读写识别。
  const routeNames = new Set<string>(), routeBindings=new Set<string>()
  const readAliases = new Map<string, 'query' | 'params'>()
  const isUseRouteExpr = (expr: ts.Expression | undefined) => {
    if (!expr) return false
    const node = unwrap(expr)
    return ts.isCallExpression(node) && isUseRouteShape(node) && importAllowed(facts.imports, 'useRoute', ['vue-router'])
  }
  for (const script of scripts) {
    function collectRouteNames(node: ts.Node) {
      if (ts.isVariableDeclaration(node) && node.initializer) {
        const init = unwrap(node.initializer)
        if (isUseRouteExpr(init) && ts.isIdentifier(node.name)) {
          routeBindings.add(rootKey(node.name))
          if(ts.isVariableStatement(node.parent.parent)&&ts.isSourceFile(node.parent.parent.parent))routeNames.add(node.name.text)
        }
      }
      ts.forEachChild(node, collectRouteNames)
    }
    collectRouteNames(script.ast)
  }
  for (const script of scripts) {
    function collectAliases(node: ts.Node) {
      if (ts.isVariableDeclaration(node) && node.initializer) {
        const init = unwrap(node.initializer)
        if (ts.isObjectBindingPattern(node.name) && (isUseRouteExpr(init) || (ts.isIdentifier(init) && (routeBindings.has(rootKey(init)) || init.text === '$route')))) {
          for (const element of node.name.elements) {
            if (!ts.isBindingElement(element) || !ts.isIdentifier(element.name)) continue
            const key = element.propertyName ? propertyNameText(element.propertyName) : element.name.text
            if (key === 'query' || key === 'params') readAliases.set(rootKey(element.name), key)
          }
        } else if (ts.isIdentifier(node.name) && (ts.isPropertyAccessExpression(init) || ts.isElementAccessExpression(init))) {
          const path = accessPath(init,true)
          const info = path && analyzeAccess(path, routeBindings, readAliases)
          if (info && !info.key && !info.dynamic) readAliases.set(rootKey(node.name), info.kind)
        } else if (ts.isIdentifier(node.name) && ts.isIdentifier(init) && readAliases.has(rootKey(init))) {
          readAliases.set(rootKey(node.name), readAliases.get(rootKey(init))!)
        }
      }
      ts.forEachChild(node, collectAliases)
    }
    collectAliases(script.ast)
  }

  // 阶段 5：script 与 template 的 query/params 接收。
  const readDedupe = new Map<string, RouteReadFact>()
  function addFileRead(read: RouteReadFact) {
    const key = `${read.line}|${read.kind}|${read.key ?? ''}|${read.dynamic ? 'd' : ''}`
    if (!readDedupe.has(key)) readDedupe.set(key, read)
  }
  for (const script of scripts) {
    const { ast, loc } = script
    const imports = facts.imports
    function visitRead(node: ts.Node) {
      if (ts.isVariableDeclaration(node) && node.initializer) {
        collectDestructureReads(node, facts.imports, routeBindings, readAliases, loc, addFileRead)
      }
      if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && !isChainExtension(node)) {
        const path = accessPath(node,true)
        const info = path && analyzeAccess(path, routeBindings, readAliases)
        const parent = node.parent
        const initializerDestructure = parent && ts.isVariableDeclaration(parent) && parent.initializer === node && ts.isObjectBindingPattern(parent.name)
        if (info && !initializerDestructure) {
          addFileRead({ ...info, line: loc(node.getStart()) })
        }
      }
      if (ts.isCallExpression(node) && isUseRouteShape(node)) {
        if (!importAllowed(imports, 'useRoute', ['vue-router'])) return
      }
      ts.forEachChild(node, visitRead)
    }
    visitRead(ast)
  }
  if (templateBlocks.length) {
    for (const block of templateBlocks) {
      const names = ['$route', ...routeNames]
      for (const name of names) {
        const escaped = escapeRegExp(name)
        const pattern = new RegExp(`(?<![\\w$.])${escaped}\\??\\.(query|params)(?:\\??\\.([A-Za-z_$][\\w$]*)|\\[\\s*(['"])([^'"]+)\\3\\s*\\])?`, 'g')
        let match: RegExpExecArray | null
        while ((match = pattern.exec(block.source))) {
          const kind = match[1] as 'query' | 'params'
          const key = match[2] || match[4] || undefined
          addFileRead({ kind, key, line: block.loc(match.index) })
        }
      }
    }
  }
  facts.reads = [...readDedupe.values()]

  // 阶段 6：初始化、参数监听、组件守卫和全局守卫。
  for (const script of scripts) {
    extractHooksAndGuards(script, facts, {
      imports: facts.imports,
      routeNames,
      routerNames: routeContext.routerNames,
      loc: script.loc,
    })
  }

  return facts
}

function collectDestructureReads(
  declaration: ts.VariableDeclaration,
  imports: ImportFact[],
  routeNames: Set<string>,
  aliases: Map<string, 'query' | 'params'>,
  loc: (offset: number) => number,
  add: (read: RouteReadFact) => void,
) {
  if (!declaration.initializer || !ts.isObjectBindingPattern(declaration.name)) return
  const init = unwrap(declaration.initializer)
  const useRoute = ts.isCallExpression(init) && isUseRouteShape(init) && importAllowed(imports, 'useRoute', ['vue-router'])
  const wholeRoute = useRoute || (ts.isIdentifier(init) && (routeNames.has(rootKey(init)) || init.text === '$route'))
  let baseKind: 'query' | 'params' | undefined
  if (ts.isPropertyAccessExpression(init) || ts.isElementAccessExpression(init)) {
    const path = accessPath(init,true)
    const info = path && analyzeAccess(path, routeNames, aliases)
    if (info && !info.dynamic && (info.key === undefined || ts.isIdentifier(init.expression))) {
      if (info.key === undefined) baseKind = info.kind
    }
  } else if (ts.isIdentifier(init) && aliases.has(rootKey(init))) {
    baseKind = aliases.get(rootKey(init))
  }
  if (!wholeRoute && !baseKind) return
  for (const element of declaration.name.elements) {
    if (!ts.isBindingElement(element)) continue
    const key = element.propertyName ? propertyNameText(element.propertyName) : ts.isIdentifier(element.name) ? element.name.text : undefined
    if (!key) continue
    if (wholeRoute) {
      if (key !== 'query' && key !== 'params') continue
      if (ts.isIdentifier(element.name)) {
        add({ kind: key, key: undefined, line: loc(element.name.getStart()) })
      } else if (ts.isObjectBindingPattern(element.name)) {
        for (const nested of element.name.elements) {
          if (!ts.isBindingElement(nested)) continue
          const nestedKey = nested.propertyName ? propertyNameText(nested.propertyName) : ts.isIdentifier(nested.name) ? nested.name.text : undefined
          if (nestedKey) add({ kind: key, key: nestedKey, line: loc(nested.getStart()) })
        }
      }
    } else if (baseKind) {
      add({ kind: baseKind, key, line: loc(element.getStart()) })
    }
  }
}

function extractHooksAndGuards(
  script: ScriptBlock,
  facts: FileFacts,
  context: { imports: ImportFact[]; routeNames: Set<string>; routerNames: Set<string>; loc: (offset: number) => number },
) {
  const { ast, loc, imports, routeNames, routerNames } = { ...script, ...context }
  const initNames = ['onBeforeMount', 'onMounted', 'onActivated']
  const guardCallNames = ['onBeforeRouteLeave', 'onBeforeRouteUpdate', 'onBeforeRouteEnter']
  const optionInitNames = ['created', 'mounted', 'beforeMount', 'activated', 'setup']
  const optionGuardNames = ['beforeRouteEnter', 'beforeRouteUpdate', 'beforeRouteLeave']
  const globalGuardNames = ['beforeEach', 'beforeResolve', 'afterEach']

  function callbackCallsAndRequests(arg: ts.Expression | undefined) {
    if (!arg) return { calls: [], requests: [] }
    const node = unwrap(arg)
    if (ts.isIdentifier(node)) {
      return {
        calls: [{ name: node.text, line: loc(node.getStart()) }],
        requests: [] as RequestFact[],
      }
    }
    return extractCallsAndRequests(node, loc, true)
  }

  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const name = node.expression.text
      if (initNames.includes(name) && importAllowed(imports, name, ['vue', '@vue/runtime-core'])) {
        const data = callbackCallsAndRequests(node.arguments[0])
        facts.initHooks.push({ kind: name, line: loc(node.getStart()), ...data })
      } else if (name === 'watch' && importAllowed(imports, 'watch', ['vue', '@vue/runtime-core'])) {
        const sourceArg = node.arguments[0]
        const handler = node.arguments[1]
        const options = node.arguments[2] && ts.isObjectLiteralExpression(unwrap(node.arguments[2])) ? (unwrap(node.arguments[2]) as ts.ObjectLiteralExpression) : undefined
        const immediate = Boolean(options && findProperty(options, 'immediate') && stringValue(propExpression(findProperty(options, 'immediate')!)) === undefined && propExpression(findProperty(options, 'immediate')!)?.kind === ts.SyntaxKind.TrueKeyword)
        const sourceReads = sourceArg ? collectGuardReads(sourceArg, loc, routeNames, new Set(['$route'])) : []
        const kinds = [...new Set(sourceReads.map(read => read.kind))]
        const data = callbackCallsAndRequests(handler)
        if (immediate) facts.initHooks.push({ kind: 'watch', line: loc(node.getStart()), ...data })
        if (kinds.length) facts.routeWatchers.push({ line: loc(node.getStart()), routeKind: kinds.join('/'), immediate, ...data })
      } else if (name === 'watchEffect' && importAllowed(imports, 'watchEffect', ['vue', '@vue/runtime-core'])) {
        const arg = node.arguments[0]
        const sourceReads = arg ? collectGuardReads(arg, loc, routeNames, new Set(['$route'])) : []
        const kinds = [...new Set(sourceReads.map(read => read.kind))]
        const data = callbackCallsAndRequests(arg)
        facts.initHooks.push({ kind: 'watchEffect', line: loc(node.getStart()), ...data })
        if (kinds.length) facts.routeWatchers.push({ line: loc(node.getStart()), routeKind: kinds.join('/'), immediate: true, ...data })
      } else if (guardCallNames.includes(name) && importAllowed(imports, name, ['vue-router'])) {
        const arg = node.arguments[0]
        const callbackName = arg && ts.isIdentifier(unwrap(arg)) ? (unwrap(arg) as ts.Identifier).text : undefined
        const reads = arg ? collectGuardReads(unwrap(arg), loc, routeNames, new Set(['to', 'from', '$route'])) : []
        facts.componentGuards.push({ line: loc(node.getStart()), name, callbackName, reads })
      }
    }

    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text
      if (globalGuardNames.includes(method)) {
        const receiver = accessPath(node.expression.expression)
        const tokens = receiver ? [receiver.root, ...receiver.members] : []
        const isRouter = tokens.some(token => token === '$router' || routerNames.has(token) || /router/i.test(token))
        if (isRouter) {
          const arg = node.arguments[0]
          const callbackName = arg && ts.isIdentifier(unwrap(arg)) ? (unwrap(arg) as ts.Identifier).text : undefined
          const reads = arg ? collectGuardReads(unwrap(arg), loc, routeNames, new Set(['to', 'from', '$route'])) : []
          facts.globals.push({ file: facts.path, line: loc(node.getStart()), kind: method, callbackName, reads })
        }
      }
    }

    if (ts.isMethodDeclaration(node) && node.name && propertyNameText(node.name)) {
      const name = propertyNameText(node.name)!
      if (optionInitNames.includes(name)) {
        const line = loc(node.name.getStart())
        if (node.body) facts.initHooks.push({ kind: name, line, ...extractCallsAndRequests(node.body, loc, true) })
      }
      if (optionGuardNames.includes(name)) {
        const reads = node.body ? collectGuardReads(node.body, loc, routeNames, new Set(['to', 'from', '$route'])) : []
        facts.componentGuards.push({ line: loc(node.name.getStart()), name, reads })
      }
    }
    if (ts.isPropertyAssignment(node) && node.name && propertyNameText(node.name)) {
      const name = propertyNameText(node.name)!
      if (optionGuardNames.includes(name)) {
        facts.componentGuards.push({ line: loc(node.name.getStart()), name, reads: collectGuardReads(unwrap(node.initializer), loc, routeNames, new Set(['to', 'from', '$route'])) })
      }
      if (optionInitNames.includes(name) && (ts.isArrowFunction(unwrap(node.initializer)) || ts.isFunctionExpression(unwrap(node.initializer)))) {
        const init = unwrap(node.initializer) as ts.ArrowFunction | ts.FunctionExpression
        if (functionBody(init)) facts.initHooks.push({ kind: name, line: loc(node.name.getStart()), ...extractCallsAndRequests(functionBody(init)!, loc, true) })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(ast)

  // script setup 顶层直接请求属于页面初始化路径。
  if (script.setup) {
    for (const statement of ast.statements) {
      if (ts.isFunctionDeclaration(statement) || ts.isImportDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) continue
      const { requests } = extractCallsAndRequests(statement, loc, true)
      for (const request of requests) facts.topLevelRequests.push(request)
    }
  }
}

function extractRoutes(
  script: ScriptBlock,
  facts: FileFacts,
  context: { filePath: string; imports: ImportFact[]; loaders: Map<string, string>; aliases: Map<string, string>; routerNames: Set<string> },
) {
  const { ast, loc } = script
  const { filePath, imports, loaders, aliases, routerNames } = context
  const inits = new Map<string, ts.Expression>()
  for (const statement of ast.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const decl of statement.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer) inits.set(decl.name.text, decl.initializer)
    }
  }
  function resolveExpr(expr: ts.Expression | undefined): ts.Expression | undefined {
    const seen = new Set<string>()
    while (expr) {
      const node = unwrap(expr)
      if (!ts.isIdentifier(node) || importBinding(imports, node.text) || !inits.has(node.text)) return node
      if (seen.has(node.text)) return
      seen.add(node.text)
      expr = inits.get(node.text)
    }
  }
  function resolvedString(expr: ts.Expression | undefined) {
    const node = resolveExpr(expr)
    return node && stringValue(node)
  }

  function parseComponentValue(expr: ts.Expression, line: number, viewName?: string): ComponentRef {
    const node = unwrap(expr)
    const raw = short(expr.getText(), 60)
    if (ts.isIdentifier(node)) {
      const name = node.text
      if (name === 'RouterView') {
        return { line, raw: name, kind: 'router-view', lazy: false, viewName }
      }
      const binding = importBinding(imports, name)
      if (binding) {
        if (binding.specifier === 'vue-router' && name === 'RouterView') return { line, raw: name, kind: 'router-view', lazy: false, viewName }
        return { line, raw, kind: 'specifier', specifier: binding.specifier, localName: name, lazy: false, viewName }
      }
      const loader = loaders.get(name)
      if (loader) return { line, raw: name, kind: 'specifier', specifier: loader, localName: name, lazy: true, viewName }
      const alias = aliases.get(name)
      if (alias && alias !== name) {
        const aliasBinding = importBinding(imports, alias)
        if (aliasBinding) return { line, raw: name, kind: 'specifier', specifier: aliasBinding.specifier, localName: name, lazy: false, viewName }
        const aliasLoader = loaders.get(alias)
        if (aliasLoader) return { line, raw: name, kind: 'specifier', specifier: aliasLoader, localName: name, lazy: true, viewName }
      }
      return { line, raw: name, kind: 'unresolved', localName: name, lazy: false, viewName }
    }
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      const spec = findDynamicImportSpec(node)
      if (spec) return { line, raw, kind: 'specifier', specifier: spec, lazy: true, viewName }
      if (ts.isArrowFunction(node) && node.body && !ts.isBlock(node.body)) {
        const returned = parseComponentValue(node.body, line, viewName)
        return { ...returned, line, raw, lazy: true, viewName }
      }
      return { line, raw, kind: 'unresolved', lazy: true, viewName }
    }
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression) && node.expression.text === 'defineAsyncComponent' && node.arguments[0]) {
        const inner = parseComponentValue(node.arguments[0], line, viewName)
        return { ...inner, line, raw, lazy: true, viewName }
      }
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const spec = stringValue(node.arguments[0])
        if (spec) return { line, raw, kind: 'specifier', specifier: spec, lazy: true, viewName }
      }
      if (ts.isIdentifier(node.expression)) {
        const loader = loaders.get(node.expression.text)
        if (loader) return { line, raw, kind: 'specifier', specifier: loader, localName: node.expression.text, lazy: true, viewName }
      }
      return { line, raw, kind: 'unresolved', lazy: true, viewName }
    }
    if (ts.isPropertyAccessExpression(node)) {
      const root = rootIdentifier(node)
      if (root) {
        const binding = importBinding(imports, root)
        if (binding) return { line, raw, kind: 'specifier', specifier: binding.specifier, localName: node.getText(), lazy: false, viewName }
      }
      return { line, raw, kind: 'unresolved', lazy: false, viewName }
    }
    return { line, raw, kind: 'unresolved', lazy: false, viewName }
  }

  function parseRedirect(prop: ts.ObjectLiteralElementLike): RedirectFact {
    const line = loc((prop.name ?? prop).getStart())
    const expr = propExpression(prop)
    if (!expr) return { line, raw: short(prop.getText(), 60) }
    const raw = short(expr.getText(), 60)
    const node = resolveExpr(expr)
    if (!node) return { line, raw }
    const literal = stringValue(node)
    if (literal !== undefined) {
      return { line, raw, target: { kind: literal.startsWith('/') ? 'path' : 'auto', value: literal } }
    }
    const readRedirectObject = (value: ts.ObjectLiteralExpression) => {
      const name = resolvedString(objectPropertyExpression(value, 'name'))
      if (name !== undefined) return { line, raw, target: { kind: 'name' as const, value: name } }
      const pathValue = resolvedString(objectPropertyExpression(value, 'path'))
      if (pathValue !== undefined) return { line, raw, target: { kind: 'path' as const, value: pathValue } }
      return
    }
    if (ts.isObjectLiteralExpression(node)) {
      const hit = readRedirectObject(node)
      if (hit) return hit
    }
    if (ts.isArrowFunction(node) && node.body && !ts.isBlock(node.body)) {
      const inner = resolveExpr(node.body)
      if (inner && ts.isObjectLiteralExpression(inner)) {
        const hit = readRedirectObject(inner)
        if (hit) return hit
      }
    }
    return { line, raw }
  }

  function parseGuards(prop: ts.ObjectLiteralElementLike, routeNames: Set<string>): GuardRef[] {
    const line = loc((prop.name ?? prop).getStart())
    const expr = propExpression(prop)
    if (!expr) return []
    const node = unwrap(expr)
    const make = (value: ts.Expression, valueLine: number): GuardRef => {
      const inner = unwrap(value)
      const raw = short(inner.getText(), 60)
      if (ts.isIdentifier(inner)) {
        const reads = collectGuardReads(value, loc, routeNames, new Set(['to', 'from', '$route']))
        return { line: valueLine, raw, callbackName: inner.text, reads }
      }
      if (ts.isPropertyAccessExpression(inner)) {
        const reads = collectGuardReads(value, loc, routeNames, new Set(['to', 'from', '$route']))
        return { line: valueLine, raw, callbackName: inner.getText(), reads }
      }
      const reads = collectGuardReads(value, loc, routeNames, new Set(['to', 'from', '$route']))
      return { line: valueLine, raw, reads }
    }
    if (ts.isArrayLiteralExpression(node)) {
      const guards: GuardRef[] = []
      for (const element of node.elements) {
        if (ts.isSpreadElement(element)) continue
        guards.push(make(element, loc(element.getStart())))
      }
      return guards
    }
    return [make(node, line)]
  }

  const visitedObjects = new WeakSet<ts.ObjectLiteralExpression>()
  const visitedArrays = new WeakSet<ts.ArrayLiteralExpression>()
  const emptyRouteNames = new Set<string>(['$route'])

  function parseRouteObject(obj: ts.ObjectLiteralExpression, parentPath: string | undefined, parent: RouteRecord | undefined): RouteRecord | undefined {
    if (visitedObjects.has(obj)) return
    visitedObjects.add(obj)
    const pathProp = findProperty(obj, 'path')
    const rawPath = resolvedString(pathProp && propExpression(pathProp))
    if (rawPath === undefined) return
    const fullPath = joinRoutePath(parentPath, rawPath)
    const record: RouteRecord = {
      file: filePath,
      line: loc((pathProp!.name ?? pathProp!).getStart()),
      fullPath,
      alias: [],
      components: [],
      beforeEnter: [],
      children: [],
      parent,
    }
    if (parent) parent.children.push(record)
    facts.routes.push(record)

    const nameProp = findProperty(obj, 'name')
    const name = resolvedString(nameProp && propExpression(nameProp))
    if (name !== undefined) record.name = name

    const aliasProp = findProperty(obj, 'alias')
    if (aliasProp) {
      const aliasExpr = propExpression(aliasProp)
      if (aliasExpr) {
        const aliasNode = resolveExpr(aliasExpr)
        const rawAliases: string[] = []
        if (aliasNode && ts.isArrayLiteralExpression(aliasNode)) {
          for (const element of aliasNode.elements) {
            const value = resolvedString(element)
            if (value !== undefined) rawAliases.push(value)
          }
        } else {
          const value = resolvedString(aliasNode)
          if (value !== undefined) rawAliases.push(value)
        }
        for (const aliasPath of rawAliases) {
          if (aliasPath.startsWith('/')) record.alias.push(normalizePath(aliasPath))
          else record.alias.push(joinRoutePath(parentPath ?? '/', aliasPath))
        }
      }
    }

    const componentProp = findProperty(obj, 'component')
    if (componentProp) {
      const expr = propExpression(componentProp)
      if (expr) record.components.push(parseComponentValue(expr, loc((componentProp.name ?? componentProp).getStart())))
    }
    const componentsProp = findProperty(obj, 'components')
    if (componentsProp) {
      const expr = propExpression(componentsProp)
      const node = expr && resolveExpr(expr)
      if (node && ts.isObjectLiteralExpression(node)) {
        for (const member of node.properties) {
          if (ts.isSpreadAssignment(member)) continue
          const viewName = propertyNameText(member.name)
          if (!viewName) continue
          if (ts.isPropertyAssignment(member)) {
            record.components.push(parseComponentValue(member.initializer, loc((member.name ?? member).getStart()), viewName))
          } else if (ts.isShorthandPropertyAssignment(member)) {
            record.components.push(parseComponentValue(member.name, loc((member.name ?? member).getStart()), viewName))
          } else if (ts.isMethodDeclaration(member) && member.name) {
            // 内联方法组件少见，保留候选位置。
            record.components.push({ line: loc(member.name.getStart()), raw: short(member.getText(), 40), kind: 'unresolved', lazy: true, viewName })
          }
        }
      }
    }

    const redirectProp = findProperty(obj, 'redirect')
    if (redirectProp) record.redirect = parseRedirect(redirectProp)
    const beforeEnterProp = findProperty(obj, 'beforeEnter')
    if (beforeEnterProp) record.beforeEnter = parseGuards(beforeEnterProp, emptyRouteNames)

    const childrenProp = findProperty(obj, 'children')
    if (childrenProp) {
      const expr = propExpression(childrenProp)
      const target = expr && resolveExpr(expr)
      if (target && ts.isArrayLiteralExpression(target)) {
        visitedArrays.add(target)
        for (const element of target.elements) {
          const child = unwrap(element)
          if (ts.isObjectLiteralExpression(child)) parseRouteObject(child, fullPath, record)
        }
      }
    }
    return record
  }

  function arrayLooksLikeRoutes(array: ts.ArrayLiteralExpression) {
    for (const element of array.elements) {
      const item = unwrap(element)
      if (!ts.isObjectLiteralExpression(item)) continue
      const pathProp = findProperty(item, 'path')
      if (!pathProp || resolvedString(propExpression(pathProp)) === undefined) continue
      if (findProperty(item, 'component') || findProperty(item, 'components') || findProperty(item, 'children') || findProperty(item, 'redirect') || findProperty(item, 'beforeEnter') || findProperty(item, 'name') || findProperty(item, 'alias')) return true
    }
    return false
  }

  function parseRouteArray(array: ts.ArrayLiteralExpression, parentPath?: string, parent?: RouteRecord) {
    if (visitedArrays.has(array)) return
    visitedArrays.add(array)
    for (const element of array.elements) {
      const item = unwrap(element)
      if (ts.isObjectLiteralExpression(item)) parseRouteObject(item, parentPath, parent)
    }
  }

  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) {
      const init = unwrap(node.initializer)
      if (ts.isArrayLiteralExpression(init) && arrayLooksLikeRoutes(init)) parseRouteArray(init)
    }
    if (ts.isExportAssignment(node) && !node.isExportEquals) {
      const expr = unwrap(node.expression)
      const resolved = resolveExpr(expr)
      if (resolved && ts.isArrayLiteralExpression(resolved) && arrayLooksLikeRoutes(resolved)) parseRouteArray(resolved)
    }
    if (ts.isPropertyAssignment(node) && propertyNameText(node.name) === 'routes' && node.initializer) {
      const resolved = resolveExpr(node.initializer)
      if (resolved && ts.isArrayLiteralExpression(resolved) && arrayLooksLikeRoutes(resolved)) parseRouteArray(resolved)
    }
    if (ts.isCallExpression(node)) {
      const callee = accessPath(node.expression)
      const calleeName = callee ? (callee.members.length ? callee.members[callee.members.length - 1] : callee.root) : undefined
      if (calleeName === 'createRouter') {
        const line = loc(node.getStart())
        let routeSpecifier: string | undefined
        const arg = node.arguments[0] && unwrap(node.arguments[0])
        if (arg && ts.isObjectLiteralExpression(arg)) {
          const routesProp = findProperty(arg, 'routes')
          const expr = routesProp && propExpression(routesProp)
          const resolved = expr && unwrap(expr)
          if (resolved && ts.isIdentifier(resolved)) {
            const binding = importBinding(imports, resolved.text)
            if (binding) routeSpecifier = binding.specifier
            else {
              const local = inits.get(resolved.text)
              const localResolved = resolveExpr(local)
              if (localResolved && ts.isArrayLiteralExpression(localResolved) && arrayLooksLikeRoutes(localResolved)) parseRouteArray(localResolved)
            }
          } else if (resolved && ts.isArrayLiteralExpression(resolved) && arrayLooksLikeRoutes(resolved)) {
            parseRouteArray(resolved)
          }
        }
        facts.routerConfigs.push({ file: filePath, line, routeSpecifier })
        let holder: ts.Node | undefined = node.parent
        if (holder && ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name)) routerNames.add(holder.name.text)
        else if (holder && ts.isPropertyAssignment(holder) && holder.name && propertyNameText(holder.name)) routerNames.add(propertyNameText(holder.name)!)
      }
      if (calleeName === 'addRoute') {
        for (const arg of node.arguments) {
          const item = unwrap(arg)
          if (ts.isObjectLiteralExpression(item)) parseRouteObject(item, undefined, undefined)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(ast)
}

function routeMatches(record: RouteRecord, target: string, byName: boolean): boolean {
  if (byName) return record.name === target
  const normalized = normalizeTargetPath(target)
  const candidates = [record.fullPath, ...record.alias]
  for (const candidate of candidates) {
    if (candidate === normalized) return true
    if (routeRegExp(candidate).test(normalized)) return true
  }
  return false
}

function readLabel(read: RouteReadFact, route: RouteRecord, prefix = '') {
  const base = read.key !== undefined
    ? `${prefix}接收 ${read.kind}.${read.key}`
    : read.dynamic
      ? `${prefix}接收 ${read.kind}[动态键]`
      : `${prefix}接收 ${read.kind}`
  if (read.kind === 'params' && read.key) {
    const declared = routeParams(route.fullPath)
    if (!declared.includes(read.key)) return base + '（未在路由声明，候选）'
  }
  return base
}

export class NavigationIndex {
  private readonly files = new Map<string, FileFacts>()
  private summary?: { records: RouteRecord[]; globals: GlobalGuardFact[]; configs: RouterConfigFact[] }

  private collect() {
    if (this.summary) return this.summary
    const records: RouteRecord[] = []
    const globals: GlobalGuardFact[] = []
    const configs: RouterConfigFact[] = []
    for (const facts of this.files.values()) {
      records.push(...facts.routes)
      globals.push(...facts.globals)
      configs.push(...facts.routerConfigs)
    }
    records.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
    globals.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
    configs.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
    return this.summary = { records, globals, configs }
  }

  update(path: string, text: string, vue?: VueSource) {
    this.restoreFile(NAV_SIGNAL.test(text) ? parseFile(path, text, vue) : createFileFacts(path))
  }

  fileFacts() { return this.files }

  restoreFile(facts: FileFacts) {
    this.remove(facts.path)
    this.files.set(facts.path, facts)
  }

  remove(path: string) {
    this.summary = undefined
    this.files.delete(path)
  }

  lookup(target: string, resolve: Resolve): NavigationEntry[] {
    const rawTarget = normalizeTarget(target)
    if (!rawTarget) return []
    const resolveCache = new Map<string, string | undefined>()
    const resolveCached = (from: string, specifier: string) => {
      const key = from + '\0' + specifier
      if (resolveCache.has(key)) return resolveCache.get(key)
      const result = resolve(from, specifier)
      const normalized = typeof result === 'string' && result ? result : undefined
      resolveCache.set(key, normalized)
      return normalized
    }

    const { records } = this.collect()

    const nameMatched = records.filter(record => routeMatches(record, rawTarget, true))
    let matched = nameMatched
    if (!matched.length || rawTarget.startsWith('/')) {
      const pathMatched = records.filter(record => routeMatches(record, rawTarget, false))
      matched = [...matched, ...pathMatched]
    }
    matched = [...new Set(matched)]
    if (!matched.length) return []

    const out: NavigationEntry[] = []
    const seen = new Set<string>()
    const add = (entry: NavigationEntry) => {
      const key = `${entry.path}\0${entry.line}\0${entry.label}`
      if (!entry.path || !Number.isFinite(entry.line) || seen.has(key)) return
      seen.add(key)
      out.push(entry)
    }
    const routerConfigs = this.allRouterConfigs()

    const functionLocations = (fromFile: string, rawName: string, visited = new Set<string>()): { file: string; line: number; name: string }[] => {
      const name = rawName.trim()
      if (!name) return []
      const key = fromFile + '#' + name
      if (visited.has(key)) return []
      visited.add(key)
      const fromFacts = this.files.get(fromFile)
      if (!fromFacts) return []
      const results: { file: string; line: number; name: string }[] = []
      const addLocal = (file: string, targetName: string) => {
        const targetFacts = this.files.get(file)
        if (!targetFacts) return
        if (targetName === 'default' && targetFacts.defaultFunction) {
          results.push({ file, line: targetFacts.defaultFunction.line, name: targetName })
        }
        for (const fact of targetFacts.functions.get(targetName) ?? []) results.push({ file, line: fact.line, name: targetName })
      }
      if (!name.includes('.')) {
        if (fromFacts.functions.has(name)) addLocal(fromFile, name)
        const binding = importBinding(fromFacts.imports, name)
        if (binding) {
          const target = resolveCached(fromFile, binding.specifier)
          if (target && this.files.has(target)) {
            addLocal(target, binding.imported === 'default' ? 'default' : (binding.imported ?? name))
            if (binding.imported !== 'default') addLocal(target, name)
          }
        }
      } else {
        const parts = name.split('.')
        const root = parts[0]
        const prop = parts[parts.length - 1]
        if (root === 'this') addLocal(fromFile, prop)
        else {
          const binding = importBinding(fromFacts.imports, root)
          if (binding) {
            const target = resolveCached(fromFile, binding.specifier)
            if (target && this.files.has(target)) addLocal(target, prop)
          } else if (fromFacts.functions.has(prop)) {
            addLocal(fromFile, prop)
          }
        }
      }
      return results
    }

    const collectReachableRequests = (startFile: string, direct: RequestFact[], calls: CallFact[]): { file: string; request: RequestFact }[] => {
      const results: { file: string; request: RequestFact }[] = []
      const visited = new Set<string>()
      const requestSeen = new Set<string>()
      const addRequest = (file: string, request: RequestFact) => {
        const key = `${file}\0${request.line}\0${request.endpoint ?? ''}\0${request.callee}`
        if (requestSeen.has(key)) return
        requestSeen.add(key)
        results.push({ file, request })
      }
      const queue = [{file:startFile, callList:calls}]
      for (const {file,callList} of queue) {
        for (const call of callList) {
          for (const target of resolveCallTargets(file, call)) {
            const visitKey = JSON.stringify([target.file,target.fact.line,target.fact.name])
            if (visited.has(visitKey)) continue
            visited.add(visitKey)
            for (const request of target.fact.requests) addRequest(target.file, request)
            queue.push({file:target.file,callList:target.fact.calls})
          }
        }
      }
      for (const request of direct) addRequest(startFile, request)
      return results
    }

    const resolveCallTargets = (fromFile: string, call: CallFact): { file: string; fact: FunctionFact }[] => {
      const fromFacts = this.files.get(fromFile)
      if (!fromFacts) return []
      const targets: { file: string; fact: FunctionFact }[] = []
      const addFact = (file: string, fact: FunctionFact | undefined) => {
        if (fact && !targets.some(item => item.file === file && item.fact.line === fact.line && item.fact.name === fact.name)) targets.push({ file, fact })
      }
      const addNamed = (file: string, name: string) => {
        const targetFacts = this.files.get(file)
        if (!targetFacts) return
        for (const fact of targetFacts.functions.get(name) ?? []) addFact(file, fact)
      }
      if (!call.root) {
        if(call.local!==undefined){
          for(const fact of fromFacts.functions.get(call.name)??[])if(fact.pos===call.local)addFact(fromFile,fact)
          return targets
        }
        const binding = importBinding(fromFacts.imports, call.name)
        if (binding) {
          const target = resolveCached(fromFile, binding.specifier)
          if (target && this.files.has(target)) {
            if (binding.imported === 'default') {
              const targetFacts = this.files.get(target)!
              addFact(target, targetFacts.defaultFunction)
            } else {
              addNamed(target, binding.imported ?? call.name)
            }
          }
        }
        return targets
      }
      if (call.root === 'this') {
        addNamed(fromFile, call.name)
        return targets
      }
      const binding = importBinding(fromFacts.imports, call.root)
      if (binding) {
        const target = resolveCached(fromFile, binding.specifier)
        if (target && this.files.has(target)) {
          if (!binding.imported) addNamed(target, call.name)
        }
      }
      return targets
    }

    const emitRequests = (requests: { file: string; request: RequestFact }[]) => {
      for (const { file, request } of requests) add({ path: file, line: request.line, label: `请求 ${request.endpoint ?? request.callee}（候选）` })
    }

    const componentFactsVisited = new Set<string>()
    const emitComponentFacts = (componentPath: string, route: RouteRecord) => {
      const facts = this.files.get(componentPath)
      if (!facts) return
      const visitKey = componentPath + '#' + route.file + ':' + route.line
      if (componentFactsVisited.has(visitKey)) return
      componentFactsVisited.add(visitKey)
      for (const guard of facts.componentGuards) {
        add({ path: componentPath, line: guard.line, label: `组件守卫 ${guard.name}` })
        if (guard.callbackName) {
          for (const location of functionLocations(componentPath, guard.callbackName)) {
            add({ path: location.file, line: location.line, label: `组件守卫函数 ${guard.callbackName}` })
          }
        }
        for (const read of guard.reads) add({ path: componentPath, line: read.line, label: readLabel(read, route, '守卫') })
      }
      for (const read of facts.reads) {
        add({ path: componentPath, line: read.line, label: readLabel(read, route) })
      }
      for (const init of facts.initHooks) {
        add({ path: componentPath, line: init.line, label: `页面初始化 ${init.kind}（候选）` })
        emitRequests(collectReachableRequests(componentPath, init.requests, init.calls))
      }
      for (const watcher of facts.routeWatchers) {
        add({ path: componentPath, line: watcher.line, label: `路由参数监听 ${watcher.routeKind}${watcher.immediate ? ' immediate' : ''}（候选）` })
        emitRequests(collectReachableRequests(componentPath, watcher.requests, watcher.calls))
      }
      for (const request of facts.topLevelRequests) add({ path: componentPath, line: request.line, label: `初始化请求 ${request.endpoint ?? request.callee}（候选）` })
    }

    const componentLabel = (ref: ComponentRef, redirectMode: boolean) =>
      `${ref.viewName ? `命名视图 ${ref.viewName}: ` : ''}${ref.lazy ? '懒加载目标组件' : '目标组件'} ${ref.localName ?? ref.raw}${redirectMode ? '（重定向目标候选）' : ''}`

    const emitComponentRef = (record: RouteRecord, ref: ComponentRef, redirectMode: boolean) => {
      if (ref.kind === 'router-view') return
      const target = ref.kind === 'specifier' && ref.specifier ? resolveCached(record.file, ref.specifier) : undefined
      if (target && this.files.has(target)) {
        add({ path: target, line: 1, label: componentLabel(ref, redirectMode) })
        emitComponentFacts(target, record)
      } else {
        add({ path: record.file, line: ref.line, label: `${componentLabel(ref, redirectMode).replace(/目标组件/, '目标组件（未解析）')}` })
      }
    }

    const emitRedirectTargets = (redirect: RedirectFact, visitedRedirects: Set<RouteRecord>) => {
      if (!redirect.target) return
      const target = redirect.target
      const targets: RouteRecord[] = []
      if (target.kind === 'name' || target.kind === 'auto') {
        for (const record of records) if (routeMatches(record, target.value, true)) targets.push(record)
      }
      if (target.kind === 'path' || (target.kind === 'auto' && !targets.length)) {
        for (const record of records) if (routeMatches(record, target.value, false)) targets.push(record)
      }
      for (const targetRecord of targets) {
        if (visitedRedirects.has(targetRecord)) continue
        visitedRedirects.add(targetRecord)
        emitRoute(targetRecord, true, visitedRedirects, 0)
      }
    }

    const emitRoute = (record: RouteRecord, redirectMode: boolean, visitedRedirects: Set<RouteRecord>, depth: number) => {
      if (depth > 4) return
      const chain: RouteRecord[] = []
      let cursor: RouteRecord | undefined = record
      while (cursor) {
        chain.unshift(cursor)
        cursor = cursor.parent
      }
      const routeLabel = (item: RouteRecord, role: 'self' | 'parent' | 'nested' | 'redirect') => {
        const labelName = item.name ? `${item.name} ` : ''
        const params = routeParams(item.fullPath)
        const paramText = params.length ? `（动态参数：${params.join(', ')}）` : ''
        if (role === 'self') return `路由 ${labelName}${item.fullPath}${paramText}${redirectMode || matched.length > 1 ? '（候选）' : ''}`
        if (role === 'parent') return `父级路由 ${labelName}${item.fullPath}${paramText}`
        if (role === 'redirect') return `重定向目标路由 ${labelName}${item.fullPath}${paramText}（候选）`
        return `嵌套路由 ${labelName}${item.fullPath}${paramText}（候选）`
      }

      add({ path: record.file, line: record.line, label: routeLabel(record, redirectMode ? 'redirect' : 'self') })
      for (const parent of chain.slice(0, -1)) add({ path: parent.file, line: parent.line, label: routeLabel(parent, 'parent') })

      for (const config of routerConfigs) {
        if (config.file === record.file || (config.routeSpecifier && resolveCached(config.file, config.routeSpecifier) === record.file)) add({ path: config.file, line: config.line, label: '路由配置 createRouter（候选）' })
      }

      if (record.redirect) {
        const target = record.redirect.target
        const targetText = target ? `${target.kind === 'name' ? '名称 ' : ''}${target.value}` : short(record.redirect.raw, 50)
        add({ path: record.file, line: record.redirect.line, label: `重定向 → ${targetText}（候选）` })
        if (!redirectMode) emitRedirectTargets(record.redirect, visitedRedirects)
      }

      for (const guard of record.beforeEnter) {
        add({ path: record.file, line: guard.line, label: '路由守卫 beforeEnter（候选）' })
        if (guard.callbackName) {
          for (const location of functionLocations(record.file, guard.callbackName)) {
            add({ path: location.file, line: location.line, label: `路由守卫函数 ${guard.callbackName}（候选）` })
          }
        }
        for (const read of guard.reads) add({ path: record.file, line: read.line, label: readLabel(read, record, '守卫') })
      }

      const emitNested = (children: RouteRecord[]) => {
        for (const child of children) {
          add({ path: child.file, line: child.line, label: routeLabel(child, 'nested') })
          emitNested(child.children)
        }
      }
      if (!redirectMode) emitNested(record.children)

      for (const item of chain) {
        for (const ref of item.components) emitComponentRef(item, ref, redirectMode)
      }
    }

    const redirectVisited = new Set<RouteRecord>()
    matched.forEach(record => {
      redirectVisited.add(record)
      emitRoute(record, false, redirectVisited, 0)
    })

    const { globals } = this.collect()
    for (const guard of globals) {
      add({ path: guard.file, line: guard.line, label: `全局守卫 ${guard.kind}（候选）` })
      if (guard.callbackName) {
        for (const location of functionLocations(guard.file, guard.callbackName)) {
          add({ path: location.file, line: location.line, label: `全局守卫函数 ${guard.callbackName}（候选）` })
        }
      }
      for (const read of guard.reads) {
        const readText = read.key !== undefined
          ? `接收 ${read.kind}.${read.key}`
          : read.dynamic
            ? `接收 ${read.kind}[动态键]`
            : `接收 ${read.kind}`
        add({ path: guard.file, line: read.line, label: `守卫${readText}（候选）` })
      }
    }

    return out
  }

  private allRouterConfigs(): RouterConfigFact[] {
    const { configs } = this.collect()
    return configs
  }
}
