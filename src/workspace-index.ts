import * as v from 'vscode'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {serialize,deserialize} from 'node:v8'
import {ProjectRelationIndex,packageRootForPath,type IndexLookup,type IndexMatch} from './project-index'
import {readPathMappings} from './path-mappings'
import {inScope} from './agent'
import {key} from './vscode-api'
import {flowContext} from './flow-context'
import {NavigationIndex} from './navigation'
import {vueSource} from './vue-source'
import {valueContext} from './value-context'

const SOURCE=/\.(?:vue|tsx?|jsx?)$/i

type Change = {
  timer?:ReturnType<typeof setTimeout>
  run:()=>Promise<void>
}

type FileSnapshot = {
  hashes:Map<string,string>
  relations:NonNullable<ReturnType<ProjectRelationIndex['fileFacts']>>
  navigation:ReturnType<NavigationIndex['fileFacts']>
}

function updateIndexes(entry:PackageEntry,packageRoot:string,rel:string,text:string){
  const hash=createHash('sha256').update(text,'utf16le').digest('base64')
  entry.hashes.set(rel,hash)
  const saved=entry.saved
  if(saved?.hashes.get(rel)===hash){
    const relation=saved.relations.get(rel),navigation=saved.navigation.get(rel)
    if(relation&&navigation){
      entry.index.restoreFile(packageRoot,relation)
      entry.navigation.restoreFile(navigation)
      return
    }
  }
  const vue=rel.endsWith('.vue')?vueSource(text):undefined
  entry.index.updateFile(packageRoot,rel,text,vue)
  entry.navigation.update(rel,text,vue)
}

type PackageEntry = {
  packageRoot:string
  hashes:Map<string,string>
  saved?:FileSnapshot
  navigation:NavigationIndex
  index:ProjectRelationIndex
  ready:Promise<void>
  deferred:Map<string,v.Uri>
  pending:Map<string,Change>
  idleTimer?:ReturnType<typeof setTimeout>
  config?:Awaited<ReturnType<typeof readPathMappings>>
}

export class WorkspaceRelationIndex {
  private packages=new Map<string,PackageEntry>()
  private roots=new Map<string,Promise<string[]>>()
  private disposed=false
  private speculative?:string
  private recent?:string
  private idle?:{key:string;data:Buffer}
  private active?:()=>boolean
  private cancelled(id:string){
    if(this.speculative===id&&!this.active?.())this.dropPackage(id)
    return !this.packages.has(id)
  }

  // 只保留一个未被查询使用的预热包，切换工程时停止其后台读取。
  async warmup(root:v.WorkspaceFolder,uri:v.Uri,active:()=>boolean){
    const rel=this.relative(root,uri)
    if(!rel||!active()||this.disposed||!await inScope(root.uri.fsPath,uri.fsPath))return
    if(!active()||this.disposed)return
    const discovery=this.getRoots(root)
    const roots=await discovery
    if(!active()||this.disposed||this.roots.get(root.uri.fsPath)!==discovery)return
    const pkg=packageRootForPath(roots,rel)
    const id=this.cacheKey(root,pkg)
    if(this.speculative&&this.speculative!==id)this.dropPackage(this.speculative)
    if(this.packages.has(id))return
    this.active=active;this.speculative=id
    const entry=await this.ensurePackage(root,pkg,roots,true)
    if(this.packages.get(id)===entry)return entry.index.count(pkg)
  }

