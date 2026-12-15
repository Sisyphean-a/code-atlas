import ts from 'typescript'
import { parse, NodeTypes } from '@vue/compiler-dom'

export type Anchor = { uri: string; offset: number }

export function traceIntent(source:string,offset:number){
  const root=parse(source,{parseMode:'sfc',onError:()=>{}})
  function visit(nodes:typeof root.children):string|undefined{
    for(const node of nodes){
      if(node.type!==NodeTypes.ELEMENT||offset<node.loc.start.offset||offset>=node.loc.end.offset)continue
      for(const prop of node.props){
        if(prop.type!==NodeTypes.DIRECTIVE||!prop.exp)continue
        const loc=prop.exp.loc
        if(offset<loc.start.offset||offset>=loc.end.offset)continue
        if(prop.name==='on')return '执行流程'
        if(prop.name==='if'||prop.name==='else-if'||prop.name==='show')return '显示条件'
        if(prop.name==='bind'&&prop.arg?.type===NodeTypes.SIMPLE_EXPRESSION&&prop.arg.content==='disabled')return '禁用条件'
        if(prop.name==='model')return '表单读写'
      }
      return visit(node.children)
    }
  }
  return visit(root.children)??'数据来源'
}

// 只沿实际解构调用和直接返回的字段寻找实现，不跨模块猜同名函数。
export function handlerInfo(code:string,field:string,vue=true){
  const script=!vue?undefined:parse(code,{parseMode:'sfc',onError:()=>{}}).children.find(n=>n.type===NodeTypes.ELEMENT&&n.tag==='script'&&n.props.some(p=>p.name==='setup'))
  const body=script?.type===NodeTypes.ELEMENT?script.children[0]?.loc:undefined
  const base=body?.start.offset??0
  const file=ts.createSourceFile('source.ts',body?.source??code,ts.ScriptTarget.Latest,true)
  const nodes=(block:ts.SourceFile|ts.Block)=>block.statements.flatMap((st):ts.Node[]=>ts.isVariableStatement(st)?[...st.declarationList.declarations]:[st])
  const top=nodes(file)
  function find(list:ts.Node[],name:string){
    for(const n of list){
      if(ts.isFunctionDeclaration(n)&&n.name?.text===name&&n.body)return {name:n.name,body:n.body}
      if(ts.isVariableDeclaration(n)&&ts.isIdentifier(n.name)&&n.name.text===name&&n.initializer&&(ts.isArrowFunction(n.initializer)||ts.isFunctionExpression(n.initializer)))return {name:n.name,body:n.initializer.body}
    }
  }
  function describe(fn:NonNullable<ReturnType<typeof find>>){
    const calls:{name:string;offset:number}[]=[]
    function visit(n:ts.Node){
      if(ts.isFunctionLike(n))return
      if(ts.isCallExpression(n))calls.push({name:n.expression.getText(file),offset:base+n.expression.getStart(file)})
      ts.forEachChild(n,visit)
    }
    visit(fn.body)
    return {offset:base+fn.name.getStart(file),calls}
  }
  {
    const local=find(top,field)
    if(local)return {handler:describe(local)}
  }
  for(const n of top){
    if(ts.isVariableDeclaration(n)&&ts.isObjectBindingPattern(n.name)&&n.initializer&&ts.isCallExpression(n.initializer)){
      const item=n.name.elements.find(x=>x.name.getText(file)===field)
      if(item&&ts.isIdentifier(n.initializer.expression))return {next:{field:item.propertyName?.getText(file)??field,offset:base+n.initializer.expression.getStart(file)}}
    }
  }
}

