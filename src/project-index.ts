import path from 'node:path'
import ts from 'typescript'
import {NodeTypes,type ElementNode,type RootNode,type DirectiveNode} from '@vue/compiler-dom'
import {vueSource} from './vue-source'
import {collectEmits,type EmitSite} from './vue-events'
import {mappedPaths,type PathMappings} from './path-mappings'

export type IndexMatch = {
  path:string
  line:number
  column:number
  relation:'definition'|'property'|'prop'|'propDecl'|'event'|'component'|'import'|'api'|'symbol'
  label:string
  score:number
  listener?:string
}
export type IndexLookup = { path:string; line?:number; symbol?:string; limit?:number; event?:{kind:'listener'|'emit'|'emitDecl';column:number} }

type PropUse = { name:string; expression:string; line:number; column:number }
type EventUse = { name:string; expression:string; line:number; column:number }
type TemplateUsage = { tag:string; line:number; column:number; props:PropUse[]; events:EventUse[] }
type RawImport = { specifier:string; defaultLocal?:string; named:{local:string;imported:string}[]; line:number; column:number }
type ResolvedImport = RawImport & { targetPath?:string }
type SymbolDef = { name:string; line:number; column:number; exports?:string[] }
type PropDecl = { name:string; line:number; column:number }
type PropertyDef = { name:string; line:number; column:number }
type ApiEndpoint = { endpoint:string; callee:string; line:number; column:number }
type ParsedFile = {
  path:string
  imports:RawImport[]
  templateUsages:TemplateUsage[]
  parentBindings:Map<string,Set<RawImport>>
  emits:(EmitSite & {line:number;column:number})[]
  props:PropDecl[]
  symbols:SymbolDef[]
  properties:PropertyDef[]
  endpoints:ApiEndpoint[]
}

