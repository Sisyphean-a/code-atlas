import ts from 'typescript'
import { parse, NodeTypes } from '@vue/compiler-dom'

export type Anchor = { uri: string; offset: number }
export type Finding = Anchor & { text: string; kind: 'path'|'rule'|'value'|'unknown'; scene?: string }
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
    if(guards.length)result[result.length-1].text+='  ·  '+guards.join(' 且 ')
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
