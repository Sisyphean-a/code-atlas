import ts from 'typescript'
import {NodeTypes,type TemplateChildNode} from '@vue/compiler-dom'
import type {VueSource} from './vue-source'

// 只绑定现有语法树，不访问文件系统，也不跟随 import 或加载标准库。
function localChecker(file:ts.SourceFile){
  const host:ts.CompilerHost={
    getSourceFile:name=>name===file.fileName?file:undefined,
    getDefaultLibFileName:()=>'',writeFile:()=>{},getCurrentDirectory:()=>'',
    getCanonicalFileName:name=>name,useCaseSensitiveFileNames:()=>true,getNewLine:()=>'\n',
    fileExists:()=>false,readFile:()=>undefined
  }
  return ts.createProgram([file.fileName],{noLib:true,noResolve:true,types:[]},host).getTypeChecker()
}

const printer=ts.createPrinter({removeComments:true})
const typeText=(node:ts.Node)=>printer.printNode(ts.EmitHint.Unspecified,node,node.getSourceFile())

function signature(fn:ts.SignatureDeclaration){
  const params=fn.parameters.map(p=>{
    const name=ts.isIdentifier(p.name)?p.name.text:'…'
    return name+(p.questionToken||p.initializer?'?':'')+(p.type?': '+typeText(p.type):'')
  })
  return '('+params.join(', ')+')'+(fn.type?': '+typeText(fn.type):'')
}

function describe(decl:ts.Declaration):string|undefined{
  if(ts.isInterfaceDeclaration(decl)||ts.isTypeAliasDeclaration(decl))return typeText(decl)
  if(ts.isFunctionDeclaration(decl)&&decl.name)return 'function '+decl.name.text+signature(decl)
  if(!ts.isVariableDeclaration(decl)&&!ts.isParameter(decl))return
  if(!ts.isIdentifier(decl.name))return
  const name=decl.name.text,init=decl.initializer
  if(decl.type)return name+': '+typeText(decl.type)
  if(!init)return
  if(ts.isArrowFunction(init)||ts.isFunctionExpression(init))return name+signature(init)
  // 只取结构信息；不把字符串值、对象内容、回调实现或调用实参带入讲解。
  if(ts.isCallExpression(init)&&ts.isIdentifier(init.expression)){
    const type=init.typeArguments?.map(typeText).join(', ')
    const arg=init.arguments[0]
    const shape=arg&&ts.isObjectLiteralExpression(arg)?objectShape(arg):arg?'…':''
    return name+' = '+init.expression.text+(type?'<'+type+'>':'')+'('+shape+')'
  }
  if(ts.isObjectLiteralExpression(init))return name+' = '+objectShape(init)
  if(ts.isNumericLiteral(init)||init.kind===ts.SyntaxKind.TrueKeyword||init.kind===ts.SyntaxKind.FalseKeyword)return name+' = '+init.getText()
}

function objectShape(node:ts.ObjectLiteralExpression){
  return '{ '+node.properties.map(p=>p.name&&ts.isIdentifier(p.name)?p.name.text+': …':'…').join(', ')+' }'
}

// 只取直接绑定，不复制整个标签及其相邻属性。
function templateUse(vue:VueSource,name:string){
  function visit(nodes:TemplateChildNode[]):string|undefined{
    for(const el of nodes){
      if(el.type!==NodeTypes.ELEMENT)continue
      // v-for 和插槽可以重新绑定同名变量，不能据此断定调用了当前函数。
      if(el.props.some(p=>p.type===NodeTypes.DIRECTIVE&&(p.name==='for'||p.name==='slot')))continue
      for(const p of el.props){
        if(p.type!==NodeTypes.DIRECTIVE||!p.exp||p.arg?.type!==NodeTypes.SIMPLE_EXPRESSION||!p.arg.isStatic)continue
        if(p.name!=='on'&&p.name!=='bind')continue
        const text=p.exp.loc.source.trim()
        const call=text.startsWith(name+'(')&&text.endsWith(')')
        if(text!==name&&!call)continue
        return '模板用法：'+el.tag+' '+(p.name==='on'?'@':':')+p.arg.content+'="'+name+(call?'(…)':'')+'"'
      }
      const inner=visit(el.children)
      if(inner)return inner
    }
  }
  const template=vue.tree.children.find(n=>n.type===NodeTypes.ELEMENT&&n.tag==='template')
  if(template?.type===NodeTypes.ELEMENT)return visit(template.children)
}

export function lessonContext(file:ts.SourceFile,owner:ts.Node,name:string,start:number,end:number,vue?:VueSource){
  const checker=localChecker(file)
  const left=owner.getStart(file),right=owner.end
  const refs=new Map<ts.Declaration,boolean>()
  function visit(node:ts.Node){
    if(ts.isIdentifier(node)){
      const parent=node.parent
      if(ts.isPropertyAccessExpression(parent)&&parent.name===node)return
      const symbol=ts.isShorthandPropertyAssignment(parent)?checker.getShorthandAssignmentValueSymbol(parent):checker.getSymbolAtLocation(node)
      const decl=symbol?.declarations?.[0]
      if(!decl||decl.getSourceFile()!==file||decl.end>left&&decl.getStart(file)<right)return
      const selected=node.end>start&&node.getStart(file)<end
      if(!refs.has(decl)||selected)refs.set(decl,selected)
    }else ts.forEachChild(node,visit)
  }
  visit(owner)
  const hints:string[]=[]
  function add(value?:string){
    if(!value||hints.length===4)return
    if(JSON.stringify([...hints,value]).length<=1000)hints.push(value)
  }
  for(const priority of [true,false]){
    for(const [decl,selected] of refs){
      if(hints.length===4)return hints
      if(selected===priority)add(describe(decl))
    }
    if(priority&&vue&&ts.isSourceFile(owner.parent)&&vue.setup?.file===file)add(templateUse(vue,name))
  }
  return hints
}
