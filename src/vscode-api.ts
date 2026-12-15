import * as v from 'vscode'

export const doc=(uri:string)=>v.workspace.openTextDocument(v.Uri.parse(uri))
export const key=(u:v.Uri)=>u.toString()
export const locations=async (cmd:string,d:v.TextDocument,offset:number)=>{
  const hits=await v.commands.executeCommand<Array<v.Location|v.LocationLink>>(cmd,d.uri,d.positionAt(offset))
  return (hits??[]).map(h=>'targetUri' in h?new v.Location(h.targetUri,h.targetSelectionRange??h.targetRange):h)
}
