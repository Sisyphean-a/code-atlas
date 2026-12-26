import ts from 'typescript'
import {vueSource} from './vue-source'
import {localChecker} from './analysis'

type Script={path:string;file:ts.SourceFile;base:number}
type Scope={script:Script;body:ts.SourceFile|ts.Block}
type Func=ts.FunctionDeclaration|ts.FunctionExpression|ts.ArrowFunction

function parse(path:string,text:string):Script|undefined{
  if(!path.endsWith('.vue'))return {path,file:ts.createSourceFile(path,text,ts.ScriptTarget.Latest,true),base:0}
  const setup=vueSource(text).setup
  if(setup)return {path,file:setup.file,base:text.slice(0,setup.base).split('\n').length-1}
}
function line(s:Script,pos:number){return s.base+s.file.getLineAndCharacterOfPosition(pos).line+1}
function callable(node:ts.Node):node is Func{
  return ts.isFunctionDeclaration(node)||ts.isFunctionExpression(node)||ts.isArrowFunction(node)
}

// 只接受唯一实现；同名嵌套函数不能靠遍历顺序消歧。
function uniqueFunction(path:string,text:string,name:string){
  const s=parse(path,text)
  if(!s)return
  const found:Func[]=[]
  function visit(node:ts.Node){
    if(callable(node)&&node.body){
      const id=ts.isVariableDeclaration(node.parent)?node.parent.name:node.name
      if(id&&ts.isIdentifier(id)&&id.text===name)found.push(node)
    }
    ts.forEachChild(node,visit)
  }
  visit(s.file)
  if(found.length!==1)return
  return {s,fn:found[0]}
}

export function functionRange(path:string,text:string,name:string){
  const hit=uniqueFunction(path,text,name)
  if(hit)return {start:line(hit.s,hit.fn.getStart()),end:line(hit.s,hit.fn.end)}
}

function routeTarget(call:ts.CallExpression){
  const method=call.expression
  if(!ts.isPropertyAccessExpression(method)||!['push','replace'].includes(method.name.text))return
  const receiver=method.expression
  const name=ts.isIdentifier(receiver)?receiver.text:ts.isPropertyAccessExpression(receiver)?receiver.name.text:''
  if(name!=='router'&&name!=='$router')return
  const arg=call.arguments[0]
  if(!arg)return
  if(ts.isStringLiteralLike(arg))return arg
  if(!ts.isObjectLiteralExpression(arg)||arg.properties.some(p=>ts.isSpreadAssignment(p)||p.name&&ts.isComputedPropertyName(p.name)))return
  const targets=arg.properties.filter(p=>p.name&&['path','name'].includes(p.name.getText()))
  const field=targets[0]
  if(targets.length===1&&ts.isPropertyAssignment(field)&&ts.isStringLiteralLike(field.initializer))return field.initializer
}

// 只记录函数自身的控制流；嵌套回调和同一行的两侧动作不能用行号消歧。
function controlFlow(s:Script,fn:Func){
  const forks:[number,number][]=[],exits:number[]=[],jumps:{line:number;target:string}[]=[]
  const guards=new Set<ts.Identifier>()
  function inspect(n:ts.Node,inGuard=false){
    if(ts.isFunctionLike(n))return
    const at=line(s,n.getStart())
    if(ts.isIfStatement(n)){
      const first=(stmt:ts.Statement)=>ts.isBlock(stmt)?stmt.statements[0]:stmt
      const yes=first(n.thenStatement),no=n.elseStatement&&first(n.elseStatement)
      if(yes&&no&&!ts.isIfStatement(no)&&line(s,n.thenStatement.end)<line(s,no.getStart()))forks.push([line(s,yes.getStart()),line(s,no.getStart())])
      inspect(n.expression,true);inspect(n.thenStatement)
      if(n.elseStatement)inspect(n.elseStatement)
      return
    }
    if(ts.isReturnStatement(n)||ts.isThrowStatement(n)||ts.isCatchClause(n))exits.push(at)
    if(ts.isCallExpression(n)){
      if(inGuard&&ts.isIdentifier(n.expression))guards.add(n.expression)
      const target=routeTarget(n)
      if(target)jumps.push({line:at,target:target.text})
    }
    ts.forEachChild(n,child=>inspect(child,inGuard))
  }
  if(fn.body)inspect(fn.body)
  return {forks,exits,jumps,guards}
}

