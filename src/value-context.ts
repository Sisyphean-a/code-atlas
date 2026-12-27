import ts from 'typescript'
import {requestFact} from './request-fact'
import {NodeTypes,type TemplateChildNode} from '@vue/compiler-dom'
import {vueSource} from './vue-source'
import {localChecker} from './analysis'

type Origin={path:string;expression:string;offset:number}
type Fn=ts.FunctionLikeDeclaration&{body:ts.Block|ts.Expression}
type Write={line:number;text:string}
type PropSource=(child:string,prop:string)=>{path:string;expression:string;line:number}|undefined
type Provider=(path:string,key:string)=>{path:string;line:number;expression:string}|undefined
export type ValueTransform={line:number;label:string}
type Binding=
  |{kind:'value';s:Script;expr:ts.Expression;prefix?:string[];ctx?:Context;scope?:string}
  |{kind:'element';s:Script;collection:ts.Expression;prefix?:string[];ctx?:Context;scope?:string}
  |{kind:'custom';id:string;run:(parts:string[],ctx:Context,templateRoot?:number)=>Promise<void>}
type Context={env:Map<ts.Declaration,Binding>;scope:string;self?:{trace:(parts:string[],ctx:Context,templateRoot?:number)=>Promise<void>}}
type Assign={
  node:ts.Node;left:string[];value?:ts.Expression;args?:readonly ts.Expression[]
  method?:string;kind:'write'|'mutation'|'assign'|'patch';operator?:ts.SyntaxKind;prefix?:string[]
}
type WatchUse={decl:ts.Declaration;members:string[];line:number;label:string}
type WatchParam={s:Script;expr:ts.Expression;ctx:Context;line:number;label:string}
type Script={
  path:string;file:ts.SourceFile;page:ReturnType<typeof vueSource>|undefined;base:number
  selected:Set<number>;writes:Map<number,Write>;transforms:Map<number,string[]>
  assignments:Map<ts.Declaration,Assign[]>;watchUses:WatchUse[];watchParams:Map<ts.Declaration,WatchParam>
  add(node:ts.Node):void;context(node:ts.Node):void;line(pos:number):number;declaration(id:ts.Identifier):ts.Declaration|undefined
}

function unwrap(e:ts.Expression):ts.Expression{
  while(ts.isParenthesizedExpression(e)||ts.isAsExpression(e)||ts.isNonNullExpression(e)||ts.isSatisfiesExpression(e)||ts.isTypeAssertionExpression(e))e=e.expression
  return e
}
function importModule(decl:ts.Declaration){
  let n:ts.Node|undefined=decl
  while(n&&!ts.isImportDeclaration(n))n=n.parent
  return n&&ts.isImportDeclaration(n)&&ts.isStringLiteral(n.moduleSpecifier)?n.moduleSpecifier.text:undefined
}
function importName(decl:ts.Declaration){
  if(ts.isImportSpecifier(decl))return decl.isTypeOnly||decl.parent.parent.isTypeOnly?undefined:decl.propertyName?.text??decl.name.text
  if(ts.isImportClause(decl))return decl.isTypeOnly?undefined:'default'
  return undefined
}
function isImportDecl(decl:ts.Declaration){return ts.isImportSpecifier(decl)||ts.isImportClause(decl)}
function hasExport(n:ts.Node){return ts.canHaveModifiers(n)&&!!ts.getModifiers(n)?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)}
const MUTATING=new Set(['push','unshift','splice','pop','shift','sort','reverse','fill','copyWithin','add','set','delete','clear'])
function isObjectAssign(s:Script,callee:ts.Expression){
  const c=unwrap(callee)
  return ts.isPropertyAccessExpression(c)&&c.name.text==='assign'&&ts.isIdentifier(c.expression)&&c.expression.text==='Object'&&!s.declaration(c.expression)
}
function callApiName(s:Script,callee:ts.Identifier,module:string){
  const d=s.declaration(callee)
  if(!d)return callee.text
  if(isImportDecl(d)&&importModule(d)===module)return importName(d)
}

function staticKey(s:Script,e:ts.Expression,seen=new Set<ts.Node>()):string|undefined{
  const n=unwrap(e)
  if(seen.has(n))return
  seen.add(n)
  if(ts.isStringLiteral(n)||ts.isNoSubstitutionTemplateLiteral(n)||ts.isNumericLiteral(n))return n.text
  if(ts.isPrefixUnaryExpression(n)&&n.operator===ts.SyntaxKind.MinusToken&&ts.isNumericLiteral(n.operand))return '-'+n.operand.text
  if(ts.isIdentifier(n)){
    const d=s.declaration(n)
    if(d&&ts.isVariableDeclaration(d)&&d.initializer)return staticKey(s,d.initializer,seen)
  }
  if(ts.isTemplateExpression(n)&&!n.templateSpans.length)return n.head.text
}
function pathOf(s:Script,e:ts.Expression):{root:ts.Expression;members:string[]}|undefined{
  let cur=e
  const members:string[]=[]
  while(true){
    cur=unwrap(cur)
    if(ts.isPropertyAccessExpression(cur)){members.unshift(cur.name.text);cur=cur.expression;continue}
    if(ts.isElementAccessExpression(cur)){
      const key=staticKey(s,cur.argumentExpression)
      if(key===undefined)return
      members.unshift(key);cur=cur.expression;continue
    }
    break
  }
  return {root:cur,members}
}
function matchPath(a:string[],b:string[]){
  const n=Math.min(a.length,b.length)
  for(let i=0;i<n;i++)if(a[i]!==b[i])return false
  return true
}
function pathOverlap(a:string[],b:string[]){
  const x=a.filter(v=>!/^\d+$/.test(v)),y=b.filter(v=>!/^\d+$/.test(v)),n=Math.min(x.length,y.length)
  for(let i=0;i<n;i++)if(x[i]!==y[i])return false
  return true
}
function normalizePath(parts:string[]){
  return parts[0]==='$state'&&parts.length>1?parts.slice(1):parts
}

