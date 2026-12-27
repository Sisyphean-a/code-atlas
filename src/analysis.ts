import ts from 'typescript'
import { NodeTypes, type DirectiveNode, type ElementNode, type TemplateChildNode } from '@vue/compiler-dom'
import {vueSource} from './vue-source'

// 只绑定现有语法树，不访问文件系统，也不跟随 import 或加载标准库。
export function localChecker(file:ts.SourceFile){
  const host:ts.CompilerHost={
    getSourceFile:name=>name===file.fileName?file:undefined,
    getDefaultLibFileName:()=>'',writeFile:()=>{},getCurrentDirectory:()=>'',
    getCanonicalFileName:name=>name,useCaseSensitiveFileNames:()=>true,getNewLine:()=>'\n',
    fileExists:()=>false,readFile:()=>undefined
  }
  return ts.createProgram([file.fileName],{noLib:true,noResolve:true,types:[],allowJs:true},host).getTypeChecker()
}

export type Anchor = { uri: string; offset: number }

const syntax = (source: string) => ts.createSourceFile('input.ts', source, ts.ScriptTarget.Latest, true)
function unwrap(n:ts.Expression):ts.Expression {
  while(ts.isAsExpression(n)||ts.isParenthesizedExpression(n)||ts.isSatisfiesExpression(n))n=n.expression
  return n
}

function targetIn(file:ts.SourceFile,base:number,start:number,end:number){
  function find(node:ts.Node):ts.Identifier|undefined{
    if(start<node.pos||end>node.end)return
    if(ts.isIdentifier(node)){
      const at=node.getStart(file)
      if(start===end?start>=at:start===at&&end===node.end)return node
      return
    }
    return node.forEachChild(find)
  }
  const id=find(file)
  if(!id)return
  const parent=id.parent
  const declaration=(ts.isFunctionDeclaration(parent)||ts.isFunctionExpression(parent)||ts.isMethodDeclaration(parent)||
    ts.isVariableDeclaration(parent)||ts.isParameter(parent)||ts.isBindingElement(parent)||
    ts.isPropertyDeclaration(parent)||ts.isPropertyAssignment(parent))&&parent.name===id
  let callee:ts.Expression=ts.isPropertyAccessExpression(parent)&&parent.name===id?parent:id
  while(ts.isParenthesizedExpression(callee.parent)||ts.isNonNullExpression(callee.parent))callee=callee.parent
  const call=(ts.isCallExpression(callee.parent)||ts.isNewExpression(callee.parent))&&callee.parent.expression===callee
  const init=declaration&&'initializer' in parent&&parent.initializer?unwrap(parent.initializer):undefined
  const fn=declaration&&(ts.isFunctionLike(parent)||!!init&&(ts.isArrowFunction(init)||ts.isFunctionExpression(init)))
  const intent=fn||call?'函数逻辑':declaration?'数据去向':'数据来源'
  return {prop:id.getText(file),offset:base+id.getStart(file),intent,declaration}
}

// 只接受真实标识符，避免把注释、字符串或同一行的另一个同名符号作为起点。
export function typescriptTarget(source:string,start:number,end=start){
  return targetIn(syntax(source),0,start,end)
}

// Vue 的脚本块必须按块内语法树定位，否则模板标签会干扰解析或偏移。
export function vueScriptTarget(source:string,offset:number,vue=vueSource(source)){
  for(const block of vue.tree.children){
    if(block.type!==NodeTypes.ELEMENT||block.tag!=='script')continue
    const body=block.children[0]?.loc
    if(!body||offset<body.start.offset||offset>body.end.offset)continue
    const file=vue.script(block)
    if(!file)return
    const local=offset-body.start.offset
    return targetIn(file,body.start.offset,local,local)
  }
}

function directiveIntent(prop:DirectiveNode){
  if(prop.name==='on')return '执行流程'
  if(prop.name==='if'||prop.name==='else-if'||prop.name==='show')return '显示条件'
  if(prop.name==='bind'&&prop.arg?.type===NodeTypes.SIMPLE_EXPRESSION&&prop.arg.content==='disabled')return '禁用条件'
  if(prop.name==='model')return '表单读写'
  return '数据来源'
}

