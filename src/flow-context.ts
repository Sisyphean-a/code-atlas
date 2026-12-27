import ts from 'typescript'
import {vueSource} from './vue-source'
import {localChecker} from './analysis'

type Script={path:string;file:ts.SourceFile;base:number}
type Func=ts.FunctionDeclaration|ts.FunctionExpression|ts.ArrowFunction|ts.MethodDeclaration|ts.GetAccessorDeclaration|ts.SetAccessorDeclaration
type Control={line:number;label:string}
type Facts={forks:[number,number][];exits:number[];jumps:{line:number;target:string}[];guards:Set<ts.Identifier>;controls:Control[]}
type Trail={script:Script;node:ts.Node;body?:boolean}
type OriginCall={script:Script;call:ts.CallExpression;fn:Func;fnScript:Script;selectedProp?:string;selectedValue?:ts.Expression}
type Ref=
  | {kind:'function';script:Script;fn:Func;declNode?:ts.Node;trail:Trail[];origins:OriginCall[]}
  | {kind:'class';script:Script;cls:ts.ClassLikeDeclaration;trail:Trail[];origins:OriginCall[]}
  | {kind:'other';script:Script;trail:Trail[];origins:OriginCall[]}

const checkers=new WeakMap<ts.SourceFile,ts.TypeChecker>()
function checker(s:Script){return checkers.get(s.file)??(()=>{
  const c=localChecker(s.file);checkers.set(s.file,c);return c
})()}

function parse(path:string,text:string):Script|undefined{
  if(!path.endsWith('.vue'))return {path,file:ts.createSourceFile(path,text,ts.ScriptTarget.Latest,true),base:0}
  const setup=vueSource(text).setup
  if(setup)return {path,file:setup.file,base:text.slice(0,setup.base).split('\n').length-1}
}
function line(s:Script,pos:number){return s.base+s.file.getLineAndCharacterOfPosition(pos).line+1}
function isBindingName(node:ts.Node):node is ts.BindingPattern{return ts.isObjectBindingPattern(node)||ts.isArrayBindingPattern(node)}
function isFunc(n:ts.Node):n is Func{
  return ts.isFunctionDeclaration(n)||ts.isFunctionExpression(n)||ts.isArrowFunction(n)||
    ts.isMethodDeclaration(n)||ts.isGetAccessorDeclaration(n)||ts.isSetAccessorDeclaration(n)
}
function fnBody(fn:Func):ts.Block|ts.Expression|undefined{
  return 'body' in fn?fn.body:undefined
}
function propText(name:ts.PropertyName):string|undefined{
  if(ts.isIdentifier(name)||ts.isStringLiteralLike(name)||ts.isNumericLiteral(name))return name.text
}
function unwrap(n:ts.Expression):ts.Expression{
  while(ts.isParenthesizedExpression(n)||ts.isAsExpression(n)||ts.isSatisfiesExpression(n)||
    ts.isNonNullExpression(n)||ts.isTypeAssertionExpression(n)||ts.isAwaitExpression(n))n=n.expression
  return n
}
function declaration(s:Script,id:ts.Identifier|ts.ShorthandPropertyAssignment):ts.Declaration|undefined{
  const c=checker(s)
  const shorthand=ts.isShorthandPropertyAssignment(id)?id:ts.isIdentifier(id)&&ts.isShorthandPropertyAssignment(id.parent)?id.parent:undefined
  const sym=shorthand?c.getShorthandAssignmentValueSymbol(shorthand):c.getSymbolAtLocation(id)
  return sym?.valueDeclaration??sym?.declarations?.[0]
}
function sameDecl(a:ts.Declaration|undefined,b:ts.Declaration|undefined){
  return !!a&&!!b&&(a===b||a.pos===b.pos&&a.end===b.end&&a.kind===b.kind)
}
function displayName(fn:Func,declNode?:ts.Node){
  if('name' in fn&&fn.name)return propText(fn.name as ts.PropertyName)??fn.name.getText()
  const owner=(declNode&&ts.isVariableDeclaration(declNode)?declNode:undefined)??fn.parent
  if(ts.isVariableDeclaration(owner)&&ts.isIdentifier(owner.name))return owner.name.text
  if((ts.isPropertyAssignment(owner)||ts.isPropertyDeclaration(owner))&&owner.name)return propText(owner.name)
  if(ts.isMethodDeclaration(fn)&&fn.name)return propText(fn.name)
}
function enclosingClass(n:ts.Node):ts.ClassLikeDeclaration|undefined{
  for(let p=n.parent;p;p=p.parent)if(ts.isClassDeclaration(p)||ts.isClassExpression(p))return p
}

function uniqueFunction(path:string,text:string,name:string){
  const s=parse(path,text)
  if(!s)return
  const found:Func[]=[]
  const lifecycle=['onMounted','onBeforeMount','onUpdated','onUnmounted','onBeforeUnmount','onActivated','onDeactivated','onErrorCaptured','onServerPrefetch']
  function names(node:Func){
    const list:string[]=[]
    if('name' in node&&node.name){const n=propText(node.name as ts.PropertyName);if(n)list.push(n)}
    const parent=node.parent
    if(ts.isVariableDeclaration(parent)&&ts.isIdentifier(parent.name))list.push(parent.name.text)
    if((ts.isPropertyAssignment(parent)||ts.isPropertyDeclaration(parent))&&parent.name){const n=propText(parent.name);if(n)list.push(n)}
    return list
  }
  function visit(node:ts.Node){
    if(isFunc(node)){
      if(fnBody(node)&&names(node).includes(name))found.push(node)
      ts.forEachChild(node,visit);return
    }
    ts.forEachChild(node,visit)
  }
  visit(s.file)
  if(found.length===1)return {s,fn:found[0]}
  if(!found.length&&lifecycle.includes(name)){
    let fn:Func|undefined
    function scan(node:ts.Node){
      if(fn)return
      if(ts.isCallExpression(node)&&callName(node)===name){
        for(const arg of node.arguments)if((ts.isArrowFunction(arg)||ts.isFunctionExpression(arg))&&arg.body){fn=arg;break}
      }
      ts.forEachChild(node,scan)
    }
    scan(s.file)
    if(fn)return {s,fn}
  }
}
function callName(call:ts.CallExpression){
  if(ts.isIdentifier(call.expression))return call.expression.text
  if(ts.isPropertyAccessExpression(call.expression)&&ts.isIdentifier(call.expression.name))return call.expression.name.text
}

export function functionRange(path:string,text:string,name:string){
  const hit=uniqueFunction(path,text,name)
  if(hit)return {start:line(hit.s,hit.fn.getStart()),end:line(hit.s,hit.fn.end)}
}

