import ts from 'typescript'
import {NodeTypes,type TemplateChildNode} from '@vue/compiler-dom'
import {vueSource} from './vue-source'

type Origin={path:string;expression:string;offset:number}
type Write={line:number;text:string}
type PropSource=(child:string,prop:string)=>{path:string;expression:string;line:number}|undefined

// 只给当前源码建立词法绑定，不读取磁盘、标准库或依赖。跨文件仍走包索引的静态导入。
function script(path:string,text:string){
  const page=path.endsWith('.vue')?vueSource(text):undefined
  const setup=page?.setup
  if(path.endsWith('.vue')&&!setup)return
  const file=setup?.file??ts.createSourceFile(path,text,ts.ScriptTarget.Latest,true)
  const base=setup?.base??0,first=text.slice(0,base).split('\n').length
  const checker=ts.createProgram([file.fileName],{noLib:true,noResolve:true,allowJs:true},{
    getSourceFile:name=>name===file.fileName?file:undefined,fileExists:name=>name===file.fileName,
    getDefaultLibFileName:()=>'',getCurrentDirectory:()=>'',getCanonicalFileName:name=>name,
    useCaseSensitiveFileNames:()=>true,getNewLine:()=>'\n',readFile:()=>undefined,writeFile:()=>{}
  }).getTypeChecker()
  const line=(pos:number)=>file.getLineAndCharacterOfPosition(pos).line+first
  const selected=new Set<number>(),writes=new Map<number,Write>()
  function add(node:ts.Node){
    const end=line(node.end)
    for(let n=line(node.getStart());n<=end&&selected.size<120;n++)selected.add(n)
  }
  function declaration(id:ts.Identifier){
    const symbol=ts.isShorthandPropertyAssignment(id.parent)?checker.getShorthandAssignmentValueSymbol(id.parent):checker.getSymbolAtLocation(id)
    return symbol?.valueDeclaration??symbol?.declarations?.[0]
  }
  const assignments=new Map<ts.Declaration,{node:ts.Expression;members:string[]}[]>()
  function scan(node:ts.Node){
    if(ts.isBinaryExpression(node)&&node.operatorToken.kind>=ts.SyntaxKind.FirstAssignment&&node.operatorToken.kind<=ts.SyntaxKind.LastAssignment)record(node,node.left)
    else if((ts.isPostfixUnaryExpression(node)||ts.isPrefixUnaryExpression(node))&&(node.operator===ts.SyntaxKind.PlusPlusToken||node.operator===ts.SyntaxKind.MinusMinusToken))record(node,node.operand)
    ts.forEachChild(node,scan)
  }
  function record(node:ts.Expression,left:ts.Expression){
    const members:string[]=[]
    while(ts.isPropertyAccessExpression(left)){members.unshift(left.name.text);left=left.expression}
    if(!ts.isIdentifier(left))return
    const dec=declaration(left)
    if(!dec)return
    const list=assignments.get(dec)??[]
    list.push({node,members});assignments.set(dec,list)
  }
  scan(file)
  return {path,file,page,base,selected,writes,assignments,add,line,declaration}
}

type Script=NonNullable<ReturnType<typeof script>>

// 模板中选中 state.busy 的任一段都要保留完整访问链；局部别名和动态下标不能套用 setup 的同名变量。
function templateAccess(s:Script,offset:number){
  const tree=s.page?.tree
  if(!tree)return
  const covers=(node:{loc:{start:{offset:number};end:{offset:number}}})=>node.loc.start.offset<=offset&&offset<node.loc.end.offset
  function visit(nodes:TemplateChildNode[]):string|undefined{
    for(const node of nodes){
      if(!covers(node))continue
      if(node.type===NodeTypes.INTERPOLATION)return access(node.content.loc)
      if(node.type!==NodeTypes.ELEMENT)continue
      for(const prop of node.props){
        if(prop.type!==NodeTypes.DIRECTIVE)continue
        if(prop.name==='for'||prop.name==='slot')return
      }
      for(const prop of node.props)if(prop.type===NodeTypes.DIRECTIVE&&prop.exp&&covers(prop.exp))return access(prop.exp.loc)
      return visit(node.children)
    }
  }
  function access(loc:{source:string;start:{offset:number}}){
    const pos=offset-loc.start.offset
    const file=ts.createSourceFile('binding.ts',loc.source,ts.ScriptTarget.Latest,true)
    function find(n:ts.Node):string|undefined{
      if(pos<n.getStart()||pos>=n.end||ts.isElementAccessExpression(n)||ts.isFunctionLike(n))return
      if(ts.isIdentifier(n)){
        let root:ts.Expression=n
        while(ts.isPropertyAccessExpression(root.parent))root=root.parent
        const value=root.getText().replaceAll('?.','.')
        return /^[\w$]+(?:\.[\w$]+)*$/.test(value)?value:undefined
      }
      return n.forEachChild(find)
    }
    return find(file)
  }
  return visit(tree.children)
}