// 仅在当前函数的直接调用里收集成员位置，交由语言服务解析具体声明。
export function functionCalls(code:string,offset:number){
  const file=ts.createSourceFile('source.ts',code,ts.ScriptTarget.Latest,true)
  const members:number[]=[]
  let range:{start:number;end:number}|undefined
  function inside(n:ts.Node){
    if(ts.isFunctionLike(n))return
    if(ts.isCallExpression(n)&&ts.isPropertyAccessExpression(n.expression))members.push(n.expression.name.getStart(file))
    ts.forEachChild(n,inside)
  }
  function visit(n:ts.Node){
    if(offset<n.getStart(file)||offset>=n.end)return
    const fn=ts.isVariableDeclaration(n)?n.initializer:n
    if(fn&&(ts.isFunctionDeclaration(fn)||ts.isMethodDeclaration(fn)||ts.isArrowFunction(fn)||ts.isFunctionExpression(fn))&&fn.body&&offset<=fn.body.getStart(file)){
      range={start:n.getStart(file),end:fn.body.end}
      inside(fn.body);return
    }
    ts.forEachChild(n,visit)
  }
  visit(file)
  return {range,members}
}

export function returnedHandler(code:string,offset:number,field:string){
  const file=ts.createSourceFile('source.ts',code,ts.ScriptTarget.Latest,true)
  for(const st of file.statements){
    const fn=ts.isFunctionDeclaration(st)?st:ts.isVariableStatement(st)?st.declarationList.declarations.find(d=>d.name.getStart(file)<=offset&&offset<d.name.end)?.initializer:undefined
    if(!fn||!(ts.isFunctionDeclaration(fn)||ts.isFunctionExpression(fn)||ts.isArrowFunction(fn))||!fn.body||!ts.isBlock(fn.body)||offset<st.getStart(file)||offset>=fn.body.getStart(file))continue
    const returns=fn.body.statements.filter(ts.isReturnStatement)
    const obj=returns[0]?.expression
    if(returns.length!==1||!obj||!ts.isObjectLiteralExpression(obj))continue
    const prop=obj.properties.find(p=>p.name?.getText(file)===field)
    if(!prop||obj.properties.slice(obj.properties.indexOf(prop)+1).some(ts.isSpreadAssignment))continue
    const name=ts.isShorthandPropertyAssignment(prop)?field:ts.isPropertyAssignment(prop)&&ts.isIdentifier(prop.initializer)?prop.initializer.text:undefined
    if(!name)continue
    const start=fn.body.getStart(file)+1
    const inner=code.slice(start,fn.body.end-1)
    const result=handlerInfo(inner,name,false)
    if(result?.next)return {next:{...result.next,offset:start+result.next.offset}}
    if(result?.handler)return {handler:{offset:start+result.handler.offset,calls:result.handler.calls.map(c=>({...c,offset:start+c.offset}))}}
  }
}

export type Finding = Anchor & { text: string; kind: 'path'|'rule'|'value'|'unknown'; scene?: string; value?: string; guards?: string[]; binding?: string }

// 只扩展简单插值内的光标，同行多个表达式时不猜测相邻的变量。
export function interpolation(line:string,column:number){
  for(const m of line.matchAll(/\{\{\s*([A-Za-z_$][\w$]*)\s*\}\}/g)){
    if(column>=m.index! && column<=m.index!+m[0].length)return m.index!+m[0].indexOf(m[1])
  }
}

export function groupFindings(rows:Finding[]){
  const scenes=new Map<string,Finding[]>(),other:Finding[]=[],path:Finding[]=[],checks:Finding[]=[]
  for(const r of rows){
    if(r.kind==='value' && r.scene){
      const values=scenes.get(r.scene)??[]
      values.push(r);scenes.set(r.scene,values)
    }else if(r.kind==='path')path.push(r)
    else if(r.kind==='rule')checks.push(r)
    else other.push(r)
  }
  return {scenes,other,path,checks}
}
export type Binding = { imported: string; tag: number; field: string; offset: number; conditions: string[] }
const camel = (s: string) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase())
const syntax = (source: string) => ts.createSourceFile('input.ts', source, ts.ScriptTarget.Latest, true)