export function traceIntent(source:string,offset:number,vue=vueSource(source)){
  const script=vueScriptTarget(source,offset,vue)
  if(script)return script.intent
  const root=vue.tree
  function visit(nodes:typeof root.children):string|undefined{
    for(const node of nodes){
      if(node.type!==NodeTypes.ELEMENT||offset<node.loc.start.offset||offset>=node.loc.end.offset)continue
      for(const prop of node.props){
        if(prop.type!==NodeTypes.DIRECTIVE||!prop.exp)continue
        const loc=prop.exp.loc
        if(offset<loc.start.offset||offset>=loc.end.offset)continue
        return directiveIntent(prop)
      }
      return visit(node.children)
    }
  }
  return visit(root.children)??'数据来源'
}

type Choice={label:string;symbol:string;offset:number;intent:string}

export function elementChoices(text:string,start:number,end:number,parsed?:ReturnType<typeof vueSource>):Choice[]{
  const sel=trimRange(text,start,end)
  if(sel.start>=sel.end)return []
  const head=text.trimStart()
  const page=/^<!--/.test(head)||/^<(?:script|template|style)(?:\s|>)/i.test(head)
  if(parsed||page){
    const vue=parsed??vueSource(text)
    const element=findElement(vue.tree.children,sel.start,sel.end,true)
    if(element)return elementDirections(text,element)
    const template=templateMemberContext(vue.tree.children,sel.start,sel.end)
    if(template){
      const file=ts.createSourceFile('template.ts',template.source,ts.ScriptTarget.Latest,true)
      const node=findAccessNode(file,file,template.base,sel.start,sel.end)
      if(node)return [memberChoice(node,file,template.base,text,sel.start,sel.end,template.intent)]
    }
    for(const block of vue.tree.children){
      if(block.type!==NodeTypes.ELEMENT||block.tag!=='script')continue
      const body=block.children[0]?.loc
      if(!body||sel.start<body.start.offset||sel.end>body.end.offset)continue
      const file=vue.script(block)
      if(!file)continue
      const node=findAccessNode(file,file,body.start.offset,sel.start,sel.end)
      if(node)return [memberChoice(node,file,body.start.offset,text,sel.start,sel.end,memberIntent(node))]
    }
    return []
  }
  const file=ts.createSourceFile('input.ts',text,ts.ScriptTarget.Latest,true)
  const node=findAccessNode(file,file,0,sel.start,sel.end)
  return node?[memberChoice(node,file,0,text,sel.start,sel.end,memberIntent(node))]:[]
}

function trimRange(text:string,start:number,end:number){
  start=Math.max(0,Math.min(start,text.length))
  end=Math.max(start,Math.min(end,text.length))
  while(start<end&&/\s/.test(text[start]))start++
  while(end>start&&/\s/.test(text[end-1]))end--
  return {start,end}
}

function findElement(nodes:TemplateChildNode[],start:number,end:number,root:boolean):ElementNode|undefined{
  for(const node of nodes){
    if(node.type!==NodeTypes.ELEMENT)continue
    if(!(root&&['template','script','style'].includes(node.tag))&&node.loc.start.offset===start&&node.loc.end.offset===end)return node
    const found=findElement(node.children,start,end,false)
    if(found)return found
  }
}

function templateMemberContext(nodes:TemplateChildNode[],start:number,end:number):{source:string;base:number;intent:string}|undefined{
  for(const node of nodes){
    if(node.type===NodeTypes.ELEMENT){
      for(const prop of node.props){
        if(prop.type!==NodeTypes.DIRECTIVE||!prop.exp)continue
        const loc=prop.exp.loc
        if(loc.start.offset<=start&&end<=loc.end.offset)return {source:loc.source,base:loc.start.offset,intent:directiveIntent(prop)}
      }
      const found=templateMemberContext(node.children,start,end)
      if(found)return found
    }else if(node.type===NodeTypes.INTERPOLATION){
      const loc=node.content.loc
      if(loc.start.offset<=start&&end<=loc.end.offset)return {source:loc.source,base:loc.start.offset,intent:'数据来源'}
    }else if('children' in node&&Array.isArray(node.children)){
      const found=templateMemberContext(node.children as TemplateChildNode[],start,end)
      if(found)return found
    }
  }
}

function findAccessNode(file:ts.SourceFile,node:ts.Node,base:number,start:number,end:number):ts.PropertyAccessExpression|undefined{
  if(!ts.isSourceFile(node)){
    const left=base+node.getStart(file),right=base+node.end
    if(end<left||start>right)return
    if(left===start&&right===end&&ts.isPropertyAccessExpression(node))return node
    if(start<left||end>right)return
  }
  let found:ts.PropertyAccessExpression|undefined
  node.forEachChild(child=>{if(!found)found=findAccessNode(file,child,base,start,end)})
  return found
}

