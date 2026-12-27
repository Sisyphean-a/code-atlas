import * as v from 'vscode'
import path from 'node:path'
import {inScope,inDocScope,symbolColumn,readBlockLines,type Evidence,type AgentTools} from './agent'
import {searchWithRipgrep} from './file-search'
import {WorkspaceCache} from './workspace-cache'
import {key,symbolPreview} from './vscode-api'
import {functionRange} from './flow-context'

export type WorkspaceToolsHost = {
  root:v.WorkspaceFolder
  signal:AbortSignal
  log:(message:string)=>void
  progress:{report(value:{message?:string}):void}
  cache:WorkspaceCache
  depend?:(uri:string)=>void
  coverage?:(text:string)=>void
}

export type WorkspaceToolset = {
  rootPath:string
  relPath:(uri:v.Uri)=>string
  allowed:(uri:v.Uri)=>Promise<boolean>
  snippet:(d:v.TextDocument,offset:number,range?:{start:number;end:number})=>Evidence
  definitionSnippet:(d:v.TextDocument,offset:number)=>Evidence
  rangeSnippet:(d:v.TextDocument,startLine:number,endLine:number)=>Evidence
  discoverDocs:(sourceUri:v.Uri)=>Promise<string[]>
  preloadDocs:(docs:string[],hints?:string[])=>Promise<Evidence[]>
  tools:AgentTools
}

