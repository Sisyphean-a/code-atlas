import path from 'node:path'
import ts from 'typescript'
import {requestFact} from './request-fact'
import {NodeTypes,type ElementNode,type DirectiveNode} from '@vue/compiler-dom'
import {vueSource} from './vue-source'
import {collectEmits,shadowed,type EmitSite} from './vue-events'
import {mappedPaths,type PathMappings} from './path-mappings'

export type IndexMatch = {
  path:string
  line:number
  column:number
  relation:'definition'|'property'|'prop'|'propDecl'|'event'|'component'|'import'|'api'|'symbol'|'slot'|'slotProp'
  label:string
  score:number
  listener?:string
  consumer?:boolean
}
export type IndexLookup = { path:string; line?:number; symbol?:string; limit?:number; event?:{kind:'listener'|'emit'|'emitDecl';column:number} }

type PropUse = { local?:boolean; name:string; expression:string; line:number; column:number }
type EventUse = { name:string; expression:string; line:number; column:number }
type SlotBinding = { prop:string; local:string; line:number; column:number }
type SlotUse = {
  name:string; line:number; column:number; bindings:SlotBinding[]
  proxy?:{local:string;line:number;column:number}; content:string
}
type SlotOutlet = { name:string; line:number; column:number; props:PropUse[] }
type TemplateUsage = { tag:string; line:number; column:number; props:PropUse[]; events:EventUse[]; slots:SlotUse[] }
type RawImport = { specifier:string; defaultLocal?:string; namespaceLocal?:string; named:{local:string;imported:string}[]; line:number; column:number }
type ResolvedImport = RawImport & { targetPath?:string }
type SymbolDef = { name:string; line:number; column:number; exports?:string[] }
type PropDecl = { name:string; line:number; column:number; path?:string }
type PropertyDef = { name:string; line:number; column:number }
type ApiEndpoint = { endpoint:string; callee:string; line:number; column:number }
type EmitDeclSite = EmitSite & { line:number; column:number; path?:string }
type TypeSite = { name:string; line:number; column:number }
type TypeShape = { members:TypeSite[]; calls:TypeSite[]; refs:string[] }
type TypeExport = { local?:string; reexport?:{specifier:string;imported:string} }
type ProvideSite = { keys:string[]; line:number; column:number; expression:string }
type MacroRef = { name:string; line:number; column:number }
type ModelDef = { name:string; line:number; column:number }
type ParsedFile = {
  path:string
  imports:RawImport[]
  templateUsages:TemplateUsage[]
  slotOutlets:SlotOutlet[]
  parentBindings:Map<string,Set<RawImport>>
  emits:EmitDeclSite[]
  emitRefs:MacroRef[]
  props:PropDecl[]
  propRefs:MacroRef[]
  modelDefs:ModelDef[]
  symbols:SymbolDef[]
  properties:PropertyDef[]
  endpoints:ApiEndpoint[]
  provides:ProvideSite[]
  types:Map<string,TypeShape>
  typeExports:Map<string,TypeExport[]>
  starTypeExports:string[]
}

type ResolvedPropSite={name:string;line:number;column:number;path:string}
type ResolvedEmitSite=EmitSite & {line:number;column:number;path:string}
type ComponentUse={parent:ParsedFile;usage:TemplateUsage;target?:string}
type PackageView={
  packageRoot:string
  resolvedImports:Map<string,ResolvedImport[]>
  resolvedTargets:Map<string,Map<RawImport,string|undefined>>
  importsByTarget:Map<string,Map<string,ResolvedImport[]>>
  usagesByParent:Map<string,ComponentUse[]>
  usagesByTarget:Map<string,Map<string,ComponentUse[]>>
  effectiveProps:Map<string,ResolvedPropSite[]>
  effectiveEmits:Map<string,ResolvedEmitSite[]>
}

