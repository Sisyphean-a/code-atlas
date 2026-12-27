import {test} from 'node:test'
import assert from 'node:assert/strict'
import Module from 'node:module'
import path from 'node:path'
import {mkdir,mkdtemp,writeFile,rm} from 'node:fs/promises'

// 只替换编辑器与模型边界；真实执行命令分派、工作区权限检查、索引、面板与变更通知。
test('切换方向不请求模型，影响检查越过预览上限，支持场景、下游和仅工具读取的依赖失效',async t=>{
  await mkdir('.tmp',{recursive:true})
  const base=await mkdtemp(path.resolve('.tmp','impact-'))
  t.after(()=>rm(base,{recursive:true,force:true}))
  class Uri {
    scheme='file';path:string
    constructor(public fsPath:string){this.path=fsPath.replaceAll('\\','/')}
    static file(p:string){return new Uri(p)}
    static parse(p:string){return new Uri(p)}
    static joinPath(u:Uri,...parts:string[]){return new Uri(path.join(u.fsPath,...parts))}
    toString(){return this.fsPath}
  }
  class Position{constructor(public line:number,public character:number){}}
  const root={uri:new Uri(base)}
  const sources={
    'calc.ts':'export function total(){ return price * 2 }',
    'price.ts':'export const price=40',
    'view.ts':Array.from({length:12},(_,i)=>`function view${i}(){if(mode === '${i%2?'sale':'regular'}')return total()}`).join('\n')+'\nfunction show(){view0()}'
  }
  const docs=await Promise.all(Object.entries(sources).map(async ([name,text])=>{
    const uri=new Uri(path.join(base,name)),lines=text.split('\n')
    await writeFile(uri.fsPath,text)
    return {uri,fileName:uri.fsPath,languageId:'typescript',lineCount:lines.length,
      getText:(range?:{start:Position;end:Position})=>range?text.slice(range.start.character,range.end.character):text,
      positionAt:(n:number)=>{const words=text.slice(0,n).split('\n');return new Position(words.length-1,words.at(-1)!.length)},
      offsetAt:(p:Position)=>lines.slice(0,p.line).reduce((n,row)=>n+row.length+1,0)+p.character,
      lineAt:(n:number|Position)=>{const i=typeof n==='number'?n:n.line;return {text:lines[i],range:{start:new Position(i,0)}}},
      getWordRangeAtPosition:()=>selection}
  }))
  const start=new Position(0,sources['calc.ts'].indexOf('total'))
  const selection={start,active:start,end:new Position(0,start.character+5),isEmpty:false}
  const on=()=>({dispose(){}}),commands=new Map<string,(...args:any[])=>any>()
  let change!:(e:unknown)=>void,provider:any,receive!:(msg:unknown)=>void,requests=0,render:(()=>void)|undefined
  const logs:string[]=[],subscriptions:{dispose():void}[]=[]
  const workspace={isTrusted:true,textDocuments:docs,getWorkspaceFolder:()=>root,
    openTextDocument:async(u:Uri)=>docs.find(d=>d.uri.fsPath===u.fsPath),
    findFiles:async(q:{pattern:string})=>q.pattern.includes('package.json')?[]:docs.map(d=>d.uri),
    fs:{readDirectory:async()=>[]},asRelativePath:(u:Uri)=>path.relative(base,u.fsPath),
    getConfiguration:()=>({get:(k:string,d:unknown)=>k==='model'?(requests>=2?'':'fixture'):d}),
    onDidGrantWorkspaceTrust:on,onDidChangeTextDocument:(cb:typeof change)=>{change=cb;return on()},
    createFileSystemWatcher:()=>({...on(),onDidCreate:on,onDidChange:on,onDidDelete:on})}
  const window={activeTextEditor:{document:docs[0],selection},onDidChangeActiveTextEditor:on,
    registerWebviewViewProvider:(_:string,p:unknown)=>{provider=p;return on()},
    createOutputChannel:()=>({...on(),appendLine:(s:string)=>logs.push(s)}),
    showQuickPick:async()=> '修改影响',showWarningMessage:async(s:string)=>logs.push(s),
    withProgress:async(_:unknown,f:Function)=>f({report(){}},{onCancellationRequested:on})}
  const run=(name:string,...args:unknown[])=>commands.get('codeAtlas.'+name)!(...args)
  const api={workspace,window,Uri,Position,env:{},ProgressLocation:{Notification:15},RelativePattern:class{constructor(public root:unknown,public pattern:string){}},commands:{
    registerCommand:(name:string,fn:()=>unknown)=>{commands.set(name,fn);return on()},
    executeCommand:(cmd:string,u:Uri)=>{
      if(cmd!=='vscode.executeReferenceProvider')return []
      const symbol=u.fsPath===docs[0].uri.fsPath?'total':'view0'
      return sources['view.ts'].split('\n').flatMap((s,i)=>s.includes(symbol+'()')?[{uri:docs[2].uri,range:{start:new Position(i,s.indexOf(symbol)),contains:()=>false}}]:[])
    }}}
  const loader=Module as unknown as {_load:(name:string,...args:unknown[])=>unknown},original=loader._load
  const model=require('../src/model')
  loader._load=function(name,...args){
    if(name==='vscode')return api
    if(name==='./model')return {...model,chatModel:()=>async(messages:{content:string}[])=>{
      if(++requests===1)return JSON.stringify({action:'read',path:'price.ts',startLine:1,endLine:1})
      assert.equal(requests,2);assert.match(messages.at(-1)!.content,/price=40/)
      return JSON.stringify({action:'finish',summary:'总价为80',steps:[[1,1,'transform','','价格翻倍']],gap:''})
    }}
    return original.call(this,name,...args)
  }
  try{require('../src/extension').activate({subscriptions})}finally{loader._load=original}
  t.after(()=>{for(const sub of subscriptions)sub.dispose()})
  let html=''
  provider.resolveWebviewView({onDidDispose:on,webview:{onDidReceiveMessage:(cb:typeof receive)=>{receive=cb;return on()},set html(s:string){html=s;render?.()}}})
  await run('explore')
  assert.ok(html.includes('总价为80'),logs.slice(-4).join('\n'))
  change({document:docs[1],contentChanges:[{}]})
  assert.match(html,/源码有变化/)
  await run('refresh')
  await run('direction')
  assert.equal((html.match(/data-impact=/g)??[]).length,12)
  await run('filter','sale')
  assert.match(html,/当前场景/);assert.match(html,/其他场景/)
  const done=new Promise<void>(ok=>{render=()=>{if(html.includes('function show()'))ok()}})
  const id=Number(html.match(/data-impact="(\d+)"/)![1])
  receive({revision:Number(html.match(/revision:(\d+)/)![1]),id,impact:true})
  await done
  assert.match(html,/total › view0/);assert.equal(requests,2)
})