// 跟踪静态取值链；只读取被选中的返回字段，不把同名属性或同一工厂的其他状态当成依赖。
export async function valueContext(origin:Origin,resolve:(from:string,specifier:string)=>string|undefined,read:(path:string)=>Promise<string|undefined>,usage?:{path:string;prop:string},propSource?:PropSource){
  const scripts=new Map<string,Script|undefined>(),seen=new Set<string>()
  async function load(path:string){
    if(!scripts.has(path)){
      if(scripts.size>=8)return
      const text=await read(path)
      scripts.set(path,text===undefined?undefined:script(path,text))
    }
    return scripts.get(path)
  }
  async function template(s:Script,expression:string,tail:string[]=[]){
    const [name,...parts]=expression.split('.')
    for(const stmt of s.file.statements)if(ts.isVariableStatement(stmt))for(const decl of stmt.declarationList.declarations){
      const ids=ts.isObjectBindingPattern(decl.name)?decl.name.elements.map(e=>e.name):[decl.name]
      for(const id of ids)if(ts.isIdentifier(id)&&id.text===name)await follow(s,id,[...parts,...tail])
    }
  }
  async function follow(s:Script,expr:ts.Expression,parts:string[]){
    if(ts.isParenthesizedExpression(expr)||ts.isAsExpression(expr)||ts.isNonNullExpression(expr))return follow(s,expr.expression,parts)
    if(ts.isPropertyAccessExpression(expr))return follow(s,expr.expression,[expr.name.text,...parts])
    if(ts.isIdentifier(expr)){
      const decl=s.declaration(expr)
      if(!decl)return
      const key=JSON.stringify([s.path,decl.pos,parts])
      if(seen.has(key)||seen.size>=40)return
      seen.add(key)
      for(const {node,members} of s.assignments.get(decl)??[]){
        if(members.some((m,i)=>i<parts.length&&m!==parts[i]))continue
        s.add(node)
        s.writes.set(node.getStart(),{line:s.line(node.getStart()),text:node.getText().split('\n')[0]})
        // 写入上下文用于区分启动、正常结束、finally 和卸载时的复位。
        for(let parent=node.parent;parent&&!ts.isSourceFile(parent);parent=parent.parent){
          if(ts.isFunctionLike(parent)||ts.isIfStatement(parent)||ts.isBlock(parent)&&ts.isTryStatement(parent.parent))s.selected.add(s.line(parent.getStart()))
        }
      }
      if(ts.isBindingElement(decl)&&ts.isObjectBindingPattern(decl.parent)&&!decl.initializer&&!decl.dotDotDotToken){
        const parent=decl.parent.parent,key=decl.propertyName??decl.name
        if(ts.isVariableDeclaration(parent)&&parent.initializer&&ts.isIdentifier(key)){
          s.add(decl);s.selected.add(s.line(parent.initializer.getStart()))
          await follow(s,parent.initializer,[key.text,...parts])
        }
      }else if(ts.isVariableDeclaration(decl)&&decl.initializer){
        s.selected.add(s.line(decl.getStart()))
        await follow(s,decl.initializer,parts)
      }
      return
    }
    if(ts.isObjectLiteralExpression(expr)&&parts.length){
      if(expr.properties.some(p=>ts.isSpreadAssignment(p)||p.name&&ts.isComputedPropertyName(p.name)))return
      const matches=expr.properties.filter(p=>p.name?.getText()===parts[0])
      if(matches.length!==1)return
      const prop=matches[0]
      s.selected.add(s.line(prop.getStart()))
      if(ts.isPropertyAssignment(prop))await follow(s,prop.initializer,parts.slice(1))
      if(ts.isShorthandPropertyAssignment(prop))await follow(s,prop.name,parts.slice(1))
      return
    }
    if(ts.isCallExpression(expr)&&ts.isIdentifier(expr.expression)){
      const callee=expr.expression,decl=s.declaration(callee)
      const imported=decl&&ts.isImportSpecifier(decl)?decl:undefined
      const name=imported?.propertyName?.text??callee.text
      const arg=expr.arguments[0]
      if(name==='withDefaults'&&arg)return follow(s,arg,parts)
      if(name==='defineProps'&&parts.length){
        const binding=propSource?.(s.path,parts[0])
        const parent=binding&&await load(binding.path)
        if(binding&&parent){
          parent.selected.add(binding.line)
          await template(parent,binding.expression,parts.slice(1))
        }
        return
      }
      if(arg&&['computed','ref','shallowRef','reactive','shallowReactive'].includes(name)){
        const inner=parts[0]==='value'&&name!=='reactive'&&name!=='shallowReactive'?parts.slice(1):parts
        if(name==='computed'&&(ts.isArrowFunction(arg)||ts.isFunctionExpression(arg))){
          s.add(arg.body);await dependencies(s,arg.body)
        }else await follow(s,arg,inner)
        return
      }
      if(!parts.length||!imported||imported.isTypeOnly)return
      const clause=imported.parent.parent,imp=clause.parent
      if(clause.isTypeOnly||!ts.isImportDeclaration(imp)||!ts.isStringLiteral(imp.moduleSpecifier))return
      const path=resolve(s.path,imp.moduleSpecifier.text)
      const target=path&&await load(path)
      if(!target)return
      const factory=target.file.statements.find((n):n is ts.FunctionDeclaration=>ts.isFunctionDeclaration(n)&&n.name?.text===name&&!!n.body&&!!n.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword))
      if(!factory?.body)return
      const returns=factory.body.statements.filter(ts.isReturnStatement)
      if(returns.length!==1||!returns[0].expression)return
      s.add(imported);target.selected.add(target.line(factory.getStart()))
      await follow(target,returns[0].expression,parts)
      return
    }
    if(ts.isBinaryExpression(expr)||ts.isConditionalExpression(expr)||ts.isPrefixUnaryExpression(expr)){
      s.add(expr);await dependencies(s,expr)
    }
  }
  async function dependencies(s:Script,node:ts.Node){
    const refs:ts.Expression[]=[]
    function collect(n:ts.Node){
      if(ts.isPropertyAccessExpression(n)||ts.isIdentifier(n))refs.push(n)
      else if(!ts.isElementAccessExpression(n))ts.forEachChild(n,collect)
    }
    collect(node)
    for(const ref of refs)await follow(s,ref,[])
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
      while(ts.isPropertyAccessExpression(access.parent))access=access.parent
      if(!ts.isElementAccessExpression(access.parent))await follow(s,access,[])
    }
  }else{
    const expression=templateAccess(s,origin.offset)
    if(expression&&expression.split('.').includes(origin.expression.split('.').at(-1)!))await template(s,expression)
  }
  if(usage){
    const child=await load(usage.path)
    if(child){
      const propReads=(n:ts.Node)=>{
        if(ts.isPropertyAccessExpression(n)&&n.name.text===usage.prop&&ts.isIdentifier(n.expression)){
          const decl=child.declaration(n.expression)
          if(decl&&ts.isVariableDeclaration(decl)&&decl.initializer&&ts.isCallExpression(decl.initializer)&&decl.initializer.expression.getText()==='defineProps')child.add(n)
        }
        ts.forEachChild(n,propReads)
      }
      propReads(child.file)
    }
  }
  return [...scripts.values()].flatMap(item=>{
    if(!item?.selected.size)return []
    const writes=[...item.writes.values()].sort((a,b)=>a.line-b.line)
    const lines=[...new Set([...writes.map(w=>w.line),...item.selected])].slice(0,120).sort((a,b)=>a-b)
    return [{path:item.path,lines,writes:writes.filter(w=>lines.includes(w.line))}]
  })
}