// 只给当前源码建立词法绑定，不读取磁盘、标准库或依赖。跨文件仍走包索引的静态导入。
function script(path:string,text:string){
  const page=path.endsWith('.vue')?vueSource(text):undefined
  const setup=page?.setup
  if(path.endsWith('.vue')&&!setup)return
  const file=setup?.file??ts.createSourceFile(path,text,ts.ScriptTarget.Latest,true)
  const base=setup?.base??0,first=text.slice(0,base).split('\n').length
  const checker=localChecker(file)
  const line=(pos:number)=>file.getLineAndCharacterOfPosition(pos).line+first
  const selected=new Set<number>(),writes=new Map<number,Write>(),transforms=new Map<number,string[]>()
  const assignments=new Map<ts.Declaration,Assign[]>(),watchUses:WatchUse[]=[],watchParams=new Map<ts.Declaration,WatchParam>()
  function add(node:ts.Node){
    const end=line(node.end)
    for(let n=line(node.getStart());n<=end&&selected.size<120;n++)selected.add(n)
  }
  // 同一属性可出现在多个守卫中；保留所属函数以及直接挡住写入的提前返回。
  function context(node:ts.Node){
    add(node)
    for(let current=node;current.parent&&!ts.isSourceFile(current.parent);current=current.parent){
      const parent=current.parent
      if(ts.isFunctionLike(parent)||ts.isIfStatement(parent)||ts.isBlock(parent)&&ts.isTryStatement(parent.parent))selected.add(line(parent.getStart()))
      if(ts.isBlock(parent)&&ts.isStatement(current)){
        const before=parent.statements[parent.statements.indexOf(current)-1]
        if(before&&ts.isIfStatement(before)&&!before.elseStatement&&ts.isReturnStatement(before.thenStatement))add(before)
      }
    }
  }
  function declaration(id:ts.Identifier){
    const symbol=ts.isShorthandPropertyAssignment(id.parent)?checker.getShorthandAssignmentValueSymbol(id.parent):checker.getSymbolAtLocation(id)
    return symbol?.valueDeclaration??symbol?.declarations?.[0]
  }

  const s:Script={path,file,page,base,selected,writes,transforms,assignments,watchUses,watchParams,add,context,line,declaration}
  function record(decl:ts.Declaration,node:ts.Node,members:string[],extra:Partial<Assign>={}){
    const mem=normalizePath(members)
    const list=assignments.get(decl)??[]
    list.push({node,left:mem,kind:'write',...extra})
    assignments.set(decl,list)
  }
  function recordLeft(node:ts.Expression,left:ts.Expression,extra:Partial<Assign>){
    const p=pathOf(s,left)
    if(!p||!ts.isIdentifier(p.root))return
    const dec=declaration(p.root)
    if(dec)record(dec,node,p.members,extra)
  }
  function watchRefs(root:ts.Node,out:{decl:ts.Declaration;members:string[]}[]){
    function collect(n:ts.Node){
      const u=ts.isExpression(n)?unwrap(n):n
      if(ts.isPropertyAccessExpression(u)||ts.isElementAccessExpression(u)){
        const p=pathOf(s,u)
        if(p&&ts.isIdentifier(p.root)){const d=declaration(p.root);if(d){out.push({decl:d,members:p.members});return}}
      }
      if(ts.isIdentifier(u)){
        const parent=u.parent
        if((ts.isPropertyAccessExpression(parent)&&parent.name===u)||(ts.isPropertyAssignment(parent)&&parent.name===u)||(ts.isVariableDeclaration(parent)&&parent.name===u)||(ts.isImportSpecifier(parent)&&parent.name===u)||(ts.isImportClause(parent)&&parent.name===u))return
        const d=declaration(u);if(d)out.push({decl:d,members:[]});return
      }
      if(ts.isArrowFunction(u)||ts.isFunctionExpression(u)){collect(u.body);return}
      ts.forEachChild(u,collect)
    }
    collect(root)
  }
  function recordPatch(decl:ts.Declaration,targetMembers:string[],call:ts.CallExpression){
    const arg=call.arguments[0]
    record(decl,call,targetMembers,{kind:'patch',args:call.arguments})
    if(arg&&(ts.isArrowFunction(arg)||ts.isFunctionExpression(arg))){
      const param=arg.parameters[0]
      if(param&&ts.isIdentifier(param.name)){
        const paramDecl=declaration(param.name)
        if(paramDecl){
          const visit=(n:ts.Node)=>{
            if(ts.isBinaryExpression(n)&&n.operatorToken.kind>=ts.SyntaxKind.FirstAssignment&&n.operatorToken.kind<=ts.SyntaxKind.LastAssignment){
              const p=pathOf(s,n.left)
              if(p&&ts.isIdentifier(p.root)&&declaration(p.root)===paramDecl)record(decl,n,[...targetMembers,...p.members],{kind:'assign',value:n.right,operator:n.operatorToken.kind,prefix:[]})
            }else if((ts.isPostfixUnaryExpression(n)||ts.isPrefixUnaryExpression(n))&&(n.operator===ts.SyntaxKind.PlusPlusToken||n.operator===ts.SyntaxKind.MinusMinusToken)){
              const p=pathOf(s,n.operand)
              if(p&&ts.isIdentifier(p.root)&&declaration(p.root)===paramDecl)record(decl,n,[...targetMembers,...p.members],{kind:'assign',value:n.operand,operator:ts.SyntaxKind.PlusPlusToken})
            }else ts.forEachChild(n,visit)
          }
          visit(arg.body)
        }
      }
    }
  }
  function scan(node:ts.Node){
    if(ts.isBinaryExpression(node)&&node.operatorToken.kind>=ts.SyntaxKind.FirstAssignment&&node.operatorToken.kind<=ts.SyntaxKind.LastAssignment){
      recordLeft(node,node.left,{kind:'assign',value:node.right,operator:node.operatorToken.kind,prefix:[]})
    }else if((ts.isPostfixUnaryExpression(node)||ts.isPrefixUnaryExpression(node))&&(node.operator===ts.SyntaxKind.PlusPlusToken||node.operator===ts.SyntaxKind.MinusMinusToken)){
      recordLeft(node,node.operand,{kind:'assign',value:node.operand,operator:node.operator})
    }else if(ts.isCallExpression(node)){
      const callee=unwrap(node.expression)
      if(isObjectAssign(s,callee)){
        const p=node.arguments.length?pathOf(s,node.arguments[0]):undefined
        if(p&&ts.isIdentifier(p.root)){const d=declaration(p.root);if(d)record(d,node,p.members,{kind:'assign',args:node.arguments.slice(1),value:node})}
      }
      if(ts.isPropertyAccessExpression(callee)){
        const method=callee.name.text,p=pathOf(s,callee.expression)
        if(p&&ts.isIdentifier(p.root)){
          const d=declaration(p.root)
          if(d){
            if(method==='$patch')recordPatch(d,p.members,node)
            if(MUTATING.has(method))record(d,node,p.members,{kind:'mutation',method,args:node.arguments})
          }
        }
      }
      const name=ts.isIdentifier(callee)?callApiName(s,callee,'vue'):undefined
      if(name==='watch'||name==='watchEffect'){
        const callLine=line(node.getStart())
        if(name==='watch'&&node.arguments[0]){
          const refs:{decl:ts.Declaration;members:string[]}[]=[];watchRefs(node.arguments[0],refs)
          for(const r of refs)watchUses.push({...r,line:callLine,label:`watch 监听 ${node.arguments[0].getText().slice(0,40)}`})
          const cb=node.arguments[1]
          if(cb&&(ts.isArrowFunction(cb)||ts.isFunctionExpression(cb))){
            const param=cb.parameters[0]
            if(param&&ts.isIdentifier(param.name)){
              const pd=declaration(param.name)
              if(pd)watchParams.set(pd,{s,expr:node.arguments[0],ctx:{env:new Map(),scope:''},line:callLine,label:`watch 回调参数`})
            }
          }
        }else if(name==='watchEffect'&&node.arguments[0]){
          const refs:{decl:ts.Declaration;members:string[]}[]=[];watchRefs(node.arguments[0],refs)
          for(const r of refs)watchUses.push({...r,line:callLine,label:'watchEffect 依赖'})
        }
      }
    }
    ts.forEachChild(node,scan)
  }
  scan(file)
  return s
}

function isVueRef(s:Script,decl:ts.Declaration){
  if(!ts.isVariableDeclaration(decl)||!decl.initializer||!ts.isCallExpression(decl.initializer))return false
  const id=decl.initializer.expression
  if(!ts.isIdentifier(id))return false
  const binding=s.declaration(id)
  let name=id.text
  if(binding){
    if(!ts.isImportSpecifier(binding)||binding.isTypeOnly||binding.parent.parent.isTypeOnly)return false
    const imp=binding.parent.parent.parent
    if(!ts.isImportDeclaration(imp)||!ts.isStringLiteral(imp.moduleSpecifier)||imp.moduleSpecifier.text!=='vue')return false
    name=binding.propertyName?.text??name
  }
  return name==='ref'||name==='shallowRef'||name==='computed'
}
function refKind(s:Script,decl:ts.Declaration){
  if(ts.isBindingElement(decl)&&ts.isObjectBindingPattern(decl.parent)&&ts.isVariableDeclaration(decl.parent.parent)){
    const init=decl.parent.parent.initializer
    if(init&&ts.isCallExpression(init)&&ts.isIdentifier(init.expression)){
      const n=init.expression.text
      if(n==='toRefs'||n==='storeToRefs')return 'refElem'
    }
  }
  if(ts.isVariableDeclaration(decl)&&decl.initializer&&ts.isCallExpression(decl.initializer)&&ts.isIdentifier(decl.initializer.expression)){
    const n=decl.initializer.expression.text
    if(n==='toRef'||n==='toRefs'||n==='storeToRefs')return n==='toRefs'||n==='storeToRefs'?'toRefs':'toRef'
  }
  return isVueRef(s,decl)?'ref':undefined
}
function fieldPresence(s:Script,e:ts.Expression,key:string,seen=new Set<ts.Node>()):boolean|undefined{
  const n=unwrap(e)
  if(seen.has(n))return
  seen.add(n)
  if(ts.isObjectLiteralExpression(n)){
    let state:boolean|undefined=false,unknown=false
    for(const p of n.properties){
      if(ts.isSpreadAssignment(p)){
        const r=fieldPresence(s,p.expression,key,seen)
        if(r===true)state=true
        else if(r===undefined)unknown=true
        else if(r===false)continue
      }else if(p.name&&(ts.isIdentifier(p.name)||ts.isStringLiteral(p.name))&&p.name.text===key)state=true
    }
    return state||unknown?state||(unknown?undefined:false):false
  }
  if(ts.isIdentifier(n)){
    const d=s.declaration(n)
    if(d&&ts.isVariableDeclaration(d)&&d.initializer)return fieldPresence(s,d.initializer,key,seen)
  }
  if(ts.isCallExpression(n)){
    const c=unwrap(n.expression)
    if(ts.isPropertyAccessExpression(c)&&c.name.text==='assign'&&ts.isIdentifier(c.expression)&&c.expression.text==='Object'){
      let state:boolean|undefined=false
      for(const arg of n.arguments){const r=fieldPresence(s,arg,key,seen);if(r===true)state=true;else if(r===undefined&&state===false)state=undefined}
      return state
    }
  }
}

