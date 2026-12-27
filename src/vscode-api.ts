import * as v from 'vscode'
import {inScope} from './agent'
import {importMatcher} from './reference-filter'

export const doc=(uri:string)=>v.workspace.openTextDocument(v.Uri.parse(uri))
export const key=(u:v.Uri)=>u.toString()
export const locations=async (cmd:string,d:v.TextDocument,offset:number)=>{
  const hits=await v.commands.executeCommand<Array<v.Location|v.LocationLink>>(cmd,d.uri,d.positionAt(offset))
  return (hits??[]).map(h=>'targetUri' in h?new v.Location(h.targetUri,h.targetSelectionRange??h.targetRange):h)
}

// 本地与模型共用位置预览预算，不为高频符号打开整个工程的引用文件。
export async function symbolPreview(root:string,op:'definition'|'references',d:v.TextDocument,offset:number,alive:()=>boolean,options:{all?:boolean;onLimit?:(shown:number,total:number)=>void}={}){
  const rows:{file:v.TextDocument;offset:number;imported:boolean}[]=[]
  if(!alive())return rows
  const refs=op==='references',limit=options.all?Infinity:refs?6:4
  const found=await locations(refs?'vscode.executeReferenceProvider':'vscode.executeDefinitionProvider',d,offset)
  if(!alive())return rows
  const origin=d.positionAt(offset)
  const open=new Map<string,v.TextDocument>()
  if(refs)for(const file of v.workspace.textDocuments)open.set(key(file.uri),file)
  const seen=new Set<string>()
  const matchers=new Map<string,ReturnType<typeof importMatcher>>()
  const selected:v.Location[]=[],imports:v.Location[]=[]
  for(const hit of found){
    if(!alive())return rows
    const {uri,range}=hit,path=key(uri)
    const id=path+':'+range.start.line+':'+range.start.character
    if(seen.has(id)||uri.scheme!=='file')continue
    seen.add(id)
    if(refs&&path===key(d.uri)&&range.contains(origin))continue
    let matches=matchers.get(path)
    if(!matches){
      if(!await inScope(root,uri.fsPath))continue
      if(!alive())return rows
      if(refs){
        const source=open.get(path)?.getText()??Buffer.from(await v.workspace.fs.readFile(uri)).toString('utf8').replace(/^\uFEFF/,'')
        if(!alive())return rows
        matches=importMatcher(uri.fsPath,source)
        matchers.set(path,matches)
      }
    }
    // 先找满实际使用，再按提供方顺序用静态导入补足空位。
    if(matches?.(range.start)){
      if(!options.all&&imports.length<limit)imports.push(hit)
    }else selected.push(hit)
    if(selected.length===limit){
      if(seen.size<found.length)options.onLimit?.(limit,found.length)
      break
    }
  }
  for(const hit of selected.concat(imports).slice(0,limit)){
    const {uri,range}=hit
    if(!alive())break
    const file=await v.workspace.openTextDocument(uri)
    if(!alive())break
    rows.push({file,offset:file.offsetAt(range.start),imported:imports.includes(hit)})
  }
  return rows
}