// 只取已静态导入的组件。标签位置用来向语言服务核实实际定义。
export function bindings(source: string, prop: string): Binding[] {
  const tree = parse(source, {parseMode:'sfc'})
  const imports = new Map<string, string>()
  const found: Binding[] = []
  for (const block of tree.children) {
    if (block.type !== NodeTypes.ELEMENT || block.tag !== 'script') continue
    for (const c of block.children) if (c.type === NodeTypes.TEXT) {
      for (const stmt of syntax(c.content).statements) {
        if (ts.isImportDeclaration(stmt) && stmt.importClause?.name && ts.isStringLiteral(stmt.moduleSpecifier)) {
          imports.set(stmt.importClause.name.text,stmt.moduleSpecifier.text)
        }
      }
    }
  }
  function visit(children: typeof tree.children, inherited: string[]) {
    let excluded: string[] = []
    for(const el of children) {
      if(el.type!==NodeTypes.ELEMENT)continue
      const dirs=el.props.filter(p=>p.type===NodeTypes.DIRECTIVE)
      const branch=dirs.find(d=>['if','else-if','else'].includes(d.name))
      if(!branch || branch.name==='if')excluded=[]
      const test=branch?.exp?.loc.source
      const conditions=[...inherited,...excluded,...(test?[test]:[])]
      if(test)excluded.push('!('+test+')')
      const tag=camel(el.tag)
      const imported=imports.get(tag)??imports.get(tag.charAt(0).toUpperCase()+tag.slice(1))
      for(const dir of dirs){
        if(!imported||dir.name!=='bind'||!dir.exp||dir.arg?.type!==NodeTypes.SIMPLE_EXPRESSION||!dir.arg.isStatic||camel(dir.arg.content)!==prop)continue
        const field=dir.exp.loc.source.trim()
        if(!/^[\w$]+(?:\.[\w$]+)*$/.test(field))continue
        found.push({imported,tag:el.loc.start.offset+1,field,offset:dir.exp.loc.start.offset+dir.exp.loc.source.lastIndexOf(field.split('.').at(-1)!),conditions})
      }
      visit(el.children,conditions)
    }
  }
  for(const el of tree.children)if(el.type===NodeTypes.ELEMENT&&el.tag==='template')visit(el.children,[])
  return found
}

function all<T extends ts.Node>(root: ts.Node, is: (n:ts.Node)=>n is T):T[]{
  const result:T[]=[]
  function walk(n:ts.Node){if(is(n))result.push(n);ts.forEachChild(n,walk)}
  walk(root);return result
}
function unwrap(n:ts.Expression):ts.Expression {
  while(ts.isAsExpression(n)||ts.isParenthesizedExpression(n)||ts.isSatisfiesExpression(n))n=n.expression
  return n
}

