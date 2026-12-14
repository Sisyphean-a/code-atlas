import * as v from 'vscode'
import path from 'node:path'
import {bindings,rules,visible,type Finding,type Anchor} from './analysis'

const ns='codeAtlas.'
const doc=(uri:string)=>v.workspace.openTextDocument(v.Uri.parse(uri))
const key=(u:v.Uri)=>u.toString()
const locations=async (cmd:string,d:v.TextDocument,offset:number)=>{
  const hits=await v.commands.executeCommand<Array<v.Location|v.LocationLink>>(cmd,d.uri,d.positionAt(offset))
  return (hits??[]).map(h=>'targetUri' in h?new v.Location(h.targetUri,h.targetSelectionRange??h.targetRange):h)
}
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

async function explore(d:v.TextDocument,prop:string,offset:number,alive:()=>boolean){
  const rows:Finding[]=[{uri:key(d.uri),offset,text:prop,kind:'path'}]
  const warnings=new Set<string>()
  if(!v.workspace.isTrusted)warnings.add('受限模式：语言服务可能不可用，当前结果仅供核对。')
  const candidates=await v.workspace.findFiles('**/*.vue','**/{node_modules,dist,build,.git,.tmp,coverage}/**')
  const fields=new Map<string,Set<number>>()
  const kebab=prop.replace(/[A-Z]/g,c=>'-'+c.toLowerCase())
  for(const uri of candidates){
    if(!alive())return
    if(key(uri)===key(d.uri))continue
    try{
      const open=v.workspace.textDocuments.find(t=>key(t.uri)===key(uri))
      const code=open?.getText()??Buffer.from(await v.workspace.fs.readFile(uri)).toString('utf8')
      if(!code.includes(prop)&&!code.includes(kebab))continue
      for(const b of bindings(code,prop)){
        const parent=open??await v.workspace.openTextDocument(uri)
        if(!await importedBy(d.uri,parent,b.tag,b.imported))continue
        rows.push({uri:key(uri),offset:b.offset,kind:'path',text:b.field+' · 父组件传入'})
        for(const guard of b.conditions)rows.push({uri:key(uri),offset:b.tag,kind:'rule',text:'布局条件 · '+guard})
        for(const r of await locations('vscode.executeReferenceProvider',parent,b.offset+1)){
          if(!/\.tsx?$/.test(r.uri.path)||!v.workspace.getWorkspaceFolder(r.uri)||r.uri.path.includes('/node_modules/'))continue
          // 测试构造的模型不是运行页面的赋值来源。
          if(/\/(?:tests?|__tests__|__fixtures__)\/|\.(?:test|spec)\.tsx?$/.test(r.uri.path))continue
          if(!alive())return
          const source=await v.workspace.openTextDocument(r.uri)
          const id=key(r.uri)
          if(!fields.has(id))fields.set(id,new Set())
          fields.get(id)!.add(source.offsetAt(r.range.start))
        }
      }
    }catch(error){warnings.add(path.basename(uri.path)+': '+String(error))}
  }
  for(const [uri,positions] of fields){
    if(!alive())return
    rows.push(...rules(uri,(await doc(uri)).getText(),[...positions]))
  }
  if(!rows.some(r=>r.kind==='value'))warnings.add('暂未确认文案来源。Vue 语言服务可能尚未就绪，请稍后重新分析。')
  return {rows,warnings:[...warnings]}
}