function cleanName(text:string){
  return text.replace(/^['"`]|['"`]$/g,'')
}
function addExtensionCandidates(base:string){
  const candidates=[base]
  for(const ext of ['.ts','.tsx','.d.ts','.js','.jsx','.vue'])candidates.push(base+ext)
  for(const ext of ['.ts','.tsx','.d.ts','.js','.jsx','.vue'])candidates.push(base+'/index'+ext)
  return candidates
}
export function packageRootForPath(packageRoots:string[],filePath:string){
  let best=''
  let bestLength=-1
  for(const root of packageRoots){
    if(!root)continue
    if(filePath===root||filePath.startsWith(root+'/')){
      if(root.length>bestLength){best=root;bestLength=root.length}
    }
  }
  return best
}
function withinPackage(packageRoot:string,filePath:string){
  if(!filePath||filePath.startsWith('../')||path.posix.isAbsolute(filePath))return false
  if(packageRoot==='')return true
  return filePath===packageRoot||filePath.startsWith(packageRoot+'/')
}
function resolveSpecifier(packageRoot:string,fromPath:string,specifier:string,fileSet:Map<string,ParsedFile>,mappings?:PathMappings){
  let bases=mappings&&mappedPaths(specifier,mappings)
  if(!bases){
    if(specifier.startsWith('.'))bases=[path.posix.join(path.posix.dirname(fromPath),specifier)]
    else if(specifier.startsWith('@/')||specifier.startsWith('~/'))bases=[path.posix.join(packageRoot,'src',specifier.slice(2))]
    else return
  }
  for(const base of bases){
    if(!withinPackage(packageRoot,base))continue
    const hit=addExtensionCandidates(base).find(candidate=>fileSet.has(candidate))
    if(hit)return hit
  }
}
function containsSymbol(text:string,symbol:string){
  if(!symbol)return false
  return new RegExp('(?:^|[^\\w$])'+symbol.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'(?:$|[^\\w$])').test(text)
}
function lineLocator(source:string){
  const starts=[0]
  for(let i=0;i<source.length;i++)if(source.charCodeAt(i)===10)starts.push(i+1)
  return (offset:number)=>{
    let low=0,high=starts.length-1
    while(low<=high){
      const mid=(low+high)>>1
      if(starts[mid]<=offset)low=mid+1
      else high=mid-1
    }
    const line=Math.max(1,high+1)
    return {line,column:offset-starts[line-1]}
  }
}
function bindingNames(name:ts.BindingName):string[]{
  if(ts.isIdentifier(name))return [name.text]
  const result:string[]=[]
  for(const element of name.elements){
    if(ts.isOmittedExpression(element))continue
    result.push(...bindingNames(element.name))
  }
  return result
}
function hasModifier(node:ts.Node,kind:ts.SyntaxKind){
  const modifiers=(node as ts.Node & {modifiers?:ts.NodeArray<ts.ModifierLike>}).modifiers
  return modifiers?.some(modifier=>modifier.kind===kind)??false
}
function emptyShape():TypeShape{return{members:[],calls:[],refs:[]}}
function shapeSite(name:string,offset:number,locate:(offset:number)=>{line:number;column:number}):TypeSite{
  return {name,...locate(offset)}
}
function addLiteralEvents(type:ts.TypeNode|undefined,ast:ts.SourceFile,locate:(offset:number)=>{line:number;column:number},calls:TypeSite[]){
  if(!type)return
  if(ts.isLiteralTypeNode(type)&&ts.isStringLiteral(type.literal)){
    calls.push(shapeSite(type.literal.text,type.literal.getStart(ast)+1,locate))
  }else if(ts.isUnionTypeNode(type)||ts.isIntersectionTypeNode(type)){
    for(const item of type.types)addLiteralEvents(item,ast,locate,calls)
  }else if(ts.isParenthesizedTypeNode(type))addLiteralEvents(type.type,ast,locate,calls)
}
function fillShapeFromMembers(members:readonly ts.TypeElement[],shape:TypeShape,ast:ts.SourceFile,locate:(offset:number)=>{line:number;column:number}){
  for(const member of members){
    if(ts.isCallSignatureDeclaration(member)){
      addLiteralEvents(member.parameters[0]?.type,ast,locate,shape.calls)
    }else if((ts.isPropertySignature(member)||ts.isMethodSignature(member))&&member.name&&!ts.isComputedPropertyName(member.name)){
      const name=cleanName(member.name.getText(ast))
      if(!name)continue
      const quote=ts.isStringLiteralLike(member.name)?1:0
      shape.members.push(shapeSite(name,member.name.getStart(ast)+quote,locate))
    }
  }
}
function fillShapeFromType(node:ts.TypeNode|undefined,shape:TypeShape,ast:ts.SourceFile,locate:(offset:number)=>{line:number;column:number}){
  if(!node)return
  if(ts.isTypeLiteralNode(node))fillShapeFromMembers(node.members,shape,ast,locate)
  else if(ts.isIntersectionTypeNode(node)||ts.isUnionTypeNode(node))for(const item of node.types)fillShapeFromType(item,shape,ast,locate)
  else if(ts.isParenthesizedTypeNode(node))fillShapeFromType(node.type,shape,ast,locate)
  else if(ts.isTypeReferenceNode(node))shape.refs.push(node.typeName.getText(ast))
}
function shapeFromDeclaration(decl:ts.InterfaceDeclaration|ts.TypeAliasDeclaration,ast:ts.SourceFile,locate:(offset:number)=>{line:number;column:number}){
  const shape=emptyShape()
  if(ts.isInterfaceDeclaration(decl)){
    fillShapeFromMembers(decl.members,shape,ast,locate)
    for(const clause of decl.heritageClauses??[])for(const type of clause.types)shape.refs.push(type.expression.getText(ast))
  }else fillShapeFromType(decl.type,shape,ast,locate)
  return shape
}
function addTypeExport(file:Omit<ParsedFile,'path'>,name:string,target:TypeExport){
  const entries=file.typeExports.get(name)
  if(entries)entries.push(target)
  else file.typeExports.set(name,[target])
}
function collectTypeData(ast:ts.SourceFile,file:Omit<ParsedFile,'path'>,locate:(offset:number)=>{line:number;column:number}){
  for(const stmt of ast.statements){
    if((ts.isInterfaceDeclaration(stmt)||ts.isTypeAliasDeclaration(stmt))&&stmt.name){
      file.types.set(stmt.name.text,shapeFromDeclaration(stmt,ast,locate))
      if(hasModifier(stmt,ts.SyntaxKind.ExportKeyword)){
        addTypeExport(file,hasModifier(stmt,ts.SyntaxKind.DefaultKeyword)?'default':stmt.name.text,{local:stmt.name.text})
      }
    }
  }
  for(const stmt of ast.statements){
    if(!ts.isExportDeclaration(stmt))continue
    const specifier=stmt.moduleSpecifier&&ts.isStringLiteral(stmt.moduleSpecifier)?stmt.moduleSpecifier.text:undefined
    if(stmt.exportClause&&ts.isNamedExports(stmt.exportClause)){
      for(const element of stmt.exportClause.elements){
        const exported=element.name.text
        if(specifier){
          const imported=(element.propertyName??element.name).text
          addTypeExport(file,exported,{reexport:{specifier,imported}})
        }else{
          const local=(element.propertyName??element.name).text
          addTypeExport(file,exported,{local})
        }
      }
    }else if(specifier&&!stmt.exportClause){
      file.starTypeExports.push(specifier)
    }else if(specifier&&stmt.exportClause&&ts.isNamespaceExport(stmt.exportClause)){
      // namespace 重导出不展开成员，避免把同名类型直接当成组件声明。
    }
  }
}

function parseSlotScope(expression:string,locate:(offset:number)=>{line:number;column:number},startOffset:number){
  const text=expression.trim()
  if(!text)return {bindings:[] as SlotBinding[]}
  const prefix='function __slot('
  const source=`${prefix}${text}){}`
  const ast=ts.createSourceFile('slot.ts',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TS)
  const fn=ast.statements.find(ts.isFunctionDeclaration)
  const parameter=fn?.parameters[0]
  if(!parameter)return {bindings:[] as SlotBinding[]}
  const offset=startOffset+Math.max(0,expression.indexOf(text))
  if(ts.isIdentifier(parameter.name)){
    return {bindings:[] as SlotBinding[],proxy:{local:parameter.name.text,...locate(offset)}}
  }
  const bindings:SlotBinding[]=[]
  if(ts.isObjectBindingPattern(parameter.name)){
    for(const element of parameter.name.elements){
      if(ts.isOmittedExpression(element)||!ts.isIdentifier(element.name))continue
      let prop=element.name.text
      if(element.propertyName){
        if(!ts.isIdentifier(element.propertyName)&&!ts.isStringLiteral(element.propertyName))continue
        prop=element.propertyName.text
      }
      const relative=element.name.getStart(ast)-prefix.length
      bindings.push({prop:cleanName(prop),local:element.name.text,...locate(offset+Math.max(0,relative))})
    }
  }
  return {bindings}
}
function addParentBinding(file:Omit<ParsedFile,'path'>,imp:RawImport|undefined,prop:string){
  if(!imp)return
  const key=camel(prop)
  let imports=file.parentBindings.get(key)
  if(!imports)file.parentBindings.set(key,imports=new Set())
  imports.add(imp)
}

function parseTsInto(ast:ts.SourceFile,base:number,source:string,file:Omit<ParsedFile,'path'>,setup=false){
  const locateOrigin=lineLocator(source)
  const locate=(offset:number)=>locateOrigin(base+offset)
  collectTypeData(ast,file,locate)
  if(setup&&(ast.text.includes('defineEmits')||ast.text.includes('defineModel'))){
    for(const site of collectEmits(ast,base)){
      if(site.kind==='emit')file.emits.push({...site,...locateOrigin(site.offset)})
    }
  }
  const aliases=new Map<string,string[]>()
  for(const stmt of ast.statements){
    if(ts.isExportDeclaration(stmt)&&!stmt.moduleSpecifier&&stmt.exportClause&&ts.isNamedExports(stmt.exportClause)){
      for(const element of stmt.exportClause.elements){
        const local=(element.propertyName??element.name).text
        aliases.set(local,[...aliases.get(local)??[],element.name.text])
      }
    }else if(ts.isExportAssignment(stmt)&&!stmt.isExportEquals&&ts.isIdentifier(stmt.expression)){
      const local=stmt.expression.text
      aliases.set(local,[...aliases.get(local)??[],'default'])
    }
  }
  function addSymbol(name:string,offset:number,statement:ts.Node){
    const symbol:SymbolDef={name,...locate(offset)}
    if(statement.parent===ast){
      const names=aliases.get(name)
      if(hasModifier(statement,ts.SyntaxKind.ExportKeyword)){
        symbol.exports=[hasModifier(statement,ts.SyntaxKind.DefaultKeyword)?'default':name,...names??[]]
      }else symbol.exports=names
    }
    file.symbols.push(symbol)
  }
  function addEmitDecl(name:string,offset:number,lineColumn?:{line:number;column:number}){
    if(!name)return
    const position=lineColumn??locate(offset)
    file.emits.push({kind:'emitDecl',name,offset:0,end:0,line:position.line,column:position.column})
  }
  function addDirectEmitType(shape:TypeShape){
    for(const member of shape.members)addEmitDecl(member.name,0,member)
    for(const call of shape.calls)addEmitDecl(call.name,0,call)
    for(const ref of shape.refs)file.emitRefs.push({name:ref,line:0,column:0})
  }
  function addPropsType(shape:TypeShape){
    for(const member of shape.members)file.props.push({name:member.name,line:member.line,column:member.column})
    for(const ref of shape.refs)file.propRefs.push({name:ref,line:0,column:0})
  }
  function extractMacro(call:ts.CallExpression){
    if(!ts.isIdentifier(call.expression))return
    const name=call.expression.text
    if(name!=='defineProps'&&name!=='defineEmits'&&name!=='defineModel')return
    if(shadowed(call,name))return
    const position=locate(call.expression.getStart(ast))
    const type=call.typeArguments?.[0]
    if(name==='defineProps'){
      if(type){
        if(ts.isTypeReferenceNode(type))file.propRefs.push({name:type.typeName.getText(ast),line:position.line,column:position.column})
        else addPropsType(shapeFromTypeNode(type,ast,locate))
      }
      const arg=call.arguments[0]
      if(arg&&ts.isArrayLiteralExpression(arg)){
        for(const element of arg.elements){
          if(!ts.isStringLiteralLike(element)||!element.text)continue
          const p=locate(element.getStart(ast)+1)
          file.props.push({name:element.text,line:p.line,column:p.column})
        }
      }else if(arg&&ts.isObjectLiteralExpression(arg)){
        for(const member of arg.properties){
          if(!(ts.isPropertyAssignment(member)||ts.isShorthandPropertyAssignment(member)||ts.isMethodDeclaration(member)))continue
          if(!member.name||ts.isComputedPropertyName(member.name))continue
          const propName=cleanName(member.name.getText(ast))
          if(!propName)continue
          const p=locate(member.name.getStart(ast))
          file.props.push({name:propName,line:p.line,column:p.column})
        }
      }
      return
    }
    if(name==='defineEmits'){
      if(type){
        if(ts.isTypeReferenceNode(type))file.emitRefs.push({name:type.typeName.getText(ast),line:position.line,column:position.column})
        else addDirectEmitType(shapeFromTypeNode(type,ast,locate))
      }
      const arg=call.arguments[0]
      if(arg&&ts.isArrayLiteralExpression(arg)){
        for(const element of arg.elements){
          if(!ts.isStringLiteralLike(element)||!element.text)continue
          const p=locate(element.getStart(ast)+1)
          addEmitDecl(element.text,0,p)
        }
      }else if(arg&&ts.isObjectLiteralExpression(arg)){
        for(const member of arg.properties){
          if(!(ts.isPropertyAssignment(member)||ts.isShorthandPropertyAssignment(member)||ts.isMethodDeclaration(member)))continue
          if(!member.name||ts.isComputedPropertyName(member.name))continue
          if(!ts.isIdentifier(member.name)&&!ts.isStringLiteral(member.name))continue
          const p=locate(member.name.getStart(ast)+(ts.isStringLiteral(member.name)?1:0))
          addEmitDecl(member.name.text,0,p)
        }
      }
      return
    }
    const arg=call.arguments[0]
    let modelName:string,modelPosition:{line:number;column:number}
    if(arg&&(ts.isStringLiteral(arg)||ts.isNoSubstitutionTemplateLiteral(arg))&&arg.text){
      modelName=arg.text
      modelPosition=locate(arg.getStart(ast)+1)
    }else if(!arg||ts.isObjectLiteralExpression(arg)){
      modelName='modelValue'
      modelPosition=position
    }else return
    file.modelDefs.push({name:modelName,line:modelPosition.line,column:modelPosition.column})
  }
  const localConsts=new Map<string,string>()
  for(const stmt of ast.statements){
    if(!ts.isVariableStatement(stmt))continue
    for(const declaration of stmt.declarationList.declarations){
      if(ts.isIdentifier(declaration.name)&&declaration.initializer&&(ts.isStringLiteral(declaration.initializer)||ts.isNoSubstitutionTemplateLiteral(declaration.initializer))){
        localConsts.set(declaration.name.text,declaration.initializer.text)
      }
    }
  }
  function extractProvide(call:ts.CallExpression){
    const callee=call.expression
    const provide=ts.isIdentifier(callee)&&callee.text==='provide'||
      ts.isPropertyAccessExpression(callee)&&ts.isIdentifier(callee.expression)&&callee.expression.text==='Vue'&&callee.name.text==='provide'
    if(!provide)return
    const keyArg=call.arguments[0],valueArg=call.arguments[1]
    if(!keyArg||!valueArg||ts.isSpreadElement(valueArg))return
    let keys:string[]
    const rawKey=keyArg.getText(ast).trim()
    if(ts.isStringLiteral(keyArg)||ts.isNoSubstitutionTemplateLiteral(keyArg))keys=[keyArg.text]
    else if(ts.isIdentifier(keyArg)){
      const resolved=localConsts.get(keyArg.text)
      keys=[...new Set([resolved??keyArg.text,keyArg.text])]
    }else if(ts.isPropertyAccessExpression(keyArg))keys=[rawKey]
    else return
    const expression=valueArg.getText(ast).trim()
    if(!expression)return
    const position=locate(valueArg.getStart(ast))
    file.provides.push({keys,line:position.line,column:position.column,expression})
  }
  function scanDirectCall(expression:ts.Expression){
    if(!ts.isCallExpression(expression))return
    extractMacro(expression)
    extractProvide(expression)
  }
  for(const stmt of ast.statements){
    if(ts.isExpressionStatement(stmt))scanDirectCall(stmt.expression)
    else if(ts.isVariableStatement(stmt))for(const declaration of stmt.declarationList.declarations)if(declaration.initializer)scanDirectCall(declaration.initializer)
  }
  function visit(node:ts.Node){
    if(ts.isImportDeclaration(node)&&ts.isStringLiteral(node.moduleSpecifier)){
      const clause=node.importClause
      if(clause){
        const named=clause.namedBindings&&ts.isNamedImports(clause.namedBindings)
          ?clause.namedBindings.elements.map(element=>({local:element.name.text,imported:(element.propertyName??element.name).text}))
          :[]
        const namespaceLocal=clause.namedBindings&&ts.isNamespaceImport(clause.namedBindings)?clause.namedBindings.name.text:undefined
        const position=locate(node.getStart(ast))
        file.imports.push({specifier:node.moduleSpecifier.text,defaultLocal:clause.name?.text,namespaceLocal,named,line:position.line,column:position.column})
      }
    }
    if((ts.isFunctionDeclaration(node)||ts.isClassDeclaration(node)||ts.isInterfaceDeclaration(node)||ts.isTypeAliasDeclaration(node))&&node.name){
      addSymbol(node.name.text,node.name.getStart(ast),node)
    }
    if(ts.isVariableDeclaration(node)){
      const statement=ts.isVariableDeclarationList(node.parent)?node.parent.parent:node
      for(const name of bindingNames(node.name))addSymbol(name,node.name.getStart(ast),statement)
    }
    if(ts.isPropertyAssignment(node)||ts.isShorthandPropertyAssignment(node)){
      const name=cleanName(node.name.getText(ast))
      if(name&&!/[^\w$]/.test(name)){
        const target=ts.isShorthandPropertyAssignment(node)?node.name:node.name
        const position=locate(target.getStart(ast))
        file.properties.push({name,line:position.line,column:position.column})
      }
    }
    if(ts.isCallExpression(node)){
      const request=requestFact(node)
      if(request?.endpoint){
        const {line,column}=locate(node.getStart(ast))
        file.endpoints.push({endpoint:request.endpoint,callee:request.callee,line,column})
      }
    }
    ts.forEachChild(node,visit)
  }
  visit(ast)
}
function shapeFromTypeNode(node:ts.TypeNode,ast:ts.SourceFile,locate:(offset:number)=>{line:number;column:number}){
  const shape=emptyShape()
  fillShapeFromType(node,shape,ast,locate)
  return shape
}
const camel=(name:string)=>name.replace(/-([a-z])/g,(_,letter:string)=>letter.toUpperCase())

function componentImport<T extends ResolvedImport>(tag:string,imports:T[]){
  const local=camel(tag)
  const pascal=local.charAt(0).toUpperCase()+local.slice(1)
  const find=(name:string)=>imports.find(imp=>imp.defaultLocal===name||imp.named.some(named=>
    named.local===name&&(!imp.targetPath?.endsWith('.vue')||named.imported==='default')))
  return find(local)??(local!==pascal?find(pascal):undefined)
}
function* templateElements(children:ElementNode['children'],offset?:number):Generator<ElementNode>{
  for(const node of children){
    if(node.type!==NodeTypes.ELEMENT)continue
    if(offset!==undefined&&(offset<node.loc.start.offset||offset>node.loc.end.offset))continue
    yield node
    yield* templateElements(node.children,offset)
  }
}
function listener(prop:DirectiveNode){
  if(prop.name!=='on'||prop.arg?.type!==NodeTypes.SIMPLE_EXPRESSION||!prop.arg.isStatic||!prop.exp?.loc.source.trim())return
  return {name:prop.arg.content,start:prop.loc.start.offset,offset:prop.arg.loc.start.offset}
}
function parseVue(source:string,file:Omit<ParsedFile,'path'>){
  const vue=vueSource(source)
  for(const block of vue.tree.children){
    if(block.type!==NodeTypes.ELEMENT||block.tag!=='script'||block.props.some(p=>p.name==='src'))continue
    const script=vue.script(block)
    if(script)parseTsInto(script,block.children[0].loc.start.offset,source,file,block.props.some(p=>p.name==='setup'))
  }
  const locate=lineLocator(source)
  function parseSlotOutlet(node:ElementNode){
    let name:string|undefined
    let hasStaticName=false
    for(const prop of node.props){
      if(prop.type===NodeTypes.ATTRIBUTE&&prop.name==='name'){
        name=prop.value?.content??'';hasStaticName=true
      }else if(prop.type===NodeTypes.DIRECTIVE&&prop.name==='bind'&&prop.arg?.type===NodeTypes.SIMPLE_EXPRESSION&&prop.arg.isStatic&&prop.arg.content==='name'&&prop.exp){
        const expression=prop.exp.loc.source.trim()
        if(/^['"`][^'"`]*['"`]$/.test(expression)){name=cleanName(expression);hasStaticName=true}
        else return
      }
    }
    if(!hasStaticName)name='default'
    if(!name)return
    const position=locate(node.loc.start.offset)
    const props:PropUse[]=[]
    for(const prop of node.props){
      if(prop.type!==NodeTypes.DIRECTIVE||prop.name!=='bind'||!prop.arg||prop.arg.type!==NodeTypes.SIMPLE_EXPRESSION||!prop.arg.isStatic||!prop.exp)continue
      const propName=prop.arg.content
      if(propName==='name')continue
      const expression=prop.exp.loc.source.trim()
      if(!expression)continue
      const at=locate(prop.loc.start.offset)
      props.push({name:propName,expression,...at})
    }
    file.slotOutlets.push({name,...position,props})
  }
  function parseSlotUse(node:ElementNode,directive:DirectiveNode):SlotUse|undefined{
    if(directive.arg&&(directive.arg.type!==NodeTypes.SIMPLE_EXPRESSION||!directive.arg.isStatic))return
    const name=directive.arg?.content||'default'
    if(!name)return
    const expression=directive.exp?.loc.source.trim()??''
    const scope=expression&&directive.exp?parseSlotScope(expression,locate,directive.exp.loc.start.offset):{bindings:[]}
    const position=locate(node.loc.start.offset)
    return {name,...position,...scope,content:source.slice(node.loc.start.offset,node.loc.end.offset)}
  }
  function addSlotScopeBindings(imp:RawImport|undefined,slot:SlotUse){
    if(!imp)return
    for(const binding of slot.bindings)addParentBinding(file,imp,binding.prop)
    if(slot.proxy){
      const proxy=slot.proxy.local.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
      const re=new RegExp('\\b'+proxy+'\\s*\\??\\.\\s*([\\w$]+)','g')
      for(const match of slot.content.matchAll(re))addParentBinding(file,imp,match[1])
    }
  }
  function visitElement(node:ElementNode,outer:ReadonlySet<string>=new Set()){
    const locals=new Set(outer)
    for(const p of node.props){
      if(p.type!==NodeTypes.DIRECTIVE||!p.exp||(p.name!=='for'&&p.name!=='slot'))continue
      const names=p.name==='for'?p.exp.loc.source.split(/\s+(?:in|of)\s+/)[0]:p.exp.loc.source
      for(const id of names.match(/[\w$]+/g)??[])locals.add(id)
    }
    if(node.tag==='slot'){
      parseSlotOutlet(node)
      for(const child of node.children)if(child.type===NodeTypes.ELEMENT)visitElement(child,locals)
      return
    }
    const imp=componentImport(node.tag,file.imports)
    const isComponent=node.tag!=='template'&&(imp||/^[A-Z]|-/.test(node.tag))
    if(!isComponent){
      for(const child of node.children)if(child.type===NodeTypes.ELEMENT)visitElement(child,locals)
      return
    }
    const usage:TemplateUsage={tag:node.tag,...locate(node.loc.start.offset),props:[],events:[],slots:[]}
    for(const prop of node.props){
      if(prop.type!==NodeTypes.DIRECTIVE||!prop.exp)continue
      const expression=prop.exp.loc.source.trim()
      if(!expression)continue
      const position=locate(prop.loc.start.offset)
      if(prop.name==='bind'&&prop.arg?.type===NodeTypes.SIMPLE_EXPRESSION&&prop.arg.isStatic){
        const name=prop.arg.content
        if(imp&&/^[\w$]+(?:\.[\w$]+)*$/.test(expression))addParentBinding(file,imp,name)
        if(!['class','style','key','ref','is'].includes(name))usage.props.push({name,expression,...position,local:locals.has(expression.split(/[.(]/)[0])})
      }else if(prop.name==='model'){
        let name='modelValue'
        if(prop.arg){
          if(prop.arg.type!==NodeTypes.SIMPLE_EXPRESSION||!prop.arg.isStatic||!prop.arg.content)continue
          name=prop.arg.content
        }
        usage.props.push({name,expression,...position,local:locals.has(expression.split(/[.(]/)[0])})
        usage.events.push({name:'update:'+name,expression,...position})
        if(imp&&/^[\w$]+(?:\.[\w$]+)*$/.test(expression))addParentBinding(file,imp,name)
      }else{
        const event=listener(prop)
        if(event)usage.events.push({name:event.name,expression,...locate(event.offset)})
      }
      if(prop.name==='slot'){
        const slot=parseSlotUse(node,prop)
        if(slot){usage.slots.push(slot);addSlotScopeBindings(imp,slot)}
      }
    }
    file.templateUsages.push(usage)
    for(const child of node.children){
      if(child.type!==NodeTypes.ELEMENT)continue
      if(child.tag==='template'){
        const slotDirective=child.props.find(prop=>prop.type===NodeTypes.DIRECTIVE&&prop.name==='slot') as DirectiveNode|undefined
        if(slotDirective){
          const slot=parseSlotUse(child,slotDirective)
          if(slot){usage.slots.push(slot);addSlotScopeBindings(imp,slot)}
          visitElement(child,locals)
          continue
        }
      }
      visitElement(child,locals)
    }
  }
  for(const template of vue.tree.children){
    if(template.type!==NodeTypes.ELEMENT||template.tag!=='template')continue
    for(const child of template.children)if(child.type===NodeTypes.ELEMENT)visitElement(child)
  }
}
function parseFile(filePath:string,text:string):ParsedFile{
  const file:Omit<ParsedFile,'path'>={
    imports:[],templateUsages:[],slotOutlets:[],parentBindings:new Map(),emits:[],emitRefs:[],props:[],propRefs:[],modelDefs:[],
    symbols:[],properties:[],endpoints:[],provides:[],types:new Map(),typeExports:new Map(),starTypeExports:[]
  }
  if(/\.vue$/i.test(filePath)){
    parseVue(text,file)
  }else{
    const kind=/\.(?:tsx|jsx)$/i.test(filePath)?ts.ScriptKind.TSX:ts.ScriptKind.TS
    parseTsInto(ts.createSourceFile(filePath,text,ts.ScriptTarget.Latest,true,kind),0,text,file)
  }
  return {path:filePath,...file}
}
export function vueEventAt(source:string,start:number,end=start,vue=vueSource(source)){
  for(const block of vue.tree.children){
    if(block.type!==NodeTypes.ELEMENT||start<block.loc.start.offset||end>block.loc.end.offset)continue
    if(block.tag==='script'&&block.props.some(p=>p.name==='setup')&&!block.props.some(p=>p.name==='src')){
      const body=block.children[0]?.loc
      if(!body||start<body.start.offset||end>body.end.offset||(!body.source.includes('defineEmits')&&!body.source.includes('defineModel')))continue
      const script=vue.script(block)
      if(!script)continue
      for(const site of collectEmits(script,body.start.offset)){
        const quoted=start===site.offset-1&&end===site.end+1&&/['"\x60]/.test(source[start])
        if(quoted||(site.offset<=start&&end<=site.end)||(site.callee&&site.callee.start<=start&&end<=site.callee.end)){
          const column=site.offset-source.lastIndexOf('\n',site.offset-1)-1
          return {prop:site.name,offset:site.offset,event:{kind:site.kind,column}}
        }
      }
    }
    if(block.tag!=='template')continue
    for(const node of templateElements(block.children,start)){
      if(node.tag==='slot')continue
      if(!/^[A-Z]|-/.test(node.tag))continue
      for(const prop of node.props){
        if(prop.type!==NodeTypes.DIRECTIVE)continue
        const event=listener(prop)
        if(event&&event.start<=start&&end<=event.offset+event.name.length){
          const {name,offset}=event
          return {prop:name,offset,event:{kind:'listener' as const,column:offset-source.lastIndexOf('\n',offset-1)-1}}
        }
      }
    }
  }
}

function importNames(imp:ResolvedImport){
  const names:{local:string;imported:string}[]=[]
  if(imp.defaultLocal)names.push({local:imp.defaultLocal,imported:'default'})
  names.push(...imp.named)
  return names
}
function resolveComponentTarget(tag:string,imports:ResolvedImport[]){
  return componentImport(tag,imports)?.targetPath
}
const short=(text:string)=>text.length>72?text.slice(0,69)+'...':text
function hasTypeSurface(file:ParsedFile){
  return file.types.size>0||file.typeExports.size>0||file.starTypeExports.length>0
}
function tagMatches(tag:string,symbol:string,imports:ResolvedImport[]){
  if(tag===symbol||camel(tag)===symbol)return true
  const imp=componentImport(tag,imports)
  return !!imp&&(imp.defaultLocal===symbol||imp.named.some(name=>name.local===symbol))
}
function escapeRegExp(text:string){
  return text.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
}
function proxyUses(slot:SlotUse,prop:string){
  if(!slot.proxy)return false
  return new RegExp('\\b'+escapeRegExp(slot.proxy.local)+'\\s*\\??\\.\\s*'+escapeRegExp(prop)+'(?:\\b|$)').test(slot.content)
}
function slotReceivers(slot:SlotUse,prop:string){
  const result:{line:number;column:number;label:string}[]=[]
  const key=camel(prop)
  for(const binding of slot.bindings){
    if(camel(binding.prop)!==key)continue
    result.push({line:binding.line,column:binding.column,label:binding.local})
  }
  if(proxyUses(slot,prop)){
    result.push({line:slot.line,column:slot.column,label:`${slot.proxy!.local}.${prop}`})
  }
  return result
}

export class ProjectRelationIndex {
  private packages=new Map<string,Map<string,ParsedFile>>()
  private mappings=new Map<string,PathMappings>()
  private parents=new Map<string,Map<string,Set<ParsedFile>>>()
  private views=new Map<string,PackageView>()

  setMappings(packageRoot:string,mappings:PathMappings){
    this.mappings.set(packageRoot,mappings)
    this.views.delete(packageRoot)
  }

  private addParentBindings(packageRoot:string,file:ParsedFile){
    if(!file.parentBindings.size)return
    let parents=this.parents.get(packageRoot)
    if(!parents)this.parents.set(packageRoot,parents=new Map())
    for(const key of file.parentBindings.keys()){
      let entries=parents.get(key)
      if(!entries)parents.set(key,entries=new Set())
      entries.add(file)
    }
  }
  private removeParentBindings(packageRoot:string,file:ParsedFile){
    const parents=this.parents.get(packageRoot)
    if(!parents)return
    for(const key of file.parentBindings.keys()){
      const entries=parents.get(key)
      if(!entries)continue
      entries.delete(file)
      if(!entries.size)parents.delete(key)
    }
    if(!parents.size)this.parents.delete(packageRoot)
  }
  private detachFile(packageRoot:string,filePath:string){
    const files=this.packages.get(packageRoot)
    const file=files?.get(filePath)
    if(!files||!file)return
    this.removeParentBindings(packageRoot,file)
    files.delete(filePath)
    if(!files.size)this.packages.delete(packageRoot)
  }
  private addImportEdges(view:PackageView,file:ParsedFile,resolved:ResolvedImport[]){
    const byTarget=new Map<string,ResolvedImport[]>()
    for(const imp of resolved){
      if(!imp.targetPath)continue
      const list=byTarget.get(imp.targetPath)
      if(list)list.push(imp)
      else byTarget.set(imp.targetPath,[imp])
    }
    for(const [target,imps] of byTarget){
      let map=view.importsByTarget.get(target)
      if(!map)view.importsByTarget.set(target,map=new Map())
      map.set(file.path,imps)
    }
  }
  private removeImportEdges(view:PackageView,filePath:string){
    const resolved=view.resolvedImports.get(filePath)??[]
    for(const imp of resolved){
      if(!imp.targetPath)continue
      const map=view.importsByTarget.get(imp.targetPath)
      if(!map)continue
      map.delete(filePath)
      if(!map.size)view.importsByTarget.delete(imp.targetPath)
    }
  }
  private indexUsages(view:PackageView,file:ParsedFile){
    const resolved=view.resolvedImports.get(file.path)??[]
    const uses:ComponentUse[]=[]
    for(const usage of file.templateUsages){
      const target=resolveComponentTarget(usage.tag,resolved)
      const use:ComponentUse={parent:file,usage,target}
      uses.push(use)
      if(!target)continue
      let byParent=view.usagesByTarget.get(target)
      if(!byParent)view.usagesByTarget.set(target,byParent=new Map())
      let list=byParent.get(file.path)
      if(list)list.push(use)
      else byParent.set(file.path,[use])
    }
    view.usagesByParent.set(file.path,uses)
  }
  private removeIndexedUsages(view:PackageView,filePath:string){
    const old=view.usagesByParent.get(filePath)??[]
    for(const use of old){
      if(!use.target)continue
      const byParent=view.usagesByTarget.get(use.target)
      if(!byParent)continue
      byParent.delete(filePath)
      if(!byParent.size)view.usagesByTarget.delete(use.target)
    }
    view.usagesByParent.delete(filePath)
  }
  private addViewFile(view:PackageView,file:ParsedFile){
    const packageRoot=view.packageRoot
    const files=this.packages.get(packageRoot)!
    const resolved=file.imports.map(imp=>({...imp,targetPath:resolveSpecifier(packageRoot,file.path,imp.specifier,files,this.mappings.get(packageRoot))}))
    view.resolvedImports.set(file.path,resolved)
    const targets=new Map<RawImport,string|undefined>()
    file.imports.forEach((imp,index)=>targets.set(imp,resolved[index].targetPath))
    view.resolvedTargets.set(file.path,targets)
    this.addImportEdges(view,file,resolved)
    this.computeEffective(view,file)
    this.indexUsages(view,file)
  }
  private removeViewFile(view:PackageView,filePath:string){
    this.removeImportEdges(view,filePath)
    this.removeIndexedUsages(view,filePath)
    view.resolvedImports.delete(filePath)
    view.resolvedTargets.delete(filePath)
    view.effectiveProps.delete(filePath)
    view.effectiveEmits.delete(filePath)
  }

  updateFile(packageRoot:string,filePath:string,text:string){
    if(!withinPackage(packageRoot,filePath))return
    const file=parseFile(filePath,text)
    let files=this.packages.get(packageRoot)
    const old=files?.get(filePath)
    const view=this.views.get(packageRoot)
    if(view&&old&&!hasTypeSurface(old)&&!hasTypeSurface(file)){
      this.removeParentBindings(packageRoot,old)
      this.removeViewFile(view,filePath)
      files!.set(filePath,file)
      this.addParentBindings(packageRoot,file)
      this.addViewFile(view,file)
      return
    }
    if(old){
      this.detachFile(packageRoot,filePath)
      files=this.packages.get(packageRoot)
    }
    if(view)this.views.delete(packageRoot)
    if(!files){files=new Map();this.packages.set(packageRoot,files)}
    files.set(filePath,file)
    this.addParentBindings(packageRoot,file)
  }
  removeFile(packageRoot:string,filePath:string){
    this.detachFile(packageRoot,filePath)
    this.views.delete(packageRoot)
  }
  clear(packageRoot?:string){
    if(packageRoot===undefined){
      this.packages.clear();this.mappings.clear();this.parents.clear();this.views.clear()
    }else{
      this.packages.delete(packageRoot);this.mappings.delete(packageRoot);this.parents.delete(packageRoot);this.views.delete(packageRoot)
    }
  }
  count(packageRoot:string){return this.packages.get(packageRoot)?.size??0}

  private view(packageRoot:string){
    let view=this.views.get(packageRoot)
    if(view)return view
    const files=this.packages.get(packageRoot)??new Map<string,ParsedFile>()
    view={
      packageRoot,resolvedImports:new Map(),resolvedTargets:new Map(),importsByTarget:new Map(),
      usagesByParent:new Map(),usagesByTarget:new Map(),effectiveProps:new Map(),effectiveEmits:new Map()
    }
    const mappings=this.mappings.get(packageRoot)
    for(const file of files.values()){
      const resolved=file.imports.map(imp=>({...imp,targetPath:resolveSpecifier(packageRoot,file.path,imp.specifier,files,mappings)}))
      view.resolvedImports.set(file.path,resolved)
      const targets=new Map<RawImport,string|undefined>()
      file.imports.forEach((imp,index)=>targets.set(imp,resolved[index].targetPath))
      view.resolvedTargets.set(file.path,targets)
      this.addImportEdges(view,file,resolved)
    }
    for(const file of files.values())this.computeEffective(view,file)
    for(const file of files.values())this.indexUsages(view,file)
    this.views.set(packageRoot,view)
    return view
  }

  private appendUnique<T extends {name:string;path:string;line:number;column:number}>(target:T[],seen:Set<string>,items:T[]){
    for(const item of items){
      const key=[item.name,item.path,item.line,item.column].join('\0')
      if(seen.has(key))continue
      seen.add(key);target.push(item)
    }
  }
  private resolveExportedType(view:PackageView,filePath:string,exportName:string,visited:Set<string>,result:{members:ResolvedPropSite[];calls:ResolvedPropSite[]}){
    const key='export:'+filePath+'\0'+exportName
    if(visited.has(key))return
    visited.add(key)
    const files=this.packages.get(view.packageRoot)!
    const file=files.get(filePath)
    if(!file)return
    const entries=file.typeExports.get(exportName)
    if(entries){
      for(const entry of entries){
        if(entry.local)this.resolveNamedType(view,filePath,entry.local,visited,result)
        else if(entry.reexport){
          const target=resolveSpecifier(view.packageRoot,filePath,entry.reexport.specifier,files,this.mappings.get(view.packageRoot))
          if(target)this.resolveExportedType(view,target,entry.reexport.imported,visited,result)
        }
      }
    }
    for(const specifier of file.starTypeExports){
      const target=resolveSpecifier(view.packageRoot,filePath,specifier,files,this.mappings.get(view.packageRoot))
      if(target)this.resolveExportedType(view,target,exportName,visited,result)
    }
  }
  private resolveNamedType(view:PackageView,filePath:string,name:string,visited:Set<string>,result:{members:ResolvedPropSite[];calls:ResolvedPropSite[]}){
    const key='type:'+filePath+'\0'+name
    if(visited.has(key))return
    const files=this.packages.get(view.packageRoot)!
    const file=files.get(filePath)
    if(!file)return
    visited.add(key)
    if(name.includes('.')){
      const [namespace,...rest]=name.split('.')
      const imp=file.imports.find(item=>item.namespaceLocal===namespace)
      if(imp){
        const target=view.resolvedTargets.get(filePath)?.get(imp)
        if(target)this.resolveExportedType(view,target,rest.join('.'),visited,result)
      }
      return
    }
    const localShape=file.types.get(name)
    if(localShape){
      for(const member of localShape.members)result.members.push({name:member.name,path:filePath,line:member.line,column:member.column})
      for(const call of localShape.calls)result.calls.push({name:call.name,path:filePath,line:call.line,column:call.column})
      for(const ref of localShape.refs)this.resolveNamedType(view,filePath,ref,visited,result)
      return
    }
    for(const imp of file.imports){
      if(imp.defaultLocal===name){
        const target=view.resolvedTargets.get(filePath)?.get(imp)
        if(target)this.resolveExportedType(view,target,'default',visited,result)
        return
      }
      const named=imp.named.find(item=>item.local===name)
      if(named){
        const target=view.resolvedTargets.get(filePath)?.get(imp)
        if(target)this.resolveExportedType(view,target,named.imported,visited,result)
        return
      }
    }
  }
  private computeEffective(view:PackageView,file:ParsedFile){
    const rawProps:ResolvedPropSite[]=file.props.map(prop=>({name:prop.name,line:prop.line,column:prop.column,path:prop.path??file.path}))
    const rawEmits:ResolvedEmitSite[]=file.emits.map(site=>({...site,line:site.line,column:site.column,path:site.path??file.path}))
    const propsSeen=new Set<string>()
    const props:ResolvedPropSite[]=[]
    this.appendUnique(props,propsSeen,rawProps)
    for(const ref of file.propRefs){
      const resolved={members:[] as ResolvedPropSite[],calls:[] as ResolvedPropSite[]}
      this.resolveNamedType(view,file.path,ref.name,new Set(),resolved)
      this.appendUnique(props,propsSeen,resolved.members)
    }
    for(const model of file.modelDefs){
      this.appendUnique(props,propsSeen,[{name:model.name,line:model.line,column:model.column,path:file.path}])
    }
    view.effectiveProps.set(file.path,props)
    const emitsSeen=new Set<string>()
    const emits:ResolvedEmitSite[]=[]
    this.appendUnique(emits,emitsSeen,rawEmits)
    for(const ref of file.emitRefs){
      const resolved={members:[] as ResolvedPropSite[],calls:[] as ResolvedPropSite[]}
      this.resolveNamedType(view,file.path,ref.name,new Set(),resolved)
      for(const member of resolved.members){
        this.appendUnique(emits,emitsSeen,[{kind:'emitDecl',name:member.name,offset:0,end:0,path:member.path,line:member.line,column:member.column}])
      }
      for(const call of resolved.calls){
        this.appendUnique(emits,emitsSeen,[{kind:'emitDecl',name:call.name,offset:0,end:0,path:call.path,line:call.line,column:call.column}])
      }
    }
    for(const model of file.modelDefs){
      this.appendUnique(emits,emitsSeen,[{kind:'emitDecl',name:'update:'+model.name,offset:0,end:0,path:file.path,line:model.line,column:model.column}])
    }
    view.effectiveEmits.set(file.path,emits)
  }

  // 未解析的静态导入留给语言服务核实，不作为模型的已确认关系。
  parentFiles(packageRoot:string,childPath:string,prop:string):string[]{
    const files=this.packages.get(packageRoot)
    const key=camel(prop)
    const parents=this.parents.get(packageRoot)?.get(key)
    if(!files?.has(childPath)||!parents)return []
    const view=this.view(packageRoot)
    const result:string[]=[]
    for(const file of parents){
      if(file.path===childPath)continue
      for(const imp of file.parentBindings.get(key)!){
        const target=view.resolvedTargets.get(file.path)?.get(imp)
        if(target!==undefined&&target!==childPath)continue
        result.push(file.path)
        break
      }
    }
    return result
  }

  // computed 内部读取 props 时，只沿唯一、已解析的静态传入继续；多处使用留给用户选分支。
  propSource(packageRoot:string,childPath:string,prop:string){
    const files=this.packages.get(packageRoot)
    if(!files?.has(childPath))return
    const key=camel(prop)
    const view=this.view(packageRoot)
    let result:{path:string;expression:string;line:number}|undefined
    for(const uses of view.usagesByTarget.get(childPath)?.values()??[]){
      for(const {parent:file,usage} of uses){
        if(file.path===childPath)continue
        for(const {name,expression,line,local} of usage.props){
          if(camel(name)!==key)continue
          if(local||result||!/^[\w$]+(?:\.[\w$]+)*$|^[\w$]+\(\s*[\w$]+(?:\.[\w$]+)*\s*\)$/.test(expression))return
          result={path:file.path,expression,line}
        }
      }
    }
    return result
  }

  importPath(packageRoot:string,from:string,specifier:string){
    const files=this.packages.get(packageRoot)
    if(files?.has(from))return resolveSpecifier(packageRoot,from,specifier,files,this.mappings.get(packageRoot))
  }

  provider(packageRoot:string,path:string,key:string){
    const files=this.packages.get(packageRoot)
    if(!files?.has(path))return
    const view=this.view(packageRoot)
    const targetKey=key.trim()
    const found:{path:string;line:number;expression:string}[]=[]
    const seen=new Set<string>([path])
    const queue=[path]
    while(queue.length){
      const child=queue.shift()!
      const parentsByChild=view.usagesByTarget.get(child)
      if(!parentsByChild)continue
      for(const parentPath of parentsByChild.keys()){
        if(seen.has(parentPath))continue
        seen.add(parentPath);queue.push(parentPath)
        const parent=files.get(parentPath)
        if(!parent)continue
        for(const site of parent.provides){
          if(site.keys.includes(targetKey))found.push({path:parentPath,line:site.line,expression:site.expression})
        }
      }
    }
    if(found.length!==1)return
    return found[0]
  }

  // 同一父组件可能把第二次确认接到同一对象的另一个方法。只作候选，不算作原组件的直接监听。
  companionEvents(packageRoot:string,match:IndexMatch){
    const files=this.packages.get(packageRoot)
    const file=files?.get(match.path)
    const receiver=(expression:string)=>expression.trim().match(/^([\w$]+)\.[\w$]+$/)?.[1]
    const owner=match.listener&&receiver(match.listener)
    if(!files||!file||!owner)return []
    const view=this.view(packageRoot)
    const source=file.templateUsages.flatMap(u=>u.events).find(e=>e.line===match.line&&e.column===match.column&&e.expression.trim()===match.listener)
    if(!source)return []
    const hits:{listenerLine:number;expression:string;path:string;line:number}[]=[]
    for(const use of view.usagesByParent.get(file.path)??[]){
      const target=use.target
      for(const event of use.usage.events){
        if(event.name!==source.name||event.expression.trim()===match.listener||receiver(event.expression)!==owner)continue
        if(!target)continue
        for(const site of view.effectiveEmits.get(target)??[]){
          if(site.kind==='emit'&&camel(site.name)===camel(event.name))hits.push({listenerLine:event.line,expression:event.expression.trim(),path:target,line:site.line})
        }
      }
    }
    return hits
  }

  lookup(packageRoot:string,input:IndexLookup):IndexMatch[]{
    const files=this.packages.get(packageRoot)
    if(!files)return []
    const currentPath=input.path
    if(!files.has(currentPath))return []
    const view=this.view(packageRoot)
    const current=files.get(currentPath)!
    const symbol=(input.symbol??'').trim()
    const propKey=camel(symbol)
    const limit=Math.max(1,input.limit??8)
    const currentImports=view.resolvedImports.get(currentPath)??[]
    const matches:IndexMatch[]=[]
    const add=(match:IndexMatch)=>matches.push(match)
    const atEvent=(p:{line:number;column:number;name:string})=>p.line===input.line&&p.column===input.event?.column&&p.name===symbol
    const effectiveEmits=view.effectiveEmits.get(currentPath)??[]
    const addChildEvents=(target:string,name:string)=>{
      for(const site of view.effectiveEmits.get(target)??[]){
        if(camel(site.name)!==camel(name))continue
        const call=site.kind==='emit'
        add({path:site.path||target,line:site.line,column:site.column,relation:'event',label:(call?'子组件触发 ':'子组件声明 ')+site.name,score:call?130:120})
      }
    }
    // 显式选中事件名时，只返回这个组件标签和该事件之间可证明的关系。
    if(input.event?.kind==='listener'){
      for(const usage of current.templateUsages){
        if(!usage.events.some(atEvent))continue
        const target=resolveComponentTarget(usage.tag,currentImports)
        if(target)addChildEvents(target,symbol)
      }
      return matches.sort((a,b)=>b.score-a.score).slice(0,limit)
    }
    if(input.event&&!effectiveEmits.some(site=>site.kind===input.event?.kind&&atEvent(site)))return []
    const emitted=new Set<string>()
    if(input.event){
      for(const site of effectiveEmits)if(site.name===symbol)emitted.add(camel(site.name))
    }else if(symbol){
      for(const site of effectiveEmits)if(site.kind==='emit'&&site.owner===symbol)emitted.add(camel(site.name))
    }
    const addListeners=(other:ParsedFile,usage:TemplateUsage)=>{
      for(const event of usage.events){
        if(!emitted.has(camel(event.name)))continue
        add({path:other.path,line:event.line,column:event.column,relation:'event',listener:event.expression.trim(),consumer:true,label:`监听 ${event.name} → ${short(event.expression)}`,score:130})
      }
    }
    if(input.event){
      const byParent=view.usagesByTarget.get(currentPath)
      if(byParent)for(const uses of byParent.values())for(const use of uses){
        if(use.parent.path===currentPath)continue
        addListeners(use.parent,use.usage)
      }
      return matches.slice(0,limit)
    }
    const currentTargets=new Set<string>()
    for(const usage of current.templateUsages){
      const target=resolveComponentTarget(usage.tag,currentImports)
      if(target)currentTargets.add(target)
    }
    const exports=new Set<string>()
    if(symbol){
      for(const definition of current.symbols){
        if(definition.name!==symbol)continue
        for(const name of definition.exports??[])exports.add(name)
        add({path:currentPath,line:definition.line,column:definition.column,relation:'definition',label:'当前文件符号',score:110})
      }
      for(const prop of view.effectiveProps.get(currentPath)??[]){
        if(camel(prop.name)===propKey)add({path:prop.path,line:prop.line,column:prop.column,relation:'propDecl',label:'组件属性声明',score:108})
      }
      for(const property of current.properties){
        if(property.name===symbol)add({path:currentPath,line:property.line,column:property.column,relation:'property',label:'属性赋值',score:104})
      }
      for(const imp of currentImports){
        if(!imp.targetPath)continue
        const target=files.get(imp.targetPath)
        if(!target)continue
        for(const property of target.properties){
          if(property.name===symbol)add({path:target.path,line:property.line,column:property.column,relation:'property',label:'依赖文件属性 '+property.name,score:65})
        }
        const binding=importNames(imp).find(name=>name.local===symbol)
        if(!binding)continue
        add({path:currentPath,line:imp.line,column:imp.column,relation:'import',label:'导入符号 '+symbol,score:92})
        for(const definition of target.symbols){
          if(definition.exports?.includes(binding.imported))add({path:target.path,line:definition.line,column:definition.column,relation:'definition',label:'导入定义 '+definition.name,score:105})
        }
      }
    }
    for(const endpoint of current.endpoints){
      add({path:currentPath,line:endpoint.line,column:endpoint.column,relation:'api',label:'接口 '+endpoint.endpoint,score:symbol&&containsSymbol(endpoint.callee,symbol)?75:15})
    }
    if(symbol){
      for(const usage of current.templateUsages){
        const target=resolveComponentTarget(usage.tag,currentImports)
        if(!target)continue
        if(tagMatches(usage.tag,symbol,currentImports))add({path:target,line:1,column:0,relation:'component',label:'子组件 '+path.posix.basename(target),score:106})
        for(const prop of usage.props.filter(prop=>containsSymbol(prop.expression,symbol)||camel(prop.name)===propKey)){
          add({path:currentPath,line:prop.line,column:prop.column,relation:'prop',...(containsSymbol(prop.expression,symbol)?{consumer:true}:{}),label:`传给 ${path.posix.basename(target)} 的 ${prop.name}${prop.expression?' = '+short(prop.expression):''}`,score:108})
        }
        for(const event of usage.events.filter(event=>containsSymbol(event.expression,symbol))){
          add({path:currentPath,line:event.line,column:event.column,relation:'event',consumer:true,label:`事件 ${event.name} → ${short(event.expression)}`,score:100})
          addChildEvents(target,event.name)
        }
      }
    }

    if(symbol){
      for(const childPath of currentTargets){
        for(const prop of view.effectiveProps.get(childPath)??[]){
          if(camel(prop.name)===propKey)add({path:prop.path,line:prop.line,column:prop.column,relation:'propDecl',label:`${path.posix.basename(prop.path)} 的 ${prop.name} 属性`,score:102})
        }
      }
      for(const [otherPath,imps] of view.importsByTarget.get(currentPath)??[]){
        if(otherPath===currentPath)continue
        const other=files.get(otherPath)
        if(!other)continue
        for(const imp of imps){
          if(importNames(imp).some(name=>exports.has(name.imported)))add({path:other.path,line:imp.line,column:imp.column,relation:'import',label:'被其他文件导入',score:95})
        }
      }
    }
    const targetUses=view.usagesByTarget.get(currentPath)
    if(targetUses){
      for(const uses of targetUses.values())for(const use of uses){
        const other=use.parent,usage=use.usage
        if(other.path===currentPath)continue
        add({path:other.path,line:usage.line,column:usage.column,relation:'component',label:'父组件使用 '+usage.tag,score:88})
        if(symbol)for(const prop of usage.props.filter(prop=>containsSymbol(prop.expression,symbol)||camel(prop.name)===propKey)){
          add({path:other.path,line:prop.line,column:prop.column,relation:'prop',label:`传入 ${prop.name}${prop.expression?' = '+short(prop.expression):''}`,score:110})
        }
        if(emitted.size){addListeners(other,usage);continue}
        if(symbol)for(const event of usage.events.filter(event=>containsSymbol(event.expression,symbol))){
          add({path:other.path,line:event.line,column:event.column,relation:'event',label:`监听 ${event.name} → ${short(event.expression)}`,score:108})
        }
      }
    }

    if(symbol){
      for(const outlet of current.slotOutlets){
        for(const prop of outlet.props){
          if(camel(prop.name)!==propKey&&!containsSymbol(prop.expression,symbol))continue
          add({path:currentPath,line:prop.line,column:prop.column,relation:'slotProp',label:`插槽作用域 ${prop.name} = ${short(prop.expression)}`,score:108})
          const parents=view.usagesByTarget.get(currentPath)
          if(!parents)continue
          for(const uses of parents.values())for(const use of uses){
            if(use.parent.path===currentPath)continue
            for(const slot of use.usage.slots){
              if(slot.name!==outlet.name)continue
              for(const receiver of slotReceivers(slot,prop.name)){
                add({path:use.parent.path,line:receiver.line,column:receiver.column,relation:'slotProp',consumer:true,label:`插槽作用域 ${prop.name} → ${receiver.label}`,score:112})
              }
            }
          }
        }
      }
      for(const usage of current.templateUsages){
        const target=resolveComponentTarget(usage.tag,currentImports)
        if(!target)continue
        const child=files.get(target)
        if(!child)continue
        for(const slot of usage.slots){
          const outlets=child.slotOutlets.filter(outlet=>outlet.name===slot.name)
          if(!outlets.length)continue
          if(symbol===slot.name||camel(slot.name)===symbol){
            add({path:target,line:outlets[0].line,column:outlets[0].column,relation:'slot',label:`插槽 ${slot.name}`,score:100})
          }
          for(const outlet of outlets)for(const prop of outlet.props){
            const bound=slot.bindings.some(binding=>camel(binding.prop)===camel(prop.name))
            const proxied=proxyUses(slot,prop.name)
            if(!bound&&!proxied)continue
            const relevant=camel(prop.name)===propKey||containsSymbol(prop.expression,symbol)||
              slot.bindings.some(binding=>camel(binding.prop)===camel(prop.name)&&binding.local===symbol)||
              (slot.proxy&&(slot.proxy.local===symbol||proxied))
            if(!relevant)continue
            add({path:target,line:prop.line,column:prop.column,relation:'slotProp',label:`插槽作用域 ${prop.name} ← ${path.posix.basename(target)} = ${short(prop.expression)}`,score:108})
            for(const receiver of slotReceivers(slot,prop.name)){
              add({path:currentPath,line:receiver.line,column:receiver.column,relation:'slotProp',consumer:true,label:`插槽作用域 ${prop.name} → ${receiver.label}`,score:110})
            }
          }
        }
      }
    }
    const seen=new Set<string>()
    return matches
      .filter(match=>{
        if(!withinPackage(packageRoot,match.path))return false
        const key=[match.path,match.line,match.column,match.relation,match.label].join('\0')
        if(seen.has(key))return false
        seen.add(key)
        return true
      })
      .sort((a,b)=>b.score-a.score||a.path.localeCompare(b.path)||a.line-b.line)
      .slice(0,limit)
  }
}
