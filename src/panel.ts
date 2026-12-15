import { randomBytes } from 'node:crypto'
import type { Finding } from './analysis'

import {roleName,type TraceRole} from './agent'

export interface Section {
  conclusion?:string
  title:string
  expanded:boolean
  entries:{row:Finding; label:string; location:string; role?:TraceRole}[]
  inferred?:boolean
}

const escape=(text:string)=>text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;')

// 只在语句边界折叠，不能把字段名、代码或多字节字符切断。
function explanation(text:string){
  const boundary=text.search(/[。！？；\n]/u)
  if(text.length<48||boundary<0||!text.slice(boundary+1).trim())return escape(text)
  return escape(text.slice(0,boundary+1))+'<details class="more"><summary>详细说明</summary>'+escape(text.slice(boundary+1).trim())+'</details>'
}

export function renderPanel(title:string,notice:string,gap:string,sections:Section[],revision:number){
  const nonce=randomBytes(16).toString('hex')
  const targets:Finding[]=[]
  const groups=sections.map(section=>{
    const body=section.entries.map(({row,label,location,role},i)=>{
      const id=targets.push(row)-1
      const guards=row.guards?.length?'<details class="more"><summary>取值条件</summary><code>'+row.guards.map(escape).join('<br>')+'</code></details>':''
      const content=section.inferred?explanation(label):escape(label)
      const number=section.inferred?'<span class="number">'+(role?roleName(role):i+1)+'</span>':''
      return '<li>'+number+'<div class="body"><div class="copy">'+content+'</div>'+guards+
        '<button type="button" data-id="'+id+'">'+escape(location)+'</button></div></li>'
    }).join('')
    return '<details class="section" '+(section.expanded?'open':'')+'><summary>'+escape(section.title)+
      '<span class="count">'+section.entries.length+'</span></summary><ol'+(section.inferred?' class="flow"':'')+'>'+body+'</ol></details>'
  }).join('')
  const html='<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'+
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'nonce-'+nonce+'\'; script-src \'nonce-'+nonce+'\'; base-uri \'none\'; form-action \'none\'">'+
    '<style nonce="'+nonce+'">'+css+'</style></head><body>'+
    (title?'<h1>'+escape(title)+'</h1>':'')+
    (sections[0]?.inferred?'<div class="lead"><small>AI 推断</small>'+escape(sections[0].conclusion||'')+'</div>':'')+
    groups+
    (gap?'<details class="gap" '+(sections[0]?.inferred?'':'open')+'><summary>尚未确认</summary><div>'+escape(gap)+'</div></details>':'')+
    (notice?(sections[0]?.inferred?'<details class="notice"><summary>本地分析提示</summary>'+escape(notice)+'</details>':'<div class="notice" role="status">'+escape(notice)+'</div>'):'')+
    '<script nonce="'+nonce+'">const api=acquireVsCodeApi();document.addEventListener("click",e=>{const button=e.target.closest("button[data-id]");if(button)api.postMessage({revision:'+revision+',id:Number(button.dataset.id)})})</script></body></html>'
  return {html,targets}
}

const css=[
  '.lead{margin:4px 0 14px;line-height:1.65;user-select:text}.lead small{display:block;color:var(--vscode-descriptionForeground);font-size:.9em;margin-bottom:3px}',
  '.flow li{position:relative;border:0;padding:4px 0 12px}.flow .number{width:2.6em;flex:none;font-size:.9em;line-height:1.75;color:var(--vscode-descriptionForeground)}',
  '.flow li:not(:last-child)::after{content:"↓";position:absolute;left:0;width:2.34em;text-align:center;top:1.9em;color:var(--vscode-descriptionForeground)}',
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