// 只沿本次引用命中的赋值表达式展开，不在全局按字段名猜测来源。
// 当前插值所在元素的正向布尔条件。遇到取反、析取等不能证明的表达式不缩小范围。
// 先区分当前组件声明的计算属性和由父组件提供的属性。
export function localComputed(uri:string, source:string, name:string){
  const block=parse(source,{parseMode:'sfc'}).children.find(n=>n.type===NodeTypes.ELEMENT&&n.tag==='script'&&n.props.some(p=>p.name==='setup'))
  if(!block||block.type!==NodeTypes.ELEMENT)return
  const body=block.children.find(n=>n.type===NodeTypes.TEXT)
  if(!body||body.type!==NodeTypes.TEXT)return
  const base=body.loc.start.offset,file=syntax(body.loc.source)
  const imports=file.statements.filter(ts.isImportDeclaration).flatMap(s=>{
    const bindings=s.importClause?.namedBindings
    if(!bindings||!ts.isNamedImports(bindings)||!ts.isStringLiteral(s.moduleSpecifier))return []
    return bindings.elements.map(i=>({local:i.name.text,original:(i.propertyName??i.name).text,from:s.moduleSpecifier.getText().slice(1,-1)}))
  })
  const decl=file.statements.filter(ts.isVariableStatement).flatMap(s=>[...s.declarationList.declarations]).find(d=>ts.isIdentifier(d.name)&&d.name.text===name)
  const init=decl?.initializer
  if(!decl||!init||!ts.isCallExpression(init)||!imports.some(i=>i.from==='vue'&&i.original==='computed'&&i.local===init.expression.getText()))return
  const rows:Finding[]=[{uri,offset:base+decl.name.getStart(),kind:'path',text:'本地计算属性 · '+name}]
  const getter=init.arguments[0]
  if(!getter||!ts.isArrowFunction(getter)||ts.isBlock(getter.body))return {rows}
  let expr=unwrap(getter.body)
  if(ts.isBinaryExpression(expr)&&expr.operatorToken.kind===ts.SyntaxKind.QuestionQuestionToken){
    const right=unwrap(expr.right)
    if(ts.isStringLiteralLike(right))rows.push({uri,offset:base+right.getStart(),kind:'value',scene:'默认文案',value:right.text,text:right.text,guards:['仅当左侧为 null 或 undefined']})
    expr=unwrap(expr.left)
  }
  if(!ts.isCallExpression(expr)||!ts.isIdentifier(expr.expression)){
    rows.push({uri,offset:base+expr.getStart(),kind:'unknown',text:expr.getText()});return {rows}
  }
  const callee=expr.expression
  rows.push({uri,offset:base+callee.getStart(),kind:'path',text:'调用 '+callee.text})
  const args=expr.arguments.map(arg=>({uri,offset:base+arg.getStart(),text:arg.getText()}))
  for(const [i,arg] of args.entries())rows.push({...arg,kind:'path',text:'参数 '+(i+1)+' · '+arg.text})
  const imported=imports.find(i=>i.local===callee.text)
  return {rows,call:{name:imported?.original??callee.text,module:imported?.from,position:base+callee.getStart(),args}}
}

// 只接受实际导出且有函数体的具名声明；重导出仍交由语言服务解析。
export function exportedFunction(source:string,name:string){
  const matches=syntax(source).statements.filter(ts.isFunctionDeclaration).filter(fn=>
    fn.name?.text===name && fn.body && fn.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)
      && !fn.modifiers.some(m=>m.kind===ts.SyntaxKind.DefaultKeyword))
  return matches.length===1?matches[0].name?.getStart():undefined
}

// 仅识别可证明的 list.find(item => item.key === selected)?.label，不凭函数名猜测。
export function lookupResult(uri:string,source:string,at:number,name:string,args:Array<Anchor & {text:string}>):Finding|undefined{
  const fn=syntax(source).statements.filter(ts.isFunctionDeclaration).find(f=>f.name?.text===name&&f.name.getStart()<=at&&at<f.name.end)
  if(!fn?.body||fn.body.statements.length!==1||fn.parameters.length!==2||args.length!==2)return
  const statement=fn.body.statements[0]
  if(!ts.isReturnStatement(statement)||!statement.expression)return
  const output=unwrap(statement.expression)
  if(!ts.isPropertyAccessExpression(output)||!output.questionDotToken||!ts.isCallExpression(output.expression))return
  const call=output.expression,find=call.expression,cb=call.arguments[0]
  if(!ts.isPropertyAccessExpression(find)||find.name.text!=='find'||find.expression.getText()!==fn.parameters[0].name.getText()||!cb||!ts.isArrowFunction(cb)||cb.parameters.length!==1)return
  const predicate=cb.body
  if(!ts.isBinaryExpression(predicate)||predicate.operatorToken.kind!==ts.SyntaxKind.EqualsEqualsEqualsToken||!ts.isPropertyAccessExpression(predicate.left))return
  const key=predicate.left
  if(key.expression.getText()!==cb.parameters[0].name.getText()||predicate.right.getText()!==fn.parameters[1].name.getText()||predicate.right.getText()===cb.parameters[0].name.getText())return
  const value=args[0].text+' → '+output.name.text
  return {uri,offset:output.name.getStart(),kind:'value',scene:'查找结果',value,text:value,guards:['取首个 '+key.name.text+' === '+args[1].text+' 的选项',output.getText()]}
}