function propertyPath(node:ts.PropertyAccessExpression){
  const parts:string[]=[]
  let current:ts.Expression=node
  while(ts.isPropertyAccessExpression(current)){
    if(!ts.isIdentifier(current.name))return
    parts.unshift(current.name.text)
    current=current.expression
  }
  if(!ts.isIdentifier(current))return
  parts.unshift(current.text)
  return {symbol:parts.join('.'),root:current}
}

function memberChoice(node:ts.PropertyAccessExpression,file:ts.SourceFile,base:number,text:string,start:number,end:number,intent:string):Choice{
  const path=propertyPath(node)
  const target=path?{symbol:path.symbol,offset:base+path.root.getStart(file)}:expressionTarget(text.slice(start,end),start)
  const symbol=target?.symbol??path?.symbol??node.getText(file)
  const offset=target?.offset??base+node.getStart(file)
  return {label:intent+' · '+symbol,symbol,offset,intent}
}

function memberIntent(node:ts.PropertyAccessExpression){
  let callee:ts.Node=node
  while(ts.isParenthesizedExpression(callee.parent)||ts.isNonNullExpression(callee.parent))callee=callee.parent
  const parent=callee.parent
  return (ts.isCallExpression(parent)||ts.isNewExpression(parent))&&parent.expression===callee?'函数逻辑':'数据来源'
}

function expressionTarget(expression:string,base:number){
  const trimmed=expression.trim()
  if(!trimmed)return
  const start=base+expression.length-expression.trimStart().length
  if(/^[$A-Za-z_][\w$]*(?:\??\.[$A-Za-z_][\w$]*)*$/.test(trimmed)){
    return {symbol:trimmed.replace(/\?\./g,'.'),offset:start}
  }
  function first(node:ts.Node,file:ts.SourceFile,prefix:number):{symbol:string;offset:number}|undefined{
    if(ts.isIdentifier(node))return {symbol:node.text,offset:start+node.getStart(file)-prefix}
    if(ts.isPropertyAccessExpression(node)){
      const path=propertyPath(node)
      if(path)return {symbol:path.symbol,offset:start+path.root.getStart(file)-prefix}
    }
    if(ts.isArrowFunction(node)||ts.isFunctionExpression(node))return node.body?first(node.body,file,prefix):undefined
    if(ts.isPropertyAssignment(node))return first(node.initializer,file,prefix)
    let found:ReturnType<typeof first>
    node.forEachChild(child=>{if(!found)found=first(child,file,prefix)})
    return found
  }
  const wrapped='('+trimmed+')'
  const wrappedFile=ts.createSourceFile('expression.ts',wrapped,ts.ScriptTarget.Latest,true)
  let found=first(wrappedFile,wrappedFile,1)
  if(!found){
    const plain=ts.createSourceFile('expression.ts',trimmed,ts.ScriptTarget.Latest,true)
    found=first(plain,plain,0)
  }
  return found??{symbol:trimmed,offset:start}
}

function collectChoices(text:string,element:ElementNode,choices:Choice[]){
  for(const prop of element.props){
    if(prop.type===NodeTypes.ATTRIBUTE){
      if(prop.name==='disabled')choices.push({label:'禁用条件 · disabled',symbol:'disabled',offset:prop.loc.start.offset,intent:'禁用条件'})
      else choices.push({label:'属性 · '+prop.name,symbol:prop.name,offset:prop.loc.start.offset,intent:'数据来源'})
      continue
    }
    if(prop.type!==NodeTypes.DIRECTIVE||!prop.exp)continue
    const expression=prop.exp.loc
    const binding=prop.name==='for'?expression.source.match(/^.*?\s+(?:in|of)\s+/s)?.[0]??'':''
    const target=expressionTarget(expression.source.slice(binding.length),expression.start.offset+binding.length)
    if(!target)continue
    const arg=prop.arg?.type===NodeTypes.SIMPLE_EXPRESSION?prop.arg.content:undefined
    const intent=directiveIntent(prop)
    if(intent==='显示条件'){
      choices.push({label:'显示条件 · '+target.symbol,...target,intent})
    }else if(intent==='禁用条件'){
      choices.push({label:'禁用条件 · '+target.symbol,...target,intent})
    }else if(prop.name==='on'){
      const event=arg?arg+' · ':''
      choices.push({label:'事件 · '+event+target.symbol,...target,intent:'执行流程'})
    }else if(prop.name==='model'){
      choices.push({label:'表单读写 · '+target.symbol,...target,intent:'表单读写'})
    }else if(prop.name==='text'||prop.name==='html'){
      choices.push({label:'文案 · '+target.symbol,...target,intent:'数据来源'})
    }else if(prop.name==='bind'){
      const name=arg??'绑定'
      choices.push({label:'属性 · '+name+(arg&&arg!==target.symbol?' · '+target.symbol:''),...target,intent:'数据来源'})
    }else if(prop.name==='for'){
      choices.push({label:'列表 · '+target.symbol,...target,intent:'数据来源'})
    }else{
      choices.push({label:'指令 · '+prop.name+' · '+target.symbol,...target,intent:'数据来源'})
    }
  }
  collectChildren(text,element.children,choices)
}

