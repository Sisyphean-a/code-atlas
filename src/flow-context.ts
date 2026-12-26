import ts from 'typescript'
import {vueSource} from './vue-source'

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
export function functionRange(path:string,text:string,name:string){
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
  const fn=found[0]
  return {start:line(s,fn.getStart()),end:line(s,fn.end)}
}

// 预取只提供可核对的原始行。动态表达式、跨包导入和不明确的返回值留给追踪工具。
export async function flowContext(listeners:{path:string;expression:string}[],resolve:(from:string,specifier:string)=>string|undefined,read:(path:string)=>Promise<string|undefined>){
  const scripts=new Map<string,Script|undefined>()
  const selected=new Map<Script,Set<number>>()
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
    // 长函数先给入口、守卫与异步调用位置，不用前半段挤掉末尾的请求。
    rows.add(start);rows.add(end)
    function outline(n:ts.Node){
      if(ts.isAwaitExpression(n)||ts.isIfStatement(n)||ts.isReturnStatement(n)||ts.isExpressionStatement(n)&&ts.isCallExpression(n.expression))rows!.add(line(s,n.getStart()))
      ts.forEachChild(n,outline)
    }
    outline(node)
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
        add(s,stmt,true)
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
          add(target.script,caller,true);add(s,p,true)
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
  return Array.from(selected,([s,rows])=>({path:s.path,lines:[...rows].sort((a,b)=>a-b).slice(0,120)}))
}
