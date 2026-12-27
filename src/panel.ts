import { randomBytes } from 'node:crypto'
import type { Finding } from './analysis'
import type { Lesson,LessonTarget } from './lesson'

import {roleName,type TraceRole} from './agent'

export interface Section {
  conclusion?:string
  title:string
  expanded:boolean
  entries:{row:Finding; label:string; location:string; role?:TraceRole; branch?:string[]; visited?:boolean; impact?:boolean; basis?:string}[]
  inferred?:boolean
}

const escape=(text:string)=>text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;')

// 只在语句边界折叠，不能把字段名、代码或多字节字符切断。
function explanation(text:string){
  const boundary=text.search(/[。！？；\n]/u)
  if(text.length<48||boundary<0||!text.slice(boundary+1).trim())return escape(text)
  return escape(text.slice(0,boundary+1))+'<details class="more"><summary>详细说明</summary>'+escape(text.slice(boundary+1).trim())+'</details>'
}

export type LessonView={target:LessonTarget;answer?:Lesson;uri:string;file:string}

// 仅识别行内代码和强调，模型原文不能生成 HTML 或链接。
function inline(text:string){
  return escape(text).replace(/`([^`\n]+)`|\*\*([^*\n]+)\*\*/g,
    (_,code,strong)=>code?'<code>'+code+'</code>':'<strong>'+strong+'</strong>')
}

function lessonBody({target,answer,uri,file}:LessonView,targets:Finding[]){
  const starts=[target.start]
  for(const match of target.code.matchAll(/\r\n?|\n/g))starts.push(target.start+match.index+match[0].length)
  function jump({line,text}:Lesson['steps'][number]){
    const offset=starts[line-target.firstLine]
    const id=targets.push({uri,offset,text,kind:'path'})-1
    const label=escape(file)+':'+line
    return '<button class="line" data-id="'+id+'" title="'+label+'" aria-label="跳转到 '+label+'">L'+line+'</button>'
  }
  const reference=target.hints.length?' · 同文件参考 '+target.hints.length+' 条':''
  const header='<header><span>AI 函数讲解'+reference+'</span><button id="adjust" title="告诉我你熟悉什么、哪里还不懂">调整讲解</button></header>'+
    '<h1>'+escape(target.name)+'</h1>'
  if(!answer)return header+'<div class="notice">只讲当前函数，可参考同文件线索。讲解需要模型，顶部望远镜可切换到深度追踪。</div>'+
    jump({line:target.firstLine,text:target.name})
  const steps=answer.steps.map((step,i)=>'<li><span class="number">'+(i+1)+'</span><div class="body">'+inline(step.text)+'</div>'+jump(step)+'</li>').join('')
  function detail(title:string,point:Lesson['steps'][number]&{code?:string}){
    const block=point.code?'<pre><code>'+escape(point.code)+'</code></pre>':''
    return '<details><summary>'+inline(title)+'</summary><div class="answer"><div class="body">'+inline(point.text)+'</div>'+jump(point)+'</div>'+block+'</details>'
  }
  const questions=answer.concepts.map(p=>detail(p.question,p)).join('')
  return header+'<div class="lead">'+inline(answer.summary)+'</div><h2>执行过程</h2><ol>'+steps+'</ol>'+
    (questions?'<h2>语法与难点</h2>'+questions:'')+detail('举个例子',answer.example)
}

export type Trail={parents:string[];origin:{row:Finding;location:string;branch?:string[]}}

// 分组只使用模型明确标注的路径。公共步骤是汇合点，不能将其前后同名的分支拼到一起。
function branchList(entries:Section['entries'],rows:string[]){
  type Group={label:string;items:(Group|string)[];open:Map<string,Group>;count:number}
  const group=(label:string):Group=>({label,items:[],open:new Map(),count:0})
  const root=group('')
  entries.forEach(({branch},i)=>{
    let parent=root
    for(const label of branch??[]){
      let child=parent.open.get(label)
      if(!child){
        child=group(label)
        parent.open.set(label,child)
        parent.items.push(child)
      }
      child.count++
      parent=child
    }
    parent.open.clear()
    parent.items.push(rows[i])
  })
  const html:string[]=[],stack=root.items.slice().reverse()
  while(stack.length){
    const item=stack.pop()!
    if(typeof item==='string'){html.push(item);continue}
    html.push('<li class="fork"><details open><summary>'+escape(item.label)+'<span class="count">'+item.count+'</span></summary><ol>')
    stack.push('</ol></details></li>',...item.items.reverse())
  }
  return html.join('')
}

export function renderPanel(title:string,notice:string,gap:string,sections:Section[],revision:number,lesson?:LessonView,trail?:Trail){
  const nonce=randomBytes(16).toString('hex')
  const targets:Finding[]=[]
  const navigation=trail?'<nav aria-label="探索路径">'+trail.parents.map((text,i)=>
    '<button type="button" data-level="'+i+'" title="返回：'+escape(text)+'">'+escape(text)+'</button>').join('<span>›</span>')+'</nav>':''
  const origin=trail?'<div class="origin">'+escape(trail.origin.branch?.join(' › ')??'')+
    '<button type="button" data-id="'+(targets.push(trail.origin.row)-1)+'">'+escape(trail.origin.location)+'</button></div>':''
  const edits:string[]=[]
  const groups=sections.map((section,index)=>{
    const rows=section.entries.map(({row,label,location,role,visited,impact,basis},i)=>{
      const id=targets.push(row)-1
      if(index===0&&section.inferred&&basis!=='待核实 · 未取证'){
        const change=label.match(/^改([^：:\n]+)[：:]\s*(.+)$/u)
        if(change)edits.push('<li><button type="button" data-id="'+id+'">'+escape(change[1])+' · '+escape(location)+'</button><div>'+escape(change[2])+'</div></li>')
      }
      const guards=row.guards?.length?'<details class="more"><summary>取值条件</summary><code>'+row.guards.map(escape).join('<br>')+'</code></details>':''
      const content=section.inferred?(basis?'<small>'+escape(basis)+'</small> ':'')+explanation(label):escape(label)
      const number=section.inferred?'<span class="number">'+(role?roleName(role):i+1)+'</span>':''
      const drill=section.inferred?'<button type="button" class="drill" data-drill="'+id+'" aria-label="'+(visited?'查看已追踪结果':'继续追踪')+'：'+escape(label)+'">'+(visited?'查看结果':'继续追踪')+'</button>':''
      return '<li class="step">'+number+'<div class="body"><div class="copy">'+content+'</div>'+guards+
        '<div class="actions"><button type="button" data-id="'+id+'">'+escape(location)+'</button>'+drill+(impact?'<button type="button" data-impact="'+id+'">查下游</button>':'')+'</div></div></li>'
    })
    const body=section.inferred?branchList(section.entries,rows):rows.join('')
    return '<details class="section" '+(section.expanded&&!(index===0&&edits.length&&section.conclusion&&!section.entries.some(e=>e.branch?.length))?'open':'')+'><summary>'+escape(section.title)+
      '<span class="count">'+section.entries.length+'</span></summary><ol'+(section.inferred?' class="flow"':'')+'>'+body+'</ol></details>'
  }).join('')
  const html='<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'+
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'nonce-'+nonce+'\'; script-src \'nonce-'+nonce+'\'; base-uri \'none\'; form-action \'none\'">'+
    '<style nonce="'+nonce+'">'+css+'</style></head><body>'+
    navigation+(lesson?'<main class="lesson">'+lessonBody(lesson,targets)+'</main>':title?'<h1>'+escape(title)+'</h1>':'')+origin+
    (!lesson&&!trail&&sections.length?'<nav><button type="button" id="direction">切换方向 · 查看修改影响</button></nav>':'')+
    (sections[0]?.inferred&&sections[0].conclusion?'<div class="lead"><small>AI 推断</small>'+escape(sections[0].conclusion)+'</div>':'')+
    (edits.length?'<section class="edits"><strong>修改位置 · AI 建议</strong><ul>'+edits.join('')+'</ul></section>':'')+
    groups+
    (gap?'<details class="gap" '+(sections[0]?.inferred?'':'open')+'><summary>尚未确认</summary><div>'+escape(gap)+'</div></details>':'')+
    (notice&&!lesson?(sections[0]?.inferred?'<details class="notice"><summary>本地分析提示</summary>'+escape(notice)+'</details>':'<div class="notice" role="status">'+escape(notice)+'</div>'):'')+
    '<script nonce="'+nonce+'">const api=acquireVsCodeApi(),send=data=>api.postMessage({revision:'+revision+',...data});'+
    'document.addEventListener("click",e=>{const button=e.target.closest("button");if(!button)return;const {id,drill,level}=button.dataset;'+
    'if(button.id==="direction")send({direction:true});else if(button.dataset.impact!==undefined)send({impact:true,id:Number(button.dataset.impact)});else if(button.id==="adjust")send({adjust:true});else if(level!==undefined)send({level:Number(level)});'+
    'else if(drill!==undefined)send({drill:true,id:Number(drill)});else if(id!==undefined)send({id:Number(id)})})</script></body></html>'
  return {html,targets}
}

const css=[
  '.lesson{line-height:1.7;user-select:text}.lesson header,.lesson .answer{display:flex;align-items:baseline;justify-content:space-between;gap:8px}',
  '.lesson header{margin-top:8px;font-size:.92em;color:var(--vscode-descriptionForeground)}#adjust{margin:0;font:inherit}',
  '.lesson h1{margin:4px 0;font:600 1.12em/1.5 var(--vscode-editor-font-family,monospace)}.lesson h2{font-size:1em;margin:16px 0 5px}',
  '.lesson .lead,.lesson .body{white-space:pre-wrap}.lesson li{align-items:baseline;border:0;padding:4px 0;gap:6px}',
  '.lesson .number{font-size:.92em;text-align:left}.lesson .line{flex:none;font-size:.85em;margin:0;padding:2px;color:var(--vscode-descriptionForeground)}',
  '.lesson .line:hover,.lesson .line:focus-visible{color:var(--vscode-textLink-foreground,#2979bc)}',
  '.lesson details{border-top:1px solid var(--vscode-sideBarSectionHeader-border,rgba(128,128,128,.22))}.lesson summary{font-weight:500;padding:9px 0}',
  '.lesson .answer{margin:0 0 10px 1em}.lesson summary::marker{color:var(--vscode-descriptionForeground)}',
  '.lesson code{font-size:.95em}.lesson :not(pre)>code{padding:1px 3px;border-radius:3px;background:var(--vscode-textCodeBlock-background,rgba(128,128,128,.14));color:var(--vscode-textPreformat-foreground,inherit)}',
  '.lesson pre{margin:6px 0 14px;padding:9px 10px;white-space:pre-wrap;line-height:1.55;background:var(--vscode-textCodeBlock-background,rgba(128,128,128,.12));border-radius:4px}',
  '.edits{margin:0 0 14px;line-height:1.55}.edits ul{list-style:none;padding:0;margin:5px 0}.edits li{padding:4px 0}.edits button{text-align:left;white-space:normal;overflow-wrap:anywhere}.edits li div{user-select:text}',
  '.lead{white-space:pre-line;margin:4px 0 14px;line-height:1.65;user-select:text}.lead small{display:block;color:var(--vscode-descriptionForeground);font-size:.9em;margin-bottom:3px}',
  '.flow li{position:relative;border:0;padding:4px 0 12px}.flow .number{width:2.6em;flex:none;font-size:.9em;line-height:1.75;color:var(--vscode-descriptionForeground)}',
  '.flow .step+.step::before{content:"↓";position:absolute;left:0;width:2.34em;text-align:center;top:-1.1em;color:var(--vscode-descriptionForeground)}',
  '.flow .fork{display:block;padding:0 0 7px}.fork summary{padding:5px 0;color:var(--vscode-foreground)}.fork summary::marker{color:var(--vscode-textLink-foreground)}',
  '.fork ol{border-left:2px solid var(--vscode-tree-indentGuidesStroke,rgba(128,128,128,.35));padding-left:9px;margin:1px 0 0 3px}',
  '.actions,nav,.origin{display:flex;align-items:baseline;gap:0 10px;flex-wrap:wrap}.flow .drill,nav button{font-family:inherit}.flow .drill{white-space:nowrap;color:var(--vscode-descriptionForeground)}',
  'nav,.origin{font-size:.92em;color:var(--vscode-descriptionForeground)}nav{margin-top:8px}nav button{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin:0}nav button:first-child::before{content:"← "}.origin button{margin:0}',
  '.flow button{font-size:.92em;margin:0;padding:1px 0}.flow .copy{font-weight:500}.gap summary,.notice summary{font-weight:400}',
  '*{box-sizing:border-box;overflow-wrap:anywhere}',
  'body{margin:0;padding:0 12px 16px;color:var(--vscode-foreground);font:var(--vscode-font-size,13px)/1.55 var(--vscode-font-family,sans-serif)}',
  'h1{margin:10px 0 6px;font-size:1.05em;font-weight:600}',
  '.notice{color:var(--vscode-descriptionForeground);white-space:pre-wrap;margin:8px 0}',
  '.gap{border-left:2px solid var(--vscode-editorWarning-foreground,#bd843c);padding-left:10px;margin:10px 0 14px}',
  'summary,button{cursor:pointer}summary{padding:8px 0;font-weight:600}',
  'summary:focus-visible,button:focus-visible{outline:1px solid var(--vscode-focusBorder,#3585d6)}',
  '.section{border-top:1px solid var(--vscode-sideBarSectionHeader-border,rgba(128,128,128,.26))}',
  '.count{margin-left:8px;color:var(--vscode-descriptionForeground);font-weight:400}',
  'ol{margin:0;padding:0}li{display:flex;gap:9px;padding:5px 0 10px}li+li{padding-top:11px;border-top:1px solid rgba(128,128,128,.16)}',
  '.number{color:var(--vscode-descriptionForeground);font-variant-numeric:tabular-nums;min-width:1.2em;text-align:center}',
  '.body{flex:1;min-width:0}.copy,code{white-space:pre-wrap;user-select:text}',
  'button,.more summary{font:inherit;color:var(--vscode-textLink-foreground,#2979bc);padding:3px 0;text-align:left}',
  'button{display:block;background:none;border:none;font-family:var(--vscode-editor-font-family,monospace);white-space:normal;max-width:100%;margin-top:3px}',
  'button:hover,.more summary:hover{text-decoration:underline}.more{margin-top:2px;color:var(--vscode-descriptionForeground)}',
  'code{font-family:var(--vscode-editor-font-family,monospace)}'
].join('')
