import ts from 'typescript'
import { parse, NodeTypes } from '@vue/compiler-dom'
import {bindings,type Anchor,type Binding,type Finding} from './analysis'

const syntax = (source: string) => ts.createSourceFile('input.ts', source, ts.ScriptTarget.Latest, true)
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