  private relative(workspaceRoot:v.WorkspaceFolder,uri:v.Uri){
    const rel=path.relative(workspaceRoot.uri.fsPath,uri.fsPath).split(path.sep).join('/')
    if(!rel||rel==='..'||rel.startsWith('../')||path.isAbsolute(rel))return
    return rel
  }
  private getRoots(workspaceRoot:v.WorkspaceFolder){
    const workspacePath=workspaceRoot.uri.fsPath
    let promise=this.roots.get(workspacePath)
    if(!promise){
      promise=(async()=>{
        const found=await v.workspace.findFiles(new v.RelativePattern(workspaceRoot,'**/package.json'),'**/{node_modules,dist,build,.git,.tmp,coverage}/**')
        const roots=new Set<string>()
        for(const uri of found){
          if(uri.scheme!=='file')continue
          const rel=this.relative(workspaceRoot,uri)
          if(!rel)continue
          const dir=path.posix.dirname(rel)
          roots.add(dir==='.'?'':dir)
        }
        if(!roots.size)roots.add('')
        return [...roots].sort((a,b)=>b.length-a.length)
      })()
      this.roots.set(workspacePath,promise)
    }
    return promise
  }
  private async readText(uri:v.Uri,documents?:Map<string,v.TextDocument>){
    const id=key(uri)
    const open=documents?documents.get(id):v.workspace.textDocuments.find(document=>key(document.uri)===id)
    if(open)return open.getText()
    return Buffer.from(await v.workspace.fs.readFile(uri)).toString('utf8')
  }
  private cacheKey(workspaceRoot:v.WorkspaceFolder,packageRoot:string){
    return workspaceRoot.uri.fsPath+'\0'+packageRoot
  }
  private async buildPackage(workspaceRoot:v.WorkspaceFolder,packageRoot:string,roots:string[],entry:PackageEntry){
    const packageUri=packageRoot?v.Uri.file(path.resolve(workspaceRoot.uri.fsPath,packageRoot)):workspaceRoot.uri
    const nested=roots.filter(r=>r&&r!==packageRoot&&(!packageRoot||r.startsWith(packageRoot+'/'))&&/^[\w./-]+$/.test(r))
    const ignored=['node_modules','dist','build','.git','.tmp','coverage'].map(dir=>'**/'+dir+'/**')
    const exclude='{'+[...ignored,...nested.map(r=>r+'/**')].join(',')+'}'
    const found=await v.workspace.findFiles(new v.RelativePattern(packageUri,'**/*.{vue,ts,tsx,js,jsx}'),
      new v.RelativePattern(workspaceRoot,exclude))
    const components=new Map<string,v.Uri>()
    for(const uri of found){
      if(uri.scheme!=='file')continue
      const rel=this.relative(workspaceRoot,uri)
      if(!rel||rel.split('/').some(segment=>segment.startsWith('.')||segment==='node_modules'))continue
      if(packageRootForPath(roots,rel)!==packageRoot)continue
      const files=/\.vue$/i.test(rel)?components:entry.deferred
      files.set(rel,uri)
    }
    await this.load(workspaceRoot,packageRoot,entry,components)
  }
  private async load(root:v.WorkspaceFolder,packageRoot:string,entry:PackageEntry,files:Map<string,v.Uri>){
    const documents=new Map(v.workspace.textDocuments.map(document=>[key(document.uri),document]))
    const cacheKey=this.cacheKey(root,packageRoot)
    const queue=files.entries()
    // 限制并发文件读取，避免大包同时保留全部源码。语法树只在单文件解析时存活。
    const worker=async()=>{
      for(const [rel,uri] of queue){
        if(this.cancelled(cacheKey)||this.packages.get(cacheKey)!==entry)return
        if(entry.pending.has(rel))continue
        try{
          if(!await inScope(root.uri.fsPath,uri.fsPath))continue
          if(this.cancelled(cacheKey)||this.packages.get(cacheKey)!==entry)return
          const text=await this.readText(uri,documents)
          if(this.cancelled(cacheKey)||this.packages.get(cacheKey)!==entry)return
          updateIndexes(entry,packageRoot,rel,text)
        }catch(error){
          if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error
        }
      }
    }
    await Promise.all(Array.from({length:Math.min(files.size,8)},worker))
  }
  private async ensurePackage(workspaceRoot:v.WorkspaceFolder,packageRoot:string,roots:string[],full:boolean){
    const cacheKey=this.cacheKey(workspaceRoot,packageRoot)
    let entry=this.packages.get(cacheKey)
    if(!entry){
      entry={packageRoot,hashes:new Map(),ready:Promise.resolve(),navigation:new NavigationIndex(),index:new ProjectRelationIndex(),pending:new Map(),deferred:new Map()}
      if(this.idle?.key===cacheKey){
        entry.saved=deserialize(this.idle.data) as FileSnapshot
        this.idle=undefined
      }
      this.packages.set(cacheKey,entry)
      entry.ready=this.buildPackage(workspaceRoot,packageRoot,roots,entry)
    }
    clearTimeout(entry.idleTimer)
    try{
      await entry.ready
      // 首次查询父级仅解析 Vue；首次完整查询再消费同一次发现的脚本清单。
      if(full&&entry.deferred.size&&this.packages.get(cacheKey)===entry){
        const scripts=entry.deferred
        entry.deferred=new Map()
        entry.ready=this.load(workspaceRoot,packageRoot,entry,scripts)
      }
      await entry.ready
      entry.saved=undefined
      if(this.packages.get(cacheKey)===entry){
        // 保留最近查询的包；后台预热不挤掉它，也不延长其他包的寿命。
        if(this.speculative!==cacheKey){
          if(this.recent&&this.recent!==cacheKey)this.expireIdle(this.recent)
          this.recent=cacheKey
        }
        if(this.recent!==cacheKey)this.expireIdle(cacheKey)
      }
      return entry
    }catch(error){
      if(this.packages.get(cacheKey)===entry)this.dropPackage(cacheKey)
      throw error
    }
  }
  private async prepare(workspaceRoot:v.WorkspaceFolder,sourceUri:v.Uri,full:boolean){
    const rel=this.relative(workspaceRoot,sourceUri)
    if(!rel)return
    const root=workspaceRoot.uri.fsPath
    while(!this.disposed){
      const discovery=this.getRoots(workspaceRoot)
      const roots=await discovery
      if(this.roots.get(root)!==discovery)continue
      const packageRoot=packageRootForPath(roots,rel)
      // 前台查询接管预热任务，复用同一个 ready，之后不再因切换编辑器丢弃。
      if(this.speculative===this.cacheKey(workspaceRoot,packageRoot)){
        this.speculative=undefined;this.active=undefined
      }
      const entry=await this.ensurePackage(workspaceRoot,packageRoot,roots,full)
      if(this.roots.get(root)!==discovery)continue
      const config=await readPathMappings(root,packageRoot,entry.config)
      if(config!==entry.config){
        entry.index.setMappings(packageRoot,config.mappings)
        entry.config=config
      }
      // 父文件也可能刚编辑；等待防抖中和已开始的更新，期间的新版本同样要处理。
      while(entry.pending.size)await Promise.all(Array.from(entry.pending.values(),change=>change.run()))
      if(this.roots.get(root)===discovery&&this.packages.get(this.cacheKey(workspaceRoot,packageRoot))===entry)return {index:entry.index,navigation:entry.navigation,packageRoot,rel}
    }
  }
  async destinations(root:v.WorkspaceFolder,uri:v.Uri,targets:string[]){
    const ready=await this.prepare(root,uri,true)
    if(!ready)return []
    const {navigation,index,packageRoot}=ready
    return [...new Set(targets)].flatMap(target=>navigation.lookup(target,(from,spec)=>index.importPath(packageRoot,from,spec)).map(row=>({...row,target})))
  }
  async lookup(workspaceRoot:v.WorkspaceFolder,sourceUri:v.Uri,line:number,symbol?:string,event?:IndexLookup['event'],limit=10):Promise<IndexMatch[]>{
    const ready=await this.prepare(workspaceRoot,sourceUri,!event)
    if(!ready)return []
    const {index,packageRoot,rel}=ready
    return index.lookup(packageRoot,{path:rel,line,symbol,event,limit})
  }
  async valueContext(root:v.WorkspaceFolder,uri:v.Uri,expression:string,offset:number,read:(path:string)=>Promise<string|undefined>,usage?:{path:string;prop:string}){
    const ready=await this.prepare(root,uri,true)
    if(!ready)return []
    const {index,packageRoot,rel}=ready
    return valueContext({path:rel,expression,offset},(from,spec)=>index.importPath(packageRoot,from,spec),read,usage,(child,prop)=>index.propSource(packageRoot,child,prop),(path,key)=>index.provider(packageRoot,path,key))
  }
  async listenerContext(root:v.WorkspaceFolder,uri:v.Uri,matches:IndexMatch[],read:(path:string)=>Promise<string|undefined>,entry?:string){
    const listeners=matches.flatMap(m=>m.listener?[{path:m.path,expression:m.listener}]:[])
    if(!listeners.length&&!entry)return []
    const ready=await this.prepare(root,uri,true)
    if(!ready)return []
    // 补充同一父组件中的后续事件候选，仍沿用包内解析、8 个文件和每文件 120 行预算。
    const sites=new Map<string,Set<number>>()
    function include(path:string,line:number){
      const rows=sites.get(path)??new Set<number>()
      rows.add(line);sites.set(path,rows)
    }
    for(const match of matches)for(const event of ready.index.companionEvents(ready.packageRoot,match)){
      include(match.path,event.listenerLine)
      if(!listeners.some(l=>l.path===match.path&&l.expression===event.expression))listeners.push({path:match.path,expression:event.expression})
      include(event.path,event.line)
    }
    if(entry&&!listeners.length)listeners.push({path:ready.rel,expression:entry})
    const flow=await flowContext(listeners,(from,spec)=>ready.index.importPath(ready.packageRoot,from,spec),read,sites.keys())
    for(const [path,positions] of sites){
      const item=flow.find(row=>row.path===path)
      if(!item&&flow.length>=8)continue
      const text=await read(path)
      if(!text)continue
      const count=text.split('\n').length,lines=new Set(item?.lines)
      for(const n of positions)if(n<=count&&lines.size<120)lines.add(n)
      for(const n of positions){
        if(lines.size>=120)break
        for(let i=Math.max(1,n-6);i<=Math.min(count,n+6)&&lines.size<120;i++)lines.add(i)
      }
      if(!lines.size)continue
      const sorted=[...lines].sort((a,b)=>a-b)
      if(item)item.lines=sorted
      else flow.push({path,lines:sorted,handlers:[],forks:[],jumps:[],exits:[],controls:[]})
    }
    return flow
  }
  async parentFiles(sourceUri:v.Uri,prop:string):Promise<v.Uri[]>{
    if(sourceUri.scheme!=='file')return []
    const workspaceRoot=v.workspace.getWorkspaceFolder(sourceUri)
    if(!workspaceRoot)return []
    const ready=await this.prepare(workspaceRoot,sourceUri,false)
    if(!ready)return []
    const {index,packageRoot,rel}=ready
    return index.parentFiles(packageRoot,rel,prop).map(file=>v.Uri.joinPath(workspaceRoot.uri,file))
  }
  private expireIdle(cacheKey:string){
    const entry=this.packages.get(cacheKey)
    if(!entry)return
    clearTimeout(entry.idleTimer)
    entry.idleTimer=setTimeout(()=>{
      // 仅保留一个已查询包的解析事实，不保存源码、工作区 URI 或派生查询视图。
      const relations=entry.index.fileFacts(entry.packageRoot)
      if(this.speculative!==cacheKey&&relations&&!entry.pending.size){
        const data=serialize({hashes:entry.hashes,relations,navigation:entry.navigation.fileFacts()} satisfies FileSnapshot)
        this.idle={key:cacheKey,data}
      }
      this.dropPackage(cacheKey)
    },5*60_000)
    entry.idleTimer.unref()
  }
  private dropPackage(cacheKey:string){
    if(this.recent===cacheKey)this.recent=undefined
    if(this.speculative===cacheKey){this.speculative=undefined;this.active=undefined}
    const entry=this.packages.get(cacheKey)
    if(!entry)return
    clearTimeout(entry.idleTimer)
    for(const change of entry.pending.values())if(change.timer)clearTimeout(change.timer)
    entry.pending.clear()
    this.packages.delete(cacheKey)
  }
  async onFileChanged(uri:v.Uri,deleted=false){
    if(uri.scheme!=='file')return
    const workspaceRoot=v.workspace.getWorkspaceFolder(uri)
    if(!workspaceRoot)return
    const rel=this.relative(workspaceRoot,uri)
    if(!rel)return
    if(path.posix.basename(rel)==='package.json'){
      const root=workspaceRoot.uri.fsPath
      this.roots.delete(root)
      if(this.idle?.key.startsWith(root+'\0'))this.idle=undefined
      for(const id of this.packages.keys())if(id.startsWith(root+'\0'))this.dropPackage(id)
    }else if(SOURCE.test(rel)){
      await this.enqueue(workspaceRoot,rel,uri,deleted,false)
    }
  }
  scheduleDocument(document:v.TextDocument){
    const uri=document.uri
    if(uri.scheme!=='file'||!SOURCE.test(uri.path))return
    const workspaceRoot=v.workspace.getWorkspaceFolder(uri)
    if(!workspaceRoot)return
    const rel=this.relative(workspaceRoot,uri)
    if(rel)void this.enqueue(workspaceRoot,rel,uri,false,true)
  }
  private async enqueue(workspaceRoot:v.WorkspaceFolder,rel:string,uri:v.Uri,deleted:boolean,debounce:boolean){
    const root=workspaceRoot.uri.fsPath
    const discovery=this.roots.get(root)
    if(!discovery)return
    const roots=await discovery
    if(this.roots.get(root)!==discovery)return
    const packageRoot=packageRootForPath(roots,rel)
    const entry=this.packages.get(this.cacheKey(workspaceRoot,packageRoot))
    if(!entry)return
    const previous=entry.pending.get(rel)
    if(previous?.timer)clearTimeout(previous.timer)
    let running:Promise<void>|undefined
    const change:Change={run:()=>{
      if(change.timer)clearTimeout(change.timer)
      return running??=update()
    }}
    const update=async()=>{
      try{
        await entry.ready
        if(entry.pending.get(rel)!==change)return
        entry.deferred.delete(rel)
        const text=!deleted&&await inScope(root,uri.fsPath)?await this.readText(uri):undefined
        // 读取过程中可能发生删除或再次编辑，旧任务不能覆盖新结果。
        if(entry.pending.get(rel)!==change)return
        if(text===undefined){entry.hashes.delete(rel);entry.index.removeFile(packageRoot,rel);entry.navigation.remove(rel)}
        else updateIndexes(entry,packageRoot,rel,text)
      }catch{
        if(entry.pending.get(rel)===change){entry.hashes.delete(rel);entry.index.removeFile(packageRoot,rel);entry.navigation.remove(rel)}
      }finally{
        if(entry.pending.get(rel)===change)entry.pending.delete(rel)
      }
    }
    entry.pending.set(rel,change)
    if(debounce)change.timer=setTimeout(change.run,300)
    else await change.run()
  }
  dispose(){
    this.disposed=true
    this.idle=undefined
    for(const id of this.packages.keys())this.dropPackage(id)
    this.roots.clear()
  }
}