export function requiredProps(source:string, offset:number):string[]{
  const tree=parse(source,{parseMode:'sfc'})
  const names:string[]=[]
  function walk(children:typeof tree.children){
    for(const n of children){
      if(n.type!==NodeTypes.ELEMENT||n.loc.start.offset>offset||offset>=n.loc.end.offset)continue
      for(const p of n.props){
        if(p.type!==NodeTypes.DIRECTIVE||!['if','else-if'].includes(p.name)||!p.exp)continue
        const statement=syntax(p.exp.loc.source).statements[0]
        function collect(e:ts.Expression){
          if(ts.isIdentifier(e))names.push(e.text)
          else if(ts.isBinaryExpression(e)&&e.operatorToken.kind===ts.SyntaxKind.AmpersandAmpersandToken){collect(e.left);collect(e.right)}
        }
        if(statement&&ts.isExpressionStatement(statement))collect(statement.expression)
      }
      walk(n.children)
    }
  }
  walk(tree.children)
  return names
}

function method(e:ts.Expression,name:string){
  if(ts.isCallExpression(e)&&ts.isPropertyAccessExpression(e.expression)&&e.expression.name.text===name)return e.expression.expression
}

function equalitySet(e:ts.Expression,owner:string):{key:string;values:string[]}|undefined{
  e=unwrap(e)
  if(!ts.isBinaryExpression(e))return
  if(e.operatorToken.kind===ts.SyntaxKind.BarBarToken){
    const a=equalitySet(e.left,owner),b=equalitySet(e.right,owner)
    if(a&&b&&a.key===b.key)return {key:a.key,values:[...a.values,...b.values]}
  }
  if(e.operatorToken.kind===ts.SyntaxKind.EqualsEqualsEqualsToken&&ts.isPropertyAccessExpression(e.left)&&e.left.expression.getText()===owner&&ts.isStringLiteral(e.right)){
    return {key:e.left.name.text,values:[e.right.text]}
  }
}

export type Collection = {position:number;field:string;property:string;gate?:{key:string;values:string[]};steps:Finding[]}