function receiverName(e:ts.Expression):string{
  if(ts.isIdentifier(e))return e.text
  if(ts.isPropertyAccessExpression(e))return e.name.text
  return ''
}
function routeArgTarget(_s:Script,arg:ts.Expression|undefined,keys=['path','name','url']):string|undefined{
  if(!arg)return
  if(ts.isStringLiteralLike(arg))return arg.text
  if(!ts.isObjectLiteralExpression(arg))return
  if(arg.properties.some(p=>ts.isSpreadAssignment(p)||p.name&&ts.isComputedPropertyName(p.name)))return
  const targets=arg.properties.filter(p=>p.name&&keys.includes(p.name.getText()))
  if(targets.length!==1)return
  const p=targets[0]
  if(ts.isPropertyAssignment(p)&&ts.isStringLiteralLike(p.initializer))return p.initializer.text
}
function directRoute(call:ts.CallExpression,s:Script):{target:string;line:number}|undefined{
  const e=call.expression,name=ts.isIdentifier(e)?e.text:ts.isPropertyAccessExpression(e)&&ts.isIdentifier(e.name)?e.name.text:undefined
  if(!name)return
  const at=line(s,call.getStart())
  const target=call.arguments[0]
  if(ts.isIdentifier(e)){
    if(['navigateTo','redirectTo','reLaunch','switchTab'].includes(name)){
      const v=routeArgTarget(s,target,['url','path']);if(v)return {target:v,line:at}
    }
    return
  }
  if(!ts.isPropertyAccessExpression(e))return
  const recv=receiverName(e.expression)
  if(['push','replace'].includes(name)&&(recv==='router'||recv==='$router')){const v=routeArgTarget(s,target);if(v)return {target:v,line:at}}
  if(['navigateTo','redirectTo','reLaunch','switchTab'].includes(name)&&['uni','wx','my','navigator'].includes(recv)){
    const v=routeArgTarget(s,target,['url','path']);if(v)return {target:v,line:at}
  }
  if(['assign','replace'].includes(name)&&recv==='location'){const v=routeArgTarget(s,target,['url','path']);if(v)return {target:v,line:at}}
  if(['pushState','replaceState'].includes(name)&&recv==='history'){const v=routeArgTarget(s,call.arguments[2],['url','path']);if(v)return {target:v,line:at}}
}
function localFunction(s:Script,decl:ts.Declaration|undefined):{fn:Func;script:Script;declNode?:ts.Node}|undefined{
  if(!decl)return
  if(ts.isFunctionDeclaration(decl)||ts.isMethodDeclaration(decl)||ts.isGetAccessorDeclaration(decl)||ts.isSetAccessorDeclaration(decl))return {fn:decl,script:s}
  if(ts.isVariableDeclaration(decl)&&decl.initializer){
    const init=unwrap(decl.initializer)
    if(ts.isArrowFunction(init)||ts.isFunctionExpression(init))return {fn:init,script:s,declNode:decl}
  }
}
function substituteTarget(_s:Script,arg:ts.Expression|undefined,subst:Map<string,string>|undefined,keys=['path','name','url']):{target:string;used:boolean}|undefined{
  if(!arg)return
  const e=unwrap(arg)
  if(ts.isIdentifier(e)){
    if(subst?.has(e.text))return {target:subst.get(e.text)!,used:true}
    return
  }
  if(ts.isStringLiteralLike(e))return {target:e.text,used:false}
  if(!ts.isObjectLiteralExpression(e))return
  if(e.properties.some(p=>ts.isSpreadAssignment(p)||p.name&&ts.isComputedPropertyName(p.name)))return
  const targets=e.properties.filter(p=>p.name&&keys.includes(p.name.getText()))
  if(targets.length!==1)return
  const p=targets[0]
  if(!ts.isPropertyAssignment(p))return
  const v=unwrap(p.initializer)
  if(ts.isIdentifier(v)&&subst?.has(v.text))return {target:subst.get(v.text)!,used:true}
  if(ts.isStringLiteralLike(v))return {target:v.text,used:false}
}
function targetArgPosition(call:ts.CallExpression):number|undefined{
  const e=call.expression
  let name:string|undefined
  if(ts.isIdentifier(e))name=e.text
  else if(ts.isPropertyAccessExpression(e)&&ts.isIdentifier(e.name))name=e.name.text
  if(!name)return
  if(ts.isIdentifier(e)&&['navigateTo','redirectTo','reLaunch','switchTab'].includes(name))return 0
  if(!ts.isPropertyAccessExpression(e))return
  const recv=receiverName(e.expression)
  if(['push','replace','navigateTo','redirectTo','reLaunch','switchTab','assign'].includes(name))return 0
  if(['pushState','replaceState'].includes(name)&&recv==='history')return 2
}
function wrappedRoute(s:Script,call:ts.CallExpression,subst:Map<string,string>|undefined,seen:Set<ts.Node>):{target:string;line:number;substituted:boolean}|undefined{
  if(seen.has(call))return
  seen.add(call)
  if(ts.isIdentifier(call.expression)){
    const decl=declaration(s,call.expression)
    const fn=localFunction(s,decl)
    if(fn?.fn.body){
      const inner=new Map(subst??[])
      for(const [i,p] of fn.fn.parameters.entries()){
        if(!ts.isIdentifier(p.name))continue
        const arg=call.arguments[i]
        if(!arg)continue
        const e=unwrap(arg)
        if(ts.isIdentifier(e)){
          if(subst?.has(e.text))inner.set(p.name.text,subst.get(e.text)!)
          else if(subst?.get('__value__'+e.text))inner.set(p.name.text,subst.get('__value__'+e.text)!)
        }else{
          const val=substituteTarget(s,e,subst,['path','name','url'])
          if(val&&!val.used)inner.set(p.name.text,val.target)
          else if(ts.isStringLiteralLike(e))inner.set(p.name.text,e.text)
          else if(ts.isIdentifier(e))inner.set(p.name.text,e.text)
        }
      }
      let found:{target:string;line:number;substituted:boolean}|undefined
      function visit(n:ts.Node){
        if(found)return
        if(n!==call&&isFunc(n))return
        if(ts.isCallExpression(n)){
          if(n!==call&&ts.isIdentifier(n.expression)){
            const nested=wrappedRoute(s,n,inner,seen)
            if(nested?.substituted){found={target:nested.target,line:line(s,call.getStart()),substituted:true};return}
          }
          const pos=targetArgPosition(n)
          if(pos!==undefined){
            const keys=['push','replace'].includes(callName(n)??'')?['path','name']:['path','name','url']
            const arg=n.arguments[pos]
            const val=substituteTarget(s,arg,inner,keys)
            if(val?.used){found={target:val.target,line:line(s,call.getStart()),substituted:true};return}
            if(arg===undefined)return
            // 包装内部固定字面量由被调用函数自身的控制流记录，避免重复跳转。
            const fixed=directRoute(n,s)
            if(fixed){found=undefined;return}
          }
        }
        ts.forEachChild(n,visit)
      }
      visit(fn.fn.body)
      if(found)return found
    }
  }
  const pos=targetArgPosition(call)
  if(pos!==undefined){
    const keys=['push','replace'].includes(callName(call)??'')?['path','name']:['path','name','url']
    const val=substituteTarget(s,call.arguments[pos],subst,keys)
    if(val?.used)return {target:val.target,line:line(s,call.getStart()),substituted:true}
    const fixed=directRoute(call,s)
    if(fixed)return {...fixed,substituted:false}
  }
}

