import * as v from 'vscode'
import path from 'node:path'
import {handlerInfo,returnedHandler,bindings,requiredProps,type Finding} from './analysis'
import {vueSource,type VueSource} from './vue-source'
import type {WorkspaceRelationIndex} from './workspace-index'
import {exportedFunction,localComputed,lookupResult,collectionRules,collectionSource,rules} from './value-rules'
import {doc,key,locations,symbolPreview} from './vscode-api'

async function importedBy(child:v.Uri,d:v.TextDocument,tag:number,imported:string){
  if(imported.startsWith('.')&&imported.endsWith('.vue'))return key(v.Uri.joinPath(d.uri,'..',imported))===key(child)
  const defs=await locations('vscode.executeDefinitionProvider',d,tag+1)
  for(const def of defs){
    if(key(def.uri)===key(child))return true
    if(key(def.uri)!==key(d.uri))continue
    const line=d.lineAt(def.range.start.line),start=line.text.lastIndexOf(imported)
    if(start<0)continue
    const actual=await locations('vscode.executeDefinitionProvider',d,d.offsetAt(line.range.start)+start+1)
    if(actual.some(h=>key(h.uri)===key(child)))return true
  }
  return false
}

async function localDefinition(d:v.TextDocument,specifier:string|undefined,name:string){
  if(!specifier||!/^\.\.?\//.test(specifier)||d.uri.scheme!=='file')return
  const extension=path.extname(specifier)
  if(extension && extension!=='.ts')return
  const uri=v.Uri.joinPath(d.uri,'..',extension?specifier:specifier+'.ts')
  if(!v.workspace.getWorkspaceFolder(uri)||uri.path.includes('/node_modules/'))return
  try{await v.workspace.fs.stat(uri)}catch(err){
    if(err instanceof v.FileSystemError&&err.code==='FileNotFound')return
    throw err
  }
  const file=await v.workspace.openTextDocument(uri)
  const at=exportedFunction(file.getText(),name)
  if(at!==undefined)return new v.Location(uri,file.positionAt(at))
}

type LocalQuery={prop:string;offset:number;source:string;intent:string;declaration?:boolean}

export async function explore(d:v.TextDocument,query:LocalQuery,alive:()=>boolean,index:WorkspaceRelationIndex,page?:VueSource){
  const {prop,offset,source,intent,declaration:tsDeclaration}=query
  const rows:Finding[]=[{uri:key(d.uri),offset,text:prop,kind:'path'}]
  const warnings=new Set<string>()
  if(!v.workspace.isTrusted)warnings.add('受限模式：语言服务可能不可用，当前结果仅供核对。')
  if(tsDeclaration!==undefined){
    const root=v.workspace.getWorkspaceFolder(d.uri)
    const label=tsDeclaration?'引用':'定义'
    if(!root||root.uri.scheme!=='file')warnings.add('请打开本地工程目录。')
    else try{
      const member=prop.includes('.')&&source.startsWith(prop,offset)?offset+prop.lastIndexOf('.')+1:offset
      const hits=await symbolPreview(root.uri.fsPath,tsDeclaration?'references':'definition',d,member,alive,{onLimit:(n,total)=>warnings.add('仅预览 '+n+' 处，语言服务原始返回 '+total+' 处（含重复或范围外位置）。可切换方向查看修改影响。')})
      for(const hit of hits){
        const uri=key(hit.file.uri)
        if(uri===rows[0].uri&&hit.offset===offset)continue
        const line=hit.file.lineAt(hit.file.positionAt(hit.offset)).text.trim()
        rows.push({uri,offset:hit.offset,kind:'path',text:(hit.imported?'仅导入':label)+' · '+line})
      }
      if(rows.length===1)warnings.add('语言服务未返回其他工作区内的'+label+'位置。')
    }catch(error){warnings.add('查询'+label+'失败：'+String(error))}
    return {rows,warnings:[...warnings]}
  }
  const vue=page??vueSource(source)
  if(intent==='执行流程'){
    let file=d
    let info:ReturnType<typeof returnedHandler>=handlerInfo(source,prop,vue)
    const seen=new Set<string>()
    while(info?.next){
      const {field,offset:at}=info.next
      const identity=JSON.stringify([key(file.uri),field,at])
      if(seen.has(identity))break
      seen.add(identity)
      const defs=await locations('vscode.executeDefinitionProvider',file,at)
      if(!alive())return
      const targets=defs.filter(h=>h.uri.scheme==='file'&&/\.ts$/.test(h.uri.path)&&!h.uri.path.includes('/node_modules/')&&v.workspace.getWorkspaceFolder(h.uri))
      if(targets.length!==1)break
      const hit=targets[0]
      file=await v.workspace.openTextDocument(hit.uri)
      info=returnedHandler(file.getText(),file.offsetAt(hit.range.start),field)
    }
    if(info?.handler){
      rows.push({uri:key(file.uri),offset:info.handler.offset,text:'事件处理函数 · '+prop,kind:'path'})
      for(const call of info.handler.calls)rows.push({uri:key(file.uri),offset:call.offset,text:'函数内调用 · '+call.name,kind:'path'})
    }else warnings.add('未能唯一定位处理函数，当前仅显示事件绑定。')
    return {rows,warnings:[...warnings]}
  }
  const local=localComputed(key(d.uri),source,prop,vue)
  if(local){
    rows.push(...local.rows)
    const call=local.call
    if(call){
      const localHit=await localDefinition(d,call.module,call.name)
      const defs=localHit?[localHit]:await locations('vscode.executeDefinitionProvider',d,call.position+1)
      if(!alive())return
      const candidates=defs.filter(r=>/\.ts$/.test(r.uri.path)&&v.workspace.getWorkspaceFolder(r.uri)&&!r.uri.path.includes('/node_modules/'))
      if(candidates.length===1){
        const hit=candidates[0],file=await v.workspace.openTextDocument(hit.uri)
        const start=file.offsetAt(hit.range.start)
        const lookup=lookupResult(key(file.uri),file.getText(),start,call.name,call.args)
        rows.push(lookup??{uri:key(file.uri),offset:start,kind:'unknown',text:'已定位函数，返回值待确认 · '+call.name})
      }else warnings.add('已定位本地计算属性，未能唯一确认 '+call.name+' 的定义。')
    }else warnings.add('已定位本地计算属性，计算过程尚未完全解析。')
    return {rows,warnings:[...warnings]}
  }
  const required=requiredProps(source,offset,vue)
  const candidates=await index.parentFiles(d.uri,prop)
  let matched=false,gotRefs=false
  for(const uri of candidates){
    if(!alive())return
    if(key(uri)===key(d.uri))continue
    try{
      const open=v.workspace.textDocuments.find(t=>key(t.uri)===key(uri))
      const code=open?.getText()??Buffer.from(await v.workspace.fs.readFile(uri)).toString('utf8')
      const parentVue=vueSource(code)
      for(const b of bindings(code,prop,parentVue)){
        const parent=open??await v.workspace.openTextDocument(uri)
        if(!await importedBy(d.uri,parent,b.tag,b.imported))continue
        rows.push({uri:key(uri),offset:b.offset,kind:'path',binding:b.field,text:b.field+' · 父组件传入'})
        for(const guard of b.conditions)rows.push({uri:key(uri),offset:b.tag,kind:'rule',text:'布局条件 · '+guard})
        matched=true
        const collection=collectionSource(key(uri),code,b,required,parentVue)
        if(collection)rows.push(...collection.steps)
        const fields=new Map<string,Set<number>>()
        const references=await locations('vscode.executeReferenceProvider',parent,(collection?.position??b.offset)+1)
        gotRefs ||= references.length>0
        for(const r of references){
          if(!/\.tsx?$/.test(r.uri.path)||!v.workspace.getWorkspaceFolder(r.uri)||r.uri.path.includes('/node_modules/'))continue
          // 测试构造的模型不是运行页面的赋值来源。
          if(/\/(?:tests?|__tests__|__fixtures__)\/|\.(?:test|spec)\.tsx?$/.test(r.uri.path))continue
          if(!alive())return
          const source=await v.workspace.openTextDocument(r.uri)
          const id=key(r.uri)
          if(!fields.has(id))fields.set(id,new Set())
          fields.get(id)!.add(source.offsetAt(r.range.start))
        }
        for(const [id,positions] of fields){
          if(!alive())return
          const src=(await doc(id)).getText()
          rows.push(...(collection?collectionRules(id,src,[...positions],collection):rules(id,src,[...positions])))
        }
      }
    }catch(error){warnings.add(path.basename(uri.path)+': '+String(error))}
  }
  if(!rows.some(r=>r.kind==='value')){
    if(!matched)warnings.add('未找到可核实的父组件绑定。')
    else if(!gotRefs)warnings.add('引用查询未返回结果，暂时无法确认来源。')
    else warnings.add('已找到传值关系，尚未解析出固定文案。')
  }
  return {rows,warnings:[...warnings]}
}