// 仅追踪 computed 中的数组取值，保持 Vue 原文偏移以便查询字段引用。
export function collectionSource(uri:string,source:string,b:Binding,required:string[]):Collection|undefined{
  const tree=parse(source,{parseMode:'sfc'})
  const block=tree.children.find(n=>n.type===NodeTypes.ELEMENT&&n.tag==='script'&&n.props.some(p=>p.name==='setup'))
  if(!block||block.type!==NodeTypes.ELEMENT)return
  const body=block.children.find(n=>n.type===NodeTypes.TEXT)
  if(!body||body.type!==NodeTypes.TEXT)return
  const base=body.loc.start.offset,file=syntax(body.loc.source)
  function computed(name:string){
    const init=file.statements.filter(ts.isVariableStatement).flatMap(s=>[...s.declarationList.declarations]).find(d=>d.name.getText()===name)?.initializer
    if(!init||!ts.isCallExpression(init)||init.expression.getText()!=='computed')return
    const getter=init.arguments[0]
    if(getter&&ts.isArrowFunction(getter)&&!ts.isBlock(getter.body))return unwrap(getter.body)
  }
  let expr=computed(b.field)
  if(!expr)return
  if(ts.isBinaryExpression(expr)&&expr.operatorToken.kind===ts.SyntaxKind.QuestionQuestionToken)expr=unwrap(expr.left)
  if(!ts.isPropertyAccessExpression(expr))return
  const mapped=method(expr.expression,'find')
  if(!mapped)return
  const input=method(mapped,'map')??mapped
  if(!ts.isPropertyAccessExpression(input))return
  const owner=input.expression.getText(),field=input.name.text,property=expr.name.text
  const steps:Finding[]=[{uri,offset:base+input.name.getStart(),kind:'path',text:field+' → 查找匹配项 → '+property}]
  if(input!==mapped&&ts.isCallExpression(mapped)){
    const cb=mapped.arguments[0]
    if(!cb||!ts.isArrowFunction(cb)||!ts.isCallExpression(cb.body)||cb.body.arguments[0]?.getText()!==cb.parameters[0]?.name.getText())return
    const name=cb.body.expression.getText()
    const fn=file.statements.filter(ts.isFunctionDeclaration).find(f=>f.name?.text===name)
    if(!fn?.body)return
    const arg=fn.parameters[0]?.name.getText()
    const pass=all(fn.body,ts.isReturnStatement).some(r=>r.expression?.getText()===arg)
    if(!pass)return
    steps.push({uri,offset:base+fn.getStart(),kind:'rule',text:name+' 可能改写字段；列出原始文案候选'})
  }
  let gate:Collection['gate']
  for(const name of required){
    const other=bindings(source,name).find(x=>x.tag===b.tag)
    const g=other&&computed(other.field)
    if(!g)continue
    gate=equalitySet(g,owner)
    if(gate){steps.push({uri,offset:base+g.getStart(),kind:'rule',text:other!.field+' · '+g.getText()});break}
  }
  return {position:base+input.name.getStart(),field,property,gate,steps}
}

// 数组构造函数须由命中的字段赋值直接调用，不能跨文件按同名函数联想。
export function collectionRules(uri:string,source:string,offsets:number[],query:Collection):Finding[]{
  const file=syntax(source),rows:Finding[]=[]
  for(const prop of all(file,ts.isPropertyAssignment)){
    if(!offsets.some(o=>prop.name.getStart()<=o&&o<prop.name.end)||!ts.isCallExpression(prop.initializer))continue
    const call=prop.initializer,fn=file.statements.filter(ts.isFunctionDeclaration).find(f=>f.name?.text===call.expression.getText())
    if(!fn?.body||!fn.parameters[0])continue
    rows.push({uri,offset:prop.name.getStart(),text:prop.name.getText()+' ← '+call.expression.getText(),kind:'path'})
    for(const sw of fn.body.statements.filter(ts.isSwitchStatement)){
      const state=sw.expression
      const container=prop.parent
      const sameKey=ts.isPropertyAccessExpression(state)&&state.expression.getText()===fn.parameters[0].name.getText()&&state.name.text===query.gate?.key
      const linked=sameKey&&ts.isObjectLiteralExpression(container)&&container.properties.some(p=>ts.isPropertyAssignment(p)&&p.name.getText()===state.name.text&&p.initializer.getText()===call.arguments[0]?.getText()+'.'+state.name.text)
      for(const branch of sw.caseBlock.clauses){
        if(!ts.isCaseClause(branch)||!ts.isStringLiteral(branch.expression))continue
        const scene=branch.expression.text
        if(linked&&query.gate&&!query.gate.values.includes(scene))continue
        const stmt=branch.statements[0]
        if(!stmt||!ts.isReturnStatement(stmt)||!stmt.expression||!ts.isArrayLiteralExpression(stmt.expression)){
          rows.push({uri,offset:branch.getStart(),kind:'unknown',scene,text:scene+' · 分支不是直接返回的数组'});continue
        }
        for(const item of stmt.expression.elements){
          const member=ts.isObjectLiteralExpression(item)&&item.properties.find(p=>p.name?.getText()===query.property)
          if(!member||!ts.isPropertyAssignment(member)){
            rows.push({uri,offset:item.getStart(),kind:'unknown',scene,text:scene+' · 未直接提供 '+query.property});continue
          }
          const value=member.initializer
          if(ts.isStringLiteralLike(value))rows.push({uri,offset:value.getStart(),kind:'value',scene,text:value.text,value:value.text,guards:[state.getText()+' = '+scene]})
          else rows.push({uri,offset:value.getStart(),kind:'unknown',scene,text:scene+' · '+value.getText()})
        }
      }
    }
  }
  return rows
}

