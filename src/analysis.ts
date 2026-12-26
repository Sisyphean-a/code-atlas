import ts from 'typescript'
import { NodeTypes } from '@vue/compiler-dom'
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

// 只接受真实标识符，避免把注释、字符串或同一行的另一个同名符号作为起点。
export function typescriptTarget(source:string,start:number,end=start){
  const file=syntax(source)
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
  return {prop:id.getText(file),offset:id.getStart(file),intent,declaration}
}

export function traceIntent(source:string,offset:number,vue=vueSource(source)){
  const root=vue.tree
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