function collectChildren(text:string,children:TemplateChildNode[],choices:Choice[]){
  for(const child of children){
    if(child.type===NodeTypes.ELEMENT){
      collectChoices(text,child,choices)
    }else if(child.type===NodeTypes.TEXT){
      const {start,end}=trimRange(text,child.loc.start.offset,child.loc.end.offset)
      if(start>=end)continue
      const symbol=text.slice(start,end)
      const brief=symbol.replace(/\s+/g,' ').trim()
      choices.push({label:'文案 · '+(brief.length>24?brief.slice(0,24)+'…':brief),symbol,offset:start,intent:'数据来源'})
    }else if(child.type===NodeTypes.INTERPOLATION){
      const loc=child.content.loc
      const target=expressionTarget(loc.source,loc.start.offset)
      if(target)choices.push({label:'文案 · '+target.symbol,...target,intent:'数据来源'})
    }else if('children' in child&&Array.isArray(child.children)){
      collectChildren(text,child.children as TemplateChildNode[],choices)
    }
  }
}

function elementDirections(text:string,element:ElementNode){
  const choices:Choice[]=[]
  collectChoices(text,element,choices)
  return choices
}

// 只沿实际解构调用和直接返回的字段寻找实现，不跨模块猜同名函数。
export function handlerInfo(code:string,field:string,vue:ReturnType<typeof vueSource>|false=vueSource(code)){
  const setup=vue?vue.setup:undefined
  const base=setup?.base??0
  const file=setup?.file??syntax(code)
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
    let name:string|undefined
    let nextOffset:number|undefined
    if(ts.isShorthandPropertyAssignment(prop))name=field
    else if(ts.isPropertyAssignment(prop)){
      const init=unwrap(prop.initializer)
      if(ts.isIdentifier(init))name=init.text
      else if(ts.isPropertyAccessExpression(init)&&ts.isIdentifier(init.expression)){
        // 返回对象中的成员别名先查对象声明处的组合函数调用，再继续找被返回的实现。
        const objectName=init.expression.text
        const declaration=fn.body.statements.filter(ts.isVariableStatement).flatMap(s=>[...s.declarationList.declarations]).find(d=>ts.isIdentifier(d.name)&&d.name.text===objectName)
        const call=declaration?.initializer&&unwrap(declaration.initializer)
        if(call&&ts.isCallExpression(call)&&ts.isIdentifier(call.expression)){
          name=init.name.text
          nextOffset=call.expression.getStart(file)
        }
      }
    }
    if(!name)continue
    if(nextOffset!==undefined)return {next:{field:name,offset:nextOffset}}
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

// 只取已静态导入的组件。标签位置用来向语言服务核实实际定义。
export function bindings(source:string,prop:string,vue=vueSource(source)):Binding[]{
  vue.check()
  const tree=vue.tree
  const imports = new Map<string, string>()
  const found: Binding[] = []
  for (const block of tree.children) {
    if (block.type !== NodeTypes.ELEMENT || block.tag !== 'script') continue
    for(const stmt of vue.script(block)?.statements??[]){
      if(ts.isImportDeclaration(stmt)&&stmt.importClause?.name&&ts.isStringLiteral(stmt.moduleSpecifier)){
        imports.set(stmt.importClause.name.text,stmt.moduleSpecifier.text)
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

export function requiredProps(source:string,offset:number,vue=vueSource(source)):string[]{
  vue.check()
  const tree=vue.tree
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