export function createWorkspaceTools({root,signal,log,progress,cache,depend,coverage:report}:WorkspaceToolsHost):WorkspaceToolset{
  const rootUri=root.uri
  const rootPath=rootUri.fsPath
  const relPath=(uri:v.Uri)=>path.relative(rootPath,uri.fsPath).split(path.sep).join('/')
  const allowed=async(uri:v.Uri)=>uri.scheme==='file'&&await inScope(rootPath,uri.fsPath)
  function snippet(d:v.TextDocument,offset:number,range?:{start:number;end:number}):Evidence{
    depend?.(key(d.uri))
    const line=d.positionAt(offset).line,parts=[]
    const first=range?d.positionAt(range.start).line:Math.max(0,line-4)
    const last=range?Math.min(first+31,d.positionAt(range.end).line):Math.min(d.lineCount-1,line+4)
    for(let i=first;i<=last;i++)parts.push((i+1)+': '+d.lineAt(i).text.slice(0,300))
    return {uri:key(d.uri),path:relPath(d.uri),offset,line:line+1,snippet:parts.join('\n')}
  }
  function rangeSnippet(d:v.TextDocument,startLine:number,endLine:number):Evidence{
    depend?.(key(d.uri))
    const parts=[]
    for(let i=startLine-1;i<endLine;i++)parts.push((i+1)+': '+d.lineAt(i).text.slice(0,300))
    return {uri:key(d.uri),path:relPath(d.uri),offset:d.offsetAt(new v.Position(startLine-1,0)),line:startLine,snippet:parts.join('\n')}
  }
  function definitionSnippet(d:v.TextDocument,offset:number):Evidence{
    const line=d.positionAt(offset).line
    const first=Math.max(0,line-2),last=Math.min(d.lineCount-1,line+29)
    return snippet(d,offset,{start:d.offsetAt(new v.Position(first,0)),end:d.offsetAt(new v.Position(last,0))})
  }
  const cleanPath=(input:string)=>{
    const value=input.trim().replaceAll('\\','/').replace(/^\.\/+/, '').replace(/\/+$/,'')
    if(!value||path.isAbsolute(value)||/^[A-Za-z]:/.test(value)||value.split('/').some(s=>!s||s==='..'||s.startsWith('.')||s==='node_modules'))throw Error('请使用工作区内不含隐藏目录的相对源码路径')
    return value
  }
  async function discoverDocs(sourceUri:v.Uri){
    return cache.get('docs',rootPath+'|'+relPath(sourceUri),async()=>{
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
    })
  }
  function docKeywords(hints:string[]){
    const stop=new Set(['src','views','components','composables','index','vue','ts','tsx','js','jsx','the','and','for','from','import','export','return'])
    const words=new Set<string>()
    for(const hint of hints){
      const spaced=hint.replace(/([a-z0-9])([A-Z])/g,'$1 $2')
      for(const match of spaced.toLowerCase().matchAll(/[a-z0-9][a-z0-9_-]{1,}|[\u4e00-\u9fff]{2,}/g)){
        const word=match[0]
        if(word.length>=2&&!stop.has(word))words.add(word)
      }
    }
    return [...words]
  }
  function fullDoc(lines:string[],limit:number){
    const parts:string[]=[]
    let used=0
    for(let i=0;i<lines.length;i++){
      const line=(i+1)+': '+lines[i]
      parts.push(line)
      used+=line.length+1
      if(used>=limit){
        if(i<lines.length-1)parts.push('…（文档较长已截断，可用 read 查看剩余内容）')
        break
      }
    }
    return {text:parts.join('\n'),used}
  }
  function selectedDoc(lines:string[],keywords:string[],limit:number){
    const headings:{line:number;text:string}[]=[]
    const sections:{index:number;line:number;end:number;heading:string}[]=[]
    let current:{line:number;heading:string}|undefined
    for(let i=0;i<lines.length;i++){
      if(/^#{1,6}\s+/.test(lines[i])){
        if(current)sections.push({...current,index:sections.length,end:i})
        headings.push({line:i+1,text:lines[i]})
        current={line:i+1,heading:lines[i]}
      }
    }
    if(current)sections.push({...current,index:sections.length,end:lines.length})
    const outline=['文档目录（完整内容可用 read 查看）：',...headings.map(h=>h.line+': '+h.text)].join('\n')
    if(!keywords.length)return {text:outline,used:outline.length}
    const ranked=sections.map(section=>{
      const content=(section.heading+'\n'+lines.slice(section.line-1,section.end).join('\n')).toLowerCase()
      const score=keywords.reduce((total,word)=>total+(content.includes(word)?1:0),0)
      return {section,score}
    }).filter(item=>item.score>0).sort((a,b)=>b.score-a.score)
    const picked=new Set<number>()
    let used=outline.length
    const chunks=new Map<number,{text:string;size:number}>()
    for(const {section} of ranked){
      const chunk=fullDoc(lines.slice(section.line-1,section.end),limit)
      const prefixed=chunk.text.split('\n').map((line,index)=>(section.line+index)+': '+line.replace(/^\d+: /,'')).join('\n')
      if(used+prefixed.length>limit)continue
      picked.add(section.index)
      chunks.set(section.index,{text:prefixed,size:prefixed.length})
      used+=prefixed.length
    }
    if(!picked.size)return {text:outline,used:outline.length}
    const ordered=[...picked].sort((a,b)=>a-b)
    const body=ordered.map(index=>chunks.get(index)!.text).join('\n\n')
    const text=outline+'\n\n相关章节：\n'+body
    return {text,used:text.length}
  }
  async function preloadDocs(paths:string[],hints:string[]=[]):Promise<Evidence[]>{
    const result:Evidence[]=[]
    const keywords=docKeywords(hints)
    let remaining=12000
    for(const rel of paths){
      if(remaining<=0)break
      try{
        const text=await cache.get('docs',rootPath+'|content|'+rel,async()=>{
          const {d}=await openTool(rel)
          return d.getText()
        })
        const lines=text.split(/\r?\n/)
        const limit=Math.min(rel.includes('/requirements/contexts/')?8000:6000,remaining)
        const excerpt=keywords.length&&lines.some(line=>/^#{1,6}\s+/.test(line))?selectedDoc(lines,keywords,limit):fullDoc(lines,limit)
        if(excerpt.text){
          const uri=v.Uri.file(path.resolve(rootPath,rel))
          result.push({uri:key(uri),path:rel,offset:0,line:1,snippet:excerpt.text})
          remaining-=Math.min(excerpt.used,remaining)
        }
      }catch{}
    }
    return result
  }
  async function openTool(relInput:string){
    const normalized=relInput.trim().replaceAll('\\','/').replace(/^\.\/+/,'').replace(/\/+$/,'')
    if(/^\.codestable\/(?:requirements|architecture)\/.*\.md$/i.test(normalized)){
      const uri=v.Uri.file(path.resolve(rootPath,normalized))
      let readable=false
      try{readable=await inDocScope(rootPath,uri.fsPath)}catch{}
      if(!readable)throw Error('无法读取业务文档：'+normalized)
      depend?.(key(uri))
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
    depend?.(key(uri))
    return {rel,uri,d:await v.workspace.openTextDocument(uri)}
  }
  async function sourceFiles(){
    return cache.get('files',rootPath,async()=>{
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
      return list
    })
  }
  async function addHitContext(hits:{path:string;line:number;text:string}[]){
    const result=hits.map(hit=>({...hit} as {path:string;line:number;text:string;context?:string}))
    const docs=new Map<string,v.TextDocument>()
    for(let i=0;i<Math.min(8,result.length);i++){
      const hit=result[i]
      let d=docs.get(hit.path)
      if(!d){
        try{d=(await openTool(hit.path)).d}catch{continue}
        docs.set(hit.path,d)
      }
      const parts=[]
      for(let line=Math.max(1,hit.line-1);line<=Math.min(d.lineCount,hit.line+1);line++)parts.push(line+': '+d.lineAt(line-1).text.slice(0,200))
      hit.context=parts.join('\n')
    }
    return result
  }
  const lookupTool=async(op:'definition'|'references',input:{path:string;line:number;symbol:string})=>{
    const {d,rel}=await openTool(input.path)
    if(!Number.isInteger(input.line)||input.line<1||input.line>d.lineCount)throw Error('行号超出文件范围（1-'+d.lineCount+'）')
    const column=symbolColumn(d.lineAt(input.line-1).text,input.symbol)
    if(column===undefined)throw Error('第 '+input.line+' 行没有唯一匹配 '+input.symbol+'，请先 read 核对表达式')
    const offset=d.offsetAt(new v.Position(input.line-1,column))
    progress.report({message:(op==='definition'?'定义：':'引用：')+input.symbol})
    log('查询 '+op+' '+input.symbol+' · '+rel+':'+input.line+':'+(column+1))
    const cacheKey=rootPath+'|'+op+'|'+rel+'|'+input.line+'|'+input.symbol
    const {rows,coverage}=await cache.get('lookups',cacheKey,async()=>{
      let coverage=''
      const found=await symbolPreview(rootPath,op,d,offset,()=>!signal.aborted,{onLimit:(n,total)=>coverage='预览 '+n+' 处，原始返回 '+total+' 处（未过滤）。'})
      signal.throwIfAborted()
      return {coverage,rows:found.map(({file,offset})=>op==='definition'?definitionSnippet(file,offset):snippet(file,offset))}
    })
    for(const row of rows)depend?.(row.uri)
    if(coverage){
      log(coverage)
      report?.(input.symbol+' · '+coverage)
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
        hits=await addHitContext(hits)
        log('搜索 '+query+(prefix?' · '+prefix:'')+'（rg）→ '+hits.length+' 处'+(truncated?'（已截断）':''))
        for(const hit of hits)depend?.(key(v.Uri.file(path.resolve(rootPath,hit.path))))
        if(truncated)report?.('搜索结果已截断，可能还有未查看的使用点。')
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
      const detailed=await addHitContext(hits)
      log('搜索 '+query+(prefix?' · '+prefix:'')+'（内置）→ '+detailed.length+' 处'+(truncated?'（已截断）':''))
      for(const hit of detailed)depend?.(key(v.Uri.file(path.resolve(rootPath,hit.path))))
      if(truncated)report?.('搜索结果已截断，可能还有未查看的使用点。')
      return {hits:detailed,truncated}
    },
    async read(filePath,startLine,endLine,symbol,blocks=1){
      const {d,rel}=await openTool(filePath)
      if(symbol){
        if(rel.endsWith('.md'))throw Error('业务文档请按行读取')
        const range=functionRange(rel,d.getText(),symbol)
        if(!range)throw Error('未找到唯一的函数实现，请用 search 或按行读取')
        startLine=range.start
        endLine=range.end
      }
      const start=startLine===undefined?1:startLine
      if(!Number.isInteger(start)||start<1||start>d.lineCount)throw Error('startLine 超出文件范围（1-'+d.lineCount+'）')
      const requested=endLine??start+79
      if(!Number.isInteger(requested)||requested<start)throw Error('endLine 必须大于等于 startLine')
      const last=Math.min(requested,d.lineCount)
      const end=Math.min(last,start+blocks*readBlockLines-1)
      progress.report({message:'读取：'+rel+':'+start+'-'+end})
      const evidence=rangeSnippet(d,start,end)
      if(end<last)evidence.snippet+='\n本轮尚未提供 '+(end+1)+'-'+last+' 行，必要时按行继续读取。'
      log('读取 '+rel+':'+start+'-'+end+(end<last?' · 剩余 '+(end+1)+'-'+last:''))
      return evidence
    },
    async definition(input){return lookupTool('definition',input)},
    async references(input){return lookupTool('references',input)},
    async inspect(input){
      const definition=await lookupTool('definition',input)
      const references=await lookupTool('references',input)
      const rows=[...definition,...references]
      const unique=rows.filter((row,index)=>rows.findIndex(other=>other.uri===row.uri&&other.offset===row.offset&&other.line===row.line)===index)
      if(unique.length>8)report?.(input.symbol+' · 合并查询仅提供 8 / '+unique.length+' 处位置。')
      return unique.slice(0,8)
    },
    async resolve(filePath,line){
      if(/\.md$/i.test(filePath))throw Error('文档不是源码')
      const {d}=await openTool(filePath)
      if(!Number.isInteger(line)||line<1||line>d.lineCount)throw Error('行号超出文件范围（1-'+d.lineCount+'）')
      return rangeSnippet(d,line,line)
    }
  }
  return {rootPath,relPath,allowed,snippet,definitionSnippet,rangeSnippet,discoverDocs,preloadDocs,tools}
}
