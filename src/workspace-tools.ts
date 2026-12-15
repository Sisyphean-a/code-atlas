import * as v from 'vscode'
import path from 'node:path'
import {inScope,inDocScope,symbolColumn,type Evidence,type AgentTools} from './agent'
import {searchWithRipgrep} from './file-search'
import {key,locations} from './vscode-api'

export type WorkspaceToolsHost = {
  root:v.WorkspaceFolder
  signal:AbortSignal
  log:(message:string)=>void
  progress:{report(value:{message?:string}):void}
}

export type WorkspaceToolset = {
  rootPath:string
  relPath:(uri:v.Uri)=>string
  allowed:(uri:v.Uri)=>Promise<boolean>
  snippet:(d:v.TextDocument,offset:number,range?:{start:number;end:number})=>Evidence
  rangeSnippet:(d:v.TextDocument,startLine:number,endLine:number)=>Evidence
  discoverDocs:(sourceUri:v.Uri)=>Promise<string[]>
  tools:AgentTools
}

export function createWorkspaceTools({root,signal,log,progress}:WorkspaceToolsHost):WorkspaceToolset{
  const rootUri=root.uri
  const rootPath=rootUri.fsPath
  const relPath=(uri:v.Uri)=>path.relative(rootPath,uri.fsPath).split(path.sep).join('/')
  const allowed=async(uri:v.Uri)=>uri.scheme==='file'&&await inScope(rootPath,uri.fsPath)
  function snippet(d:v.TextDocument,offset:number,range?:{start:number;end:number}):Evidence{
    const line=d.positionAt(offset).line,parts=[]
    const first=range?d.positionAt(range.start).line:Math.max(0,line-4)
    const last=range?Math.min(first+31,d.positionAt(range.end).line):Math.min(d.lineCount-1,line+4)
    for(let i=first;i<=last;i++)parts.push((i+1)+': '+d.lineAt(i).text.slice(0,300))
    return {uri:key(d.uri),path:relPath(d.uri),offset,line:line+1,snippet:parts.join('\n')}
  }
  function rangeSnippet(d:v.TextDocument,startLine:number,endLine:number):Evidence{
    const parts=[]
    for(let i=startLine-1;i<endLine;i++)parts.push((i+1)+': '+d.lineAt(i).text.slice(0,300))
    return {uri:key(d.uri),path:relPath(d.uri),offset:d.offsetAt(new v.Position(startLine-1,0)),line:startLine,snippet:parts.join('\n')}
  }
  const cleanPath=(input:string)=>{
    const value=input.trim().replaceAll('\\','/').replace(/^\.\/+/, '').replace(/\/+$/,'')
    if(!value||path.isAbsolute(value)||/^[A-Za-z]:/.test(value)||value.split('/').some(s=>!s||s==='..'||s.startsWith('.')||s==='node_modules'))throw Error('请使用工作区内不含隐藏目录的相对源码路径')
    return value
  }
  async function discoverDocs(sourceUri:v.Uri){
    const docs:string[]=[]
    const fileUri=(rel:string)=>v.Uri.file(path.resolve(rootPath,rel))
    const isFile=async(uri:v.Uri)=>{
      try{return ((await v.workspace.fs.stat(uri)).type & v.FileType.File)!==0}catch{return false}
    }
    const context='.codestable/requirements/CONTEXT.md'
    if(await isFile(fileUri(context)))docs.push(context)
    const sourceRel=relPath(sourceUri)
    const pkg=sourceRel.split('/')[0]
    const dir='.codestable/requirements/contexts'
    try{
      const entries=await v.workspace.fs.readDirectory(fileUri(dir))
      for(const [name,type] of entries){
        if(!(type & v.FileType.File)||!name.endsWith('.md'))continue
        const rel=dir+'/'+name
        let matched=!!pkg&&name.startsWith(pkg+'-')
        if(!matched){
          try{
            const text=Buffer.from(await v.workspace.fs.readFile(fileUri(rel))).toString('utf8')
            const front=/^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
            if(front){
              let inPaths=false
              for(const line of front[1].split(/\r?\n/)){
                if(/^code-paths:\s*$/.test(line)){inPaths=true;continue}
                if(!inPaths)continue
                const hit=/^\s*-\s*(\S+)\s*$/.exec(line)
                if(!hit){inPaths=false;continue}
                const prefix=hit[1].replace(/^\.\//,'').replace(/\/$/,'')
                if(prefix&&(sourceRel===prefix||sourceRel.startsWith(prefix+'/'))){matched=true;break}
              }
            }
          }catch{}
        }
        if(matched&&!docs.includes(rel))docs.push(rel)
      }
    }catch{}
    return docs
  }
  async function openTool(relInput:string){
    const normalized=relInput.trim().replaceAll('\\','/').replace(/^\.\/+/,'').replace(/\/+$/,'')
    if(/^\.codestable\/(?:requirements|architecture)\/.*\.md$/i.test(normalized)){
      const uri=v.Uri.file(path.resolve(rootPath,normalized))
      let readable=false
      try{readable=await inDocScope(rootPath,uri.fsPath)}catch{}
      if(!readable)throw Error('无法读取业务文档：'+normalized)
      return {rel:normalized,uri,d:await v.workspace.openTextDocument(uri)}
    }
    const rel=cleanPath(relInput)
    const fsPath=path.resolve(rootPath,rel)
    const relative=path.relative(rootPath,fsPath)
    if(!relative||path.isAbsolute(relative)||relative.startsWith('..'))throw Error('路径不在当前工作区内')
    const uri=v.Uri.file(fsPath)
    let readable=false
    try{readable=await allowed(uri)}catch{}
    if(!readable)throw Error('无法读取该源码文件：'+rel)
    return {rel,uri,d:await v.workspace.openTextDocument(uri)}
  }
  let fileList:{uri:v.Uri;path:string}[]|undefined
  async function sourceFiles(){
    if(fileList)return fileList
    const found=await v.workspace.findFiles(new v.RelativePattern(rootUri,'**/*.{vue,ts,tsx,js,jsx}'),'**/{node_modules,dist,build,.git,.tmp,coverage}/**')
    const list:{uri:v.Uri;path:string}[]=[]
    for(const uri of found){
      const rel=relPath(uri)
      if(!rel||rel.startsWith('..')||path.isAbsolute(rel)||rel.split('/').some(s=>s.startsWith('.')||s==='node_modules'))continue
      let readable=false
      try{readable=await allowed(uri)}catch{}
      if(readable)list.push({uri,path:rel})
    }
    list.sort((a,b)=>a.path.localeCompare(b.path))
    fileList=list
    return list
  }
  const lookupTool=async(op:'definition'|'references',input:{path:string;line:number;symbol:string})=>{
    const {d,rel}=await openTool(input.path)
    if(!Number.isInteger(input.line)||input.line<1||input.line>d.lineCount)throw Error('行号超出文件范围（1-'+d.lineCount+'）')
    const column=symbolColumn(d.lineAt(input.line-1).text,input.symbol)
    if(column===undefined)throw Error('第 '+input.line+' 行没有唯一匹配 '+input.symbol+'，请先 read 核对表达式')
    const offset=d.offsetAt(new v.Position(input.line-1,column))
    progress.report({message:(op==='definition'?'定义：':'引用：')+input.symbol})
    log('查询 '+op+' '+input.symbol+' · '+rel+':'+input.line+':'+(column+1))
    const found=await locations(op==='definition'?'vscode.executeDefinitionProvider':'vscode.executeReferenceProvider',d,offset)
    const rows:Evidence[]=[]
    for(const hit of found){
      signal.throwIfAborted()
      if(rows.length===6)break
      if(!await allowed(hit.uri))continue
      const target=await v.workspace.openTextDocument(hit.uri)
      const evidence=snippet(target,target.offsetAt(hit.range.start))
      if(rows.some(r=>r.uri===evidence.uri&&r.offset===evidence.offset&&r.line===evidence.line))continue
      rows.push(evidence)
    }
    log('返回 '+rows.length+' 个位置：'+rows.map(r=>(r.path??r.uri)+':'+r.line).join('、'))
    return rows
  }
  const tools:AgentTools={
    async search(query,filter){
      const q=query.trim().toLowerCase()
      if(!q)throw Error('query 不能为空')
      let prefix=''
      if(filter&&filter.trim()&&filter.trim()!=='.')prefix=cleanPath(filter)
      progress.report({message:'搜索：'+query})
      const rg=await searchWithRipgrep(rootPath,query.trim(),prefix,signal)
      if(rg){
        const dirty=new Map<string,v.TextDocument>()
        for(const d of v.workspace.textDocuments){
          if(!d.isDirty||d.uri.scheme!=='file')continue
          const rel=relPath(d.uri)
          if(!rel||rel.startsWith('..')||path.isAbsolute(rel)||!/\.(vue|tsx?|jsx?)$/i.test(rel))continue
          if(prefix&&rel!==prefix&&!rel.startsWith(prefix+'/'))continue
          if(rel.split('/').some(s=>s.startsWith('.')||s==='node_modules'))continue
          dirty.set(rel,d)
        }
        let hits=rg.hits.filter(hit=>!dirty.has(hit.path))
        for(const [rel,d] of dirty){
          const lines=d.getText().split(/\r?\n/)
          for(let i=0;i<lines.length;i++){
            if(!lines[i].toLowerCase().includes(q))continue
            hits.push({path:rel,line:i+1,text:lines[i].trim().slice(0,240)})
          }
        }
        hits.sort((a,b)=>a.path===b.path?a.line-b.line:a.path.localeCompare(b.path))
        let truncated=rg.truncated
        if(hits.length>40){hits=hits.slice(0,40);truncated=true}
        log('搜索 '+query+(prefix?' · '+prefix:'')+'（rg）→ '+hits.length+' 处'+(truncated?'（已截断）':''))
        return {hits,truncated}
      }
      const hits:{path:string;line:number;text:string}[]=[]
      let truncated=false
      for(const file of await sourceFiles()){
        if(prefix&&file.path!==prefix&&!file.path.startsWith(prefix+'/'))continue
        signal.throwIfAborted()
        const open=v.workspace.textDocuments.find(d=>key(d.uri)===key(file.uri))
        const text=open?.getText()??Buffer.from(await v.workspace.fs.readFile(file.uri)).toString('utf8')
        const lines=text.split(/\r?\n/)
        for(let i=0;i<lines.length;i++){
          if(!lines[i].toLowerCase().includes(q))continue
          if(hits.length>=40){truncated=true;break}
          hits.push({path:file.path,line:i+1,text:lines[i].trim().slice(0,240)})
        }
        if(truncated)break
      }
      log('搜索 '+query+(prefix?' · '+prefix:'')+'（内置）→ '+hits.length+' 处'+(truncated?'（已截断）':''))
      return {hits,truncated}
    },
    async read(filePath,startLine,endLine){
      const {d}=await openTool(filePath)
      const start=startLine===undefined?1:startLine
      if(!Number.isInteger(start)||start<1||start>d.lineCount)throw Error('startLine 超出文件范围（1-'+d.lineCount+'）')
      let end=endLine===undefined?Math.min(d.lineCount,start+79):endLine
      if(!Number.isInteger(end)||end<start)throw Error('endLine 必须大于等于 startLine')
      end=Math.min(end,d.lineCount)
      if(end-start+1>120)throw Error('一次最多读取 120 行，请缩小范围')
      progress.report({message:'读取：'+relPath(d.uri)+':'+start+'-'+end})
      const evidence=rangeSnippet(d,start,end)
      log('读取 '+evidence.path+':'+start+'-'+end)
      return evidence
    },
    async definition(input){return lookupTool('definition',input)},
    async references(input){return lookupTool('references',input)},
    async resolve(filePath,line){
      const {d}=await openTool(filePath)
      if(!Number.isInteger(line)||line<1||line>d.lineCount)throw Error('行号超出文件范围（1-'+d.lineCount+'）')
      return rangeSnippet(d,line,line)
    }
  }
  return {rootPath,relPath,allowed,snippet,rangeSnippet,discoverDocs,tools}
}
