import * as v from 'vscode'
import path from 'node:path'
import {renderPanel,type Section,type LessonView,type Trail} from './panel'
import {chatEndpoint,chatModel,generationParams} from './model'
import {continuationLines,inScope,roleName,trace,type Evidence,type TraceNode} from './agent'
import {Relations,consumerInfo,type Relation} from './relations'
import {vueScriptTarget,elementChoices,typescriptTarget,traceIntent,interpolation,groupFindings,visible,type Finding,type Anchor} from './analysis'
import {explore} from './local-explore'
import {selectFunction,teach,type LessonTarget,type Lesson} from './lesson'
import {createWorkspaceTools} from './workspace-tools'
import {handlerContext} from './flow-context'
import {WorkspaceCache} from './workspace-cache'
import {WorkspaceRelationIndex} from './workspace-index'
import {vueSource,type VueSource} from './vue-source'
import {vueEventAt,type IndexLookup,type IndexMatch} from './project-index'
import {doc,key,symbolPreview} from './vscode-api'

const ns='codeAtlas.'

type TraceRow=Finding&TraceNode&{line:number}
type TracePage={steps:TraceRow[];summary:string;gap:string;parent?:TraceRow}
type Entry={manual?:boolean;trail?:string[];d:v.Uri;prop:string;offset:number;source:string;intent:string;event?:IndexLookup['event'];declaration?:boolean;lesson?:{target:LessonTarget;answer?:Lesson};scene?:string;focus?:Anchor;node?:TraceRow}