function controlFlow(s:Script,fn:Func):Facts{
  const forks:[number,number][]=[],exits:number[]=[],jumps:{line:number;target:string}[]=[],controls:Control[]=[]
  const guards=new Set<ts.Identifier>()
  const seenControls=new Set<string>()
  const startLine=line(s,fn.getStart()),endLine=line(s,fn.end)
  function control(at:number,label:string){
    if(at<startLine||at>endLine)return
    const key=at+':'+label
    if(seenControls.has(key))return
    seenControls.add(key);controls.push({line:at,label})
  }
  function nextLine(node:ts.Node):number|undefined{
    let cur:ts.Node=node
    while(cur.parent){
      const parent=cur.parent
      if(ts.isBlock(parent)||ts.isSourceFile(parent)||ts.isCaseClause(parent)||ts.isDefaultClause(parent)){
        const list=parent.statements
        const i=list.indexOf(cur as ts.Statement)
        if(i>=0&&i+1<list.length)return line(s,list[i+1].getStart())
      }
      if(isFunc(parent))break
      cur=parent
    }
  }
  function terminating(stmt:ts.Statement):boolean{
    if(ts.isBreakStatement(stmt)||ts.isContinueStatement(stmt)||ts.isReturnStatement(stmt)||ts.isThrowStatement(stmt))return true
    if(ts.isBlock(stmt))return !!stmt.statements.length&&terminating(stmt.statements[stmt.statements.length-1])
    return false
  }
  function inspect(n:ts.Node,opts:{guard?:boolean;nested?:boolean;thisClass?:ts.ClassLikeDeclaration}={}){
    if(isFunc(n))return
    const at=line(s,n.getStart())
    if(ts.isIfStatement(n)){
      control(line(s,n.expression.getStart()),'条件')
      const first=(stmt:ts.Statement)=>ts.isBlock(stmt)?stmt.statements[0]??stmt:stmt
      const yes=first(n.thenStatement),no=n.elseStatement&&first(n.elseStatement)
      if(yes&&no&&!ts.isIfStatement(no)&&line(s,n.thenStatement.end)<line(s,no.getStart()))forks.push([line(s,yes.getStart()),line(s,no.getStart())])
      inspect(n.expression,{...opts,guard:true});inspect(n.thenStatement,opts)
      if(n.elseStatement)inspect(n.elseStatement,opts)
      const next=nextLine(n);if(next)control(next,'汇合')
      return
    }
    if(ts.isConditionalExpression(n)){
      control(line(s,n.condition.getStart()),'条件')
      const a=line(s,n.whenTrue.getStart()),b=line(s,n.whenFalse.getStart())
      if(a!==b)forks.push([a,b])
      inspect(n.condition,{...opts,guard:true});inspect(n.whenTrue,opts);inspect(n.whenFalse,opts)
      let cur:ts.Node=n
      while(cur.parent&&!ts.isStatement(cur.parent)&&!ts.isSourceFile(cur.parent))cur=cur.parent
      if(cur.parent&&ts.isStatement(cur)){const next=nextLine(cur);if(next)control(next,'汇合')}
      return
    }
    if(ts.isSwitchStatement(n)){
      control(line(s,n.expression.getStart()),'条件')
      const branches:number[]=[]
      for(const clause of n.caseBlock.clauses){
        control(line(s,clause.getStart()),'条件分支')
        if(ts.isCaseClause(clause))inspect(clause.expression,opts)
        for(const stmt of clause.statements)inspect(stmt,opts)
        if(clause.statements.length){
          const last=clause.statements[clause.statements.length-1]
          if(terminating(last)||clause===n.caseBlock.clauses[n.caseBlock.clauses.length-1]){
            const first=clause.statements[0]
            const atFirst=line(s,first.getStart())
            if(!branches.includes(atFirst))branches.push(atFirst)
          }
        }
      }
      for(let i=0;i<branches.length;i++)for(let j=i+1;j<branches.length;j++)if(branches[i]!==branches[j])forks.push([branches[i],branches[j]])
      const next=nextLine(n);if(next)control(next,'汇合')
      return
    }
    if(ts.isForStatement(n)||ts.isForInStatement(n)||ts.isForOfStatement(n)||ts.isWhileStatement(n)||ts.isDoStatement(n)){
      control(at,'循环')
      if(ts.isWhileStatement(n)||ts.isDoStatement(n))control(line(s,n.expression.getStart()),'循环条件')
      if(ts.isWhileStatement(n)||ts.isDoStatement(n))inspect(n.expression,{...opts,guard:true})
      if(ts.isForStatement(n)){
        if(n.initializer)inspect(n.initializer,opts)
        if(n.condition){control(line(s,n.condition.getStart()),'循环条件');inspect(n.condition,{...opts,guard:true})}
        if(n.incrementor)inspect(n.incrementor,opts)
      }
      if(ts.isForInStatement(n)||ts.isForOfStatement(n)){inspect(n.expression,opts);inspect(n.initializer,opts)}
      inspect(n.statement,opts)
      const next=nextLine(n);if(next)control(next,'汇合')
      return
    }
    if(ts.isBreakStatement(n)){
      let loop=false
      for(let p=n.parent;p&&!isFunc(p);p=p.parent)if(ts.isIterationStatement(p,false)){loop=true;break}else if(ts.isSwitchStatement(p))break
      control(at,loop?'跳出循环':'跳出分支');return
    }
    if(ts.isContinueStatement(n)){control(at,'继续循环');return}
    if(ts.isReturnStatement(n)){
      if(!opts.nested)exits.push(at)
      let finalReturn=false
      if(!opts.nested&&n.parent&&ts.isBlock(n.parent)&&isFunc(n.parent.parent)){
        const list=n.parent.statements;finalReturn=list[list.length-1]===n
      }
      if(!opts.nested&&!finalReturn)control(at,'提前退出')
      if(n.expression)inspect(n.expression,opts)
      return
    }
    if(ts.isThrowStatement(n)){
      if(!opts.nested)exits.push(at)
      control(at,'异常退出')
      if(n.expression)inspect(n.expression,opts)
      return
    }
    if(ts.isTryStatement(n)){
      control(at,'异常边界')
      inspect(n.tryBlock,opts)
      if(n.catchClause){
        const cl=line(s,n.catchClause.getStart())
        control(cl,'异常处理');if(!opts.nested)exits.push(cl)
        if(n.catchClause.variableDeclaration)inspect(n.catchClause.variableDeclaration,opts)
        inspect(n.catchClause.block,opts)
      }
      if(n.finallyBlock){
        control(line(s,n.finallyBlock.getStart()),'异常收尾')
        inspect(n.finallyBlock,opts)
      }
      const next=nextLine(n);if(next)control(next,'汇合')
      return
    }
    if(ts.isCallExpression(n)){
      const route=wrappedRoute(s,n,undefined,new Set())
      if(route){
        jumps.push({line:route.line,target:route.target})
        control(route.line,'路由跳转')
      }
      if(opts.guard&&ts.isIdentifier(n.expression))guards.add(n.expression)
      const name=ts.isPropertyAccessExpression(n.expression)&&ts.isIdentifier(n.expression.name)?n.expression.name.text:ts.isIdentifier(n.expression)?n.expression.text:undefined
      if(name&&['then','catch','finally'].includes(name)&&ts.isPropertyAccessExpression(n.expression)){
        const label=name==='then'?'异步回调':name==='catch'?'异常回调':'异常收尾'
        control(at,label)
        let pending=n.expression.expression as ts.Expression
        while(ts.isCallExpression(pending)&&ts.isPropertyAccessExpression(pending.expression)&&['then','catch','finally'].includes(pending.expression.name.text)){
          const pn=pending.expression.name.text
          control(line(s,pending.getStart()),pn==='then'?'异步回调':pn==='catch'?'异常回调':'异常收尾')
          for(const arg of pending.arguments)inspectCallback(arg,opts,label)
          visitExpression(pending.expression.expression,label)
          break
        }
        for(const arg of n.arguments)inspectCallback(arg,opts,label)
        inspect(n.expression.expression,{...opts,guard:false})
        // 其余参数可能是调用表达式，仍需检查。
        for(const arg of n.arguments)if(!isFunc(arg)&&!ts.isIdentifier(arg)&&!ts.isPropertyAccessExpression(arg))inspect(arg,opts)
        return
      }
      if(isPromiseAll(n)){
        control(at,'并行')
        const arg=n.arguments[0]
        if(arg&&ts.isArrayLiteralExpression(arg)){
          for(const el of arg.elements){
            control(line(s,el.getStart()),'并行分支')
            inspect(el,opts)
          }
        }else if(arg)inspect(arg,opts)
        let cur:ts.Node=n
        while(cur.parent&&!ts.isStatement(cur.parent)&&!ts.isSourceFile(cur.parent))cur=cur.parent
        if(cur.parent&&ts.isStatement(cur)){const next=nextLine(cur);if(next)control(next,'汇合')}
        return
      }
      if(name&&lifecycleNames.has(name)){
        control(at,'生命周期')
        for(const arg of n.arguments)inspectCallback(arg,opts,'生命周期')
        inspect(n.expression,{...opts,guard:false})
        return
      }
      // 回调参数中的操作也属于真实执行路径；只递归函数体，不把回调返回当成外层退出。
      for(const arg of n.arguments)if(ts.isArrowFunction(arg)||ts.isFunctionExpression(arg)){
        if(arg.body)inspect(arg.body,{...opts,guard:false,nested:true})
      }
    }
    ts.forEachChild(n,child=>inspect(child,opts))
  }
  function visitExpression(expr:ts.Expression,label:string){
    inspectCallback(expr,{nested:true},label)
  }
  function inspectCallback(arg:ts.Expression|ts.Node,opts:{guard?:boolean;nested?:boolean;thisClass?:ts.ClassLikeDeclaration},label:string){
    if(ts.isArrowFunction(arg)||ts.isFunctionExpression(arg)){
      const fnStart=line(s,arg.getStart())
      control(fnStart,label)
      if(arg.body)inspect(arg.body,{...opts,guard:false,nested:true})
    }else if(ts.isCallExpression(arg)){
      inspect(arg,{...opts,guard:false,nested:true})
    }
  }
  if(fnBody(fn))inspect(fnBody(fn)!,{thisClass:enclosingClass(fn)})
  return {forks,exits,jumps,guards,controls}
}