// 模板中选中 state.busy 的任一段都要保留完整访问链；局部别名和动态下标不能套用 setup 的同名变量。
function templateAccess(s:Script,offset:number){
  const tree=s.page?.tree
  if(!tree)return
  const covers=(node:{loc:{start:{offset:number};end:{offset:number}}})=>node.loc.start.offset<=offset&&offset<node.loc.end.offset
  const loops=new Map<string,string>()
  function visit(nodes:TemplateChildNode[]):string|undefined{
    for(const node of nodes){
      if(!covers(node))continue
      if(node.type===NodeTypes.INTERPOLATION)return access(node.content.loc)
      if(node.type!==NodeTypes.ELEMENT)continue
      for(const prop of node.props){
        if(prop.type!==NodeTypes.DIRECTIVE)continue
        if(prop.name==='slot')return
        if(prop.name==='for'){
          const match=prop.exp?.loc.source.match(/^\s*\(?\s*([\w$]+)\s*(?:,\s*([\w$]+)\s*)?\)?\s+(?:in|of)\s+([\w$]+(?:\.[\w$]+)*)\s*$/)
          if(!match)return
          const [,alias,index,source]=match
          const [base,...tail]=source.split('.')
          if(loops.get(base)==='')return
          loops.set(alias,[loops.get(base)??base,...tail].join('.'))
          if(index)loops.set(index,'')
        }
      }
      for(const prop of node.props)if(prop.type===NodeTypes.DIRECTIVE&&prop.exp&&covers(prop.exp))return access(prop.exp.loc)
      return visit(node.children)
    }
  }
  function access(loc:{source:string;start:{offset:number}}){
    const pos=offset-loc.start.offset
    const file=ts.createSourceFile('binding.ts',loc.source,ts.ScriptTarget.Latest,true)
    function find(n:ts.Node):string|undefined{
      if(pos<n.getStart()||pos>=n.end||ts.isFunctionLike(n))return
      if(ts.isIdentifier(n)){
        let root:ts.Expression=n
        while(ts.isPropertyAccessExpression(root.parent))root=root.parent
        while(ts.isElementAccessExpression(root.parent)){
          const arg=unwrap(root.parent.argumentExpression)
          if(!ts.isStringLiteral(arg)&&!ts.isNoSubstitutionTemplateLiteral(arg))return
          root=root.parent
        }
        const value=root.getText().replaceAll('?.','.').replace(/\[\s*(['"])([\w$]+)\1\s*\]/g,'.$2')
        return /^[\w$]+(?:\.[\w$]+)*$/.test(value)?value:undefined
      }
      return n.forEachChild(find)
    }
    return find(file)
  }
  const expression=visit(tree.children)
  if(!expression)return
  const [root,...tail]=expression.split('.')
  const source=loops.get(root)
  if(source==='')return
  return {expression,binding:source?[source,...tail].join('.'):expression}
}

// 跟踪静态取值链；只读取被选中的返回字段，不把同名属性或同一工厂的其他状态当成依赖。
export async function valueContext(origin:Origin,resolve:(from:string,specifier:string)=>string|undefined,read:(path:string)=>Promise<string|undefined>,usage?:{path:string;prop:string},propSource?:PropSource,provider?:Provider){
  const scripts=new Map<string,Script|undefined>(),seen=new Set<string>()
  const rootCtx:Context={env:new Map(),scope:''}
  function mark(s:Script,nodeOrLine:ts.Node|number,label:string){
    const l=typeof nodeOrLine==='number'?nodeOrLine:s.line(nodeOrLine.getStart())
    const list=s.transforms.get(l)??[]
    if(!list.includes(label))list.push(label)
    s.transforms.set(l,list)
  }
  async function load(path:string){
    if(!scripts.has(path)){
      if(scripts.size>=8)return
      const text=await read(path)
      scripts.set(path,text===undefined?undefined:script(path,text))
    }
    return scripts.get(path)
  }
  async function template(s:Script,expression:string,tail:string[]=[],ctx:Context=rootCtx){
    const call=expression.trim().match(/^([\w$]+)\(\s*[\w$]+(?:\.[\w$]+)*\s*\)$/)
    if(call){
      const decl=findLocal(s.file,call[1])
      if(decl)await predicate(s,decl)
      return
    }
    const [name,...parts]=expression.trim().split('.')
    if(!/^[\w$]+$/.test(name??''))return
    for(const stmt of s.file.statements){
      if(!ts.isImportDeclaration(stmt)||!stmt.importClause||stmt.importClause.isTypeOnly)continue
      const {namedBindings,name:primary}=stmt.importClause
      const id=primary?.text===name?primary:namedBindings&&ts.isNamedImports(namedBindings)?namedBindings.elements.find(e=>!e.isTypeOnly&&e.name.text===name)?.name:undefined
      if(id)return follow(s,id,[...parts,...tail],parts.length+tail.length,ctx)
    }
    for(const stmt of s.file.statements)if(ts.isVariableStatement(stmt))for(const decl of stmt.declarationList.declarations){
      const ids:ts.Identifier[]=[]
      function collectId(n:ts.BindingName){
        if(ts.isIdentifier(n))ids.push(n)
        else for(const e of n.elements)if(!ts.isOmittedExpression(e))collectId(e.name)
      }
      collectId(decl.name)
      const members=[...parts,...tail]
      for(const id of ids)if(id.text===name)await follow(s,id,members,members.length,ctx)
    }
  }
  async function follow(s:Script,rawExpr:ts.Expression,parts:string[],templateRoot?:number,ctx:Context=rootCtx):Promise<void>{
    const expr=unwrap(rawExpr)
    if(ts.isAwaitExpression(rawExpr))return follow(s,rawExpr.expression,parts,templateRoot,ctx)
    if(ts.isPropertyAccessExpression(expr))return follow(s,expr.expression,[expr.name.text,...parts],templateRoot,ctx)
    if(ts.isElementAccessExpression(expr)){
      const key=staticKey(s,expr.argumentExpression)
      if(key===undefined){
        // 动态键无法确定具体项，只追已核实的 ref 容器整体替换。
        const base=expr.expression
        if(ts.isPropertyAccessExpression(base)&&base.name.text==='value'&&ts.isIdentifier(base.expression)){
          const decl=s.declaration(base.expression)
          if(decl&&isVueRef(s,decl)){
            mark(s,expr,'动态下标 · 仅核对集合整体写入')
            await follow(s,base,[],undefined,ctx)
          }
        }
        return
      }
      s.selected.add(s.line(expr.getStart()));mark(s,expr,'静态下标 '+key)
      return follow(s,expr.expression,[key,...parts],templateRoot,ctx)
    }
    if(ts.isIdentifier(expr)){
      const decl=s.declaration(expr)
      if(!decl)return
      const bound=ctx.env.get(decl)
      if(bound){
        const id=bound.kind==='custom'?bound.id:bound.kind==='value'?`v:${bound.s.path}:${bound.expr.pos}:${bound.prefix?.join('.')??''}`:`e:${bound.s.path}:${bound.collection.pos}`
        const bkey=JSON.stringify(['b',s.path,decl.pos,parts,templateRoot,id])
        if(seen.has(bkey)||seen.size>=40)return
        seen.add(bkey)
        if(bound.kind==='value')return follow(bound.s,bound.expr,[...(bound.prefix??[]),...parts],templateRoot,bound.ctx??ctx)
        if(bound.kind==='element')return follow(bound.s,bound.collection,[...(bound.prefix??[]),...parts],templateRoot,bound.ctx??ctx)
        return bound.run(parts,ctx,templateRoot)
      }
      const wp=s.watchParams.get(decl)
      if(wp){
        const key=JSON.stringify(['w',s.path,decl.pos,parts])
        if(!seen.has(key)&&seen.size<40){seen.add(key);s.selected.add(wp.line);mark(s,wp.line,wp.label);await follow(wp.s,wp.expr,parts,templateRoot,wp.ctx)}
        return
      }
      let rk=refKind(s,decl)
      if(templateRoot===parts.length&&rk){
        if(isVueRef(s,decl)||rk==='toRef'&&ts.isVariableDeclaration(decl)){parts=['value',...parts];templateRoot=undefined}
        else if(rk==='refElem')templateRoot=undefined
      }
      const key=JSON.stringify([s.path,decl.pos,parts,templateRoot,ctx.scope])
      if(seen.has(key)||seen.size>=40)return
      seen.add(key)
      for(const u of s.watchUses)if(u.decl===decl&&matchPath(u.members,parts)){
        s.selected.add(u.line);mark(s,u.line,u.label)
      }
      for(const entry of s.assignments.get(decl)??[])await applyAssign(s,decl,entry,parts,templateRoot,ctx)
      if(ts.isBindingElement(decl)){
        if(decl.initializer){s.selected.add(s.line(decl.getStart()));mark(s,decl,`默认值 ${decl.initializer.getText().slice(0,30)}`);await follow(s,decl.initializer,parts,templateRoot,ctx)}
        const pattern=decl.parent
        if(ts.isObjectBindingPattern(pattern)){
          const parent=pattern.parent
          if(ts.isVariableDeclaration(parent)&&parent.initializer){
            let next=parts
            if(rk==='refElem'&&next[0]==='value')next=next.slice(1)
            if(decl.dotDotDotToken){await follow(s,parent.initializer,next,templateRoot,ctx)}
            else{
              const keyNode=decl.propertyName??decl.name
              const k=ts.isIdentifier(keyNode)?keyNode.text:ts.isStringLiteral(keyNode)?keyNode.text:undefined
              if(k!==undefined){s.add(decl);s.selected.add(s.line(parent.initializer.getStart()));await follow(s,parent.initializer,[k,...next],templateRoot,ctx)}
            }
          }
        }else if(ts.isArrayBindingPattern(pattern)&&ts.isVariableDeclaration(pattern.parent)&&pattern.parent.initializer){
          const index=pattern.elements.indexOf(decl as ts.ArrayBindingElement)
          if(index>=0){s.add(decl);s.selected.add(s.line(pattern.parent.initializer.getStart()));await follow(s,pattern.parent.initializer,[String(index),...parts],templateRoot,ctx)}
        }
        return
      }
      if(ts.isVariableDeclaration(decl)&&decl.initializer){
        s.selected.add(s.line(decl.getStart()))
        await follow(s,decl.initializer,parts,templateRoot,ctx)
      }else if(templateRoot!==undefined&&ts.isFunctionDeclaration(decl)&&decl.body){
        s.add(decl)
        for(const r of returnExpressions(decl.body))if(r.expression)await follow(s,r.expression,parts,templateRoot,ctx)
      }else if(ts.isImportSpecifier(decl)||ts.isImportClause(decl)){
        await followImport(s,decl,parts,templateRoot,ctx)
      }else if(ts.isParameter(decl)&&decl.initializer){
        await follow(s,decl.initializer,parts,templateRoot,ctx)
      }
      return
    }
    if(ts.isArrowFunction(expr)||ts.isFunctionExpression(expr)){
      if(!ts.isBlock(expr.body))return follow(s,expr.body,parts,templateRoot,ctx)
      const returns:ts.ReturnStatement[]=[]
      const visit=(n:ts.Node)=>{if(n!==expr&&ts.isFunctionLike(n))return;if(ts.isReturnStatement(n))returns.push(n);ts.forEachChild(n,visit)}
      visit(expr.body)
      for(const r of returns)if(r.expression)await follow(s,r.expression,parts,templateRoot,ctx)
      return
    }
    if(ts.isObjectLiteralExpression(expr)){
      if(!parts.length){
        for(const p of expr.properties){
          if(ts.isPropertyAssignment(p))await follow(s,p.initializer,[],templateRoot,ctx)
          else if(ts.isShorthandPropertyAssignment(p))await follow(s,p.name,[],templateRoot,ctx)
          else if(ts.isSpreadAssignment(p))await dependencies(s,p.expression,ctx)
        }
        return
      }
      await followObject(s,expr,parts,templateRoot,ctx)
      return
    }
    if(ts.isCallExpression(expr)){
      await followCall(s,expr,parts,templateRoot,ctx)
      return
    }
    if(ts.isNewExpression(expr)){
      if(expr.arguments)await dependencies(s,expr,ctx)
      return
    }
    if(ts.isBinaryExpression(expr)||ts.isConditionalExpression(expr)||ts.isPrefixUnaryExpression(expr)){
      s.add(expr)
      if(ts.isConditionalExpression(expr))mark(s,expr,'条件分支')
      else if(ts.isBinaryExpression(expr)){
        const op=expr.operatorToken.kind
        if(op===ts.SyntaxKind.QuestionQuestionToken)mark(s,expr,'空值回退')
        else if(op===ts.SyntaxKind.AmpersandAmpersandToken||op===ts.SyntaxKind.BarBarToken)mark(s,expr,'逻辑条件')
        else if(op===ts.SyntaxKind.EqualsEqualsEqualsToken||op===ts.SyntaxKind.ExclamationEqualsEqualsToken||op===ts.SyntaxKind.EqualsEqualsToken||op===ts.SyntaxKind.ExclamationEqualsToken||op<ts.SyntaxKind.FirstAssignment)mark(s,expr,'条件判断')
      }else mark(s,expr,'取反')
      await dependencies(s,expr,ctx)
    }
    if(expr.kind===ts.SyntaxKind.ThisKeyword&&ctx.self)return ctx.self.trace(parts,ctx,templateRoot)
  }
  async function applyAssign(s:Script,decl:ts.Declaration,entry:Assign,parts:string[],templateRoot:number|undefined,ctx:Context){
    const members=normalizePath(entry.left)
    if(!pathOverlap(members,parts))return
    if(entry.kind==='patch'){
      const rest=parts.length>=members.length?parts.slice(members.length):parts
      const arg=entry.args?.[0]
      const call=entry.node as ts.CallExpression
      if(arg&&(ts.isArrowFunction(arg)||ts.isFunctionExpression(arg))){
        for(const sub of s.assignments.get(decl)??[]){if(sub!==entry&&sub.node.pos>=arg.pos&&sub.node.pos<arg.end)await applyAssign(s,decl,sub,parts,templateRoot,ctx)}
        return
      }
      if(arg){
        const key=rest[0]
        if(!key||arg===(entry.args as readonly ts.Expression[])[0]&&fieldPresence(s,arg,key)!==false){
          s.context(call);s.writes.set(call.getStart(),{line:s.line(call.getStart()),text:call.getText().split('\n')[0]})
          mark(s,call,'Pinia $patch')
          await follow(s,arg,rest,templateRoot,ctx)
          for(const extra of entry.args?.slice(1)??[])await follow(s,extra,rest,templateRoot,ctx)
        }
      }
      return
    }
    const nodeLine=s.line(entry.node.getStart())
    const text=entry.node.getText().split('\n')[0]
    if(entry.kind==='mutation'){
      s.context(entry.node);s.writes.set(entry.node.getStart(),{line:nodeLine,text});s.selected.add(nodeLine)
      const method=entry.method??'变更';mark(s,entry.node,`集合变更 ${method}`)
      let rest=parts.length>=members.length?parts.slice(members.length):parts
      const args=entry.args??[]
      if(/^\d+$/.test(rest[0]??'')&&['push','unshift','splice'].includes(method))rest=rest.slice(1)
      const values=method==='splice'?args.slice(2):method==='fill'?[args[0]]:method==='set'?[args[1]]:method==='add'?[args[0]]:['pop','shift','sort','reverse','copyWithin','delete','clear'].includes(method)?[]:args
      for(const v of values)if(v)await follow(s,v,rest,templateRoot,ctx)
      return
    }
    const rest=parts.length>=members.length?parts.slice(members.length):parts
    if(entry.kind==='assign'&&entry.args){
      const key=rest[0]
      const sources=[...entry.args].reverse()
      if(key!==undefined&&sources.every(src=>fieldPresence(s,src,key)===false))return
      s.context(entry.node);s.writes.set(entry.node.getStart(),{line:nodeLine,text})
      mark(s,entry.node,'Object.assign')
      for(const src of sources){
        if(key!==undefined){
          const r=fieldPresence(s,src,key)
          if(r===false)continue
          await follow(s,src,rest,templateRoot,ctx)
          if(r===true)return
          mark(s,entry.node,`展开覆盖 ${key}`)
        }else await follow(s,src,rest,templateRoot,ctx)
      }
      return
    }
    s.context(entry.node)
    s.writes.set(entry.node.getStart(),{line:nodeLine,text})
    const op=entry.operator
    if(op===ts.SyntaxKind.QuestionQuestionEqualsToken)mark(s,entry.node,'空值回退赋值')
    else if(op===ts.SyntaxKind.BarBarEqualsToken||op===ts.SyntaxKind.AmpersandAmpersandEqualsToken)mark(s,entry.node,'逻辑条件赋值')
    else if(op!==undefined&&op!==ts.SyntaxKind.EqualsToken&&op!==ts.SyntaxKind.PlusPlusToken&&op!==ts.SyntaxKind.MinusMinusToken)mark(s,entry.node,'复合赋值')
    if(!entry.value)return
    if(op===ts.SyntaxKind.EqualsToken||op===undefined||op===ts.SyntaxKind.QuestionQuestionEqualsToken||op===ts.SyntaxKind.BarBarEqualsToken||op===ts.SyntaxKind.AmpersandAmpersandEqualsToken){
      if(members.length<=parts.length)await follow(s,entry.value,parts.slice(members.length),templateRoot,ctx)
      else await follow(s,entry.value,rest,templateRoot,ctx)
    }else{
      await follow(s,entry.value,rest,templateRoot,ctx)
      await dependencies(s,entry.value,ctx)
    }
  }
  async function followObject(s:Script,expr:ts.ObjectLiteralExpression,parts:string[],templateRoot:number|undefined,ctx:Context){
    const key=parts[0],rest=parts.slice(1)
    type Cand={kind:'prop';prop:ts.ObjectLiteralElementLike}|{kind:'spread';spread:ts.SpreadAssignment}|{kind:'computed';prop:ts.PropertyAssignment}
    const candidates:Cand[]=[]
    for(const p of expr.properties){
      if(ts.isSpreadAssignment(p)){
        const presence=fieldPresence(s,p.expression,key)
        if(presence===false)continue
        if(presence===true)candidates.splice(0,candidates.length)
        candidates.unshift({kind:'spread',spread:p})
      }else if(ts.isPropertyAssignment(p)||ts.isShorthandPropertyAssignment(p)){
        const name=p.name
        const nameKey=ts.isIdentifier(name)||ts.isStringLiteral(name)||ts.isNumericLiteral(name)?name.text:ts.isComputedPropertyName(name)?staticKey(s,name.expression):undefined
        if(nameKey===key)candidates.splice(0,candidates.length,{kind:'prop',prop:p})
      }
    }
    for(const cand of candidates){
      if(cand.kind==='spread'){
        s.selected.add(s.line(cand.spread.getStart()));mark(s,cand.spread,`展开覆盖 ${key}`)
        await follow(s,cand.spread.expression,[key,...rest],templateRoot,ctx)
      }else if(cand.kind==='prop'){
        const p=cand.prop
        s.selected.add(s.line(p.getStart()))
        if(ts.isPropertyAssignment(p))await follow(s,p.initializer,rest,templateRoot,ctx)
        else if(ts.isShorthandPropertyAssignment(p))await follow(s,p.name,rest,templateRoot,ctx)
      }
    }
  }
  // 条件函数只沿实际绑定展开，模板实参不是脚本中的同名全局变量。
  const predicates=new Set<ts.Declaration>()
  async function predicate(s:Script,decl:ts.Declaration):Promise<void>{
    if(predicates.has(decl)||predicates.size>=40)return
    predicates.add(decl)
    if(isImportDecl(decl)){
      const module=importModule(decl),name=importName(decl)
      const path=module&&resolve(s.path,module),entry=path&&await load(path)
      const exp=entry&&name&&await findExport(entry,name)
      if(exp){s.add(decl);await predicate(exp.target,exp.decl)}
      return
    }
    const fn=ts.isVariableDeclaration(decl)&&decl.initializer?unwrap(decl.initializer):decl
    if(!(ts.isFunctionDeclaration(fn)||ts.isArrowFunction(fn)||ts.isFunctionExpression(fn))||!fn.body)return
    s.add(fn);mark(s,fn,'判断依据')
    const calls=new Set<ts.Declaration>()
    function visit(n:ts.Node){
      if(ts.isCallExpression(n)&&ts.isIdentifier(n.expression)){
        const d=s.declaration(n.expression)
        if(d)calls.add(d)
      }
      ts.forEachChild(n,visit)
    }
    visit(fn.body)
    for(const d of calls)await predicate(s,d)
  }
  async function dependencies(s:Script,node:ts.Node,ctx:Context){
    const refs:ts.Expression[]=[]
    function collect(n:ts.Node){
      if(ts.isPropertyAccessExpression(n)||ts.isElementAccessExpression(n)||ts.isIdentifier(n)){refs.push(n as ts.Expression);return}
      if(ts.isPropertyAssignment(n)){collect(n.initializer);return}
      if(ts.isShorthandPropertyAssignment(n)){refs.push(n.name);return}
      if(ts.isVariableDeclaration(n)||ts.isParameter(n)||ts.isImportDeclaration(n)||ts.isTypeNode(n))return
      ts.forEachChild(n,collect)
    }
    collect(node)
    for(const ref of refs)await follow(s,ref,[],undefined,ctx)
  }
  async function followImport(s:Script,decl:ts.ImportSpecifier|ts.ImportClause,parts:string[],templateRoot:number|undefined,ctx:Context){
    const module=importModule(decl),name=importName(decl)
    if(!module||!name)return
    const path=resolve(s.path,module),entry=path&&await load(path)
    if(!entry)return
    const exp=await findExport(entry,name)
    if(!exp)return
    const {target}=exp
    s.add(decl);s.selected.add(s.line(decl.getStart()));mark(s,decl,'共享状态')
    target.selected.add(target.line(exp.decl.getStart()))
    if(exp.fn){s.selected.add(s.line(decl.getStart()));return}
    if(ts.isVariableDeclaration(exp.decl)&&exp.decl.initializer){
      if(ts.isIdentifier(exp.decl.name))await follow(target,exp.decl.name,parts,templateRoot,ctx)
      else await follow(target,exp.decl.initializer,parts,templateRoot,ctx)
    }
    else if(ts.isBindingElement(exp.decl)&&ts.isIdentifier(exp.decl.name))await follow(target,exp.decl.name,parts,templateRoot,ctx)
  }
  function findLocal(file:ts.SourceFile,name:string){
    for(const st of file.statements){
      if(ts.isFunctionDeclaration(st)&&st.name?.text===name)return st
      if(ts.isVariableStatement(st))for(const d of st.declarationList.declarations){
        if(ts.isIdentifier(d.name)&&d.name.text===name)return d
        if(ts.isObjectBindingPattern(d.name)||ts.isArrayBindingPattern(d.name)){
          let hit:ts.BindingElement|undefined
          const walk=(n:ts.BindingName)=>{if(ts.isIdentifier(n)){if(n.text===name)hit=n.parent as ts.BindingElement}else for(const e of n.elements)if(!ts.isOmittedExpression(e))walk(e.name)}
          walk(d.name);if(hit)return hit
        }
      }
    }
  }
  async function findExport(target:Script,name:string,seenExports=new Set<string>()):Promise<{target:Script;decl:ts.Declaration;fn?:ts.FunctionLikeDeclaration}|undefined>{
    const key=target.path+'\0'+name
    if(seenExports.has(key))return
    seenExports.add(key)
    for(const st of target.file.statements){
      if(ts.isExportDeclaration(st)&&st.exportClause&&ts.isNamedExports(st.exportClause)){
        for(const el of st.exportClause.elements)if(el.name.text===name){
          const local=el.propertyName?.text??name
          if(st.moduleSpecifier&&ts.isStringLiteral(st.moduleSpecifier)){
            const path=resolve(target.path,st.moduleSpecifier.text)
            const next=path?await load(path):undefined
            if(next){target.add(el);return findExport(next,local,seenExports)}
            return
          }
          const localDecl=findLocal(target.file,local)
          if(localDecl)return ts.isFunctionDeclaration(localDecl)?{target,decl:localDecl,fn:localDecl}:{target,decl:localDecl}
        }
        continue
      }
      if(hasExport(st)){
        if(name==='default'&&ts.isFunctionDeclaration(st)&&st.body&&st.modifiers?.some(m=>m.kind===ts.SyntaxKind.DefaultKeyword))return {target,decl:st,fn:st}
        if(ts.isFunctionDeclaration(st)&&st.name?.text===name&&!st.modifiers?.some(m=>m.kind===ts.SyntaxKind.DefaultKeyword))return {target,decl:st,fn:st}
        if(ts.isVariableStatement(st))for(const d of st.declarationList.declarations){
          if(ts.isIdentifier(d.name)&&d.name.text===name)return {target,decl:d}
          if(ts.isObjectBindingPattern(d.name)||ts.isArrayBindingPattern(d.name)){
            let hit:ts.BindingElement|undefined
            const walk=(n:ts.BindingName)=>{if(ts.isIdentifier(n)){if(n.text===name)hit=n.parent as ts.BindingElement}else for(const e of n.elements)if(!ts.isOmittedExpression(e))walk(e.name)}
            walk(d.name);if(hit)return {target,decl:hit}
          }
        }
      }
      if(ts.isExportAssignment(st)&&!st.isExportEquals&&name==='default'){
        const e=unwrap(st.expression)
        if(ts.isArrowFunction(e)||ts.isFunctionExpression(e))return {target,decl:st,fn:e}
        if(ts.isIdentifier(e)){const local=findLocal(target.file,e.text);if(local)return ts.isFunctionDeclaration(local)&&local.body?{target,decl:local,fn:local}:{target,decl:local}}
      }
    }
  }

  async function followRequest(s:Script,call:ts.CallExpression,parts:string[],templateRoot:number|undefined,ctx:Context){
    if(!requestFact(call))return false
    s.add(call.expression);s.selected.add(s.line(call.expression.getStart()));mark(s,call,'响应映射')
    for(const arg of call.arguments){
      const a=unwrap(arg)
      if(ts.isStringLiteral(a)||ts.isNoSubstitutionTemplateLiteral(a))continue
      if(ts.isObjectLiteralExpression(a)){
        for(const p of a.properties){
          if(ts.isPropertyAssignment(p)){
            const key=ts.isIdentifier(p.name)||ts.isStringLiteral(p.name)?p.name.text:undefined
            s.add(p);s.selected.add(s.line(p.getStart()))
            if(key)mark(s,p,`请求参数 ${key}`)
            await dependencies(s,p.initializer,ctx)
            if(key&&parts[0]===key)await follow(s,p.initializer,parts.slice(1),templateRoot,ctx)
          }else if(ts.isShorthandPropertyAssignment(p)){
            s.selected.add(s.line(p.getStart()));mark(s,p,'请求参数');await follow(s,p.name,[],templateRoot,ctx)
          }else if(ts.isSpreadAssignment(p))await dependencies(s,p.expression,ctx)
        }
      }else if(ts.isIdentifier(a)||ts.isPropertyAccessExpression(a)||ts.isElementAccessExpression(a)||ts.isCallExpression(a)){
        s.selected.add(s.line(a.getStart()));await dependencies(s,a,ctx)
      }
    }
    return true
  }
  function callbackCtx(s:Script,recv:ts.Expression,cb:ts.FunctionLikeDeclaration,outer:Context):Context{
    const env=new Map(outer.env)
    const param=cb.parameters[0]
    if(param&&ts.isIdentifier(param.name)){
      const pd=s.declaration(param.name)??param
      env.set(pd as ts.Declaration,{kind:'element',s,collection:recv,ctx:outer,scope:outer.scope})
    }
    return {env,scope:outer.scope+'|cb'+cb.pos,self:outer.self}
  }
  async function followCall(s:Script,call:ts.CallExpression,parts:string[],templateRoot:number|undefined,ctx:Context){
    const callee=unwrap(call.expression),args=call.arguments
    const handledRequest=await followRequest(s,call,parts,templateRoot,ctx)
    if(ts.isPropertyAccessExpression(callee)){
      const method=callee.name.text,recv=callee.expression,cb=args[0]&&(ts.isArrowFunction(args[0])||ts.isFunctionExpression(args[0]))?args[0]:undefined
      if(['filter','find','findLast','some','every'].includes(method)){
        const cl=s.line(call.getStart());s.selected.add(cl);mark(s,call,method==='filter'?'过滤条件':`${method} 条件`)
        if(args[0]&&ts.isIdentifier(args[0])){
          const decl=s.declaration(args[0])
          if(decl)await predicate(s,decl)
        }
        await follow(s,recv,parts,templateRoot,ctx)
        if(cb){
          const cctx=callbackCtx(s,recv,cb,ctx)
          s.add(cb.body);mark(s,cb.body,`过滤条件 ${cb.body.getText().replace(/\s+/g,' ').slice(0,40)}`)
          await dependencies(s,cb.body,cctx)
        }
        return
      }
      if(method==='map'||method==='flatMap'){
        s.selected.add(s.line(call.getStart()));mark(s,call,'字段映射')
        if(cb){
          const cctx=callbackCtx(s,recv,cb,ctx)
          if(!ts.isBlock(cb.body)){s.add(cb.body);await follow(s,cb.body,parts,templateRoot,cctx)}
          else{
            const returns:ts.ReturnStatement[]=[]
            const visit=(n:ts.Node)=>{if(n!==cb&&ts.isFunctionLike(n))return;if(ts.isReturnStatement(n))returns.push(n);ts.forEachChild(n,visit)}
            visit(cb.body)
            for(const r of returns)if(r.expression){s.add(r);await follow(s,r.expression,parts,templateRoot,cctx)}
          }
        }else await follow(s,recv,parts,templateRoot,ctx)
        return
      }
      if(['slice','concat','sort','reverse','toSorted','toReversed','pop','shift'].includes(method)){
        await follow(s,recv,parts,templateRoot,ctx);return
      }
      if(method==='forEach'||method==='reduce'){
        if(cb){const cctx=callbackCtx(s,recv,cb,ctx);await dependencies(s,cb.body,cctx);mark(s,cb.body,`${method} 回调`)}
        await follow(s,recv,parts,templateRoot,ctx);return
      }
    }
    if(isObjectAssign(s,callee)){
      const all=args.slice(1),key=parts[0]
      s.selected.add(s.line(call.getStart()));mark(s,call,'Object.assign')
      if(key!==undefined){
        let done=false
        for(const src of [...all].reverse()){
          const r=fieldPresence(s,src,key)
          if(r===false)continue
          await follow(s,src,parts,templateRoot,ctx)
          if(r===true){done=true;break}
          mark(s,call,`展开覆盖 ${key}`)
        }
        if(all.length===0&&args[0])await follow(s,args[0],parts,templateRoot,ctx)
        if(done)return
        return
      }
      for(const a of all)await follow(s,a,parts,templateRoot,ctx)
      return
    }
    if(ts.isIdentifier(callee)){
      const vue=callApiName(s,callee,'vue'),pinia=callApiName(s,callee,'pinia')
      const arg=args[0]
      if(vue==='withDefaults'&&arg){
        await follow(s,arg,parts,templateRoot,ctx)
        const defs=args[1]&&ts.isObjectLiteralExpression(unwrap(args[1]))?unwrap(args[1]) as ts.ObjectLiteralExpression:undefined
        if(defs&&parts.length){const p=defs.properties.find(p=>(ts.isPropertyAssignment(p)||ts.isShorthandPropertyAssignment(p))&&p.name&&ts.isIdentifier(p.name)&&p.name.text===parts[0]);if(p){mark(s,p,'默认值');s.selected.add(s.line(p.getStart()));if(ts.isPropertyAssignment(p))await follow(s,p.initializer,parts.slice(1),templateRoot,ctx)}}
        return
      }
      if(vue==='defineProps'&&parts.length){
        const binding=propSource?.(s.path,parts[0])
        const parent=binding&&await load(binding.path)
        if(binding&&parent){parent.selected.add(binding.line);await template(parent,binding.expression,parts.slice(1))}
        return
      }
      if(vue==='computed'&&arg){
        const inner=parts[0]==='value'?parts.slice(1):parts
        const getter=functionValue(s,arg)
        if(getter){
          s.selected.add(s.line(call.getStart()));if(ts.isIdentifier(arg)){s.selected.add(s.line(arg.getStart()));mark(s,call,'间接 computed')}else mark(s,call,'computed 依赖')
          s.add(getter.body)
          const rets:ts.Expression[]=[]
          if(ts.isBlock(getter.body)){
            const visit=(n:ts.Node)=>{if(n!==getter&&ts.isFunctionLike(n))return;if(ts.isReturnStatement(n)&&n.expression)rets.push(n.expression);ts.forEachChild(n,visit)}
            visit(getter.body)
          }else rets.push(getter.body)
          for(const r of rets)await follow(s,r,inner,templateRoot,ctx)
          await dependencies(s,getter.body,ctx)
        }else await follow(s,arg,inner,templateRoot,ctx)
        return
      }
      if(vue&&['ref','shallowRef','reactive','shallowReactive','customRef'].includes(vue)){
        const inner=parts[0]==='value'&&vue!=='reactive'&&vue!=='shallowReactive'?parts.slice(1):parts
        s.selected.add(s.line(call.getStart()))
        if(arg)await follow(s,arg,inner,templateRoot,ctx)
        return
      }
      if(vue==='toRef'){
        s.selected.add(s.line(call.getStart()));mark(s,call,'toRef')
        const a0=args[0],next=parts[0]==='value'?parts.slice(1):parts
        if(args[1]){
          const key=staticKey(s,args[1])
          if(key!==undefined&&a0)await follow(s,a0,[key,...next],templateRoot,ctx)
        }else if(a0){
          const getter=functionValue(s,a0)
          if(getter){
            if(ts.isBlock(getter.body)){
              const rets:ts.Expression[]=[]
              const visit=(n:ts.Node)=>{if(n!==getter&&ts.isFunctionLike(n))return;if(ts.isReturnStatement(n)&&n.expression)rets.push(n.expression);ts.forEachChild(n,visit)}
              visit(getter.body)
              for(const r of rets)await follow(s,r,next,templateRoot,ctx)
            }else await follow(s,getter.body,next,templateRoot,ctx)
          }else await follow(s,a0,next,templateRoot,ctx)
        }
        return
      }
      if(vue==='toRefs'||pinia==='storeToRefs'){
        s.selected.add(s.line(call.getStart()));mark(s,call,vue==='toRefs'?'toRefs':'storeToRefs')
        let next=parts
        if(next.length>=2&&next[1]==='value')next=[next[0],...next.slice(2)]
        else if(next[0]==='value')next=next.slice(1)
        if(args[0])await follow(s,args[0],next,templateRoot,ctx)
        return
      }
      if(vue==='inject'){
        const keyArg=args[0]?unwrap(args[0]):undefined
        const key=keyArg&&(ts.isStringLiteral(keyArg)||ts.isNoSubstitutionTemplateLiteral(keyArg))?keyArg.text:undefined
        if(key!==undefined){
          s.selected.add(s.line(call.getStart()));mark(s,call,`inject ${key}`)
          const binding=provider?.(s.path,key)
          if(binding){
            const parent=binding.path===s.path?s:await load(binding.path)
            if(parent){parent.selected.add(binding.line);mark(parent,binding.line,`inject ${key}`);await template(parent,binding.expression,parts)}
          }
          if(args[1]){s.selected.add(s.line(args[1].getStart()));mark(s,args[1],'默认值');await follow(s,args[1],parts,templateRoot,ctx)}
        }
        return
      }
      if(vue==='watch'||vue==='watchEffect'){
        const cl=s.line(call.getStart());s.selected.add(cl);mark(s,call,vue==='watch'?'watch 监听':'watchEffect 依赖')
        if(vue==='watch'&&args[0])await follow(s,args[0],parts,templateRoot,ctx)
        if(vue==='watchEffect'&&args[0])await dependencies(s,args[0],ctx)
        return
      }
      if(pinia==='defineStore'){
        await followDefineStore(s,call,parts,templateRoot,ctx);return
      }
      if(vue==='defineModel'){
        s.selected.add(s.line(call.getStart()));return
      }
      const decl=s.declaration(callee)
      if(decl&&ts.isFunctionDeclaration(decl)&&decl.body){await callFunction(s,call,s,decl,parts,templateRoot,ctx);return}
      if(decl&&ts.isVariableDeclaration(decl)&&decl.initializer){
        const init=unwrap(decl.initializer)
        if(ts.isArrowFunction(init)||ts.isFunctionExpression(init)){await callFunction(s,call,s,init,parts,templateRoot,ctx);return}
      }
      if(decl&&isImportDecl(decl)){
        const module=importModule(decl),name=importName(decl)
        if(module&&name){
          const path=resolve(s.path,module),entry=path&&await load(path)
          if(entry){
            const exp=await findExport(entry,name)
            if(exp){
              const {target}=exp
              s.add(decl)
              if(exp.fn){target.selected.add(target.line(exp.fn.getStart()));await callFunction(s,call,target,exp.fn,parts,templateRoot,ctx);return}
              if(ts.isVariableDeclaration(exp.decl)&&exp.decl.initializer){
                target.selected.add(target.line(exp.decl.getStart()))
                const init=unwrap(exp.decl.initializer)
                if(ts.isArrowFunction(init)||ts.isFunctionExpression(init)){await callFunction(s,call,target,init,parts,templateRoot,ctx);return}
                if(ts.isCallExpression(init)&&ts.isIdentifier(init.expression)&&callApiName(target,init.expression,'pinia')==='defineStore'){
                  s.selected.add(s.line(callee.getStart()));mark(s,call,'Pinia 使用 store');await followDefineStore(target,init,parts,templateRoot,ctx);return
                }
                await follow(target,init,parts,templateRoot,ctx);return
              }
            }
          }
        }
      }
    }
    if(handledRequest)return
    if(ts.isPropertyAccessExpression(callee)&&callee.name.text==='$patch'){
      const target=callee.expression,p=pathOf(s,target),arg=args[0]
      if(p&&ts.isIdentifier(p.root)&&p.root.text==='store'){
        s.selected.add(s.line(call.getStart()));mark(s,call,'Pinia $patch')
        if(arg)await follow(s,arg,parts,templateRoot,ctx)
      }
    }
  }
  function functionValue(s:Script,arg:ts.Expression):Fn|undefined{
    const a=unwrap(arg)
    if((ts.isArrowFunction(a)||ts.isFunctionExpression(a))&&a.body)return a as Fn
    if(ts.isIdentifier(a)){
      const d=s.declaration(a)
      if(d&&ts.isVariableDeclaration(d)&&d.initializer){const i=unwrap(d.initializer);if((ts.isArrowFunction(i)||ts.isFunctionExpression(i))&&i.body)return i as Fn}
      if(d&&ts.isFunctionDeclaration(d)&&d.body)return d as Fn
    }
  }
  function bindParams(fn:ts.FunctionLikeDeclaration,call:ts.CallExpression,targetS:Script,callerS:Script,callerCtx:Context){
    const env=new Map<ts.Declaration,Binding>()
    fn.parameters.forEach((p,i)=>{
      const arg=call.arguments[i]
      if(ts.isIdentifier(p.name)){
        if(arg)env.set(p,{kind:'value',s:callerS,expr:arg,ctx:callerCtx,scope:callerCtx.scope})
        else if(p.initializer)env.set(p,{kind:'value',s:targetS,expr:p.initializer,ctx:{env:new Map(),scope:callerCtx.scope},scope:callerCtx.scope})
      }else if(ts.isObjectBindingPattern(p.name)&&arg){
        for(const e of p.name.elements)if(!ts.isOmittedExpression(e)&&ts.isIdentifier(e.name)){
          const keyNode=e.propertyName??e.name
          const key=ts.isIdentifier(keyNode)||ts.isStringLiteral(keyNode)?keyNode.text:undefined
          if(key)env.set(e,{kind:'value',s:callerS,expr:arg,prefix:[key],ctx:callerCtx,scope:callerCtx.scope})
        }
      }
    })
    return env
  }
  function returnExpressions(body:ts.Block){
    const rets:ts.ReturnStatement[]=[]
    const visit=(n:ts.Node)=>{if(n!==body&&ts.isFunctionLike(n))return;if(ts.isReturnStatement(n))rets.push(n);ts.forEachChild(n,visit)}
    visit(body);return rets
  }
  async function callFunction(callerS:Script,call:ts.CallExpression,targetS:Script,fn:ts.FunctionLikeDeclaration,parts:string[],templateRoot:number|undefined,ctx:Context){
    const cl=callerS.line(call.getStart());callerS.selected.add(cl);mark(callerS,call,'函数实参')
    targetS.selected.add(targetS.line(fn.getStart()))
    const scope=ctx.scope+'|f'+callerS.path+':'+call.getStart()
    const fctx:Context={env:bindParams(fn,call,targetS,callerS,ctx),scope}
    if(!fn.body)return
    if(!ts.isBlock(fn.body)){
      mark(targetS,fn.body,'函数返回')
      await follow(targetS,fn.body,parts,templateRoot,fctx);return
    }
    for(const r of returnExpressions(fn.body))if(r.expression){
      targetS.selected.add(targetS.line(r.getStart()));mark(targetS,r,'函数返回')
      await follow(targetS,r.expression,parts,templateRoot,fctx)
    }
  }
  function propName(p:ts.ObjectLiteralElementLike){
    if(!('name' in p)||!p.name)return
    if(ts.isIdentifier(p.name)||ts.isStringLiteral(p.name)||ts.isNumericLiteral(p.name))return p.name.text
    if(ts.isComputedPropertyName(p.name)){const e=unwrap(p.name.expression);if(ts.isStringLiteral(e)||ts.isNoSubstitutionTemplateLiteral(e))return e.text}
  }
  function firstReturnExpr(body:ts.Block){
    const r=returnExpressions(body)[0]
    return r?.expression
  }
  async function followDefineStore(s:Script,call:ts.CallExpression,parts:string[],templateRoot:number|undefined,ctx:Context){
    const args=call.arguments,def=args[1]?unwrap(args[1]):undefined
    s.selected.add(s.line(call.getStart()));mark(s,call,'Pinia defineStore')
    let persist:ts.ObjectLiteralElementLike|undefined
    if(def&&ts.isObjectLiteralExpression(def))persist=def.properties.find(p=>propName(p)==='persist')
    const opt=args[2]&&ts.isObjectLiteralExpression(unwrap(args[2]))?unwrap(args[2]) as ts.ObjectLiteralExpression:undefined
    if(opt)persist=opt.properties.find(p=>propName(p)==='persist')??persist
    function markPersist(field?:string){
      if(!persist||!ts.isPropertyAssignment(persist))return
      const pl=s.line(persist.getStart());s.selected.add(pl);mark(s,persist,`Pinia 持久化`)
      const val=unwrap(persist.initializer)
      if(field&&ts.isObjectLiteralExpression(val)){
        const paths=val.properties.find(p=>propName(p)==='paths')
        if(paths&&ts.isPropertyAssignment(paths)&&ts.isArrayLiteralExpression(unwrap(paths.initializer))){
          const arr=unwrap(paths.initializer) as ts.ArrayLiteralExpression
          if(arr.elements.some(e=>ts.isStringLiteralLike(unwrap(e as ts.Expression))&&(unwrap(e as ts.Expression) as ts.StringLiteral).text===field))mark(s,paths,`持久化字段 ${field}`)
        }else mark(s,persist,`持久化字段 ${field}`)
      }
    }
    if(def&&(ts.isArrowFunction(def)||ts.isFunctionExpression(def))){
      mark(s,call,'Pinia setup store')
      s.selected.add(s.line(def.getStart()))
      markPersist(parts[0])
      const fctx:Context={env:new Map(),scope:ctx.scope+'|store'+call.pos}
      if(!ts.isBlock(def.body)){await follow(s,def.body,parts,templateRoot,fctx)}
      else for(const r of returnExpressions(def.body))if(r.expression){s.selected.add(s.line(r.getStart()));await follow(s,r.expression,parts,templateRoot,fctx)}
      return
    }
    if(!def||!ts.isObjectLiteralExpression(def))return
    mark(s,call,'Pinia options store')
    const stateProp=def.properties.find(p=>propName(p)==='state'),gettersProp=def.properties.find(p=>propName(p)==='getters'),actionsProp=def.properties.find(p=>propName(p)==='actions')
    function stateExpr():ts.Expression|undefined{
      if(!stateProp)return
      if(ts.isPropertyAssignment(stateProp)){
        const f=unwrap(stateProp.initializer)
        if(ts.isArrowFunction(f)||ts.isFunctionExpression(f)){return !ts.isBlock(f.body)?f.body:firstReturnExpr(f.body)}
      }else if(ts.isMethodDeclaration(stateProp)&&stateProp.body)return firstReturnExpr(stateProp.body)
    }
    function findFn(p:ts.ObjectLiteralElementLike):ts.FunctionLikeDeclaration|undefined{
      if(ts.isPropertyAssignment(p)){const f=unwrap(p.initializer);if(ts.isArrowFunction(f)||ts.isFunctionExpression(f))return f}
      if(ts.isMethodDeclaration(p))return p
    }
    const actionsObj=actionsProp&&ts.isPropertyAssignment(actionsProp)&&ts.isObjectLiteralExpression(unwrap(actionsProp.initializer))?unwrap(actionsProp.initializer) as ts.ObjectLiteralExpression:undefined
    const gettersObj=gettersProp&&ts.isPropertyAssignment(gettersProp)&&ts.isObjectLiteralExpression(unwrap(gettersProp.initializer))?unwrap(gettersProp.initializer) as ts.ObjectLiteralExpression:undefined
    async function traceState(field:string,rest:string[],curCtx:Context,tr:number|undefined){
      if(stateProp){s.selected.add(s.line(stateProp.getStart()));mark(s,stateProp,`Pinia state ${field}`)}
      const se=stateExpr();if(se)await follow(s,se,[field,...rest],tr,curCtx)
      if(actionsObj)for(const p of actionsObj.properties){
        const name=propName(p);const fn=findFn(p);if(!name||!fn||!fn.body)continue
        const actionLine=s.line(p.getStart())
        const pending:{expr:ts.Expression;after:string[]}[]=[]
        const visit=(n:ts.Node)=>{
          if(n!==fn&&ts.isFunctionLike(n))return
          if(ts.isBinaryExpression(n)&&n.operatorToken.kind>=ts.SyntaxKind.FirstAssignment&&n.operatorToken.kind<=ts.SyntaxKind.LastAssignment){
            const pth=pathOf(s,n.left)
            if(pth&&pth.root.kind===ts.SyntaxKind.ThisKeyword){
              const mem=normalizePath(pth.members)
              if(mem[0]===field&&matchPath(mem.slice(1),rest)){
                s.context(n);s.writes.set(n.getStart(),{line:s.line(n.getStart()),text:n.getText().split('\n')[0]})
                s.selected.add(actionLine);mark(s,actionLine,`Pinia action ${name}`);mark(s,n,`Pinia action ${name}`)
                const after=rest.slice(Math.min(Math.max(mem.length-1,0),rest.length))
                pending.push({expr:n.right,after})
              }
            }
          }else if((ts.isPostfixUnaryExpression(n)||ts.isPrefixUnaryExpression(n))&&(n.operator===ts.SyntaxKind.PlusPlusToken||n.operator===ts.SyntaxKind.MinusMinusToken)){
            const pth=pathOf(s,n.operand)
            if(pth&&pth.root.kind===ts.SyntaxKind.ThisKeyword){
              const mem=normalizePath(pth.members)
              if(mem[0]===field&&matchPath(mem.slice(1),rest)){
                s.context(n);s.writes.set(n.getStart(),{line:s.line(n.getStart()),text:n.getText().split('\n')[0]})
                s.selected.add(actionLine);mark(s,actionLine,`Pinia action ${name}`);mark(s,n,`Pinia action ${name}`)
              }
            }
          }else if(ts.isCallExpression(n)){
            const c=unwrap(n.expression)
            if(ts.isPropertyAccessExpression(c)){
              const m=c.name.text,recv=pathOf(s,c.expression),mem=recv&&recv.root.kind===ts.SyntaxKind.ThisKeyword?normalizePath(recv.members):undefined
              if(m==='$patch'&&mem){
                const a=n.arguments[0]&&unwrap(n.arguments[0])
                if(a&&ts.isObjectLiteralExpression(a)&&field){
                  const prop=a.properties.find(p=>propName(p)===field)
                  if(prop){s.context(n);s.writes.set(n.getStart(),{line:s.line(n.getStart()),text:n.getText().split('\n')[0]});mark(s,n,'Pinia $patch');mark(s,actionLine,`Pinia action ${name}`);s.selected.add(actionLine);if(ts.isPropertyAssignment(prop))pending.push({expr:prop.initializer,after:rest})}
                }}
              if(MUTATING.has(m)&&mem&&mem[0]===field&&matchPath(mem.slice(1),rest)){
                s.context(n);s.writes.set(n.getStart(),{line:s.line(n.getStart()),text:n.getText().split('\n')[0]})
                s.selected.add(actionLine);mark(s,actionLine,`Pinia action ${name}`);mark(s,n,`集合变更 ${m}`)
                for(const a of n.arguments)pending.push({expr:a,after:rest})
              }
            }
          }
          ts.forEachChild(n,visit)
        }
        visit(fn.body)
        for(const x of pending)await follow(s,x.expr,x.after,tr,curCtx)
      }
    }
    const stateTrace=(curCtx:Context)=>({
      trace:async(nameParts:string[],inner:Context,tr?:number)=>{
        const field=nameParts[0]
        if(!field){const se=stateExpr();if(se)await follow(s,se,inner?nameParts.slice(1):nameParts,tr??templateRoot,inner??curCtx);return}
        await traceState(field,nameParts.slice(1),inner??curCtx,tr??templateRoot)
      }
    })
    const key=parts[0]
    if(key===undefined){const se=stateExpr();if(se)await follow(s,se,parts,templateRoot,ctx);markPersist();return}
    const getter=gettersObj?.properties.find(p=>propName(p)===key)
    if(getter){
      const fn=findFn(getter);const gl=s.line(getter.getStart());s.selected.add(gl);mark(s,getter,`Pinia getter ${key}`)
      if(fn){
        const env=new Map(ctx.env)
        const param=fn.parameters[0]
        if(param&&ts.isIdentifier(param.name)){
          const pd=s.declaration(param.name)??param
          env.set(pd as ts.Declaration,{kind:'custom',id:`store:${call.pos}:${key}`,run:async(ps,ic,tr)=>{
            const fld=ps[0]??key;if(!ps.length){const se=stateExpr();if(se)await follow(s,se,[],tr??templateRoot,ic);return}
            await traceState(fld,ps.slice(1),ic,tr??templateRoot)
          }})
        }
        const gctx:Context={env,scope:ctx.scope+'|getter'+call.pos,self:stateTrace(ctx)}
        if(fn.body){
          if(!ts.isBlock(fn.body))await follow(s,fn.body,parts.slice(1),templateRoot,gctx)
          else for(const r of returnExpressions(fn.body))if(r.expression)await follow(s,r.expression,parts.slice(1),templateRoot,gctx)
          await dependencies(s,fn.body,gctx)
        }
      }
      markPersist(key);return
    }
    const action=actionsObj?.properties.find(p=>propName(p)===key)
    if(action){
      const fn=findFn(action);const al=s.line(action.getStart());s.selected.add(al);mark(s,action,`Pinia action ${key}`)
      if(fn&&fn.body){
        const todo:{field:string;rest:string[]}[]=[]
        const visit=(n:ts.Node)=>{
          if(n!==fn&&ts.isFunctionLike(n))return
          if(ts.isBinaryExpression(n)&&n.operatorToken.kind===ts.SyntaxKind.EqualsToken){
            const p=pathOf(s,n.left);if(p&&p.root.kind===ts.SyntaxKind.ThisKeyword){const m=normalizePath(p.members);if(m[0])todo.push({field:m[0],rest:m.slice(1)})}
          }
          ts.forEachChild(n,visit)
        }
        visit(fn.body)
        for(const x of todo)await traceState(x.field,x.rest,ctx,templateRoot)
      }
      markPersist(key);return
    }
    await traceState(key,parts.slice(1),ctx,templateRoot)
    markPersist(key)
  }

  const s=await load(origin.path)
  if(!s)return []
  const pos=origin.offset-s.base
  if(pos>=0&&pos<s.file.end){
    let target:ts.Identifier|undefined
    function find(n:ts.Node){
      if(pos<n.getStart()||pos>=n.end)return
      if(ts.isIdentifier(n))target=n
      else ts.forEachChild(n,find)
    }
    find(s.file)
    if(target){
      let access:ts.Expression=target
      while(ts.isPropertyAccessExpression(access.parent)&&access.parent.expression===access)access=access.parent
      while(ts.isElementAccessExpression(access.parent)&&access.parent.expression===access&&staticKey(s,access.parent.argumentExpression)!==undefined)access=access.parent
      if(!ts.isElementAccessExpression(access.parent))await follow(s,access,[],undefined,rootCtx)
    }
  }else{
    const expression=templateAccess(s,origin.offset)
    if(expression&&expression.expression.split('.').includes(origin.expression.split('.').at(-1)!))await template(s,expression.binding)
  }
  if(usage){
    const child=await load(usage.path)
    if(child){
      const propReads=(n:ts.Node)=>{
        if(ts.isPropertyAccessExpression(n)&&n.name.text===usage.prop&&ts.isIdentifier(n.expression)){
          const decl=child.declaration(n.expression)
          if(decl&&ts.isVariableDeclaration(decl)&&decl.initializer&&ts.isCallExpression(decl.initializer)&&decl.initializer.expression.getText()==='defineProps')child.context(n)
        }
        ts.forEachChild(n,propReads)
      }
      propReads(child.file)
    }
  }
  // 写入本身优先，剩余行留给触发它的局部调用链、守卫和生命周期。
  function triggers(s:Script){
    if(!s.writes.size||s.selected.size>=120)return
    const calls=new Map<ts.Declaration,ts.CallExpression[]>(),queue:ts.Node[]=[]
    const visited=new Set<ts.Node>()
    function collect(n:ts.Node){
      if((ts.isBinaryExpression(n)||ts.isCallExpression(n)||ts.isPrefixUnaryExpression(n)||ts.isPostfixUnaryExpression(n))&&s.writes.has(n.getStart()))queue.push(n)
      if(ts.isCallExpression(n)){
        const refs:ts.Expression[]=[n.expression]
        const api=ts.isIdentifier(n.expression)?callApiName(s,n.expression,'vue'):undefined
        if(api&&['onMounted','onActivated','onBeforeMount','watch','watchEffect'].includes(api)){
          const callback=n.arguments[api==='watch'?1:0]
          if(callback)refs.push(callback)
        }
        for(const ref of refs)if(ts.isIdentifier(ref)){
          const decl=s.declaration(ref)
          if(decl){const list=calls.get(decl)??[];list.push(n);calls.set(decl,list)}
        }
      }
      ts.forEachChild(n,collect)
    }
    collect(s.file)
    for(const node of queue){
      if(s.selected.size>=120)break
      let fn=node.parent
      while(fn&&!ts.isFunctionLike(fn))fn=fn.parent
      if(!fn)continue
      if(!visited.has(fn)){
        visited.add(fn)
        const decl=ts.isFunctionDeclaration(fn)?fn:ts.isVariableDeclaration(fn.parent)?fn.parent:undefined
        if(decl){
          for(const caller of calls.get(decl)??[]){
            s.context(caller);mark(s,caller,'调用写入路径');queue.push(caller)
          }
        }else if(ts.isCallExpression(fn.parent))s.selected.add(s.line(fn.parent.getStart()))
      }
      // 只补到实际写入或调用所在的语句，含前置返回、异常分类和去重键。
      for(let child=node;child!==fn;child=child.parent){
        const block=child.parent
        if(ts.isCatchClause(block)){s.selected.add(s.line(block.getStart()));s.add(block.parent.tryBlock)}
        if(ts.isIfStatement(block))s.add(block.expression)
        if(!ts.isBlock(block))continue
        for(const before of block.statements){
          if(before===child)break
          if(ts.isIfStatement(before)||ts.isVariableStatement(before)||ts.isExpressionStatement(before))s.add(before)
        }
      }
    }
  }
  return [...scripts.values()].flatMap(item=>{
    if(!item?.selected.size&&!item?.transforms.size)return []
    triggers(item)
    const writes=[...item.writes.values()].sort((a,b)=>a.line-b.line)
    const lines=[...new Set([...writes.map(w=>w.line),...item.selected])].slice(0,120).sort((a,b)=>a-b)
    const transforms:[ValueTransform,string][]=[]
    for(const [line,labels] of item.transforms)for(const label of labels)transforms.push([{line,label},label])
    transforms.sort((a,b)=>a[0].line-b[0].line||a[1].localeCompare(b[1]))
    const row:{path:string;lines:number[];writes:Write[];transforms?:ValueTransform[]}={path:item.path,lines,writes:writes.filter(w=>lines.includes(w.line))}
    if(transforms.length)row.transforms=transforms.slice(0,120).map(x=>x[0])
    return [row]
  })
}