// 入口处理函数单独预取：同时带入直接读取的局部计算属性和状态声明，不展开其他调用者。
export function handlerContext(path:string,text:string,name:string){
  const hit=uniqueFunction(path,text,name)
  if(!hit)return
  const {s,fn}=hit
  const start=line(s,fn.getStart()),end=line(s,fn.end)
  const {forks,exits,jumps}=controlFlow(s,fn)
  const rows=new Set<number>()
  for(let n=start;n<=end&&rows.size<120;n++)rows.add(n)
  const checker=localChecker(s.file),seen=new Set<ts.Declaration>()
  function collect(n:ts.Node){
    if(rows.size>=120)return
    if(ts.isIdentifier(n)){
      const decl=checker.getSymbolAtLocation(n)?.valueDeclaration
      if(!decl||!ts.isVariableDeclaration(decl)||!decl.initializer||seen.has(decl)||!ts.isSourceFile(decl.parent.parent.parent))return
      seen.add(decl)
      const value=decl.initializer
      if(callable(value))return
      const last=line(s,decl.end)
      for(let i=line(s,decl.getStart());i<=last&&rows.size<120;i++)rows.add(i)
      if(ts.isCallExpression(value)&&value.expression.getText()==='computed')ts.forEachChild(value,collect)
      return
    }
    ts.forEachChild(n,collect)
  }
  if(fn.body)collect(fn.body)
  const handler:[number,number]|undefined=rows.has(end)?[start,end]:undefined
  return {start,handler,lines:[...rows].sort((a,b)=>a-b),forks:forks.filter(pair=>pair.every(n=>rows.has(n))),
    exits:exits.filter(n=>rows.has(n)),jumps:jumps.filter(j=>rows.has(j.line))}
}