function cleanName(text:string){
  return text.replace(/^['"`]|['"`]$/g,'')
}
function addExtensionCandidates(base:string){
  const candidates=[base]
  for(const ext of ['.ts','.tsx','.js','.jsx','.vue'])candidates.push(base+ext)
  for(const ext of ['.ts','.tsx','.js','.jsx','.vue'])candidates.push(base+'/index'+ext)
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
function parseTsInto(ast:ts.SourceFile,base:number,source:string,file:Omit<ParsedFile,'path'>,setup=false){
  const locateOrigin=lineLocator(source)
  const locate=(offset:number)=>locateOrigin(base+offset)
  if(setup&&ast.text.includes('defineEmits')){
    for(const site of collectEmits(ast,base))file.emits.push({...site,...locateOrigin(site.offset)})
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
  function visit(node:ts.Node){
    if(ts.isImportDeclaration(node)&&ts.isStringLiteral(node.moduleSpecifier)){
      const clause=node.importClause
      if(clause){
        const named=clause.namedBindings&&ts.isNamedImports(clause.namedBindings)
          ?clause.namedBindings.elements.map(element=>({local:element.name.text,imported:(element.propertyName??element.name).text}))
          :[]
        const position=locate(node.getStart(ast))
        file.imports.push({specifier:node.moduleSpecifier.text,defaultLocal:clause.name?.text,named,line:position.line,column:position.column})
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
      const callee=node.expression.getText(ast)
      for(const argument of node.arguments){
        if((ts.isStringLiteral(argument)||ts.isNoSubstitutionTemplateLiteral(argument))&&/^(?:\/|https?:\/\/)[^\s]*$/.test(argument.text)&&argument.text.length>1){
          const position=locate(node.getStart(ast))
          file.endpoints.push({endpoint:argument.text,callee,line:position.line,column:position.column})
        }
      }
      if(ts.isIdentifier(node.expression)&&node.expression.text==='defineProps'){
        const type=node.typeArguments?.[0]
        if(type&&ts.isTypeLiteralNode(type)){
          for(const member of type.members){
            if(!ts.isPropertySignature(member)||!member.name)continue
            const propName=cleanName(member.name.getText(ast))
            if(!propName)continue
            const position=locate(member.name.getStart(ast))
            file.props.push({name:propName,line:position.line,column:position.column})
          }
        }
        const object=node.arguments[0]
        if(object&&ts.isObjectLiteralExpression(object)){
          for(const member of object.properties){
            if(!(ts.isPropertyAssignment(member)||ts.isShorthandPropertyAssignment(member)))continue
            const propName=cleanName(member.name.getText(ast))
            if(!propName)continue
            const position=locate(member.name.getStart(ast))
            file.props.push({name:propName,line:position.line,column:position.column})
          }
        }
      }
    }
    ts.forEachChild(node,visit)
  }
  visit(ast)
}
const camel=(name:string)=>name.replace(/-([a-z])/g,(_,letter:string)=>letter.toUpperCase())

function componentImport<T extends ResolvedImport>(tag:string,imports:T[]){
  const local=camel(tag)
  const pascal=local.charAt(0).toUpperCase()+local.slice(1)
  const find=(name:string)=>imports.find(imp=>imp.defaultLocal===name||imp.named.some(named=>
    named.local===name&&(!imp.targetPath?.endsWith('.vue')||named.imported==='default')))
  return find(local)??(local!==pascal?find(pascal):undefined)
}
function* templateElements(children:RootNode['children'],offset?:number):Generator<ElementNode>{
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
  for(const template of vue.tree.children){
    if(template.type!==NodeTypes.ELEMENT||template.tag!=='template')continue
    for(const node of templateElements(template.children)){
      const tag=node.tag
      const imp=componentImport(tag,file.imports)
      if(!imp&&!/^[A-Z]|-/.test(tag))continue
      const usage:TemplateUsage={tag,...locate(node.loc.start.offset),props:[],events:[]}
      for(const prop of node.props){
        if(prop.type!==NodeTypes.DIRECTIVE||!prop.exp)continue
        const expression=prop.exp.loc.source.trim()
        if(!expression)continue
        const position=locate(prop.loc.start.offset)
        if(prop.name==='bind'&&prop.arg?.type===NodeTypes.SIMPLE_EXPRESSION&&prop.arg.isStatic){
          const name=prop.arg.content
          if(imp&&/^[\w$]+(?:\.[\w$]+)*$/.test(expression)){
            const key=camel(name)
            let imports=file.parentBindings.get(key)
            if(!imports)file.parentBindings.set(key,imports=new Set())
            imports.add(imp)
          }
          if(!['class','style','key','ref','is'].includes(name))usage.props.push({name,expression,...position})
        }else if(prop.name==='model'){
          usage.props.push({name:'modelValue',expression,...position})
          usage.events.push({name:'update:modelValue',expression,...position})
        }else{
          const event=listener(prop)
          if(event)usage.events.push({name:event.name,expression,...locate(event.offset)})
        }
      }
      file.templateUsages.push(usage)
    }
  }
}
function parseFile(filePath:string,text:string):ParsedFile{
  const file:Omit<ParsedFile,'path'>={imports:[],templateUsages:[],parentBindings:new Map(),emits:[],props:[],symbols:[],properties:[],endpoints:[]}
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
      if(!body||start<body.start.offset||end>body.end.offset||!body.source.includes('defineEmits'))continue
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

export class ProjectRelationIndex {
  private packages=new Map<string,Map<string,ParsedFile>>()
  private mappings=new Map<string,PathMappings>()
  private parents=new Map<string,Map<string,Set<ParsedFile>>>()

  setMappings(packageRoot:string,mappings:PathMappings){
    this.mappings.set(packageRoot,mappings)
  }

  updateFile(packageRoot:string,filePath:string,text:string){
    if(!withinPackage(packageRoot,filePath))return
    const file=parseFile(filePath,text)
    this.removeFile(packageRoot,filePath)
    let files=this.packages.get(packageRoot)
    if(!files){files=new Map();this.packages.set(packageRoot,files)}
    files.set(filePath,file)
    if(!file.parentBindings.size)return
    let parents=this.parents.get(packageRoot)
    if(!parents)this.parents.set(packageRoot,parents=new Map())
    for(const key of file.parentBindings.keys()){
      let entries=parents.get(key)
      if(!entries)parents.set(key,entries=new Set())
      entries.add(file)
    }
  }
  removeFile(packageRoot:string,filePath:string){
    const files=this.packages.get(packageRoot)
    const file=files?.get(filePath)
    if(!files||!file)return
    const parents=this.parents.get(packageRoot)
    if(parents){
      for(const key of file.parentBindings.keys()){
        const entries=parents.get(key)!
        entries.delete(file)
        if(!entries.size)parents.delete(key)
      }
      if(!parents.size)this.parents.delete(packageRoot)
    }
    files.delete(filePath)
    if(!files.size)this.packages.delete(packageRoot)
  }
  clear(packageRoot?:string){
    if(packageRoot===undefined){this.packages.clear();this.mappings.clear();this.parents.clear()}
    else{this.packages.delete(packageRoot);this.mappings.delete(packageRoot);this.parents.delete(packageRoot)}
  }
  count(packageRoot:string){return this.packages.get(packageRoot)?.size??0}

  // 未解析的静态导入留给语言服务核实，不作为模型的已确认关系。
  parentFiles(packageRoot:string,childPath:string,prop:string):string[]{
    const files=this.packages.get(packageRoot)
    const key=camel(prop)
    const parents=this.parents.get(packageRoot)?.get(key)
    if(!files?.has(childPath)||!parents)return []
    const result:string[]=[]
    for(const file of parents){
      if(file.path===childPath)continue
      for(const imp of file.parentBindings.get(key)!){
        const target=resolveSpecifier(packageRoot,file.path,imp.specifier,files,this.mappings.get(packageRoot))
        if(target!==undefined&&target!==childPath)continue
        result.push(file.path)
        break
      }
    }
    return result
  }

  // computed 内部读取 props 时，只沿唯一、已解析的静态传入继续；多处使用留给用户选分支。
  propSource(packageRoot:string,childPath:string,prop:string){
    let result:{path:string;expression:string;line:number}|undefined
    const key=camel(prop)
    for(const file of this.parents.get(packageRoot)?.get(key)??[]){
      if(file.path===childPath)continue
      const imports=[...file.parentBindings.get(key)!].map(imp=>({...imp,targetPath:this.importPath(packageRoot,file.path,imp.specifier)}))
      if(!imports.some(i=>i.targetPath===childPath))continue
      for(const usage of file.templateUsages){
        if(resolveComponentTarget(usage.tag,imports)!==childPath)continue
        for(const {name,expression,line} of usage.props){
          if(camel(name)!==key)continue
          if(result||!/^[\w$]+(?:\.[\w$]+)*$/.test(expression))return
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

  // 同一父组件可能把第二次确认接到同一对象的另一个方法。只作候选，不算作原组件的直接监听。
  companionEvents(packageRoot:string,match:IndexMatch){
    const files=this.packages.get(packageRoot),file=files?.get(match.path)
    const receiver=(expression:string)=>expression.trim().match(/^([\w$]+)\.[\w$]+$/)?.[1]
    const owner=match.listener&&receiver(match.listener)
    if(!files||!file||!owner)return []
    const source=file.templateUsages.flatMap(u=>u.events).find(e=>e.line===match.line&&e.column===match.column&&e.expression.trim()===match.listener)
    if(!source)return []
    const imports=file.imports.map(imp=>({...imp,targetPath:this.importPath(packageRoot,file.path,imp.specifier)}))
    const hits:{listenerLine:number;path:string;line:number}[]=[]
    for(const usage of file.templateUsages)for(const event of usage.events){
      if(event.name!==source.name||event.expression.trim()===match.listener||receiver(event.expression)!==owner)continue
      const path=resolveComponentTarget(usage.tag,imports)
      if(!path)continue
      for(const site of files.get(path)?.emits??[]){
        if(site.kind==='emit'&&camel(site.name)===camel(event.name))hits.push({listenerLine:event.line,path,line:site.line})
      }
    }
    return hits
  }

  lookup(packageRoot:string,input:IndexLookup):IndexMatch[]{
    const files=this.packages.get(packageRoot)
    if(!files)return []
    const currentPath=input.path
    if(!files.has(currentPath))return []
    const symbol=(input.symbol??'').trim()
    const propKey=camel(symbol)
    const limit=Math.max(1,input.limit??8)
    const current=files.get(currentPath)!
    const importCache=new Map<string,ResolvedImport[]>()
    const getImports=(file:ParsedFile)=>{
      const cached=importCache.get(file.path)
      if(cached)return cached
      const resolved=file.imports.map(imp=>({...imp,targetPath:resolveSpecifier(packageRoot,file.path,imp.specifier,files,this.mappings.get(packageRoot))}))
      importCache.set(file.path,resolved)
      return resolved
    }
    const matches:IndexMatch[]=[]
    const add=(match:IndexMatch)=>matches.push(match)
    const currentImports=getImports(current)
    const atEvent=(p:{line:number;column:number;name:string})=>p.line===input.line&&p.column===input.event?.column&&p.name===symbol
    const addChildEvents=(target:string,name:string)=>{
      for(const site of files.get(target)?.emits??[]){
        if(camel(site.name)!==camel(name))continue
        const call=site.kind==='emit'
        add({path:target,line:site.line,column:site.column,relation:'event',label:(call?'子组件触发 ':'子组件声明 ')+site.name,score:call?130:120})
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
    if(input.event&&!current.emits.some(site=>site.kind===input.event?.kind&&atEvent(site)))return []
    const emitted=new Set(current.emits.filter(site=>site.name===symbol||(!input.event&&site.owner===symbol)).map(site=>camel(site.name)))
    const addListeners=(other:ParsedFile,usage:TemplateUsage)=>{
      for(const event of usage.events){
        if(!emitted.has(camel(event.name)))continue
        add({path:other.path,line:event.line,column:event.column,relation:'event',listener:event.expression.trim(),label:`监听 ${event.name} → ${short(event.expression)}`,score:130})
      }
    }
    if(input.event){
      for(const other of files.values()){
        if(other===current)continue
        for(const usage of other.templateUsages){
          if(resolveComponentTarget(usage.tag,getImports(other))===currentPath)addListeners(other,usage)
        }
      }
      return matches.slice(0,limit)
    }
    const currentTargets=new Set(current.templateUsages.map(usage=>resolveComponentTarget(usage.tag,currentImports)).filter((target):target is string=>Boolean(target)))

    const exports=new Set<string>()
    if(symbol){
      for(const definition of current.symbols){
        if(definition.name!==symbol)continue
        for(const name of definition.exports??[])exports.add(name)
        add({path:currentPath,line:definition.line,column:definition.column,relation:'definition',label:'当前文件符号',score:110})
      }
      for(const prop of current.props){
        if(camel(prop.name)===propKey)add({path:currentPath,line:prop.line,column:prop.column,relation:'propDecl',label:'组件属性声明',score:108})
      }
      for(const property of current.properties){
        if(property.name===symbol)add({path:currentPath,line:property.line,column:property.column,relation:'property',label:'属性赋值',score:104})
      }
      for(const imp of currentImports){
        if(!imp.targetPath)continue
        const target=files.get(imp.targetPath)!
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
    if(symbol)for(const usage of current.templateUsages){
      const target=resolveComponentTarget(usage.tag,currentImports)
      if(!target)continue
      for(const prop of usage.props.filter(prop=>containsSymbol(prop.expression,symbol)||camel(prop.name)===propKey)){
        add({path:currentPath,line:prop.line,column:prop.column,relation:'prop',label:`传给 ${path.posix.basename(target)} 的 ${prop.name}${prop.expression?' = '+short(prop.expression):''}`,score:108})
      }
      for(const event of usage.events.filter(event=>containsSymbol(event.expression,symbol))){
        add({path:currentPath,line:event.line,column:event.column,relation:'event',label:`事件 ${event.name} → ${short(event.expression)}`,score:100})
        addChildEvents(target,event.name)
      }
    }

    for(const other of files.values()){
      if(other.path===currentPath)continue
      const otherImports=getImports(other)
      if(symbol){
        for(const prop of other.props){
          if(camel(prop.name)===propKey&&currentTargets.has(other.path))add({path:other.path,line:prop.line,column:prop.column,relation:'propDecl',label:`${path.posix.basename(other.path)} 的 ${prop.name} 属性`,score:102})
        }
        for(const imp of otherImports){
          if(imp.targetPath!==currentPath)continue
          if(importNames(imp).some(name=>exports.has(name.imported)))add({path:other.path,line:imp.line,column:imp.column,relation:'import',label:'被其他文件导入',score:95})
        }
      }
      for(const usage of other.templateUsages){
        const target=resolveComponentTarget(usage.tag,otherImports)
        if(target!==currentPath)continue
        add({path:other.path,line:usage.line,column:usage.column,relation:'component',label:'父组件使用 '+usage.tag,score:88})
        const matchedProps=usage.props.filter(prop=>symbol&&(containsSymbol(prop.expression,symbol)||camel(prop.name)===propKey))
        const pickedProps=[...matchedProps,...usage.props.filter(prop=>!matchedProps.includes(prop)).slice(0,matchedProps.length?1:3)]
        for(const prop of pickedProps){
          const matched=matchedProps.includes(prop)
          add({path:other.path,line:prop.line,column:prop.column,relation:'prop',label:`传入 ${prop.name}${prop.expression?' = '+short(prop.expression):''}`,score:matched?110:55})}
        if(emitted.size){addListeners(other,usage);continue}
        const matchedEvents=usage.events.filter(event=>symbol&&containsSymbol(event.expression,symbol))
        for(const event of [...matchedEvents,...usage.events.filter(event=>!matchedEvents.includes(event)).slice(0,matchedEvents.length?1:2)]){
          const matched=matchedEvents.includes(event)
          add({path:other.path,line:event.line,column:event.column,relation:'event',label:`监听 ${event.name} → ${short(event.expression)}`,score:matched?108:40})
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