type Entry={d:v.Uri;prop:string;offset:number;source:string;scene?:string;focus?:Anchor}
const kinds={path:'symbol-property',value:'symbol-string',rule:'git-branch',unknown:'question'}
export function activate(ctx:v.ExtensionContext){
  const sub=ctx.subscriptions
  let current:Entry|undefined,result:Awaited<ReturnType<typeof explore>>,generation=0
  const past:Entry[]=[],future:Entry[]=[],history:Entry[]=[]
  const changed=new v.EventEmitter<void>()
  const tree=v.window.createTreeView<v.TreeItem>('codeAtlas.paths',{treeDataProvider:{onDidChangeTreeData:changed.event,getTreeItem:item=>item,getChildren:()=>items}})
  let items:v.TreeItem[]=[]
  let origin:Entry|undefined
  sub.push(tree,changed)
  function draw(){
    if(!current||!result)return
    const scene=current.scene
    tree.description=scene??'全部场景'
    const rows=visible(result.rows,scene)
    items=rows.map(row=>{
      const item=new v.TreeItem(row.text)
      item.iconPath=new v.ThemeIcon(kinds[row.kind])
      const target=v.Uri.parse(row.uri)
      const file=v.workspace.textDocuments.find(d=>key(d.uri)===row.uri)
      item.description=(row.scene?row.scene+' · ':'')+path.basename(target.path)+(file?':'+(file.positionAt(row.offset).line+1):'')
      item.tooltip=row.text+'\n'+v.workspace.asRelativePath(v.Uri.parse(row.uri))
      item.command={command:ns+'jump',title:'打开源码',arguments:[row,generation]}
      return item
    })
    const hits=rows.filter(row=>row.kind==='value').length
    tree.message=result.warnings.join('\n')||('文案候选 · '+hits+' 处，运行时分支未确认')
    changed.fire()
  }
  async function show(anchor:Anchor,id:number){
    const file=await doc(anchor.uri)
    if(id!==generation)return
    const at=file.positionAt(anchor.offset)
    await v.window.showTextDocument(file,{selection:file.getWordRangeAtPosition(at)??new v.Range(at,at),preview:true})
  }
  async function run(e:Entry){
    const id=++generation
    current=e;result=undefined;items=[];tree.description='';tree.message='正在分析 '+e.prop;changed.fire()
    try{
      await v.commands.executeCommand('codeAtlas.paths.focus')
      const d=await v.workspace.openTextDocument(e.d)
      if(id!==generation)return
      if(d.getText()!==e.source){tree.message='起点已改变，请重新选择文案。';return}
      const next=await explore(d,e.prop,e.offset,()=>id===generation)
      if(!next||id!==generation)return
      result=next;origin=e;draw()
      return next.rows
    }catch(error){if(id===generation)tree.message='无法完成查询：'+String(error)}
  }
  function remember(e:Entry){if(current)past.push(current);future.length=0;history.push(e);current=e}
  function command(name:string,fn:(...args:any[])=>unknown){sub.push(v.commands.registerCommand(ns+name,fn))}
  command('explore',async (uri?:v.Uri,pos?:v.Position)=>{
    const editor=v.window.activeTextEditor
    if(!editor||editor.document.languageId!=='vue'||(uri instanceof v.Uri && key(uri)!==key(editor.document.uri)))return v.window.showWarningMessage('请在 Vue 模板中选择文案属性。')
    const d=editor.document
    const range=d.getWordRangeAtPosition(pos??editor.selection.active)
    if(!range)return v.window.showWarningMessage('当前位置没有可探索的符号。')
    const e={d:d.uri,prop:d.getText(range),offset:d.offsetAt(range.start),source:d.getText()}
    remember(e);return run(e)
  })
  command('jump',async (row:Finding,id:number)=>{
    if(!current||!result||id!==generation)return
    remember({...current,focus:row});await show(row,id)
  })
  command('filter',async (request?:unknown)=>{
    if(!result||!current)return
    const id=generation,choices=[...new Set(result.rows.flatMap(r=>r.scene?[r.scene]:[]))]
    const pick=typeof request==='string'&&choices.includes(request)?request:await v.window.showQuickPick(['全部场景',...choices],{title:'按状态筛选 · 未确定的来源保留'})
    if(!pick||generation!==id||!current)return
    remember({...current,scene:pick=== '全部场景'?undefined:pick});draw()
    return visible(result.rows,current.scene)
  })
  async function restore(e:Entry){
    const reusable=result&&origin&&key(e.d)===key(origin.d)&&e.offset===origin.offset&&e.source===origin.source
    if(reusable){current=e;draw()}else await run(e)
    if(!result||current!==e)return
    const target=reusable&&e.focus&&result.rows.some(r=>r.uri===e.focus!.uri&&r.offset===e.focus!.offset)
      ?e.focus:{uri:key(e.d),offset:e.offset}
    await show(target,generation)
    return visible(result.rows,e.scene)
  }
  function move(from:Entry[],to:Entry[]){const e=from.pop();if(!e||!current)return;to.push(current);return restore(e)}
  command('back',()=>move(past,future));command('forward',()=>move(future,past))
  command('history',async()=>{
    const pick=await v.window.showQuickPick(history.slice().reverse().map(e=>({label:e.prop,description:e.scene??'全部场景',detail:e.focus?.uri??e.d.toString(),e})),{title:'本次探索'})
    if(pick){remember(pick.e);return restore(pick.e)}
  })
  command('refresh',()=>current&&run(current))
  const invalidate=()=>{if(current){generation++;result=undefined;items=[];tree.message='源码有变化，请重新分析。';changed.fire()}}
  const watcher=v.workspace.createFileSystemWatcher('**/*.{ts,tsx,vue,json}')
  sub.push(watcher,watcher.onDidCreate(invalidate),watcher.onDidChange(invalidate),watcher.onDidDelete(invalidate),v.workspace.onDidChangeTextDocument(e=>{
    if(e.contentChanges.length&&v.workspace.getWorkspaceFolder(e.document.uri)&&['typescript','vue','json','jsonc'].includes(e.document.languageId))invalidate()
  }))
  sub.push(v.languages.registerCodeLensProvider({language:'vue',scheme:'file'},{provideCodeLenses(d){
    return Array.from(d.getText().matchAll(/\{\{\s*([A-Za-z_$][\w$]*)\s*\}\}/g),m=>{
      const p=d.positionAt(m.index!+m[0].indexOf(m[1]))
      return new v.CodeLens(new v.Range(p,p),{title:'$(search) 探索 '+m[1],command:ns+'explore',arguments:[d.uri,p]})
    })
  }}))
}
