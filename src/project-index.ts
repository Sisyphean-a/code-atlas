import path from 'node:path'
import ts from 'typescript'
import { parse, NodeTypes } from '@vue/compiler-dom'

export type IndexMatch = {
  path:string
  line:number
  column:number
  relation:'definition'|'property'|'prop'|'propDecl'|'event'|'component'|'import'|'api'|'symbol'
  label:string
  score:number
}
export type IndexLookup = { path:string; line?:number; symbol?:string; limit?:number }

type PropUse = { name:string; expression:string; line:number; column:number }
type EventUse = { name:string; expression:string; line:number; column:number }
type TemplateUsage = { tag:string; line:number; column:number; props:PropUse[]; events:EventUse[] }
type RawImport = { specifier:string; defaultLocal?:string; named:{local:string;imported:string}[]; line:number; column:number }
type ResolvedImport = RawImport & { targetPath?:string }
type SymbolDef = { name:string; line:number; column:number; kind:string; exported:boolean }
type PropDecl = { name:string; line:number; column:number }
type PropertyDef = { name:string; line:number; column:number }
type ApiEndpoint = { endpoint:string; callee:string; line:number; column:number }
type ParsedFile = {
  path:string
  imports:RawImport[]
  templateUsages:TemplateUsage[]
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
function resolveSpecifier(packageRoot:string,fromPath:string,specifier:string,fileSet:Set<string>){
  let base:string|undefined
  if(specifier.startsWith('.')){
    base=path.posix.normalize(path.posix.join(path.posix.dirname(fromPath),specifier))
  }else if(specifier.startsWith('@/')||specifier.startsWith('~/')){
    const prefix=packageRoot?packageRoot+'/src/':'src/'
    base=path.posix.normalize(prefix+specifier.slice(2))
  }
  if(!base||!withinPackage(packageRoot,base))return undefined
  return addExtensionCandidates(base).find(candidate=>fileSet.has(candidate))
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
function scriptBlocks(source:string){
  const blocks:{content:string;base:number}[]=[]
  const regex=/<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi
  let match
  while((match=regex.exec(source))!==null){
    if(/\bsrc\s*=/.test(match[1]??''))continue
    const openEnd=match[0].indexOf('>')+1
    blocks.push({content:match[2],base:match.index+openEnd})
  }
  return blocks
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
function parseTsInto(content:string,base:number,source:string,file:Omit<ParsedFile,'path'>,languages:{tsx?:boolean}={}){
  const kind=languages.tsx?ts.ScriptKind.TSX:ts.ScriptKind.TS
  const ast=ts.createSourceFile('source.ts',content,ts.ScriptTarget.Latest,true,kind)
  const locateOrigin=lineLocator(source)
  const locate=(offset:number)=>locateOrigin(base+offset)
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
    if(ts.isFunctionDeclaration(node)&&node.name){
      const position=locate(node.name.getStart(ast))
      file.symbols.push({name:node.name.text,line:position.line,column:position.column,kind:'function',exported:hasModifier(node,ts.SyntaxKind.ExportKeyword)})
    }
    if(ts.isClassDeclaration(node)&&node.name){
      const position=locate(node.name.getStart(ast))
      file.symbols.push({name:node.name.text,line:position.line,column:position.column,kind:'class',exported:hasModifier(node,ts.SyntaxKind.ExportKeyword)})
    }
    if((ts.isInterfaceDeclaration(node)||ts.isTypeAliasDeclaration(node))&&node.name){
      const position=locate(node.name.getStart(ast))
      file.symbols.push({name:node.name.text,line:position.line,column:position.column,kind:'type',exported:hasModifier(node,ts.SyntaxKind.ExportKeyword)})
    }
    if(ts.isVariableDeclaration(node)){
      const exported=node.parent&&ts.isVariableDeclarationList(node.parent)&&node.parent.parent&&ts.isVariableStatement(node.parent.parent)&&hasModifier(node.parent.parent,ts.SyntaxKind.ExportKeyword)
      for(const name of bindingNames(node.name)){
        const position=locate(node.name.getStart(ast))
        file.symbols.push({name,line:position.line,column:position.column,kind:'variable',exported})
      }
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
function parseVueTemplate(source:string,file:Omit<ParsedFile,'path'>){
  const tree=parse(source,{parseMode:'sfc',onError:()=>{}})
  const template=tree.children.find(node=>node.type===NodeTypes.ELEMENT&&node.tag==='template')
  if(!template||template.type!==NodeTypes.ELEMENT)return
  const locate=lineLocator(source)
  const visit=(children:typeof tree.children)=>{
    for(const node of children){
      if(node.type!==NodeTypes.ELEMENT)continue
      const tag=node.tag
      if(/^[A-Z]/.test(tag)||tag.includes('-')){
        const position=locate(node.loc.start.offset)
        const usage:TemplateUsage={tag,line:position.line,column:position.column,props:[],events:[]}
        for(const prop of node.props){
          if(prop.type!==NodeTypes.DIRECTIVE||!prop.exp)continue
          const expression=prop.exp.loc.source.trim()
          if(!expression)continue
          const attrPosition=locate(prop.loc.start.offset)
          if(prop.name==='bind'&&prop.arg?.type===NodeTypes.SIMPLE_EXPRESSION&&prop.arg.isStatic){
            if(['class','style','key','ref','is'].includes(prop.arg.content))continue
            usage.props.push({name:prop.arg.content,expression,line:attrPosition.line,column:attrPosition.column})
          }else if(prop.name==='on'&&prop.arg?.type===NodeTypes.SIMPLE_EXPRESSION&&prop.arg.isStatic){
            usage.events.push({name:prop.arg.content,expression,line:attrPosition.line,column:attrPosition.column})
          }else if(prop.name==='model'){
            usage.props.push({name:'modelValue',expression,line:attrPosition.line,column:attrPosition.column})
            usage.events.push({name:'update:modelValue',expression,line:attrPosition.line,column:attrPosition.column})
          }
        }
        file.templateUsages.push(usage)
      }
      visit(node.children)
    }
  }
  visit(template.children)
}
function parseFile(filePath:string,text:string):ParsedFile{
  const file:Omit<ParsedFile,'path'>={imports:[],templateUsages:[],props:[],symbols:[],properties:[],endpoints:[]}
  if(/\.vue$/i.test(filePath)){
    for(const block of scriptBlocks(text))parseTsInto(block.content,block.base,text,file)
    parseVueTemplate(text,file)
  }else{
    parseTsInto(text,0,text,file,{tsx:/\.(?:tsx|jsx)$/i.test(filePath)})
  }
  return {path:filePath,...file}
}
function importNames(imp:ResolvedImport){
  const names:{local:string;imported:string}[]=[]
  if(imp.defaultLocal)names.push({local:imp.defaultLocal,imported:'default'})
  names.push(...imp.named)
  return names
}
function resolveComponentTarget(file:ParsedFile,tag:string,packageRoot:string,fileSet:Set<string>,imports:ResolvedImport[]){
  const pascal=tag.split('-').map(part=>part?part[0].toUpperCase()+part.slice(1):'').join('')
  for(const imp of imports){
    const match=imp.defaultLocal===tag||imp.defaultLocal===pascal||imp.named.some(named=>named.local===tag||named.local===pascal)
    if(match&&imp.targetPath)return imp.targetPath
  }
  return undefined
}
const short=(text:string)=>text.length>72?text.slice(0,69)+'...':text

export class ProjectRelationIndex {
  private packages=new Map<string,Map<string,ParsedFile>>()

  updateFile(packageRoot:string,filePath:string,text:string){
    if(!withinPackage(packageRoot,filePath))return
    let files=this.packages.get(packageRoot)
    if(!files){files=new Map();this.packages.set(packageRoot,files)}
    files.set(filePath,parseFile(filePath,text))
  }
  removeFile(packageRoot:string,filePath:string){
    const files=this.packages.get(packageRoot)
    if(!files)return
    files.delete(filePath)
    if(!files.size)this.packages.delete(packageRoot)
  }
  clear(packageRoot?:string){
    if(packageRoot===undefined)this.packages.clear()
    else this.packages.delete(packageRoot)
  }
  count(packageRoot:string){return this.packages.get(packageRoot)?.size??0}

  lookup(packageRoot:string,input:IndexLookup):IndexMatch[]{
    const files=this.packages.get(packageRoot)
    if(!files)return []
    const fileSet=new Set(files.keys())
    const currentPath=input.path
    if(!fileSet.has(currentPath))return []
    const symbol=(input.symbol??'').trim()
    const limit=Math.max(1,input.limit??8)
    const current=files.get(currentPath)!
    const importCache=new Map<string,ResolvedImport[]>()
    const getImports=(file:ParsedFile)=>{
      const cached=importCache.get(file.path)
      if(cached)return cached
      const resolved=file.imports.map(imp=>({...imp,targetPath:resolveSpecifier(packageRoot,file.path,imp.specifier,fileSet)}))
      importCache.set(file.path,resolved)
      return resolved
    }
    const matches:IndexMatch[]=[]
    const add=(match:IndexMatch)=>matches.push(match)
    const currentImports=getImports(current)
    const currentTargets=new Set(current.templateUsages.map(usage=>resolveComponentTarget(current,usage.tag,packageRoot,fileSet,currentImports)).filter((target):target is string=>Boolean(target)))

    if(symbol){
      for(const definition of current.symbols){
        if(definition.name===symbol)add({path:currentPath,line:definition.line,column:definition.column,relation:'definition',label:'当前文件符号',score:110})
      }
      for(const prop of current.props){
        if(prop.name===symbol)add({path:currentPath,line:prop.line,column:prop.column,relation:'propDecl',label:'组件属性声明',score:108})
      }
      for(const property of current.properties){
        if(property.name===symbol)add({path:currentPath,line:property.line,column:property.column,relation:'property',label:'属性赋值',score:104})
      }
      for(const imp of currentImports){
        if(!imp.targetPath)continue
        if(importNames(imp).some(name=>name.local===symbol||name.imported===symbol)){
          add({path:currentPath,line:imp.line,column:imp.column,relation:'import',label:'导入符号 '+symbol,score:92})
        }
      }
    }
    for(const endpoint of current.endpoints){
      add({path:currentPath,line:endpoint.line,column:endpoint.column,relation:'api',label:'接口 '+endpoint.endpoint,score:symbol&&containsSymbol(endpoint.callee,symbol)?75:15})
    }
    if(symbol)for(const usage of current.templateUsages){
      const target=resolveComponentTarget(current,usage.tag,packageRoot,fileSet,currentImports)
      if(!target)continue
      for(const prop of usage.props.filter(prop=>containsSymbol(prop.expression,symbol)||prop.name===symbol)){
        add({path:currentPath,line:prop.line,column:prop.column,relation:'prop',label:`传给 ${path.posix.basename(target)} 的 ${prop.name}${prop.expression?' = '+short(prop.expression):''}`,score:108})
      }
      for(const event of usage.events.filter(event=>containsSymbol(event.expression,symbol))){
        add({path:currentPath,line:event.line,column:event.column,relation:'event',label:`事件 ${event.name} → ${short(event.expression)}`,score:100})
      }
    }

    for(const other of files.values()){
      if(other.path===currentPath)continue
      const otherImports=getImports(other)
      if(symbol){
        for(const prop of other.props){
          if(prop.name===symbol&&currentTargets.has(other.path))add({path:other.path,line:prop.line,column:prop.column,relation:'propDecl',label:`${path.posix.basename(other.path)} 的 ${prop.name} 属性`,score:102})
        }
        for(const property of other.properties){
          if(property.name===symbol)add({path:other.path,line:property.line,column:property.column,relation:'property',label:'同包属性 '+property.name,score:92})
        }
        for(const imp of currentImports){
          if(imp.targetPath!==other.path)continue
          if(!importNames(imp).some(name=>name.local===symbol||name.imported===symbol))continue
          for(const definition of other.symbols){
            if(definition.name===symbol)add({path:other.path,line:definition.line,column:definition.column,relation:'definition',label:'导入定义 '+symbol,score:105})
          }
        }
        for(const imp of otherImports){
          if(imp.targetPath!==currentPath)continue
          if(importNames(imp).some(name=>name.local===symbol||name.imported===symbol))add({path:other.path,line:imp.line,column:imp.column,relation:'import',label:'被其他文件导入',score:70})
        }
      }
      for(const usage of other.templateUsages){
        const target=resolveComponentTarget(other,usage.tag,packageRoot,fileSet,otherImports)
        if(target!==currentPath)continue
        add({path:other.path,line:usage.line,column:usage.column,relation:'component',label:'父组件使用 '+usage.tag,score:88})
        const matchedProps=usage.props.filter(prop=>symbol&&(containsSymbol(prop.expression,symbol)||prop.name===symbol))
        const pickedProps=[...matchedProps,...usage.props.filter(prop=>!matchedProps.includes(prop)).slice(0,matchedProps.length?1:3)]
        for(const prop of pickedProps){
          const matched=matchedProps.includes(prop)
          add({path:other.path,line:prop.line,column:prop.column,relation:'prop',label:`传入 ${prop.name}${prop.expression?' = '+short(prop.expression):''}`,score:matched?110:55})}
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