export function rules(uri:string,source:string,offsets:number[]):Finding[]{
  const file=syntax(source),result:Finding[]=[]
  const at=(node:ts.Node,kind:Finding['kind'],text:string,scene?:string)=>{
    result.push({uri,offset:node.getStart(),kind,text,scene})
  }
  function resolve(id:ts.Identifier){
    for(let scope:ts.Node|undefined=id.parent;scope;scope=scope.parent){
      if(ts.isFunctionLike(scope)&&scope.parameters.some(p=>p.name.getText()===id.text))return
      if(!ts.isBlock(scope)&&!ts.isSourceFile(scope))continue
      const matches=scope.statements.filter(ts.isVariableStatement).flatMap(s=>s.declarationList.declarations.filter(d=>d.name.getText()===id.text))
      if(matches.length)return matches.length===1 && matches[0].getStart()<id.getStart()?matches[0].initializer:undefined
    }
  }
  function trace(expr:ts.Expression,guards:string[],scene?:string){
    const n=unwrap(expr)
    if(ts.isIdentifier(n)){
      const init=resolve(n)
      if(init){trace(init,guards,scene);return}
    }
    if(ts.isConditionalExpression(n)){
      const test=n.condition.getText()
      const terms=test.match(/(?:^|&&)\s*[\w$.]+\s*===\s*['"]([^'"]+)['"]/)
      at(n.condition,'rule',test)
      trace(n.whenTrue,[...guards,test],!test.includes('||')?terms?.[1]??scene:scene)
      trace(n.whenFalse,[...guards,'!('+test+')'],scene)
      return
    }
    if(ts.isElementAccessExpression(n)&&ts.isIdentifier(n.expression)){
      const obj=resolve(n.expression)
      if(obj && ts.isObjectLiteralExpression(unwrap(obj))){
        const table=unwrap(obj) as ts.ObjectLiteralExpression
        if(table.properties.every(p=>ts.isPropertyAssignment(p)&&!ts.isComputedPropertyName(p.name))){
          at(n,'rule','按 '+n.argumentExpression.getText()+' 选择 · '+n.expression.text)
          for(const p of table.properties){
            if(!ts.isPropertyAssignment(p))continue
            const key=ts.isStringLiteral(p.name)?p.name.text:p.name.getText()
            trace(p.initializer,[...guards,n.argumentExpression.getText()+' = '+key],key)
          }
          return
        }
      }
    }
    if(ts.isStringLiteralLike(n))at(n,'value',n.text,scene)
    else at(n,'unknown',n.getText().replace(/\s+/g,' '),scene)
    const leaf=result[result.length-1]
    if(ts.isStringLiteralLike(n))leaf.value=n.text
    leaf.guards=guards
  }
  for(const p of all(file,ts.isPropertyAssignment)){
    if(!offsets.some(o=>o>=p.name.getStart()&&o<p.name.end))continue
    at(p.name,'path',p.name.getText()+' 的候选赋值')
    trace(p.initializer,[])
  }
  return result
}

export function visible(rows:Finding[],scene?:string):Finding[]{
  if(!scene)return rows
  return rows.flatMap((r):Finding[]=>{
    if(r.kind==='unknown')return [r]
    if(r.scene)return r.scene===scene?[r]:[]
    // 状态不明的写入保留为候选，不能把它算成当前状态的命中。
    if(r.kind==='value')return [{...r,kind:'unknown',text:'场景待确认 · '+r.text}]
    return [r]
  })
}
