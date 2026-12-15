import * as v from 'vscode'
import {renderPanel,type Section} from './panel'
import {generationParams} from './agent'
import {traceIntent,handlerInfo,returnedHandler} from './analysis'
import { inScope, inDocScope, chatEndpoint, chatModel, trace, symbolColumn, type Evidence, type AgentTools } from './agent'
import path from 'node:path'
import {exportedFunction,localComputed,lookupResult,collectionRules,collectionSource,requiredProps,bindings,rules,visible,interpolation,groupFindings,type Finding,type Anchor} from './analysis'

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

async function explore(d:v.TextDocument,prop:string,offset:number,alive:()=>boolean){
  const rows:Finding[]=[{uri:key(d.uri),offset,text:prop,kind:'path'}]
  const warnings=new Set<string>()
  if(!v.workspace.isTrusted)warnings.add('受限模式：语言服务可能不可用，当前结果仅供核对。')
  if(traceIntent(d.getText(),offset)==='执行流程'){
    let file=d
    let info:ReturnType<typeof returnedHandler>=handlerInfo(d.getText(),prop)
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
  const local=localComputed(key(d.uri),d.getText(),prop)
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
  const candidates=await v.workspace.findFiles('**/*.vue','**/{node_modules,dist,build,.git,.tmp,coverage}/**')
  const required=requiredProps(d.getText(),offset)
  let matched=false,gotRefs=false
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
        rows.push({uri:key(uri),offset:b.offset,kind:'path',binding:b.field,text:b.field+' · 父组件传入'})
        for(const guard of b.conditions)rows.push({uri:key(uri),offset:b.tag,kind:'rule',text:'布局条件 · '+guard})
        matched=true
        const collection=collectionSource(key(uri),code,b,required)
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

type Entry={d:v.Uri;prop:string;offset:number;source:string;scene?:string;focus?:Anchor}

export function activate(ctx:v.ExtensionContext){
  const sub=ctx.subscriptions
  const output=v.window.createOutputChannel('Code Atlas · 追踪日志')
  sub.push(output)
  let traceId=0
  let current:Entry|undefined,result:Awaited<ReturnType<typeof explore>>,generation=0
  const past:Entry[]=[],future:Entry[]=[],history:Entry[]=[]
  let origin:Entry|undefined
  let job:AbortController|undefined
  let inferred:(Finding & {role?:import('./agent').TraceRole})[]=[]
  let conclusion=''
  let gap=''
  function stopTrace(){job?.abort();job=undefined;inferred=[];gap='';conclusion=''}
  sub.push({dispose:stopTrace})
  let panel:v.WebviewView|undefined
  let revision=0
  let targets:Finding[]=[]
  let page=renderPanel('Code Atlas','尚未开始探索。','',[],revision)
  function display(title:string,notice:string,sections:Section[]=[],reason=''){
    page=renderPanel(title,notice,reason,sections,++revision)
    targets=page.targets
    if(panel)panel.webview.html=page.html
  }
  sub.push(v.window.registerWebviewViewProvider('codeAtlas.paths',{
    resolveWebviewView(view){
      panel=view
      view.webview.options={enableScripts:true,localResourceRoots:[]}
      const listener=view.webview.onDidReceiveMessage(msg=>{
        if(panel!==view||msg?.revision!==revision||!Number.isInteger(msg.id))return
        const row=targets[msg.id]
        if(row)void v.commands.executeCommand(ns+'jump',row,generation)
      })
      view.onDidDispose(()=>{listener.dispose();if(panel===view)panel=undefined})
      view.webview.html=page.html
    }
  }))
  function sourceItem(row:Finding,label:string){
    const target=v.Uri.parse(row.uri)
    const file=v.workspace.textDocuments.find(d=>key(d.uri)===row.uri)
    return {row,label,location:path.basename(target.path)+(file?':'+(file.positionAt(row.offset).line+1):'')}
  }
  function draw(){
    if(!current||!result)return
    const scene=current.scene
    const groups=groupFindings(visible(result.rows,scene))
    const sections:Section[]=[]
    if(inferred.length){
      const entries=inferred.map(r=>({...sourceItem(r,r.text),role:r.role}))
      const keySteps=entries.filter(e=>e.role!=='pass')
      sections.push({title:traceIntent(current.source,result.rows[0].offset),expanded:true,inferred:true,conclusion,entries:keySteps.length?keySteps:entries})
      if(keySteps.length&&keySteps.length<entries.length)sections.push({title:'完整传递路径',expanded:false,inferred:true,entries})
    }
    for(const [name,values] of groups.scenes){
      const decision=values[0].guards?.[0]
      const pair=values.length===2 && decision && values[1].guards?.[0]==='!('+decision+')'
      const entries=values.map((r,i)=>sourceItem(r,(pair?(i===0?'条件成立：':'否则：'):'')+(r.value??r.text??'空字符串')))
      if(pair){
        const guard=groups.checks.find(x=>x.uri===values[0].uri&&x.text===decision)
        if(guard)entries.unshift(sourceItem(guard,guard.text))
      }
      sections.push({title:name,entries,expanded:!inferred.length||!!scene})
    }
    function append(title:string,rows:Finding[],expanded=false){
      if(rows.length)sections.push({title,expanded,entries:rows.map(r=>sourceItem(r,r.value??r.text))})
    }
    append('场景待确认',groups.other,!inferred.length&&!groups.scenes.size)
    if(!inferred.length||groups.path.length>1)append(traceIntent(current.source,result.rows[0].offset)==='执行流程'?'事件与调用位置':'传递路径与赋值位置',groups.path,!inferred.length&&!groups.scenes.size&&!groups.other.length)
    append('判断依据',groups.checks)
    const warnings=result.warnings.filter(w=>!((gap||inferred.length)&&w==='已找到传值关系，尚未解析出固定文案。'))
    display(current.prop+(scene?' · '+scene:''),warnings.join('\n'),sections,gap)
  }
  async function show(anchor:Anchor,id:number){
    const file=await doc(anchor.uri)
    if(id!==generation)return
    const at=file.positionAt(anchor.offset)
    await v.window.showTextDocument(file,{selection:file.getWordRangeAtPosition(at)??new v.Range(at,at),preview:true})
  }
  async function run(e:Entry){
    stopTrace()
    const id=++generation
    current=e;result=undefined;display(e.prop,'正在分析…')
    try{
      await v.commands.executeCommand('codeAtlas.paths.focus')
      const d=await v.workspace.openTextDocument(e.d)
      if(id!==generation)return
      if(d.getText()!==e.source){display(e.prop,'起点已改变，请重新选择文案。');return}
      const next=await explore(d,e.prop,e.offset,()=>id===generation)
      if(!next||id!==generation)return
      result=next;origin=e;draw()
      return next.rows
    }catch(error){if(id===generation)display(e.prop,'无法完成查询：'+String(error))}
  }
  function remember(e:Entry){if(current)past.push(current);future.length=0;history.push(e);current=e}
  function command(name:string,fn:(...args:any[])=>unknown){sub.push(v.commands.registerCommand(ns+name,fn))}
  command('explore',async (uri?:v.Uri,pos?:v.Position)=>{
    const editor=v.window.activeTextEditor
    if(!editor||editor.document.languageId!=='vue'||(uri instanceof v.Uri && key(uri)!==key(editor.document.uri)))return v.window.showWarningMessage('请在 Vue 模板中选择文案属性。')
    const d=editor.document
    const p=pos??editor.selection.active
    const col=interpolation(d.lineAt(p).text,p.character)
    const selection=editor.selection
    const range=!pos&&!selection.isEmpty&&/^[A-Za-z_$][\w$]*$/.test(d.getText(selection))
      ? selection : d.getWordRangeAtPosition(col===undefined?p:p.with(p.line,col),/[A-Za-z_$][\w$]*/g)
    if(!range)return v.window.showWarningMessage('请把光标放在 {{ 文案变量 }} 内，或选中变量名后重试。')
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
    stopTrace()
    remember({...current,scene:pick=== '全部场景'?undefined:pick});draw()
    return visible(result.rows,current.scene)
  })
  async function restore(e:Entry){
    const reusable=result&&origin&&key(e.d)===key(origin.d)&&e.offset===origin.offset&&e.source===origin.source
    if(reusable){stopTrace();current=e;draw()}else await run(e)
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
  function endpoint(){
    const c=v.workspace.getConfiguration('codeAtlas')
    try{return chatEndpoint(c.get<string>('baseUrl',''),c.get<number>('port',11434))}
    catch(e){void v.window.showErrorMessage(String(e));return}
  }
  // 地址与路径一起隔离密钥，修改服务商或代理路径后不沿用旧凭据。
  const secretName=(url:URL)=>'codeAtlas.key:'+url.href
  async function setKey(url:URL){
    const input=await v.window.showInputBox({title:'Code Atlas · '+url.href,prompt:'仅对此地址生效，保存至 VSCode 安全存储',password:true,ignoreFocusOut:true,
      validateInput:s=>/^[!-~]+$/.test(s.trim())?undefined:'请输入不含空格的 API Key'})
    if(!input)return
    await ctx.secrets.store(secretName(url),input.trim())
    return input.trim()
  }
  command('setApiKey',async()=>{
    const url=endpoint();if(!url)return
    if(url.protocol!=='https:')return v.window.showWarningMessage('请先在用户设置中填写 codeAtlas.baseUrl。')
    if(await setKey(url))void v.window.showInformationMessage('已保存此地址的 API Key。')
  })
  command('clearApiKey',async()=>{
    const url=endpoint();if(!url)return
    if(url.protocol!=='https:')return v.window.showWarningMessage('请先选择要清除密钥的 Base URL。')
    await ctx.secrets.delete(secretName(url))
    void v.window.showInformationMessage('已清除此地址的 API Key。')
  })
  command('showTraceLog',()=>output.show(true))
  command('deepTrace',async()=>{
    if(!v.workspace.isTrusted||v.env.remoteName)return v.window.showWarningMessage('深度追踪仅支持受信任的本地工作区。')
    if(!current||!result)return v.window.showInformationMessage('请先探索一个源码位置。')
    const url=endpoint();if(!url)return
    const model=v.workspace.getConfiguration('codeAtlas').get<string>('model','').trim()
    const config=v.workspace.getConfiguration('codeAtlas')
    const effort=config.get<string>('reasoningEffort','default')
    const maxTokens=config.get<number>('maxTokens',4096)
    if(!model)return v.commands.executeCommand('workbench.action.openSettings','@ext:code-atlas-local.code-atlas')
    const session=current,id=generation
    const rows=visible(result.rows,current.scene)
    const usage=result.rows[0]
    const intent=traceIntent(session.source,usage.offset)
    const bindings=intent==='执行流程'?[]:rows.filter(r=>r.binding)
    // 有多条父级传参时先选分支；其余直接从当前选中位置开始，由 AI 自行取证。
    const choices=bindings.length?bindings:[usage]
    const options=choices.map(row=>({
      label:row.binding??row.text,
      description:v.workspace.asRelativePath(v.Uri.parse(row.uri)),
      detail:row.binding?'父组件传入 → '+session.prop:undefined,row
    }))
    const pick=options.length===1?options[0]:await v.window.showQuickPick(options,{title:'选择深度追踪分支 · '+url.host+' · '+model})
    if(!pick||session!==current||id!==generation)return
    const root=v.workspace.getWorkspaceFolder(session.d)
    if(!root||root.uri.scheme!=='file')return v.window.showWarningMessage('请打开本地工程目录。')
    const rootUri=root.uri
    let apiKey:string|undefined
    if(url.protocol==='https:'){
      apiKey=await ctx.secrets.get(secretName(url))??await setKey(url)
      if(!apiKey)return
    }
    if(session!==current||id!==generation||!v.workspace.isTrusted||endpoint()?.href!==url.href)return
    if(v.workspace.getConfiguration('codeAtlas').get<string>('model','').trim()!==model)return
    stopTrace();draw()
    const controller=new AbortController();job=controller
    const signal=controller.signal
    const runId=++traceId
    const log=(message:string)=>{
      const clean=apiKey?message.replaceAll(apiKey,'[已隐藏]'):message
      output.appendLine('['+new Date().toISOString()+'] #'+runId+' '+clean)
    }
    log('开始 · '+url.host+' · '+model+' · '+intent+' · '+pick.row.text)
    return v.window.withProgress({location:v.ProgressLocation.Notification,title:'Code Atlas · 深度追踪',cancellable:true},async(progress,token)=>{
      const listener=token.onCancellationRequested(()=>controller.abort())
      const timer=setTimeout(()=>controller.abort(new Error('模型追踪超时')),120000)
      try{
        const rootPath=root.uri.fsPath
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
            log('搜索 '+query+(prefix?' · '+prefix:'')+' → '+hits.length+' 处'+(truncated?'（已截断）':''))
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
        if(!await allowed(v.Uri.parse(pick.row.uri)))throw Error('起点不在可读源码范围内')
        const originDoc=await doc(pick.row.uri)
        const start=snippet(originDoc,pick.row.offset)
        const column=originDoc.positionAt(pick.row.offset).character
        const token=originDoc.getWordRangeAtPosition(originDoc.positionAt(pick.row.offset),/[$\w]+/g)
        const selected=pick.row===usage?session.prop:token?originDoc.getText(token):''
        const focus=selected&&/^[$\w]+$/.test(selected)?{symbol:selected,intent,column:column+1}:undefined
        let branch
        if(pick.row.binding){
          if(!await allowed(session.d))throw Error('使用位置不在可读源码范围内')
          branch={prop:session.prop,field:pick.row.binding,usage:snippet(await doc(usage.uri),usage.offset)}
        }
        const docs=await discoverDocs(v.Uri.parse(pick.row.uri))
        if(docs.length)log('业务文档 '+docs.join('、'))
        const params=generationParams(effort,maxTokens)
        log('生成参数 '+JSON.stringify(params))
        const answer=await trace(start,tools,chatModel(url,model,apiKey,log,params),signal,branch,focus,log,docs)
        log('完成 · '+answer.steps.length+' 步'+(answer.gap?' · 断点：'+answer.gap:''))
        if(job!==controller||id!==generation||signal.aborted)return
        const steps=await Promise.all(answer.steps.map(async ({uri,line,text,role})=>{
          const file=await doc(uri)
          const offset=file.offsetAt(file.lineAt(line-1).range.start)
          return {uri,offset,text,role,kind:'unknown' as const}
        }))
        if(job!==controller||id!==generation||signal.aborted)return
        inferred=steps;gap=answer.gap;conclusion=answer.summary
        draw();return answer.steps.length
      }catch(e){
        const reason=String(signal.aborted?signal.reason:e)
        log('结束 · '+reason)
        if(job===controller&&!token.isCancellationRequested)void v.window.showWarningMessage('深度追踪未完成，本地结果已保留：'+reason,'查看追踪日志').then(action=>{if(action)output.show(true)})
      }finally{clearTimeout(timer);listener.dispose();if(job===controller)job=undefined}
    })
  })
  function resultSources(){
    const uris=new Set<string>()
    if(current)uris.add(key(current.d))
    if(result)for(const row of result.rows)uris.add(row.uri)
    for(const row of inferred)uris.add(row.uri)
    return uris
  }
  // 只有当前结果展示的源码变化才使结果失效，浏览其他文件不打断探索。
  const invalidate=(uri?:v.Uri)=>{
    if(!current)return
    if(uri&&!resultSources().has(key(uri)))return
    stopTrace();generation++;result=undefined;display(current.prop,'源码有变化，请重新分析。')
  }
  const watcher=v.workspace.createFileSystemWatcher('**/*.{ts,tsx,vue,json}')
  sub.push(watcher,watcher.onDidCreate(invalidate),watcher.onDidChange(invalidate),watcher.onDidDelete(invalidate),v.workspace.onDidChangeTextDocument(e=>{
    if(e.contentChanges.length&&v.workspace.getWorkspaceFolder(e.document.uri)&&['typescript','vue','json','jsonc'].includes(e.document.languageId))invalidate(e.document.uri)
  }))
  sub.push(v.languages.registerCodeLensProvider({language:'vue',scheme:'file'},{provideCodeLenses(d){
    return Array.from(d.getText().matchAll(/\{\{\s*([A-Za-z_$][\w$]*)\s*\}\}/g),m=>{
      const p=d.positionAt(m.index!+m[0].indexOf(m[1]))
      return new v.CodeLens(new v.Range(p,p),{title:'$(search) 探索 '+m[1],command:ns+'explore',arguments:[d.uri,p]})
    })
  }}))
}