// 预取只提供可核对的原始行。动态表达式、跨包导入和不明确的返回值留给追踪工具。
export async function flowContext(listeners:{path:string;expression:string}[],resolve:(from:string,specifier:string)=>string|undefined,read:(path:string)=>Promise<string|undefined>,companions:Iterable<string>=[]){
  const scripts=new Map<string,Script|undefined>()
  const selected=new Map<Script,Set<number>>()
  const supporting=new Map<Script,Set<number>>()
  const functions=new Map<Script,Map<number,string>>()
  const controls=new Map<Script,ReturnType<typeof controlFlow>[]>()
  const visited=new Set<string>()
  async function load(path:string){
    if(!scripts.has(path)){
      // 沿用查询的文件和行数预算，避免预取演变为全项目遍历。
      if(scripts.size>=8)return
      const text=await read(path)
      scripts.set(path,text===undefined?undefined:parse(path,text))
    }
    return scripts.get(path)
  }
  function add(s:Script,node:ts.Node,body=false){
    let rows=selected.get(s)
    if(!rows)selected.set(s,rows=new Set())
    const start=line(s,node.getStart()),end=body?line(s,node.end):start
    if(end-start<32){
      for(let i=start;i<=end;i++)rows.add(i)
      return
    }
    // 优先保留分支、请求和路由目标，避免前面的进度通知等普通调用耗尽行数预算。
    rows.add(start);rows.add(end)
    const other=supporting.get(s)??new Set<number>()
    supporting.set(s,other)
    function outline(n:ts.Node){
      if(ts.isIfStatement(n)||ts.isSwitchStatement(n)){
        rows!.add(line(s,n.getStart()))
        rows!.add(line(s,n.expression.getStart()))
        if(ts.isIfStatement(n)&&n.elseStatement)rows!.add(line(s,n.elseStatement.getStart()))
      }else if(ts.isAwaitExpression(n)||ts.isReturnStatement(n)||ts.isCaseOrDefaultClause(n)||ts.isCatchClause(n)||ts.isThrowStatement(n)){
        rows!.add(line(s,n.getStart()))
      }else if(ts.isPropertyAssignment(n)&&ts.isCallExpression(n.parent.parent)&&/^(path|name|url|method)$/.test(n.name.getText())){
        rows!.add(line(s,n.getStart()))
      }else if(ts.isExpressionStatement(n)&&ts.isCallExpression(n.expression))other.add(line(s,n.getStart()))
      ts.forEachChild(n,outline)
    }
    outline(node)
    // 关键行选完后再补相邻上下文，让跨行条件和调用参数可读。
    for(const n of rows){
      if(n>start&&n<=end)other.add(n-1)
      if(n>=start&&n<end)other.add(n+1)
    }
  }
  function addHandler(scope:Scope,fn:ts.FunctionDeclaration){
    const s=scope.script,start=line(s,fn.getStart())
    const names=functions.get(s)??new Map<number,string>()
    if(names.get(start)===fn.name?.text&&fn.name)return
    add(s,fn,true)
    if(fn.name){names.set(start,fn.name.text);functions.set(s,names)}
    const facts=controlFlow(s,fn)
    const all=controls.get(s)??[]
    all.push(facts);controls.set(s,all)
    const rows=selected.get(s)!
    for(const pair of facts.forks)for(const n of pair)rows.add(n)
    for(const jump of facts.jumps)rows.add(jump.line)
    // 补齐当前作用域直接调用的短守卫，避免为核对一个条件重读整个工厂。
    const called=new Set<string>()
    function collect(node:ts.Node){
      if(ts.isCallExpression(node)&&ts.isIdentifier(node.expression))called.add(node.expression.text)
      ts.forEachChild(node,collect)
    }
    collect(fn)
    const other=supporting.get(s)??new Set<number>()
    supporting.set(s,other)
    for(const stmt of scope.body.statements){
      if(!ts.isFunctionDeclaration(stmt)||!stmt.name||!called.has(stmt.name.text))continue
      const first=line(s,stmt.getStart()),last=line(s,stmt.end)
      if(last-first<32)for(let n=first;n<=last;n++)other.add(n)
    }
  }
  async function factory(scope:Scope,call:ts.CallExpression){
    if(!ts.isIdentifier(call.expression))return
    const name=call.expression.text
    const s=scope.script
    for(const imp of s.file.statements){
      if(!ts.isImportDeclaration(imp)||!ts.isStringLiteral(imp.moduleSpecifier)||imp.importClause?.isTypeOnly)continue
      const bindings=imp.importClause?.namedBindings
      if(!bindings||!ts.isNamedImports(bindings))continue
      const binding=bindings.elements.find(b=>!b.isTypeOnly&&b.name.text===name)
      if(!binding)continue
      const path=resolve(s.path,imp.moduleSpecifier.text)
      const target=path&&await load(path)
      if(!target)return
      const imported=binding.propertyName?.text??name
      for(const fn of target.file.statements){
        if(!ts.isFunctionDeclaration(fn)||fn.name?.text!==imported||!fn.body||!fn.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword))continue
        add(s,binding);add(s,call);add(target,fn)
        const arg=call.arguments[0]
        if(arg&&ts.isIdentifier(arg))for(const stmt of scope.body.statements){
          if(!ts.isVariableStatement(stmt))continue
          for(const dec of stmt.declarationList.declarations){
            if(ts.isIdentifier(dec.name)&&dec.name.text===arg.text&&dec.initializer&&ts.isObjectLiteralExpression(dec.initializer))add(s,dec,true)
          }
        }
        return {script:target,body:fn.body,fn}
      }
    }
  }
  async function follow(scope:Scope,parts:string[]){
    const {script:s,body}=scope
    const key=JSON.stringify([s.path,body.pos,parts])
    if(visited.has(key)||visited.size>=40)return
    visited.add(key)
    const [name,...rest]=parts
    for(const stmt of body.statements){
      if(ts.isFunctionDeclaration(stmt)&&stmt.name?.text===name&&!rest.length){
        addHandler(scope,stmt)
        // 直接调用的成员（例如 service.submit）也可由同一作用域的工厂返回。
        const calls=new Set<string>()
        function collect(n:ts.Node){
          if(ts.isCallExpression(n)&&ts.isPropertyAccessExpression(n.expression)&&ts.isIdentifier(n.expression.expression))calls.add(n.expression.getText())
          ts.forEachChild(n,collect)
        }
        collect(stmt)
        for(const call of calls)await follow(scope,call.split('.'))
        return
      }
      if(!ts.isVariableStatement(stmt))continue
      for(const dec of stmt.declarationList.declarations){
        if(!dec.initializer)continue
        let members=rest
        if(ts.isObjectBindingPattern(dec.name)){
          const item=dec.name.elements.find(e=>ts.isIdentifier(e.name)&&e.name.text===name)
          if(!item||item.dotDotDotToken||item.initializer)continue
          add(s,item);members=[item.propertyName?.getText()??name,...rest]
        }else if(!ts.isIdentifier(dec.name)||dec.name.text!==name)continue
        if(callable(dec.initializer)&&!members.length){add(s,dec,true);return}
        if(!ts.isCallExpression(dec.initializer)||!members.length)return
        const target=await factory(scope,dec.initializer)
        if(!target)return
        const returns=target.body.statements.filter(ts.isReturnStatement)
        const obj=returns[0]?.expression
        if(returns.length!==1||!obj||!ts.isObjectLiteralExpression(obj)||obj.properties.some(ts.isSpreadAssignment))return
        const prop=obj.properties.find(p=>p.name?.getText()===members[0])
        if(!prop)return
        const value=ts.isPropertyAssignment(prop)?prop.initializer:ts.isShorthandPropertyAssignment(prop)?prop.name:undefined
        if(!value||!(/^[\w$]+(?:\.[\w$]+)*$/).test(value.getText()))return
        add(target.script,prop)
        await follow(target,[...value.getText().split('.'),...members.slice(1)])
        const options=dec.initializer.arguments[0],param=target.fn.parameters[0]?.name
        if(!options||!ts.isObjectLiteralExpression(options)||!param||!ts.isIdentifier(param))return
        // 同一工厂内分支可能在二次确认后才调用另一个注入回调，保留调用所在的函数。
        const paramName=param.text
        const callbacks=new Map<string,ts.FunctionDeclaration>()
        let usesOptions=false
        for(const fn of target.body.statements){
          if(!ts.isFunctionDeclaration(fn))continue
          const caller=fn
          function collect(n:ts.Node){
            if(ts.isCallExpression(n)&&ts.isPropertyAccessExpression(n.expression)&&n.expression.expression.getText()===paramName){
              callbacks.set(n.expression.name.text,caller)
              if(caller.name?.text===value?.getText())usesOptions=true
            }
            ts.forEachChild(n,collect)
          }
          collect(fn)
        }
        if(!usesOptions)return
        for(const p of options.properties){
          if(!ts.isPropertyAssignment(p)||!ts.isPropertyAccessExpression(p.initializer))continue
          const caller=callbacks.get(p.name.getText())
          if(!caller)continue
          addHandler(target,caller);add(s,p,true)
          await follow(scope,p.initializer.getText().split('.'))
        }
        return
      }
    }
  }
  for(const {path,expression} of listeners){
    if(!/^[\w$]+(?:\.[\w$]+)*$/.test(expression))continue
    const script=await load(path)
    if(script)await follow({script,body:script.file},expression.split('.'))
  }
  // 先为二次操作的触发组件预留位置，短守卫不能挤掉已知的后续分支。
  const reserved=new Set([...scripts.keys(),...companions])
  for(const [s,entries] of controls){
    const calls=entries.flatMap(e=>[...e.guards])
    if(!calls.length)continue
    const checker=localChecker(s.file)
    for(const id of calls){
      const binding=checker.getSymbolAtLocation(id)?.declarations?.[0]
      if(!binding||!ts.isImportSpecifier(binding)||binding.isTypeOnly||binding.parent.parent.isTypeOnly)continue
      const imp=binding.parent.parent.parent
      if(!ts.isImportDeclaration(imp)||!ts.isStringLiteral(imp.moduleSpecifier))continue
      const path=resolve(s.path,imp.moduleSpecifier.text)
      if(!path||reserved.size>=8&&!reserved.has(path))continue
      reserved.add(path)
      const target=await load(path)
      if(!target)continue
      const name=binding.propertyName?.text??id.text
      for(const stmt of target.file.statements){
        if(!ts.isFunctionDeclaration(stmt)||stmt.name?.text!==name||!stmt.body||!stmt.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword))continue
        if(line(target,stmt.end)-line(target,stmt.getStart())<32){add(s,binding);add(target,stmt,true)}
      }
    }
  }
  return Array.from(selected,([s,rows])=>{
    for(const n of supporting.get(s)??[]){
      if(rows.size>=120)break
      rows.add(n)
    }
    const lines=[...rows].sort((a,b)=>a-b).slice(0,120)
    const handlers=[...functions.get(s)??[]].filter(([n])=>lines.includes(n)).map(([line,name])=>({line,name}))
    const facts=controls.get(s)??[]
    return {path:s.path,lines,handlers,
      forks:facts.flatMap(f=>f.forks).filter(pair=>pair.every(n=>lines.includes(n))),
      exits:facts.flatMap(f=>f.exits).filter(n=>lines.includes(n)),
      jumps:facts.flatMap(f=>f.jumps).filter(j=>lines.includes(j.line))}
  })
}