const lifecycleNames=new Set(['onMounted','onBeforeMount','onUpdated','onUnmounted','onBeforeUnmount','onActivated','onDeactivated','onErrorCaptured','onRenderTracked','onRenderTriggered','onServerPrefetch','watch','watchEffect'])
function isPromiseAll(call:ts.CallExpression){
  return ts.isPropertyAccessExpression(call.expression)&&['all','allSettled','race','any'].includes(call.expression.name.text)&&
    (ts.isIdentifier(call.expression.expression)&&call.expression.expression.text==='Promise')
}

function bindingPath(pattern:ts.BindingPattern,target:ts.BindingElement,path:string[]=[]):string[]|undefined{
  for(const el of pattern.elements){
    if(ts.isOmittedExpression(el))continue
    const key=el.propertyName?propText(el.propertyName):ts.isIdentifier(el.name)?el.name.text:undefined
    if(el===target)return key!==undefined?[...path,key]:path
    if(isBindingName(el.name)){
      const next=key!==undefined?[...path,key]:path
      if(ts.isObjectBindingPattern(el.name)){
        const found=bindingPath(el.name,target,next)
        if(found)return found
      }else{
        for(const x of el.name.elements)if(x===target)return [...next,'0']
      }
    }
  }
}
function findVariableDecl(node:ts.Node):ts.VariableDeclaration|undefined{
  for(let p=node.parent;p;p=p.parent)if(ts.isVariableDeclaration(p))return p
}

export function handlerContext(path:string,text:string,name:string){
  const hit=uniqueFunction(path,text,name)
  if(!hit)return
  const {s,fn}=hit
  const start=line(s,fn.getStart()),end=line(s,fn.end)
  const facts=controlFlow(s,fn)
  const rows=new Set<number>()
  for(let n=start;n<=end&&rows.size<120;n++)rows.add(n)
  const seen=new Set<ts.Declaration>()
  function collect(n:ts.Node){
    if(rows.size>=120)return
    if(ts.isIdentifier(n)){
      const decl=declaration(s,n)
      if(!decl||seen.has(decl))return
      let owner:ts.VariableDeclaration|undefined
      if(ts.isVariableDeclaration(decl))owner=decl
      else if(ts.isBindingElement(decl))owner=findVariableDecl(decl)
      if(!owner||!owner.initializer)return
      const ownerFile=owner.parent?.parent?.parent
      if(!owner||!ts.isSourceFile(ownerFile))return
      seen.add(decl);seen.add(owner)
      const value=owner.initializer
      if((ts.isArrowFunction(value)||ts.isFunctionExpression(value))&&ts.isVariableDeclaration(decl))return
      const first=line(s,owner.getStart()),last=line(s,owner.end)
      for(let i=first;i<=last&&rows.size<120;i++)rows.add(i)
      if(ts.isCallExpression(value)&&value.expression.getText()==='computed')ts.forEachChild(value,collect)
      return
    }
    ts.forEachChild(n,collect)
  }
  if(fnBody(fn))collect(fnBody(fn)!)
  for(const c of facts.controls)if(c.line>=start&&c.line<=end&&rows.size<120)rows.add(c.line)
  const sorted=[...rows].sort((a,b)=>a-b)
  const handler:[number,number]|undefined=rows.has(end)?[start,end]:undefined
  return {start,handler,lines:sorted,forks:facts.forks.filter(pair=>pair.every(n=>rows.has(n))),
    exits:facts.exits.filter(n=>rows.has(n)),jumps:facts.jumps.filter(j=>rows.has(j.line)),
    controls:facts.controls.filter(c=>rows.has(c.line))}
}

type ResolveCtx={trail:Trail[];origins:OriginCall[];thisClass?:ts.ClassLikeDeclaration}
function localObject(expr:ts.Expression):ts.ObjectLiteralExpression|undefined{
  const e=unwrap(expr)
  return ts.isObjectLiteralExpression(e)?e:undefined
}
function objectFunction(fnScript:Script,expr:ts.Expression|undefined){
  if(!expr)return
  const e=unwrap(expr)
  if(ts.isIdentifier(e)){
    const decl=declaration(fnScript,e)
    if(!decl)return
    if(ts.isFunctionDeclaration(decl)||ts.isMethodDeclaration(decl))return {fn:decl,declNode:decl}
    if(ts.isVariableDeclaration(decl)&&decl.initializer){
      const init=unwrap(decl.initializer)
      if(ts.isArrowFunction(init)||ts.isFunctionExpression(init))return {fn:init,declNode:decl}
    }
  }
  if(ts.isArrowFunction(e)||ts.isFunctionExpression(e))return {fn:e}
  if(ts.isMethodDeclaration(e))return {fn:e,declNode:e}
}
function returnExpressions(fn:Func):ts.Expression[]{
  const body=fnBody(fn);if(!body)return []
  if(!ts.isBlock(body))return [body]
  const result:ts.Expression[]=[]
  function visit(n:ts.Node){
    if(isFunc(n))return
    if(ts.isReturnStatement(n)&&n.expression)result.push(n.expression)
    ts.forEachChild(n,visit)
  }
  visit(body)
  return result
}