export function activate(ctx:v.ExtensionContext){
  const sub=ctx.subscriptions
  const output=v.window.createOutputChannel('Code Atlas · 追踪日志')
  sub.push(output)
  let traceId=0
  const backgrounds=new Map<string,string>()
  const cache=new WorkspaceCache()
  const relationIndex=new WorkspaceRelationIndex()
  sub.push(relationIndex)
  let warmTimer:ReturnType<typeof setTimeout>|undefined
  let warmVersion=0
  function scheduleWarmup(){
    if(warmTimer)clearTimeout(warmTimer)
    warmTimer=undefined
    const version=++warmVersion
    const d=v.window.activeTextEditor?.document
    if(!d||!['vue','typescript'].includes(d.languageId)||d.uri.scheme!=='file'||v.env.remoteName||!v.workspace.isTrusted)return
    const root=v.workspace.getWorkspaceFolder(d.uri)
    if(!root||root.uri.scheme!=='file')return
    const active=()=>version===warmVersion&&v.workspace.isTrusted&&v.window.activeTextEditor?.document===d
    // 快速切换标签或连续输入时不为途经的文件建索引；预热不读取密钥、不发模型请求。
    warmTimer=setTimeout(async()=>{
      warmTimer=undefined
      const start=performance.now()
      try{
        const count=await relationIndex.warmup(root,d.uri,active)
        if(count!==undefined&&version===warmVersion)output.appendLine('索引预热 · '+count+' 个文件 · '+Math.round(performance.now()-start)+' ms')
      }catch(error){
        if(version===warmVersion)output.appendLine('索引预热失败 · '+String(error))
      }
    },1000)
  }
  sub.push(v.window.onDidChangeActiveTextEditor(scheduleWarmup),v.workspace.onDidGrantWorkspaceTrust(scheduleWarmup),{
    dispose(){warmVersion++;if(warmTimer)clearTimeout(warmTimer)}
  })
  scheduleWarmup()
  let current:Entry|undefined,result:{rows:Finding[];warnings:string[];eventMatches?:IndexMatch[]}|undefined,generation=0
  const past:Entry[]=[],future:Entry[]=[],history:Entry[]=[]
  let origin:Entry|undefined
  let job:AbortController|undefined
  // undefined 是当前探索的起点。同一行可能属于不同分支，按已核实的步骤对象区分。
  const traces=new Map<TraceRow|undefined,TracePage>()
  // 只保存原始预取的行号。深入时重新验证路径并从当前文档取行，不重放旧源码或模型回复。
  const prefetch=new Map<string,Set<number>>()
  const writeRows:TraceRow[]=[],jumpRows:TraceRow[]=[]
  let dependencies=new Set<string>()
  let graph=new Relations()
  const details:TraceRow[]=[],destinationsByTarget=new Map<string,TraceRow[]>()
  function cancelJob(){job?.abort();job=undefined}
  function stopTrace(){cancelJob();traces.clear();prefetch.clear();writeRows.length=0;jumpRows.length=0;details.length=0;destinationsByTarget.clear()}
  function parents(node:TraceRow|undefined){
    const path:(TraceRow|undefined)[]=[]
    while(node){node=traces.get(node)?.parent;path.push(node)}
    return path.reverse()
  }
  function visit(node:TraceRow|undefined){
    if(!current||!result||!traces.has(node))return
    remember({...current,node,focus:node})
    draw()
  }
  sub.push({dispose:stopTrace})
  let panel:v.WebviewView|undefined
  let revision=0
  let targets:Finding[]=[]
  let page=renderPanel('Code Atlas','尚未开始探索。','',[],revision)
  function display(title:string,notice:string,sections:Section[]=[],reason='',lesson?:LessonView,trail?:Trail){
    page=renderPanel(title,notice,reason,sections,++revision,lesson,trail)
    targets=page.targets
    if(panel)panel.webview.html=page.html
  }
  sub.push(v.window.registerWebviewViewProvider('codeAtlas.paths',{
    resolveWebviewView(view){
      panel=view
      view.webview.options={enableScripts:true,localResourceRoots:[]}
      const listener=view.webview.onDidReceiveMessage(msg=>{
        if(panel!==view||msg?.revision!==revision)return
        if(msg.direction===true&&result){void chooseDirection();return}
        if(msg.adjust===true&&current?.lesson&&result){void runModel('adjust');return}
        if(Number.isInteger(msg.level)){
          const path=parents(current?.node)
          if(msg.level>=0&&msg.level<path.length){cancelJob();visit(path[msg.level])}
          return
        }
        if(!Number.isInteger(msg.id))return
        const row=targets[msg.id]
        if(!row)return
        if(msg.impact===true&&current&&result){
          const edge=graph.from({uri:key(current.d),offset:current.offset}).find(e=>e.to===row)
          if(edge?.owner)void followImpact(edge)
          return
        }
        if(msg.drill===true){
          const step=traces.get(current?.node)?.steps.find(item=>item===row)
          if(!step||job)return
          if(traces.has(step))visit(step)
          else void runModel('trace',performance.now(),step)
          return
        }
        void v.commands.executeCommand(ns+'jump',row,generation)
      })
      view.onDidDispose(()=>{listener.dispose();if(panel===view)panel=undefined})
      view.webview.html=page.html
    }
  }))
  function sourceItem(row:Finding,label:string,line?:number){
    const target=v.Uri.parse(row.uri)
    if(line===undefined){
      const file=v.workspace.textDocuments.find(d=>key(d.uri)===row.uri)
      if(file)line=file.positionAt(row.offset).line+1
    }
    return {row,label,location:path.basename(target.path)+(line?':'+line:'')}
  }
  function draw(){
    if(!current||!result)return
    const {scene,node,prop}=current
    const view=traces.get(node)
    const all=view?.steps??[],gap=view?.gap??''
    const inferred=all.filter(r=>r.basis!=='待核实 · 未取证')
    const pending=all.filter(r=>r.basis==='待核实 · 未取证')
    const sections:Section[]=[]
    const anchor={uri:key(current.d),offset:current.offset}
    function impacts(){
      const byScene=graph.impact(anchor,scene)
      for(const [title,list] of byScene)sections.push({title:title+' · 静态使用',expanded:current?.manual===true,
        entries:list.map(({to,basis,line,owner})=>({...sourceItem(to,basis+' · '+to.text,line),impact:!!owner}))})
    }
    // 静态位置单列，不当作依次执行的步骤；模型漏报的位置仍然可跳转。
    function localEvidence(){
      if(pending.length)sections.push({title:'仅位置有效 · 关系未取证',expanded:true,entries:pending.map(r=>sourceItem(r,r.text,r.line))})
      if(node)return
      impacts()
      for(const [title,rows] of [['本地状态写入',writeRows],['候选跳转',jumpRows],['控制与转换依据',details]] as const){
        if(!rows.length)continue
        const missing=rows.some(w=>!inferred.some(step=>step.uri===w.uri&&step.line===w.line))
        sections.push({title,expanded:missing&&rows!==details,entries:rows.map(w=>sourceItem(w,w.text,w.line))})
      }
      for(const [target,rows] of destinationsByTarget)sections.push({
        title:'路由候选 · '+target,expanded:false,entries:rows.map(w=>sourceItem(w,w.text,w.line))
      })
    }
    if(inferred.length||node){
      const entries=inferred.map(r=>({...sourceItem(r,r.text,r.line),basis:r.basis,role:r.role,branch:r.branch,visited:traces.has(r)}))
      const keySteps=entries.filter(e=>e.role!=='pass'||e.branch?.length)
      if(entries.length)sections.push({title:node?'节点深入':current.intent,expanded:true,inferred:true,conclusion:view?.summary,entries:keySteps.length?keySteps:entries})
      if(keySteps.length&&keySteps.length<entries.length)sections.push({title:'完整传递路径',expanded:false,inferred:true,entries})
      localEvidence()
      if(!node&&current.event)append('本地事件位置',result.rows.slice(1))
      const warnings=node?[]:result.warnings.filter(w=>w!=='已找到传值关系，尚未解析出固定文案。')
      const trail=node?{parents:parents(node).map(row=>row?.text??prop),origin:{...sourceItem(node,node.text,node.line),branch:node.branch}}:undefined
      display(node?.text??prop+(scene?' · '+scene:''),warnings.join('\n'),sections,gap,undefined,trail)
      return
    }
    if(current.lesson){
      display(current.prop,'',[],gap,{...current.lesson,uri:key(current.d),file:path.basename(current.d.path)})
      return
    }
    localEvidence()
    if(current.manual){
      if(!['数据去向','修改影响'].includes(current.intent))append(current.intent+' · 本地位置',result.rows.slice(1),true)
      display([...(current.trail??[]),prop].join(' › ')+' · '+current.intent+(scene?' · '+scene:''),result.warnings.join('\n'),sections)
      return
    }
    const groups=groupFindings(visible(result.rows,scene))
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
    if(!inferred.length||groups.path.length>1)append(current.event?current.intent+' · 位置预览':current.declaration!==undefined?'符号位置预览':current.intent==='执行流程'?'事件与调用位置':'传递路径与赋值位置',groups.path,!inferred.length&&!groups.scenes.size&&!groups.other.length)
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
  async function eventLocations(d:v.TextDocument,e:Entry,id:number){
    const rows:Finding[]=[{uri:key(d.uri),offset:e.offset,text:e.prop,kind:'path'}]
    const root=v.workspace.getWorkspaceFolder(d.uri)
    if(!root||root.uri.scheme!=='file')return {rows,warnings:['请打开本地工程目录。']}
    if(!await inScope(root.uri.fsPath,d.uri.fsPath))return {rows,warnings:['起点不在可读源码范围内。']}
    const matches=await relationIndex.lookup(root,d.uri,d.positionAt(e.offset).line+1,e.prop,e.event,Infinity)
    for(const hit of matches){
      if(id!==generation)return
      const uri=v.Uri.joinPath(root.uri,hit.path)
      if(!await inScope(root.uri.fsPath,uri.fsPath))continue
      const file=await v.workspace.openTextDocument(uri)
      const offset=file.offsetAt(new v.Position(hit.line-1,hit.column))
      rows.push({uri:key(uri),offset,text:hit.label,kind:'path'})
    }
    return {rows,eventMatches:matches.slice(0,10),warnings:rows.length>1?(matches.length>10?['共 '+matches.length+' 处关系，模型选取前 10 处候选。']:[]):['未找到同包内可静态确认的直接父子组件事件关系。']}
  }
  async function chooseDirection(){
    const entry=current
    if(!entry||!result)return
    const choice=await v.window.showQuickPick(['数据来源','数据去向','写入位置','执行流程','修改影响'],{title:'切换探索方向 · 仅本地分析'})
    if(!choice||entry!==current||!result)return
    const e:Entry={d:entry.d,source:entry.source,prop:entry.prop,offset:entry.offset,intent:choice,manual:true,scene:entry.scene,event:entry.event}
    remember(e);await run(e)
  }
  async function followImpact({to,owner}:Relation){
    const entry=current
    if(!entry||!owner)return
    const file=await doc(to.uri)
    if(entry!==current||!result)return
    const e:Entry={d:file.uri,source:file.getText(),offset:owner.offset,prop:owner.name,manual:true,intent:'修改影响',trail:[...(entry.trail??[]),entry.prop],scene:entry.scene}
    remember(e);await run(e)
  }
  async function manualQuery(d:v.TextDocument,e:Entry,id:number){
    const root=v.workspace.getWorkspaceFolder(d.uri)
    if(!root||!v.workspace.isTrusted||v.env.remoteName||!await inScope(root.uri.fsPath,d.uri.fsPath))throw Error('仅支持受信任的本地工程源码。')
    const alive=()=>id===generation
    const from={uri:key(d.uri),offset:e.offset}
    const rows:Finding[]=[{...from,kind:'path',text:e.prop}],warnings:string[]=[]
    const local=graph,deps=dependencies
    const files=new Map<string,v.TextDocument>()
    const read=async(rel:string)=>{
      const uri=v.Uri.file(path.resolve(root.uri.fsPath,rel))
      if(!alive()||!await inScope(root.uri.fsPath,uri.fsPath))return
      deps.add(key(uri))
      const file=files.get(rel)??await v.workspace.openTextDocument(uri)
      files.set(rel,file);return file.getText()
    }
    function add(file:v.TextDocument,line:number,text:string,kind:Relation['kind'],basis:Relation['basis'],column=0){
      if(line<1||line>file.lineCount||!alive())return
      const to:Finding={uri:key(file.uri),offset:file.offsetAt(new v.Position(line-1,column)),text,kind:'path'}
      local.add({from,to,kind,basis,line})
      rows.push(to)
    }
    const impact=e.intent==='修改影响'||e.intent==='数据去向'
    const line=d.positionAt(e.offset).line+1
    if(impact||e.intent==='数据来源'){
      const info=new Map<string,ReturnType<typeof consumerInfo>>()
      const member=e.prop.includes('.')&&e.source.startsWith(e.prop,e.offset)?e.offset+e.prop.lastIndexOf('.')+1:e.offset
      const refs=await symbolPreview(root.uri.fsPath,impact?'references':'definition',d,member,alive,{all:true})
      for(const {file,offset} of refs){
        const uri=key(file.uri),at=file.positionAt(offset)
        if(uri===from.uri&&offset===e.offset)continue
        if(!info.has(uri))info.set(uri,consumerInfo(file.fileName,file.getText()))
        const {declaration,owner,guards,scene}=info.get(uri)!(offset)
        if(impact&&declaration)continue
        const to:Finding={uri,offset,kind:'path',guards,scene,text:file.lineAt(at.line).text.trim()}
        local.add({from,to,kind:impact?'引用':'转换',basis:'语言服务',line:at.line+1,owner})
        rows.push(to)
      }
    }
    if(impact||e.intent==='执行流程'){
      const hits=await relationIndex.lookup(root,d.uri,line,e.prop,e.event,Infinity)
      for(const hit of hits){
        if(impact?!hit.consumer:!hit.listener&&hit.relation!=='event')continue
        if(await read(hit.path))add(files.get(hit.path)!,hit.line,hit.label,hit.relation==='event'?'监听':'传值','静态',hit.column)
      }
      if(impact)warnings.push('范围：语言服务的工作区引用及同包静态绑定；不含纯导入。动态分派、外部调用及未解析引用仍需核实。')
      else{
        const flow=await relationIndex.listenerContext(root,d.uri,hits,read,e.event?undefined:e.prop)
        const targets:string[]=[]
        for(const item of flow){
          const file=files.get(item.path)!
          for(const h of item.handlers)add(file,h.line,'候选实现 · '+h.name,'调用','候选')
          for(const c of item.controls??[])add(file,c.line,c.label,'控制','静态')
          for(const j of item.jumps){targets.push(j.target);add(file,j.line,'候选跳转 · '+j.target,'导航','候选')}
        }
        if(targets.length)for(const dest of await relationIndex.destinations(root,d.uri,targets)){
          if(await read(dest.path))add(files.get(dest.path)!,dest.line,dest.target+' · '+dest.label,'导航','候选')
        }
      }
    }else{
      const values=await relationIndex.valueContext(root,d.uri,e.prop,e.offset,read)
      for(const item of values){
        const file=files.get(item.path)!
        for(const w of item.writes)add(file,w.line,w.text,'写入','静态')
        if(e.intent==='写入位置')continue
        for(const t of item.transforms??[])add(file,t.line,t.label,'转换','静态')
        for(const n of item.lines)if(!item.writes.some(w=>w.line===n))add(file,n,'候选 · '+file.lineAt(n-1).text.trim(),'转换','候选')
      }
    }
    if(rows.length===1)warnings.push('没有找到其他可核实的位置，不代表没有影响。')
    return {rows,warnings}
  }
  async function run(e:Entry,vue?:VueSource){
    stopTrace()
    dependencies=new Set();graph=new Relations()
    const id=++generation
    current=e;result=undefined;display(e.prop,'正在分析…')
    try{
      await v.commands.executeCommand('codeAtlas.paths.focus')
      const d=await v.workspace.openTextDocument(e.d)
      if(id!==generation)return
      if(d.getText()!==e.source){display(e.prop,'起点已改变，请重新选择源码位置。');return}
      if(e.manual){
        const local=await manualQuery(d,e,id)
        if(id!==generation||!local)return
        result=local;origin=e;draw();return local.rows
      }
      const next=e.lesson
        ?{rows:[{uri:key(d.uri),offset:e.offset,text:e.prop,kind:'path' as const}],warnings:[]}
        :e.event?await eventLocations(d,e,id)
        :await explore(d,e,()=>id===generation,relationIndex,vue)
      if(!next||id!==generation)return
      result=next;origin=e
      const analyses=new Map<string,ReturnType<typeof consumerInfo>>()
      if(!e.lesson)for(const row of next.rows.slice(1)){
        if(!row.text.startsWith('引用 · ')&&(!e.event||e.event.kind==='listener'))continue
        const file=v.workspace.textDocuments.find(f=>key(f.uri)===row.uri)
        if(!file)continue
        if(!e.event&&!analyses.has(row.uri))analyses.set(row.uri,consumerInfo(file.fileName,file.getText()))
        const use=analyses.get(row.uri)?.(row.offset)
        if(use?.declaration)continue
        graph.add({from:{uri:key(e.d),offset:e.offset},to:row,owner:use?.owner,kind:e.event?'监听':'引用',basis:e.event?'静态':'语言服务',line:file.positionAt(row.offset).line+1})
      }
      draw()
      return next.rows
    }catch(error){if(id===generation)display(e.prop,'无法完成查询：'+String(error))}
  }
  function remember(e:Entry){if(current)past.push(current);future.length=0;history.push(e);current=e}
  async function exploreAndTrace(e:Entry,vue?:VueSource,started=performance.now()){
    const rows=await run(e,vue)
    if(!rows||e.manual)return rows
    await runModel(e.lesson?'lesson':'trace',started)
    return rows
  }
  function command(name:string,fn:(...args:any[])=>unknown){sub.push(v.commands.registerCommand(ns+name,fn))}
  command('explore',async (uri?:v.Uri,pos?:v.Position)=>{
    const started=performance.now()
    const editor=v.window.activeTextEditor
    if(!editor||!['vue','typescript'].includes(editor.document.languageId)||(uri instanceof v.Uri && key(uri)!==key(editor.document.uri)))return v.window.showWarningMessage('请在 Vue 模板或 TypeScript 文件中选择符号。')
    const d=editor.document
    const source=d.getText()
    const selection=editor.selection
    const p=pos??selection.active
    const vue=d.languageId==='vue'?vueSource(source):undefined
    if(vue){
      const target=vueEventAt(source,d.offsetAt(pos??selection.start),d.offsetAt(pos??selection.end),vue)
      if(target){
        const intent=target.event.kind==='listener'?'事件来源':'事件去向'
        const e={d:d.uri,source,intent,...target}
        remember(e);return exploreAndTrace(e,undefined,started)
      }
    }
    if(!pos&&!selection.isEmpty&&!/^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u.test(d.getText(selection))){
      const choices=elementChoices(source,d.offsetAt(selection.start),d.offsetAt(selection.end),vue)
      if(choices.length){
        const choice=choices.length===1?choices[0]:await v.window.showQuickPick(choices,{title:'选择要探索的内容'})
        if(!choice||source!==d.getText())return
        const e={d:d.uri,source,prop:choice.symbol,offset:choice.offset,intent:choice.intent,declaration:vue?undefined:false}
        remember(e);return exploreAndTrace(e,vue,started)
      }
      const target=selectFunction(source,d.offsetAt(selection.start),d.offsetAt(selection.end),vue)
      if(!target)return v.window.showWarningMessage('请在同一个函数内选中代码，或选中完整函数。')
      const e={d:d.uri,source,prop:target.name,offset:target.offset,intent:'函数逻辑',lesson:{target}}
      remember(e);return exploreAndTrace(e,undefined,started)
    }
    if(d.languageId==='typescript'){
      const target=pos?typescriptTarget(source,d.offsetAt(pos)):typescriptTarget(source,d.offsetAt(selection.start),d.offsetAt(selection.end))
      if(!target)return v.window.showWarningMessage('请将光标放在 TypeScript 标识符上，或完整选中一个名称。')
      const e={d:d.uri,source,...target}
      remember(e);return exploreAndTrace(e,undefined,started)
    }
    if(vue){
      const target=vueScriptTarget(source,d.offsetAt(pos??selection.start),vue)
      if(target){
        const e={d:d.uri,source,...target}
        remember(e);return exploreAndTrace(e,vue,started)
      }
    }
    const col=interpolation(d.lineAt(p).text,p.character)
    const range=!pos&&!selection.isEmpty&&/^[A-Za-z_$][\w$]*$/.test(d.getText(selection))
      ? selection : d.getWordRangeAtPosition(col===undefined?p:p.with(p.line,col),/[A-Za-z_$][\w$]*/g)
    if(!range)return v.window.showWarningMessage('请把光标放在 {{ 文案变量 }} 内，或选中变量名后重试。')
    const offset=d.offsetAt(range.start)
    const e={d:d.uri,prop:d.getText(range),offset,source,intent:traceIntent(source,offset,vue)}
    remember(e);return exploreAndTrace(e,vue,started)
  })
  command('jump',async (row:Finding,id:number)=>{
    if(!current||!result||id!==generation)return
    remember({...current,focus:row});await show(row,id)
  })
  command('direction',chooseDirection)
  command('filter',async (request?:unknown)=>{
    if(!result||!current)return
    const id=generation,choices=[...new Set(result.rows.flatMap(r=>r.scene?[r.scene]:[]))]
    const pick=typeof request==='string'&&choices.includes(request)?request:await v.window.showQuickPick(['全部场景',...choices],{title:'按状态筛选 · 未确定的来源保留'})
    if(!pick||generation!==id||!current)return
    stopTrace()
    remember({...current,node:undefined,scene:pick=== '全部场景'?undefined:pick});draw()
    return visible(result.rows,current.scene)
  })
  async function restore(e:Entry){
    const reusable=result&&origin&&key(e.d)===key(origin.d)&&e.offset===origin.offset&&e.source===origin.source&&e.lesson===origin.lesson&&e.intent===origin.intent&&e.manual===origin.manual
    if(e.node&&(!reusable||!traces.has(e.node)))e={...e,node:undefined,focus:undefined}
    if(reusable){
      if(current?.scene!==e.scene)stopTrace();else cancelJob()
      current=e;draw()
    }else await run(e)
    if(!result||current!==e)return
    const rows=[...result.rows,...writeRows,...jumpRows,...details,...[...destinationsByTarget.values()].flat(),...traces.get(e.node)?.steps??[]]
    const target=reusable&&e.focus&&rows.some(r=>r.uri===e.focus!.uri&&r.offset===e.focus!.offset)
      ?e.focus:e.node??{uri:key(e.d),offset:e.offset}
    await show(target,generation)
    return visible(result.rows,e.scene)
  }
  function move(from:Entry[],to:Entry[]){const e=from.pop();if(!e||!current)return;to.push(current);return restore(e)}
  command('back',()=>move(past,future));command('forward',()=>move(future,past))
  command('history',async()=>{
    const pick=await v.window.showQuickPick(history.slice().reverse().map(e=>({label:e.node?.text??e.prop,description:e.node?e.prop:e.scene??'全部场景',detail:e.focus?.uri??e.d.toString(),e})),{title:'本次探索'})
    if(pick){remember(pick.e);return restore(pick.e)}
  })
  command('refresh',()=>{const e=current;return e&&exploreAndTrace({...e,node:undefined,focus:undefined})})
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
  command('deepTrace',()=>runModel('trace',performance.now(),current?.node))
  async function runModel(mode:'lesson'|'adjust'|'trace',started=performance.now(),node?:TraceRow){
    const prepared=performance.now()
    const teaching=mode!=='trace'
    const actionName=teaching?'函数讲解':node?'继续追踪':'深度追踪'
    if(!v.workspace.isTrusted||v.env.remoteName)return v.window.showWarningMessage(actionName+'仅支持受信任的本地工作区。')
    if(!current||!result)return v.window.showInformationMessage('请先探索一个源码位置。')
    const url=endpoint();if(!url)return
    const model=v.workspace.getConfiguration('codeAtlas').get<string>('model','').trim()
    const config=v.workspace.getConfiguration('codeAtlas')
    const effort=config.get<string>('reasoningEffort','default')
    const maxTokens=config.get<number>('maxTokens',4096)
    if(!model)return v.commands.executeCommand('workbench.action.openSettings','@ext:code-atlas-local.code-atlas')
    const session=current,id=generation
    const {rows:sourceRows,eventMatches}=result
    const rows=visible(sourceRows,current.scene)
    const usage=sourceRows[0]
    const intent=node?'节点深入':session.intent
    const bindings=node||intent==='执行流程'?[]:rows.filter(r=>r.binding)
    // 深入已有步骤时以核实过的源码行为起点，不回到原始绑定重新选择。
    const choices=bindings.length?bindings:[node??usage]
    const options=choices.map(row=>({
      label:row.binding??row.text,
      description:v.workspace.asRelativePath(v.Uri.parse(row.uri)),
      detail:row.binding?'父组件传入 → '+session.prop:undefined,row
    }))
    const pick=options.length===1?options[0]:await v.window.showQuickPick(options,{title:'选择深度追踪分支 · '+url.host+' · '+model})
    if(!pick||session!==current||id!==generation)return
    const root=v.workspace.getWorkspaceFolder(session.d)
    if(!root||root.uri.scheme!=='file')return v.window.showWarningMessage('请打开本地工程目录。')
    const contextKey=JSON.stringify([key(root.uri),url.href,model])
    let background=backgrounds.get(contextKey)??''
    if(mode==='adjust'){
      const input=await v.window.showInputBox({title:'调整讲解 · '+model,
        prompt:'告诉我你熟悉什么、哪些还不懂。提交后发送给当前模型并重讲，本次会话同一工作区和模型沿用，留空重置。',
        placeHolder:'例如：熟悉 Vue 2 和 JS，不懂 TS 泛型，请用普通 JS 对照解释',value:background})
      if(input===undefined||current!==session||id!==generation)return
      background=input.trim()
    }
    let apiKey:string|undefined
    if(url.protocol==='https:'){
      apiKey=await ctx.secrets.get(secretName(url))??await setKey(url)
      if(!apiKey)return
    }
    if(session!==current||id!==generation||!v.workspace.isTrusted||endpoint()?.href!==url.href)return
    if(v.workspace.getConfiguration('codeAtlas').get<string>('model','').trim()!==model)return
    if(node){
      if(job||!traces.has(session.node))return
    }else{stopTrace();draw()}
    const controller=new AbortController();job=controller
    const signal=controller.signal
    const runId=++traceId
    const log=(message:string)=>{
      const clean=apiKey?message.replaceAll(apiKey,'[已隐藏]'):message
      output.appendLine('['+new Date().toISOString()+'] #'+runId+' '+clean)
    }
    log('开始 · '+url.host+' · '+model+' · '+(teaching?actionName:intent)+' · '+pick.row.text)
    let last=prepared,modelMs=0,calls=0
    const mark=(stage:string)=>{
      const now=performance.now()
      log('耗时 · '+stage+' '+Math.round(now-last)+' ms')
      last=now
    }
    log('耗时 · 本地探索 '+Math.round(prepared-started)+' ms')
    mark('配置、分支选择与密钥（含交互等待）')
    return v.window.withProgress({location:v.ProgressLocation.Notification,title:'Code Atlas · '+actionName,cancellable:true},async(progress,token)=>{
      const listener=token.onCancellationRequested(()=>controller.abort())
      try{
        const deps=dependencies
        const coverage=new Set<string>()
        const workspace=createWorkspaceTools({root,signal,log,progress,cache,depend:uri=>deps.add(uri),coverage:text=>coverage.add(text)})
        if(!await workspace.allowed(v.Uri.parse(pick.row.uri)))throw Error('起点不在可读源码范围内')
        const originDoc=await doc(pick.row.uri)
        if(id!==generation||job!==controller)return
        if(pick.row===usage&&originDoc.getText()!==session.source)throw Error('源码已改变，请重新选择。')
        const params=generationParams(effort,maxTokens)
        const requestHeaders=v.workspace.getConfiguration('codeAtlas').get<Record<string,unknown>>('requestHeaders',{})
        const request=chatModel(url,model,apiKey,log,params,requestHeaders,message=>progress.report({message}))
        const ask:typeof request=async (...args)=>{
          const before=performance.now()
          calls++
          try{return await request(...args)}finally{modelMs+=performance.now()-before}
        }
        mark('工作区与起点校验')
        if(teaching){
          if(!session.lesson)throw Error('未选择函数')
          if(mode==='adjust')backgrounds.set(contextKey,background)
          const answer=await teach(session.lesson.target,background,ask,signal,log)
          if(job!==controller||id!==generation||signal.aborted)return
          mark('讲解与解析（含模型）')
          session.lesson.answer=answer
          draw();mark('更新面板');return answer.steps.length
        }
        const start=node?workspace.rangeSnippet(originDoc,node.line,node.line):workspace.snippet(originDoc,pick.row.offset)
        if(node&&start.line!==node.line)throw Error('节点位置已改变，请重新分析。')
        const column=originDoc.positionAt(pick.row.offset).character
        const token=originDoc.getWordRangeAtPosition(originDoc.positionAt(pick.row.offset),/[$\w]+/g)
        const selected=node?'':pick.row===usage?session.prop:token?originDoc.getText(token):''
        const focus=selected&&(session.event||session.declaration!==undefined||/^[$\w]+(?:\.[$\w]+)*$/.test(selected))?{symbol:selected,intent,column:column+1}:undefined
        let branch
        if(pick.row.binding){
          if(!await workspace.allowed(session.d))throw Error('使用位置不在可读源码范围内')
          branch={prop:session.prop,field:pick.row.binding,usage:workspace.snippet(await doc(usage.uri),usage.offset)}
        }
        const extras:Evidence[]=[]
        const via:{path:string;line:number}[]=[],upstream:typeof via=[]
        function selectedLines(file:v.TextDocument,lines:number[]){
          const evidence=workspace.rangeSnippet(file,lines[0],lines[0])
          evidence.snippet=lines.map(n=>n+': '+file.lineAt(n-1).text.slice(0,300)).join('\n')
          return evidence
        }
        function addJumps(file:v.TextDocument,jumps:NonNullable<Evidence['jumps']>){
          const uri=key(file.uri)
          for(const {line,target} of jumps){
            if(jumpRows.some(row=>row.uri===uri&&row.line===line&&row.text===target))continue
            const offset=file.offsetAt(file.lineAt(line-1).range.start)
            jumpRows.push({uri,offset,line,text:target,kind:'path'})
          }
        }
        let briefHandler=false
        const handlerRow=intent==='执行流程'?sourceRows.find(row=>row.text.startsWith('事件处理函数')):undefined
        if(node){
          const route=node===session.node?parents(node):[...parents(session.node),session.node]
          const hops=route.map((parent,i)=>({steps:traces.get(parent)!.steps,chosen:route[i+1]??node}))
          const inherited=continuationLines(hops,prefetch)
          if(!await workspace.allowed(session.d))throw Error('原入口不在可读源码范围内')
          const first=await doc(key(session.d))
          const firstLine=first.positionAt(session.offset).line+1
          const entry=workspace.rangeSnippet(first,firstLine,firstLine)
          extras.push(entry)
          via.push({path:entry.path!,line:entry.line})
          for(const step of route){
            if(!step)continue
            const uri=v.Uri.parse(step.uri)
            if(!await workspace.allowed(uri))throw Error('上级节点不在可读源码范围内')
            via.push({path:workspace.relPath(uri),line:step.line})
          }
          for(const [uri,rows] of inherited){
            signal.throwIfAborted()
            if(!await workspace.allowed(v.Uri.parse(uri)))continue
            const file=await doc(uri)
            const lines=[...rows].filter(n=>n<=file.lineCount).sort((a,b)=>a-b)
            if(lines.length)extras.push(selectedLines(file,lines))
          }
          if(session.intent==='执行流程')for(const {steps,chosen} of hops){
            for(const row of steps){
              if(row===chosen)break
              if(row.branch?.some((name,i)=>chosen.branch?.[i]!==name))continue
              const path=extras.find(item=>item.uri===row.uri)?.path
              if(path)upstream.push({path,line:row.line})
            }
          }
          log('继承来路 '+via.map(v=>v.path+':'+v.line).join(' → ')+' · 节点证据 '+(extras.length-1)+' 个文件 · 上游 '+upstream.length+' 处')
        }else if(session.declaration!==undefined){
          const targets=session.declaration?[usage,...sourceRows.slice(1,2)]:sourceRows.slice(1,3)
          for(const target of targets){
            const uri=v.Uri.parse(target.uri)
            if(!await workspace.allowed(uri))continue
            const file=await doc(target.uri)
            extras.push(target===usage||!session.declaration?workspace.definitionSnippet(file,target.offset):workspace.snippet(file,target.offset))
          }
        }else if(handlerRow){
          if(!await workspace.allowed(v.Uri.parse(handlerRow.uri)))throw Error('事件处理函数不在可读源码范围内')
          const handlerDoc=await doc(handlerRow.uri)
          if(job!==controller||id!==generation||signal.aborted)return
          const handlerLine=handlerDoc.positionAt(handlerRow.offset).line+1
          const context=handlerContext(handlerDoc.fileName,handlerDoc.getText(),selected)
          if(context?.start===handlerLine){
            const {lines,handler,forks,exits,jumps,controls:relations}=context
            extras.push({...selectedLines(handlerDoc,lines),handler,forks,exits,jumps,relations})
            addJumps(handlerDoc,jumps)
          }else extras.push(workspace.rangeSnippet(handlerDoc,Math.max(1,handlerLine-1),Math.min(handlerDoc.lineCount,handlerLine+55)))
          log('预取事件处理函数 '+workspace.relPath(handlerDoc.uri)+':'+handlerLine)
        }else if(!session.event&&focus&&start.path){
          try{
            const found=await workspace.tools.definition({path:start.path,line:start.line,symbol:branch?.field??focus.symbol})
            extras.push(...found.slice(0,2))
            if(found.length)log('预取定义 '+found.map(e=>(e.path??'')+':'+e.line).join('、'))
          }catch(error){
            log('预取定义失败 '+String(error))
          }
        }
        mark('定义与源码预取')
        const indexed:Evidence[]=[]
        const sources=new Map<string,v.TextDocument>()
        async function source(rel:string){
          signal.throwIfAborted()
          const existing=sources.get(rel)
          if(existing)return existing
          const uri=v.Uri.file(path.resolve(workspace.rootPath,rel))
          if(!await workspace.allowed(uri))return
          deps.add(key(uri))
          const file=await doc(key(uri))
          sources.set(rel,file)
          return file
        }
        try{
          const found=node?[]:eventMatches??await relationIndex.lookup(root,v.Uri.parse(pick.row.uri),start.line,focus?.symbol??pick.row.text,session.event,11)
          const matches=found.slice(0,10)
          const listeners:Finding[]=[]
          for(const match of matches){
            if(match.path===start.path&&match.line===start.line)continue
            const file=await source(match.path)
            if(!file||match.line<1||match.line>file.lineCount)continue
            // 只提前展示索引已核实的直接监听；调用候选不当作执行顺序。
            if(intent==='执行流程'&&match.listener){
              const uri=key(file.uri),offset=file.offsetAt(new v.Position(match.line-1,match.column))
              if(!sourceRows.some(r=>r.uri===uri&&r.offset===offset))listeners.push({uri,offset,text:'父组件'+match.label,kind:'path'})
            }
            indexed.push(workspace.rangeSnippet(file,Math.max(1,match.line-2),Math.min(file.lineCount,match.line+8)))
            if(indexed.length>=6)break
          }
          if(job!==controller||id!==generation||signal.aborted)return
          if(listeners.length){
            for(const row of listeners){
              const file=v.workspace.textDocuments.find(f=>key(f.uri)===row.uri)
              if(file)graph.add({from:usage,to:row,kind:'监听',basis:'静态',line:file.positionAt(row.offset).line+1})
            }
            sourceRows.push(...listeners)
            draw()
            log('本地父监听预览 · '+listeners.length+' 处 · 入口起 '+Math.round(performance.now()-started)+' ms')
          }
          if(matches.length)log('关系索引 '+matches.length+' 处候选 → 预取 '+indexed.length+' 处')
          if(found.length>10||matches.length>indexed.length&&indexed.length>=6)result?.warnings.push('关系仅预览 '+indexed.length+' 处，可切换方向检查直接影响。')
          if(intent==='执行流程'||intent==='事件去向'||intent==='函数逻辑'){
            const flow=await relationIndex.listenerContext(root,originDoc.uri,matches,async rel=>(await source(rel))?.getText(),session.event?undefined:selected)
            if(job!==controller||id!==generation||signal.aborted)return
            const candidates:Finding[]=[]
            briefHandler=!matches.some(m=>m.listener)&&extras.some(e=>e.handler&&e.handler[1]-e.handler[0]<32)
            for(const {path:rel,lines,handlers,forks,exits,jumps,controls:relations} of flow){
              const file=sources.get(rel)!
              if(lines.length)indexed.push({...selectedLines(file,lines),forks,exits,jumps,relations})
              addJumps(file,jumps)
              for(const handler of handlers){
                const uri=key(file.uri),offset=file.offsetAt(file.lineAt(handler.line-1).range.start)
                if(!sourceRows.some(r=>r.uri===uri&&r.offset===offset))candidates.push({uri,offset,text:'候选实现 · '+handler.name,kind:'path'})
              }
              log('预取调用关系 '+rel+' · '+lines.length+' 行')
            }
            if(candidates.length||jumpRows.length){
              sourceRows.push(...candidates);draw()
              log('本地候选实现预览 · '+candidates.length+' 处 · 候选跳转 '+jumpRows.length+' 处 · 入口起 '+Math.round(performance.now()-started)+' ms')
            }
          }else if(!node&&['数据来源','数据去向','显示条件','禁用条件','表单读写'].includes(intent)){
            const child=branch?.usage.path?{path:branch.usage.path,prop:branch.prop}:undefined
            const values=await relationIndex.valueContext(root,originDoc.uri,pick.row.binding??selected,pick.row.offset,async rel=>(await source(rel))?.getText(),child)
            if(job!==controller||id!==generation||signal.aborted)return
            for(const {path:rel,lines,writes,transforms:relations} of values){
              const file=sources.get(rel)!,uri=key(file.uri)
              if(lines.length)indexed.push({...selectedLines(file,lines),relations,writes:writes.map(w=>w.line)})
              for(const {line,text} of writes){
                const offset=file.offsetAt(file.lineAt(line-1).range.start)
                writeRows.push({uri,offset,line,text,kind:'path'})
              }
              log('预取数据来源 '+rel+' · '+lines.length+' 行'+(writes.length?' · 写入 '+writes.map(w=>w.line).join(','):''))
            }
            if(writeRows.length){
              draw();log('本地状态写入预览 · '+writeRows.length+' 处 · 入口起 '+Math.round(performance.now()-started)+' ms')
            }
          }
          if(!node){
            const facts=new Set<string>()
            for(const item of [...extras,...indexed]){
              if(!item.relations?.length)continue
              const file=sources.get(item.path??'')??await doc(item.uri)
              if(job!==controller||id!==generation||signal.aborted)return
              for(const {line,label} of item.relations){
                const identity=JSON.stringify([item.uri,line,label])
                if(line<1||line>file.lineCount||facts.has(identity))continue
                facts.add(identity)
                const row={uri:item.uri,line,offset:file.offsetAt(file.lineAt(line-1).range.start),text:label,kind:'path' as const}
                details.push(row)
                graph.add({from:usage,to:row,kind:item.writes?'转换':'控制',basis:'候选',line})
              }
            }
            if(jumpRows.length){
              const destinations=await relationIndex.destinations(root,originDoc.uri,jumpRows.map(r=>r.text))
              for(const dest of destinations){
                const file=await source(dest.path)
                if(job!==controller||id!==generation||signal.aborted)return
                if(!file||dest.line<1||dest.line>file.lineCount)continue
                const {line,label}=dest
                const to:TraceRow={uri:key(file.uri),offset:file.offsetAt(file.lineAt(line-1).range.start),line,text:label,kind:'path'}
                const group=destinationsByTarget.get(dest.target)??[]
                group.push(to);destinationsByTarget.set(dest.target,group)
                graph.add({from:usage,to,kind:'导航',basis:'候选',line})
              }
            }
            for(const to of jumpRows)graph.add({from:usage,to,kind:'导航',basis:'候选',line:to.line})
            for(const to of writeRows)graph.add({from:usage,to,kind:'写入',basis:'静态',line:to.line})
            if(details.length||destinationsByTarget.size)draw()
          }
        }catch(error){
          signal.throwIfAborted()
          if(job===controller&&id===generation)result?.warnings.push('本地分析未完成：'+String(error))
          log('关系索引预取失败 '+String(error))
        }
        mark('关系索引与片段预取')
        const docs=await workspace.discoverDocs(v.Uri.parse(pick.row.uri))
        if(docs.length)log('业务文档 '+docs.join('、'))
        // 已给出短处理函数且无父监听时，只列出文档入口，仍允许按需读取。
        const docEvidence=node||briefHandler?[]:await workspace.preloadDocs(docs,[start.path??'',focus?.symbol??'',intent,...sources.keys()])
        for(const item of docEvidence)deps.add(item.uri)
        if(docEvidence.length)log('预加载业务文档 '+docEvidence.map(e=>e.path).join('、'))
        mark('业务文档发现与预加载')
        log('生成参数 '+JSON.stringify(params))
        const target=node?{intent:session.intent,node:{text:node.text,role:node.role,branch:node.branch},via,upstream}:focus
        const answer=await trace(start,workspace.tools,ask,signal,branch,target,log,docs,[...extras,...indexed,...docEvidence])
        mark('追踪与证据核对（含模型和工具）')
        if(job!==controller||id!==generation||signal.aborted)return
        const steps=await Promise.all(answer.steps.map(async ({uri,line,text,role,branch,basis})=>{
          const file=await doc(uri)
          const offset=file.offsetAt(file.lineAt(line-1).range.start)
          return {uri,offset,line,text,role,branch,basis,kind:'unknown' as const}
        }))
        if(job!==controller||id!==generation||signal.aborted)return
        const covered=(row:TraceRow)=>steps.some(s=>s.uri===row.uri&&s.line===row.line)
        if(!node)log('证据覆盖 · 写入 '+writeRows.filter(covered).length+'/'+writeRows.length+' · 跳转 '+jumpRows.filter(covered).length+'/'+jumpRows.length+' · 仅位置 '+steps.filter(s=>s.basis==='待核实 · 未取证').length)
        if(!node)for(const item of [...extras,...indexed]){
          const rows=prefetch.get(item.uri)??new Set<number>()
          for(const match of item.snippet.matchAll(/^(\d+): /gm))rows.add(Number(match[1]))
          if(rows.size)prefetch.set(item.uri,rows)
        }
        const parent=node===session.node?traces.get(node)?.parent:session.node
        const gaps=[answer.gap,...coverage].filter(Boolean)
        traces.set(node,{steps,parent,gap:gaps.join('\n'),summary:answer.summary})
        if(node&&node!==session.node)visit(node);else draw()
        mark('整理结果与更新面板')
        const loggedSteps=answer.steps.map(({path:rel,uri,line,text,role,branch},index)=>{
          const location=rel??workspace.relPath(v.Uri.parse(uri))
          const route=branch?' ['+branch.join(' › ').replace(/\s+/g,' ')+']':''
          return String(index+1).padStart(2,'0')+' ['+(role?roleName(role):'位置')+']'+route+' '+location+':'+line+' · '+text.replace(/\s+/g,' ')
        })
        log(['完成 · '+answer.steps.length+' 步'+(answer.gap?' · 断点：'+answer.gap.replace(/\s+/g,' '):''),...loggedSteps].join('\n'))
        return answer.steps.length
      }catch(e){
        const reason=String(signal.aborted?signal.reason:e)
        log('结束 · '+reason)
        if(job===controller&&!token.isCancellationRequested)void v.window.showWarningMessage(actionName+'未完成，已有结果已保留：'+reason,'查看追踪日志').then(action=>{if(action)output.show(true)})
      }finally{
        listener.dispose();if(job===controller)job=undefined
        const total=performance.now()-started
        log('耗时汇总 · 总计 '+Math.round(total)+' ms · 模型调用 '+calls+' 次（含网络与内部重试）'+Math.round(modelMs)+' ms · 其余 '+Math.round(total-modelMs)+' ms')
      }
    })
  }
  function resultSources(){
    const uris=new Set([...dependencies,...graph.dependencies])
    if(current)uris.add(key(current.d))
    if(result)for(const row of result.rows)uris.add(row.uri)
    for(const view of traces.values())for(const row of view.steps)uris.add(row.uri)
    for(const row of [...writeRows,...jumpRows,...details])uris.add(row.uri)
    return uris
  }
  // 取证用过但未展示的文件也会影响结论。浏览无关文件不打断探索。
  const invalidate=(uri?:v.Uri)=>{
    if(!current)return
    if(uri&&!/(?:^|\/)(?:package|tsconfig|jsconfig)\.json$/i.test(uri.path)&&!resultSources().has(key(uri))){prefetch.delete(key(uri));return}
    stopTrace();generation++;result=undefined;display(current.prop,'源码有变化，请重新分析。')
  }
  const changed=(operation:'create'|'change'|'delete')=>(uri?:v.Uri)=>{
    if(operation!=='change')cache.clear('files')
    if(uri){
      if(/\.md$/i.test(uri.path))cache.clear('docs')
      else if(/\.(?:tsx?|jsx?|vue|json)$/i.test(uri.path))cache.clear('lookups')
      if(/\.(?:tsx?|jsx?|vue)$/i.test(uri.path)||(operation!=='change'&&path.basename(uri.path)==='package.json'))void relationIndex.onFileChanged(uri,operation==='delete')
    }else{
      cache.clear('docs');cache.clear('lookups')
    }
    invalidate(uri)
  }
  const watcher=v.workspace.createFileSystemWatcher('**/*.{ts,tsx,js,jsx,vue,json,md}')
  sub.push(watcher,watcher.onDidCreate(changed('create')),watcher.onDidChange(changed('change')),watcher.onDidDelete(changed('delete')),v.workspace.onDidChangeTextDocument(e=>{
    if(!e.contentChanges.length||!v.workspace.getWorkspaceFolder(e.document.uri))return
    if(warmTimer&&e.document===v.window.activeTextEditor?.document)scheduleWarmup()
    const language=e.document.languageId
    if(language==='markdown'){
      cache.clear('docs');invalidate(e.document.uri)
    }else if(['typescript','typescriptreact','javascript','javascriptreact','vue','json','jsonc'].includes(language)){
      cache.clear('lookups');invalidate(e.document.uri)
      if(/\.(?:tsx?|jsx?|vue)$/i.test(e.document.uri.path))relationIndex.scheduleDocument(e.document)
    }
  }))
}
