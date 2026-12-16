import * as v from 'vscode'
import path from 'node:path'
import {ProjectRelationIndex,packageRootForPath,type IndexMatch} from './project-index'
import {inScope} from './agent'
import {key} from './vscode-api'

const SOURCE=/\.(?:vue|tsx?|jsx?)$/i

export class WorkspaceRelationIndex {
  private index=new ProjectRelationIndex()
  private packages=new Map<string,{ready:Promise<void>}>()
  private roots=new Map<string,Promise<string[]>>()
  private timers=new Map<string,ReturnType<typeof setTimeout>>()

  private relative(workspaceRoot:v.WorkspaceFolder,uri:v.Uri){
    const rel=path.relative(workspaceRoot.uri.fsPath,uri.fsPath).split(path.sep).join('/')
    if(!rel||rel.startsWith('../')||path.isAbsolute(rel))return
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
  private async packageRoot(workspaceRoot:v.WorkspaceFolder,uri:v.Uri){
    const rel=this.relative(workspaceRoot,uri)
    if(!rel)return
    const roots=await this.getRoots(workspaceRoot)
    return packageRootForPath(roots,rel)
  }
  private async readText(uri:v.Uri){
    const open=v.workspace.textDocuments.find(document=>key(document.uri)===key(uri))
    if(open)return open.getText()
    return Buffer.from(await v.workspace.fs.readFile(uri)).toString('utf8')
  }
  private cacheKey(workspaceRoot:v.WorkspaceFolder,packageRoot:string){
    return workspaceRoot.uri.fsPath+'\0'+packageRoot
  }
  private async buildPackage(workspaceRoot:v.WorkspaceFolder,packageRoot:string){
    const packageUri=packageRoot?v.Uri.file(path.resolve(workspaceRoot.uri.fsPath,packageRoot)):workspaceRoot.uri
    const found=await v.workspace.findFiles(new v.RelativePattern(packageUri,'**/*.{vue,ts,tsx,js,jsx}'),'**/{node_modules,dist,build,.git,.tmp,coverage}/**')
    const roots=await this.getRoots(workspaceRoot)
    const files:{uri:v.Uri;rel:string}[]=[]
    for(const uri of found){
      if(uri.scheme!=='file')continue
      const rel=this.relative(workspaceRoot,uri)
      if(!rel||rel.split('/').some(segment=>segment.startsWith('.')||segment==='node_modules'))continue
      if(packageRootForPath(roots,rel)!==packageRoot)continue
      let readable=false
      try{readable=await inScope(workspaceRoot.uri.fsPath,uri.fsPath)}catch{}
      if(readable)files.push({uri,rel})
    }
    for(const file of files){
      try{
        this.index.updateFile(packageRoot,file.rel,await this.readText(file.uri))
      }catch{}
    }
  }
  private async ensurePackage(workspaceRoot:v.WorkspaceFolder,packageRoot:string){
    const cacheKey=this.cacheKey(workspaceRoot,packageRoot)
    let entry=this.packages.get(cacheKey)
    if(!entry){
      const ready=this.buildPackage(workspaceRoot,packageRoot).catch(error=>{
        this.packages.delete(cacheKey)
        throw error
      })
      entry={ready}
      this.packages.set(cacheKey,entry)
    }
    await entry.ready
  }
  async lookup(workspaceRoot:v.WorkspaceFolder,sourceUri:v.Uri,line:number,symbol?:string):Promise<IndexMatch[]>{
    const rel=this.relative(workspaceRoot,sourceUri)
    if(!rel)return []
    const packageRoot=await this.packageRoot(workspaceRoot,sourceUri)
    if(packageRoot===undefined)return []
    await this.ensurePackage(workspaceRoot,packageRoot)
    return this.index.lookup(packageRoot,{path:rel,line,symbol,limit:10})
  }
  async onFileChanged(uri:v.Uri,deleted=false){
    if(uri.scheme!=='file')return
    const workspaceRoot=v.workspace.getWorkspaceFolder(uri)
    if(!workspaceRoot)return
    const rel=this.relative(workspaceRoot,uri)
    if(!rel||!SOURCE.test(rel))return
    const packageRoot=await this.packageRoot(workspaceRoot,uri)
    if(packageRoot===undefined)return
    const cacheKey=this.cacheKey(workspaceRoot,packageRoot)
    const entry=this.packages.get(cacheKey)
    if(!entry)return
    try{await entry.ready}catch{return}
    if(deleted){
      this.index.removeFile(packageRoot,rel)
      return
    }
    try{
      if(!await inScope(workspaceRoot.uri.fsPath,uri.fsPath)){
        this.index.removeFile(packageRoot,rel)
        return
      }
      this.index.updateFile(packageRoot,rel,await this.readText(uri))
    }catch{
      this.index.removeFile(packageRoot,rel)
    }
  }
  scheduleDocument(document:v.TextDocument){
    if(document.uri.scheme!=='file'||!SOURCE.test(document.uri.path))return
    const id=key(document.uri)
    const previous=this.timers.get(id)
    if(previous)clearTimeout(previous)
    const timer=setTimeout(()=>{
      this.timers.delete(id)
      void this.onFileChanged(document.uri,false)
    },300)
    this.timers.set(id,timer)
  }
  dispose(){
    for(const timer of this.timers.values())clearTimeout(timer)
    this.timers.clear()
    this.packages.clear()
    this.roots.clear()
    this.index.clear()
  }
}
