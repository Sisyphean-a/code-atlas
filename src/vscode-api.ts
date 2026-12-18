import * as v from 'vscode'
import {inScope} from './agent'

export const doc=(uri:string)=>v.workspace.openTextDocument(v.Uri.parse(uri))
export const key=(u:v.Uri)=>u.toString()
export const locations=async (cmd:string,d:v.TextDocument,offset:number)=>{
  const hits=await v.commands.executeCommand<Array<v.Location|v.LocationLink>>(cmd,d.uri,d.positionAt(offset))
  return (hits??[]).map(h=>'targetUri' in h?new v.Location(h.targetUri,h.targetSelectionRange??h.targetRange):h)
}

// 本地与模型共用位置预览预算，不为高频符号打开整个工程的引用文件。
export async function symbolPreview(root:string,op:'definition'|'references',d:v.TextDocument,offset:number,alive:()=>boolean){
  const found=await locations(op==='definition'?'vscode.executeDefinitionProvider':'vscode.executeReferenceProvider',d,offset)
  const rows:{file:v.TextDocument;offset:number}[]=[]
  const seen=new Set<string>()
  for(const hit of found){
    if(!alive()||rows.length>=(op==='definition'?4:6))break
    const {uri,range}=hit
    const id=key(uri)+':'+range.start.line+':'+range.start.character
    if(seen.has(id)||uri.scheme!=='file'||!await inScope(root,uri.fsPath))continue
    seen.add(id)
    const file=await v.workspace.openTextDocument(uri)
    rows.push({file,offset:file.offsetAt(range.start)})
  }
  return rows
}