export async function flowContext(listeners:{path:string;expression:string}[],resolve:(from:string,specifier:string)=>string|undefined,read:(path:string)=>Promise<string|undefined>,companions:Iterable<string>=[]){
  const scripts=new Map<string,Script|undefined>()
  const selected=new Map<Script,Set<number>>()
  const supporting=new Map<Script,Set<number>>()
  const functions=new Map<Script,Map<number,string>>()
  const controls=new Map<Script,Facts[]>()
  const looseControls=new Map<Script,Control[]>()
  const addedFunctions=new Set<Func>()
  const injectedCalls=new Map<ts.CallExpression,Set<string>>()
  const reserved=new Set(companions)
  const busy=new Set<string>()
  const visited=new Set<string>()
  const lifecycleTraced=new Set<string>()
  const pendingTrace:{s:Script;node:ts.Node;thisClass?:ts.ClassLikeDeclaration;guards?:Set<ts.Identifier>}[]=[]
  async function load(path:string){
    if(!scripts.has(path)){
      // 沿用查询的文件和行数预算，避免预取演变为全项目遍历。
      if(scripts.size>=8||reserved.size>=8&&!reserved.has(path)&&!listeners.some(l=>l.path===path))return
      reserved.add(path)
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
    rows.add(start);rows.add(end)
    const other=supporting.get(s)??new Set<number>()
    supporting.set(s,other)
    function outline(n:ts.Node){
      if(ts.isIfStatement(n)||ts.isSwitchStatement(n)){
        rows!.add(line(s,n.getStart()))
        const expr=ts.isIfStatement(n)?n.expression:n.expression
        rows!.add(line(s,expr.getStart()))
        if(ts.isIfStatement(n)&&n.elseStatement)rows!.add(line(s,n.elseStatement.getStart()))
      }else if(ts.isConditionalExpression(n)){
        rows!.add(line(s,n.getStart()));rows!.add(line(s,n.condition.getStart()))
      }else if(ts.isIterationStatement(n,false)||ts.isAwaitExpression(n)||ts.isReturnStatement(n)||
        ts.isCaseOrDefaultClause(n)||ts.isCatchClause(n)||ts.isThrowStatement(n)||ts.isBreakStatement(n)||ts.isContinueStatement(n)){
        rows!.add(line(s,n.getStart()))
      }else if(ts.isTryStatement(n)&&n.finallyBlock){
        rows!.add(line(s,n.finallyBlock.getStart()))
      }else if(ts.isCallExpression(n)){
        if(isPromiseAll(n)){
          rows!.add(line(s,n.getStart()))
          const arg=n.arguments[0]
          if(arg&&ts.isArrayLiteralExpression(arg))for(const el of arg.elements){rows!.add(line(s,el.getStart()));outline(el)}
        }
        const name=ts.isPropertyAccessExpression(n.expression)&&ts.isIdentifier(n.expression.name)?n.expression.name.text:undefined
        if(name&&['then','catch','finally'].includes(name)){
          rows!.add(line(s,n.getStart()))
          for(const arg of n.arguments)if(ts.isArrowFunction(arg)||ts.isFunctionExpression(arg)){rows!.add(line(s,arg.getStart()));outline(arg.body??arg)}
        }
        if(name&&lifecycleNames.has(name))rows!.add(line(s,n.getStart()))
      }else if(ts.isPropertyAssignment(n)&&ts.isCallExpression(n.parent.parent)&&/^(path|name|url|method)$/.test(n.name.getText())){
        rows!.add(line(s,n.getStart()))
      }else if(ts.isExpressionStatement(n)&&ts.isCallExpression(n.expression))other.add(line(s,n.getStart()))
      ts.forEachChild(n,outline)
    }
    outline(node)
    for(const n of rows){
      if(n>start&&n<=end)other.add(n-1)
      if(n>=start&&n<end)other.add(n+1)
    }
  }
  function ensureRows(s:Script){let r=selected.get(s);if(!r)selected.set(s,r=new Set());return r}
  function addLooseControl(s:Script,c:Control){
    const list=looseControls.get(s)??[];list.push(c);looseControls.set(s,list)
    if(selected.has(s))ensureRows(s).add(c.line)
  }
  async function addFunction(s:Script,fn:Func,declNode?:ts.Node){
    if(!fnBody(fn))return
    if(addedFunctions.has(fn)){
      if(declNode)add(s,declNode,false)
      return
    }
    addedFunctions.add(fn)
    add(s,declNode??fn,true)
    const name=displayName(fn,declNode)
    if(name){
      const names=functions.get(s)??new Map<number,string>()
      const at=line(s,fn.getStart())
      if(!names.has(at))names.set(at,name)
      functions.set(s,names)
    }
    const facts=controlFlow(s,fn)
    const all=controls.get(s)??[];all.push(facts);controls.set(s,all)
    const rows=ensureRows(s)
    for(const pair of facts.forks)for(const n of pair)rows.add(n)
    for(const jump of facts.jumps)rows.add(jump.line)
    for(const c of facts.controls)rows.add(c.line)
    for(const n of facts.exits)rows.add(n)
    pendingTrace.push({s,node:fnBody(fn)!,thisClass:enclosingClass(fn),guards:facts.guards})
  }
  function matchBinding(root:ts.BindingPattern,name:string):ts.BindingElement|undefined{
    for(const el of root.elements){
      if(ts.isOmittedExpression(el))continue
      if(ts.isIdentifier(el.name)&&el.name.text===name)return el
      if(isBindingName(el.name)){
        // 嵌套解构按外层字段名继续匹配时，仍需保留路径；这里返回实际元素节点。
        const found=findNested(el.name,name);if(found)return found
      }
    }
  }
  function findNested(pattern:ts.BindingPattern,name:string):ts.BindingElement|undefined{
    for(const el of pattern.elements){
      if(ts.isOmittedExpression(el))continue
      if(ts.isIdentifier(el.name)&&el.name.text===name)return el
      if(isBindingName(el.name)){const found=findNested(el.name,name);if(found)return found}
    }
  }
  async function resolveExport(target:Script,name:string,parts:string[],ctx:ResolveCtx):Promise<Ref|undefined>{
    const key='export:'+target.path+':'+name+':'+parts.join('.')
    if(busy.has(key))return;busy.add(key)
    try{
      for(const stmt of target.file.statements){
        if(ts.isFunctionDeclaration(stmt)){
          const isDefault=!!stmt.modifiers?.some(m=>m.kind===ts.SyntaxKind.DefaultKeyword)
          const isExport=!!stmt.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)
          if(stmt.body&&isExport&&(stmt.name?.text===name||name==='default'&&isDefault))return {kind:'function',script:target,fn:stmt,trail:ctx.trail,origins:ctx.origins}
        }
        if(ts.isClassDeclaration(stmt)){
          const isDefault=!!stmt.modifiers?.some(m=>m.kind===ts.SyntaxKind.DefaultKeyword)
          const isExport=!!stmt.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)
          if(isExport&&(stmt.name?.text===name||name==='default'&&isDefault))return {kind:'class',script:target,cls:stmt,trail:ctx.trail,origins:ctx.origins}
        }
        if(ts.isExportAssignment(stmt)&&name==='default'){
          if(ts.isFunctionExpression(stmt.expression)||ts.isArrowFunction(stmt.expression)){
            return {kind:'function',script:target,fn:stmt.expression,trail:ctx.trail,origins:ctx.origins}
          }
          return await evalReference(target,stmt.expression,parts,ctx)
        }
        if(ts.isVariableStatement(stmt)&&stmt.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)){
          for(const dec of stmt.declarationList.declarations){
            if(ts.isIdentifier(dec.name)&&dec.name.text===name){
              return await evalDeclaration(target,dec,parts,ctx)
            }
            if(isBindingName(dec.name)){
              const el=matchBinding(dec.name,name)
              if(el)return await evalDeclaration(target,el,parts,ctx)
            }
          }
        }
        if(ts.isExportDeclaration(stmt)&&!stmt.isTypeOnly){
          const clause=stmt.exportClause
          if(clause&&ts.isNamedExports(clause)){
            const el=clause.elements.find(e=>!e.isTypeOnly&&e.name.text===name)
            if(!el)continue
            ctx.trail.push({script:target,node:el})
            const local=el.propertyName?.text??el.name.text
            if(stmt.moduleSpecifier&&ts.isStringLiteral(stmt.moduleSpecifier)){
              const path=resolve(target.path,stmt.moduleSpecifier.text)
              const next=path&&await load(path)
              if(!next)return
              if(local==='default'&&!stmt.moduleSpecifier)return
              return await resolveExport(next,local,parts,ctx)
            }
            if(local==='default'){
              return await resolveExport(target,'default',parts,ctx)
            }
            return await resolveTop(target,local,parts,ctx)
          }
          if(!clause&&stmt.moduleSpecifier&&ts.isStringLiteral(stmt.moduleSpecifier)){
            const path=resolve(target.path,stmt.moduleSpecifier.text)
            const next=path&&await load(path)
            if(!next)continue
            const found=await resolveExport(next,name,parts,ctx)
            if(found)return found
          }
        }
      }
    }finally{busy.delete(key)}
  }
  async function resolveTop(s:Script,name:string,parts:string[],ctx:ResolveCtx):Promise<Ref|undefined>{
    for(const stmt of s.file.statements){
      if(ts.isImportDeclaration(stmt)&&!stmt.importClause?.isTypeOnly&&ts.isStringLiteral(stmt.moduleSpecifier)){
        const clause=stmt.importClause
        if(!clause)continue
        if(clause.name?.text===name){
          ctx.trail.push({script:s,node:clause})
          const path=resolve(s.path,stmt.moduleSpecifier.text),target=path&&await load(path)
          return target?await resolveExport(target,'default',parts,ctx):undefined
        }
        const bindings=clause.namedBindings
        if(bindings&&ts.isNamedImports(bindings)){
          const el=bindings.elements.find(e=>!e.isTypeOnly&&e.name.text===name)
          if(el){
            ctx.trail.push({script:s,node:el})
            const path=resolve(s.path,stmt.moduleSpecifier.text),target=path&&await load(path)
            return target?await resolveExport(target,el.propertyName?.text??name,parts,ctx):undefined
          }
        }
        if(bindings&&ts.isNamespaceImport(bindings)&&bindings.name.text===name){
          ctx.trail.push({script:s,node:bindings})
          if(!parts.length)return {kind:'other',script:s,trail:ctx.trail,origins:ctx.origins}
          const path=resolve(s.path,stmt.moduleSpecifier.text),target=path&&await load(path)
          return target?await resolveExport(target,parts[0],parts.slice(1),ctx):undefined
        }
      }
      if(ts.isFunctionDeclaration(stmt)&&stmt.name?.text===name&&stmt.body){
        return {kind:'function',script:s,fn:stmt,trail:ctx.trail,origins:ctx.origins}
      }
      if(ts.isClassDeclaration(stmt)&&stmt.name?.text===name){
        return {kind:'class',script:s,cls:stmt,trail:ctx.trail,origins:ctx.origins}
      }
      if(ts.isVariableStatement(stmt)){
        for(const dec of stmt.declarationList.declarations){
          if(ts.isIdentifier(dec.name)&&dec.name.text===name)return await evalDeclaration(s,dec,parts,ctx)
          if(isBindingName(dec.name)){
            const el=matchBinding(dec.name,name)
            if(el)return await evalDeclaration(s,el,parts,ctx)
          }
        }
      }
      if(ts.isEnumDeclaration(stmt)&&stmt.name.text===name)return
    }
  }
  async function evalDeclaration(s:Script,decl:ts.Declaration,parts:string[],ctx:ResolveCtx):Promise<Ref|undefined>{
    if(ts.isFunctionDeclaration(decl)||ts.isMethodDeclaration(decl)||ts.isGetAccessorDeclaration(decl)||ts.isSetAccessorDeclaration(decl)){
      if(parts.length||!fnBody(decl))return
      return {kind:'function',script:s,fn:decl,trail:ctx.trail,origins:ctx.origins}
    }
    if(ts.isClassDeclaration(decl)||ts.isClassExpression(decl)){
      if(parts.length)return evalClassMember(s,decl,parts,ctx)
      return {kind:'class',script:s,cls:decl,trail:ctx.trail,origins:ctx.origins}
    }
    if(ts.isImportSpecifier(decl)||ts.isImportClause(decl)||ts.isNamespaceImport(decl)){
      let clause:ts.ImportClause|undefined,el:ts.ImportSpecifier|undefined
      if(ts.isImportSpecifier(decl)){el=decl;clause=decl.parent.parent}
      else if(ts.isImportClause(decl))clause=decl
      else clause=decl.parent
      const imp=clause?.parent
      if(!clause||clause.isTypeOnly||!imp||!ts.isImportDeclaration(imp)||!ts.isStringLiteral(imp.moduleSpecifier))return
      if(ts.isNamespaceImport(decl)){
        ctx.trail.push({script:s,node:decl})
        if(!parts.length)return {kind:'other',script:s,trail:ctx.trail,origins:ctx.origins}
        const path=resolve(s.path,imp.moduleSpecifier.text),target=path&&await load(path)
        return target?await resolveExport(target,parts[0],parts.slice(1),ctx):undefined
      }
      if(el?.isTypeOnly)return
      ctx.trail.push({script:s,node:decl})
      const imported=el?(el.propertyName?.text??el.name.text):'default'
      const path=resolve(s.path,imp.moduleSpecifier.text),target=path&&await load(path)
      return target?await resolveExport(target,imported,parts,ctx):undefined
    }
    if(ts.isVariableDeclaration(decl)){
      const initializer=decl.initializer
      if(!initializer)return
      const init=unwrap(initializer)
      ctx.trail.push({script:s,node:decl})
      if(parts.length===0&&(ts.isArrowFunction(init)||ts.isFunctionExpression(init))){
        return {kind:'function',script:s,fn:init,declNode:decl,trail:ctx.trail,origins:ctx.origins}
      }
      return await evalReference(s,initializer,parts,ctx)
    }
    if(ts.isBindingElement(decl)){
      const root=findVariableDecl(decl)
      if(!root?.initializer)return
      ctx.trail.push({script:s,node:decl})
      const path=root.name&&isBindingName(root.name)?bindingPath(root.name,decl):undefined
      if(!path)return
      return await evalReference(s,root.initializer,[...path,...parts],ctx)
    }
  }
  async function evalClassMember(s:Script,cls:ts.ClassLikeDeclaration,parts:string[],ctx:ResolveCtx):Promise<Ref|undefined>{
    const first=parts[0]
    let count=0,hit:ts.ClassElement|undefined
    for(const m of cls.members){
      if('name' in m&&m.name&&propText(m.name as ts.PropertyName)===first){count++;hit=m}
    }
    if(count!==1||!hit)return
    if(ts.isMethodDeclaration(hit)||ts.isGetAccessorDeclaration(hit)||ts.isSetAccessorDeclaration(hit)){
      if(parts.length>1||!fnBody(hit))return
      return {kind:'function',script:s,fn:hit,trail:ctx.trail,origins:ctx.origins}
    }
    if(ts.isPropertyDeclaration(hit)&&hit.initializer){
      return await evalReference(s,hit.initializer,parts.slice(1),{...ctx,thisClass:cls})
    }
  }
  async function evalReference(s:Script,raw:ts.Expression,parts:string[],ctx:ResolveCtx,selectOrigin?:OriginCall):Promise<Ref|undefined>{
    const expr=unwrap(raw)
    const key=s.path+':'+expr.pos+':'+parts.join('.')
    if(busy.has(key))return
    busy.add(key)
    try{
      if(ts.isIdentifier(expr)){
        const decl=declaration(s,expr)
        if(!decl)return
        return await evalDeclaration(s,decl,parts,ctx)
      }
      if(ts.isPropertyAccessExpression(expr)){
        if(expr.expression.kind===ts.SyntaxKind.ThisKeyword){
          if(ctx.thisClass)return await evalClassMember(s,ctx.thisClass,[expr.name.text,...parts],ctx)
          return
        }
        return await evalReference(s,expr.expression,[expr.name.text,...parts],ctx,selectOrigin)
      }
      if(ts.isCallExpression(expr)){
        const callee=await evalReference(s,expr.expression,[],ctx)
        if(!callee||callee.kind!=='function')return
        const origin:OriginCall={script:s,call:expr,fn:callee.fn,fnScript:callee.script}
        ctx.origins.push(origin)
        ctx.trail.push({script:s,node:expr})
        const returns=returnExpressions(callee.fn)
        for(const ret of returns){
          const result=await evalReference(callee.script,ret,parts,ctx,origin)
          if(result){origin.selectedValue??=ret;return result}
        }
        return
      }
      if(ts.isObjectLiteralExpression(expr)){
        if(!parts.length)return {kind:'other',script:s,trail:ctx.trail,origins:ctx.origins}
        if(expr.properties.some(p=>ts.isSpreadAssignment(p)||p.name&&ts.isComputedPropertyName(p.name)))return
        const matches=expr.properties.filter(p=>'name' in p&&p.name&&propText(p.name as ts.PropertyName)===parts[0])
        if(matches.length!==1)return
        const prop=matches[0]
        ctx.trail.push({script:s,node:prop})
        if(selectOrigin){selectOrigin.selectedProp=parts[0]}
        if(ts.isMethodDeclaration(prop)||ts.isGetAccessorDeclaration(prop)){
          if(parts.length!==1||!fnBody(prop))return
          return {kind:'function',script:s,fn:prop,trail:ctx.trail,origins:ctx.origins}
        }
        if(ts.isShorthandPropertyAssignment(prop)){
          if(selectOrigin)selectOrigin.selectedValue=prop.name
          const decl=declaration(s,prop)
          if(!decl)return
          return await evalDeclaration(s,decl,parts.slice(1),ctx)
        }
        if(ts.isPropertyAssignment(prop)){
          if(selectOrigin)selectOrigin.selectedValue=prop.initializer
          return await evalReference(s,prop.initializer,parts.slice(1),ctx)
        }
        return
      }
      if(ts.isConditionalExpression(expr)){
        const a=await evalReference(s,expr.whenTrue,parts,ctx,selectOrigin)
        if(a)return a
        return await evalReference(s,expr.whenFalse,parts,ctx,selectOrigin)
      }
      if(ts.isNewExpression(expr)){
        const cls=await evalReference(s,expr.expression,[],ctx)
        if(!cls||cls.kind!=='class')return
        return await evalClassMember(cls.script,cls.cls,parts,{...ctx,thisClass:cls.cls})
      }
      if(expr.kind===ts.SyntaxKind.ThisKeyword){
        if(!ctx.thisClass)return
        return await evalClassMember(s,ctx.thisClass,parts,ctx)
      }
      if(ts.isFunctionExpression(expr)||ts.isArrowFunction(expr)){
        if(parts.length||!fnBody(expr))return
        return {kind:'function',script:s,fn:expr,trail:ctx.trail,origins:ctx.origins}
      }
      if(ts.isBinaryExpression(expr)&&(expr.operatorToken.kind===ts.SyntaxKind.QuestionQuestionToken||expr.operatorToken.kind===ts.SyntaxKind.BarBarToken)){
        const a=await evalReference(s,expr.left,parts,ctx,selectOrigin);if(a)return a
        return await evalReference(s,expr.right,parts,ctx,selectOrigin)
      }
    }finally{busy.delete(key)}
  }
  function materializeTrail(trail:Trail[]){
    for(const t of trail)add(t.script,t.node,t.body)
  }
  async function followReference(s:Script,expr:ts.Expression,parts:string[],thisClass?:ts.ClassLikeDeclaration):Promise<boolean>{
    const ctx:ResolveCtx={trail:[],origins:[],thisClass}
    const ref=await evalReference(s,expr,parts,ctx)
    if(!ref)return false
    materializeTrail(ref.trail)
    if(ref.kind==='function'){
      await addFunction(ref.script,ref.fn,ref.declNode)
      for(const origin of ref.origins)await injectCallbacks(origin)
      return true
    }
    return false
  }
  async function followTop(s:Script,parts:string[]):Promise<boolean>{
    if(!parts.length)return false
    const ctx:ResolveCtx={trail:[],origins:[]}
    const ref=await resolveTop(s,parts[0],parts.slice(1),ctx)
    if(!ref)return false
    materializeTrail(ref.trail)
    if(ref.kind==='function'){
      await addFunction(ref.script,ref.fn,ref.declNode)
      for(const origin of ref.origins)await injectCallbacks(origin)
      return true
    }
    return false
  }
  async function traceInlineCallback(s:Script,fn:Func,register:boolean){
    if(register)return addFunction(s,fn)
    add(s,fn,true)
  }
  async function injectCallbacks(origin:OriginCall){
    if(!origin.selectedProp||!origin.fn.body)return
    const fields=injectedCalls.get(origin.call)??new Set<string>()
    if(fields.has(origin.selectedProp))return
    fields.add(origin.selectedProp);injectedCalls.set(origin.call,fields)
    const params=origin.fn.parameters
    if(!params.length)return
    const optionsArg=origin.call.arguments[0]
    if(!optionsArg)return
    let options=localObject(optionsArg)
    if(!options&&ts.isIdentifier(unwrap(optionsArg))){
      const id=unwrap(optionsArg) as ts.Identifier,decl=declaration(origin.script,id)
      if(decl&&ts.isVariableDeclaration(decl)&&decl.initializer){
        options=localObject(decl.initializer)
      }
    }
    if(!options)return
    const firstParam=params[0]
    // 二次操作由组件监听或真实回调提供，不从注释、字符串或相似方法名猜测。
    const chosen=objectFunction(origin.fnScript,origin.selectedValue)
    if(!chosen)return
    const relevant:Map<Func,{declNode?:ts.Node;direct:boolean}>=new Map([[chosen.fn,{declNode:chosen.declNode,direct:true}]])
    const queue:Func[]=[chosen.fn]
    for(const caller of queue){
      function visitCalls(n:ts.Node){
        if(ts.isCallExpression(n)){
          for(const arg of [n.expression,...n.arguments]){
            if(!ts.isIdentifier(arg))continue
            const f=localFunction(origin.fnScript,declaration(origin.fnScript,arg))
            if(f&&!relevant.has(f.fn)){relevant.set(f.fn,{declNode:f.declNode,direct:false});queue.push(f.fn)}
          }
        }
        if(n!==caller&&isFunc(n))return
        ts.forEachChild(n,visitCalls)
      }
      const body=fnBody(caller);if(body)visitCalls(body)
    }
    const callbacks=new Map<string,{fn:Func;declNode?:ts.Node;direct:boolean}[]>()
    function keyFromCall(call:ts.CallExpression):string|undefined{
      if(ts.isPropertyAccessExpression(call.expression)&&ts.isIdentifier(call.expression.expression)){
        const base=call.expression.expression
        const decl=declaration(origin.fnScript,base)
        if(ts.isIdentifier(firstParam.name)&&sameDecl(decl,firstParam))return call.expression.name.text
      }
      if(ts.isIdentifier(call.expression)&&ts.isObjectBindingPattern(firstParam.name)){
        const decl=declaration(origin.fnScript,call.expression)
        if(decl&&ts.isBindingElement(decl)&&ts.isObjectBindingPattern(firstParam.name)){
          const path=bindingPath(firstParam.name,decl)
          if(path?.length===1)return path[0]
        }
      }
    }
    for(const [caller,info] of relevant){
      function scan(n:ts.Node){
        if(ts.isCallExpression(n)){
          const prop=keyFromCall(n)
          if(prop){
            const list=callbacks.get(prop)??[];list.push({fn:caller,declNode:info.declNode,direct:info.direct});callbacks.set(prop,list)
          }
        }
        ts.forEachChild(n,scan)
      }
      const body=fnBody(caller);if(body)scan(body)
    }
    if(!callbacks.size)return
    const props=options.properties.filter((p):p is ts.ObjectLiteralElementLike=>!ts.isSpreadAssignment(p)&&!(p.name&&ts.isComputedPropertyName(p.name)))
    const priority=(p:ts.ObjectLiteralElementLike)=>{
      const key=p.name?propText(p.name as ts.PropertyName):undefined
      const callers=key?callbacks.get(key):undefined
      return callers?.some((c:{direct:boolean})=>c.direct)?0:1
    }
    props.sort((a,b)=>priority(a)-priority(b))
    for(const p of props){
      const key=p.name?propText(p.name as ts.PropertyName):undefined
      const callers=key?callbacks.get(key):undefined
      if(!key||!callers)continue
      for(const caller of callers)await addFunction(origin.fnScript,caller.fn,caller.declNode)
      add(origin.script,p,true)
      if(ts.isPropertyAssignment(p)){
        const value=unwrap(p.initializer)
        if(ts.isArrowFunction(value)||ts.isFunctionExpression(value))await traceInlineCallback(origin.script,value,true)
        else await followReference(origin.script,p.initializer,[],undefined)
      }else if(ts.isShorthandPropertyAssignment(p)){
        const ctx:ResolveCtx={trail:[],origins:[]}
        const ref=await evalDeclaration(origin.script,declaration(origin.script,p)??p as unknown as ts.Declaration,[],ctx)
        if(ref){materializeTrail(ref.trail);if(ref.kind==='function'){await addFunction(ref.script,ref.fn,ref.declNode);for(const o of ref.origins)await injectCallbacks(o)}}
      }else if(ts.isMethodDeclaration(p))await traceInlineCallback(origin.script,p,true)
    }
  }
  function asyncContext(n:ts.CallExpression){
    let cur:ts.Node=n
    while(cur.parent){
      const p=cur.parent
      if(ts.isAwaitExpression(p))return true
      if(ts.isPropertyAccessExpression(p)&&p.expression===cur&&ts.isCallExpression(p.parent)&&['then','catch','finally'].includes(p.name.text))return true
      if(ts.isCallExpression(p)&&ts.isPropertyAccessExpression(p.expression)&&['then','catch','finally'].includes(p.expression.name.text)&&
        (p.expression.expression===cur||p.arguments.includes(cur as ts.Expression)))return true
      if(ts.isArrayLiteralExpression(p)&&ts.isCallExpression(p.parent)&&isPromiseAll(p.parent))return true
      if(ts.isStatement(p)||isFunc(p))break
      cur=p
    }
    return false
  }
  function shouldFollowCallee(s:Script,n:ts.CallExpression){
    if(ts.isPropertyAccessExpression(n.expression))return true
    if(ts.isIdentifier(n.expression)){
      const decl=declaration(s,n.expression)
      if(decl&&(localFunction(s,decl)||ts.isImportSpecifier(decl)||ts.isImportClause(decl)))return true
      if(asyncContext(n))return true
    }
    return false
  }
  // 优先解析已定位的接收对象，再加载守卫和普通导入，避免工具函数占满文件预算。
  const imports:{s:Script;id:ts.Identifier}[]=[]
  async function traceCallsInNode(s:Script,node:ts.Node,thisClass:ts.ClassLikeDeclaration|undefined,guards?:Set<ts.Identifier>){
    async function visit(n:ts.Node){
      if(ts.isCallExpression(n)){
        for(const arg of n.arguments){
          if(ts.isArrowFunction(arg)||ts.isFunctionExpression(arg))await traceInlineCallback(s,arg,false)
          else if(ts.isIdentifier(arg)||ts.isPropertyAccessExpression(arg))await followReference(s,arg,[],thisClass)
        }
        const callee=n.expression
        const decl=ts.isIdentifier(callee)?declaration(s,callee):undefined
        if(ts.isIdentifier(callee)&&decl&&(ts.isImportSpecifier(decl)||ts.isImportClause(decl))&&!guards?.has(callee))imports.push({s,id:callee})
        else if(!(ts.isIdentifier(callee)&&guards?.has(callee))&&shouldFollowCallee(s,n))await followReference(s,callee,[],thisClass)
      }
      const children:ts.Node[]=[]
      ts.forEachChild(n,c=>{children.push(c)})
      for(const c of children)await visit(c)
    }
    await visit(node)
  }
  async function drainTrace(){
    for(const item of pendingTrace.splice(0))await traceCallsInNode(item.s,item.node,item.thisClass,item.guards)
  }
  async function followLifecycle(s:Script,name:string){
    if(lifecycleTraced.has(s.path+':'+name))return
    lifecycleTraced.add(s.path+':'+name)
    let found=false
    async function scan(n:ts.Node){
      if(isFunc(n))return
      if(ts.isCallExpression(n)&&callName(n)===name){
        found=true
        add(s,n,false);addLooseControl(s,{line:line(s,n.getStart()),label:'生命周期'})
        for(const arg of n.arguments){
          if(ts.isArrowFunction(arg)||ts.isFunctionExpression(arg))await addFunction(s,arg)
          else if(ts.isIdentifier(arg)||ts.isPropertyAccessExpression(arg))await followReference(s,arg,[],undefined)
        }
      }
      const children:ts.Node[]=[]
      ts.forEachChild(n,c=>{children.push(c)})
      for(const c of children)await scan(c)
    }
    await scan(s.file)
    return found
  }
  function listenerTargets(expression:string):string[][]{
    const source=ts.createSourceFile('listener.ts','(\n'+expression+'\n)',ts.ScriptTarget.Latest,true)
    const result:string[][]=[]
    const seen=new Set<string>()
    function chain(e:ts.Expression):string[]|undefined{
      const x=unwrap(e)
      if(ts.isIdentifier(x))return [x.text]
      if(ts.isPropertyAccessExpression(x)){
        const base=chain(x.expression);return base?[...base,x.name.text]:undefined
      }
    }
    function push(e:ts.Expression|undefined){
      if(!e)return
      const c=chain(e);if(!c)return
      const key=c.join('.');if(!seen.has(key)){seen.add(key);result.push(c)}
    }
    function walk(n:ts.Node){
      if(ts.isCallExpression(n)){
        const callee=unwrap(n.expression)
        if(ts.isPropertyAccessExpression(callee)&&['then','catch','finally'].includes(callee.name.text)){
          walk(callee.expression)
          for(const arg of n.arguments){
            if(ts.isIdentifier(arg)||ts.isPropertyAccessExpression(arg))push(arg)
            else walk(arg)
          }
        }else{
          if(ts.isPropertyAccessExpression(callee)&&ts.isCallExpression(callee.expression))walk(callee.expression)
          else push(callee)
          for(const arg of n.arguments)if(ts.isArrowFunction(arg)||ts.isFunctionExpression(arg))walk(arg.body??arg)
            else if(ts.isCallExpression(arg)||ts.isArrayLiteralExpression(arg)||ts.isConditionalExpression(arg))walk(arg)
        }
        return
      }
      if(ts.isPropertyAccessExpression(n)||ts.isIdentifier(n)){
        if(ts.isIdentifier(n)&&n.parent&&ts.isPropertyAccessExpression(n.parent)&&n.parent.name===n)return
        if(n.parent&&ts.isCallExpression(n.parent)&&n.parent.expression===n)return
        if(n.parent&&ts.isPropertyAccessExpression(n.parent)&&n.parent.expression===n)return
        push(n);return
      }
      if(ts.isArrowFunction(n)||ts.isFunctionExpression(n)){walk(n.body??n);return}
      ts.forEachChild(n,walk)
    }
    walk(source)
    return result
  }

  for(const {path,expression} of listeners){
    const script=await load(path)
    if(!script)continue
    const trimmed=expression.trim()
    const lifecycle=trimmed.replace(/^\s*\(\s*/,'').replace(/\s*\)\s*$/,'').split('(')[0].trim()
    if(lifecycleNames.has(lifecycle)&&trimmed&&/^[\w$]+$/.test(lifecycle)){
      if(await followLifecycle(script,lifecycle))continue
    }
    for(const parts of listenerTargets(expression)){
      if(lifecycleNames.has(parts[0])&&parts.length===1){
        if(await followLifecycle(script,parts[0]))continue
      }
      if(parts.some(p=>!/^[\w$]+$/.test(p)))continue
      const key=JSON.stringify([script.path,parts])
      if(visited.has(key)||visited.size>=40)continue
      visited.add(key)
      await followTop(script,parts)
    }
  }
  // 入口的第一个可解析守卫与主调用先于其余辅助依赖；二次触发组件已预留位置。
  let primary=true
  for(const [s,entries] of controls){
    const calls=entries.flatMap(e=>[...e.guards])
    if(!calls.length)continue
    for(const id of calls){
      const binding=declaration(s,id)
      if(!binding||!ts.isImportSpecifier(binding)||binding.isTypeOnly||binding.parent.parent.isTypeOnly)continue
      const imp=binding.parent.parent.parent
      if(!ts.isImportDeclaration(imp)||!ts.isStringLiteral(imp.moduleSpecifier))continue
      const path=resolve(s.path,imp.moduleSpecifier.text)
      if(!path)continue
      if(!primary&&pendingTrace.length)await drainTrace()
      primary=false
      if(reserved.size>=8&&!reserved.has(path))continue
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
  while(imports.length||pendingTrace.length){
    for(const {s,id} of imports.splice(0))await followReference(s,id,[])
    await drainTrace()
  }
  return Array.from(selected,([s,rows])=>{
    for(const n of supporting.get(s)??[]){
      if(rows.size>=120)break
      rows.add(n)
    }
    for(const c of looseControls.get(s)??[])if(rows.size<120)rows.add(c.line)
    const lines=[...rows].sort((a,b)=>a-b).slice(0,120)
    const handlers=[...functions.get(s)??[]].filter(([n])=>lines.includes(n)).map(([line,name])=>({line,name}))
    const facts=controls.get(s)??[]
    const allControls=[...facts.flatMap(f=>f.controls),...(looseControls.get(s)??[])]
    const seen=new Set<string>()
    const controlsOut=allControls.filter(c=>lines.includes(c.line)&&(seen.has(c.line+':'+c.label)?false:(seen.add(c.line+':'+c.label),true)))
      .sort((a,b)=>a.line-b.line||a.label.localeCompare(b.label))
    return {path:s.path,lines,handlers,
      forks:facts.flatMap(f=>f.forks).filter(pair=>pair.every(n=>lines.includes(n))),
      exits:facts.flatMap(f=>f.exits).filter(n=>lines.includes(n)),
      jumps:facts.flatMap(f=>f.jumps).filter(j=>lines.includes(j.line)),
      controls:controlsOut}
  })
}
