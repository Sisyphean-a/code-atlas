import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {once} from 'node:events'
import path from 'node:path'
import {continuationLines,inScope,inDocScope,trace,symbolColumn,type Evidence,type AgentTools} from '../src/agent'
import {chatEndpoint,chatModel,generationParams} from '../src/model'
import {traceIntent,handlerInfo,returnedHandler} from '../src/analysis'

const start:Evidence={uri:'file:///demo/src/Page.vue',path:'src/Page.vue',offset:12,line:5,snippet:'5: {{ label }}'}

function workspace(overrides:Partial<AgentTools>={}):AgentTools{
  const evidence=(filePath:string,line:number):Evidence=>({uri:'file:///demo/'+filePath,path:filePath,offset:0,line,snippet:line+': source'})
  return {
    search:async()=>({hits:[],truncated:false}),
    read:async(filePath,startLine=1)=>evidence(filePath,startLine),
    definition:async()=>[],
    references:async()=>[],
    inspect:async()=>[],
    resolve:async(filePath,line)=>evidence(filePath,line),
    ...overrides
  }
}

test('生成参数启用 JSON 输出并区分原生关闭和兼容接口等级',()=>{
  const format={response_format:{type:'json_object'}}
  assert.deepEqual(generationParams(),{max_tokens:4096,...format})
  assert.deepEqual(generationParams('disabled'),{max_tokens:4096,thinking:{type:'disabled'},...format})
  assert.deepEqual(generationParams('low',2048),{max_tokens:2048,reasoning_effort:'low',...format})
})

test('单行 TS 纯函数的返回值转换可以完成追踪，无需额外的请求或副作用',async()=>{
  const entry={uri:'file:///demo/price.ts',path:'price.ts',offset:6,line:1,snippet:'1: const double = n => n * 2'}
  const answer=await trace(entry,workspace(),async()=>JSON.stringify({
    action:'finish',summary:'返回两倍值',steps:[{path:'price.ts',line:1,kind:'transform',text:'将输入乘二'}],gap:''
  }),new AbortController().signal,undefined,{symbol:'double',intent:'函数逻辑',column:7})
  assert.equal(answer.gap,'')
  assert.equal(answer.steps[0]?.role,'transform')
})

test('成员表达式按完整路径定位，行内歧义不猜测',()=>{
  const line='a.open(); form.open()'
  assert.equal(symbolColumn(line,'form.open'),line.indexOf('form.open')+'form.'.length)
  assert.equal(symbolColumn(line,'open'),undefined)
  const optional='const text = props?.product?.amountText?.trim()'
  assert.equal(symbolColumn(optional,'props.product.amountText'),optional.indexOf('amountText'))
})

test('业务文档只允许读取 .codestable 的需求与架构 Markdown',async()=>{
  const root=path.resolve('.')
  assert.equal(await inDocScope(root,path.join(root,'.codestable','requirements','CONTEXT.md')),true)
  assert.equal(await inDocScope(root,path.join(root,'.codestable','attention.md')),false)
  assert.equal(await inDocScope(root,path.join(root,'src','agent.ts')),false)
})

test('格式错误最多重试一次，日志记录位置但不包含模型正文',async()=>{
  const logs:string[]=[]
  const raw='{"action":"search","query":"private("GET")"}'
  let calls=0
  await assert.rejects(trace(start,workspace(),async messages=>{
    calls++
    assert.doesNotMatch(JSON.stringify(messages),/private\(/)
    return raw
  },new AbortController().signal,undefined,undefined,msg=>logs.push(msg)),/完整的 JSON/)
  assert.equal(calls,2)
  assert.ok(logs.some(l=>l.includes('新增上下文')&&l.includes('context')))
  assert.doesNotMatch(logs.join(''),/private\(/)
  assert.match(logs.at(-1)!,/JSON 解析失败.*位置 \d+/)
})

test('多条动作不猜选，纠错不增加追踪轮次，也不重复执行工具',async()=>{
  let calls=0,searches=0
  const result=await trace(start,workspace({search:async query=>{
    assert.equal(query,'ok');searches++;return {hits:[],truncated:false}
  }}),async messages=>{
    calls++
    if(calls===1)return '{"action":"search","query":"ignoreA"}{"action":"search","query":"ignoreB"}'
    assert.doesNotMatch(JSON.stringify(messages),/ignoreA|ignoreB/)
    if(calls===2)return '{"action":"search","query":"ok",}'
    assert.equal(JSON.parse(messages.at(-1)!.content).budget.round,2)
    assert.deepEqual(JSON.parse(messages.at(-2)!.content),{action:'search',query:'ok'})
    return '{"action":"finish","steps":[],"gap":"无结果"}'
  },new AbortController().signal)
  assert.equal(result.gap,'无结果')
  assert.deepEqual([calls,searches],[3,1])
})

test('沿页面解构和返回别名定位处理函数，只展示该函数内的调用',()=>{
  const vue='<script setup lang="ts">const { capture: click } = usePage()</script><template><Step @capture="click"/></template>'
  const page='export function usePage(){const {capture}=useForm();return {capture}}'
  const form='export function useForm(){function capture(){if(ready()) camera.start()} function other(){skip()} return {capture}}'
  const target=handlerInfo(vue,'click')?.next
  assert.equal(target?.offset,vue.indexOf('usePage'))
  const next=returnedHandler(page,page.indexOf('usePage'),target!.field)?.next
  assert.equal(next?.offset,page.indexOf('useForm'))
  const fn=returnedHandler(form,form.indexOf('useForm'),next!.field)?.handler
  assert.equal(fn?.offset,form.indexOf('capture'))
  assert.deepEqual(fn?.calls.map(c=>c.name),['ready','camera.start'])
  assert.equal(returnedHandler(form,form.indexOf('useForm'),'other'),undefined)
})

test('返回对象的成员别名沿组合函数继续定位处理函数',()=>{
  const vue='<script setup lang="ts">const { onAvatarPress } = useHomePage()</script><template><button @click="onAvatarPress"/></template>'
  const page='export function useHomePage(){const navigation=useHomePageNavigation();return {onAvatarPress:navigation.onAvatarPress}}'
  const nav='export function useHomePageNavigation(){function onAvatarPress(){sync();requestAndroidLogin()} function other(){skip()} return {onAvatarPress}}'
  const target=handlerInfo(vue,'onAvatarPress')?.next
  assert.equal(target?.offset,vue.indexOf('useHomePage'))
  const next=returnedHandler(page,page.indexOf('useHomePage'),target!.field)?.next
  assert.equal(next?.field,'onAvatarPress')
  assert.equal(next?.offset,page.indexOf('useHomePageNavigation'))
  const fn=returnedHandler(nav,nav.indexOf('useHomePageNavigation'),next!.field)?.handler
  assert.equal(fn?.offset,nav.indexOf('function onAvatarPress')+9)
  assert.deepEqual(fn?.calls.map(c=>c.name),['sync','requestAndroidLogin'])
})

test('同一行的预览值和采集事件分别追踪，只有转交不算执行结果',async()=>{
  const code='<template><Step :preview="preview" @capture="takePhoto" /></template>'
  const offset=code.indexOf('takePhoto')
  const origin={...start,uri:'file:///demo/index.vue',path:'index.vue',line:1,offset,snippet:'1: '+code}
  assert.equal(traceIntent(code,code.lastIndexOf('preview')),'数据来源')
  const intent=traceIntent(code,offset)
  assert.equal(intent,'执行流程')
  const run=(kind:string)=>trace(origin,workspace(),async messages=>{
    const request=JSON.parse(messages.at(-1)!.content)
    assert.equal(request.focus.symbol,'takePhoto')
    return JSON.stringify({action:'finish',summary:'采集',steps:[{path:'src/page.ts',line:kind==='effect'?3:2,kind,text:'采集'}],gap:''})
  },new AbortController().signal,undefined,{symbol:'takePhoto',intent,column:offset+1})
  const passing=await run('pass')
  assert.equal(passing.steps.length,0)
  assert.match(passing.gap,/尚未追到/)
  const effect=await run('effect')
  assert.equal(effect.steps[0].line,3)
  assert.equal(effect.steps[0].role,'effect')
})

test('模型路径别名按工具核实后的源码位置匹配取证记录',async()=>{
  const tools=workspace({resolve:async()=>start})
  const result=await trace(start,tools,async()=>JSON.stringify({action:'finish',summary:'展示',steps:[['./src/Page.vue',5,'use','','使用文案']],gap:''}),new AbortController().signal)
  assert.equal(result.summary,'展示');assert.equal(result.gap,'')
})

test('文档只可作背景；未取证的真实位置不能支撑结论，遗漏互斥侧必须明确',async()=>{
  let calls=0
  const answer=await trace(start,workspace(),async messages=>{
    assert.ok(++calls<=2)
    if(calls===2)assert.match(JSON.parse(messages.at(-1)!.content).feedback,/文档/)
    return JSON.stringify({action:'finish',summary:'已确认支付',steps:[[calls===1?'.codestable/architecture/INDEX.md':'other.ts',1,'request','','支付']],gap:''})
  },new AbortController().signal,undefined,undefined,undefined,undefined,[{...start,forks:[[6,8]]}])
  assert.equal(answer.summary,'')
  assert.match(answer.gap,/other.ts:1/)
  assert.match(answer.gap,/6、8/)
})

test('节点深入沿每层选中的路径继承证据，保留公共、嵌套和注入位置，排除兄弟专属文件',()=>{
  const first={uri:'home',line:10,branch:['多选']}
  const next={uri:'confirm',line:7,branch:['确认']}
  const result=continuationLines([
    {chosen:first,steps:[{uri:'index',line:5},first,{uri:'home',line:11,branch:['单选']},{uri:'single',line:3,branch:['单选']},{uri:'batch',line:40,branch:['多选','确认']}]},
    {chosen:next,steps:[next,{uri:'cancel',line:11,branch:['取消']}]}
  ],new Map([['home',new Set([10,11,13])],['single',new Set([2,3])],['injection',new Set([80])],['batch',new Set(Array.from({length:200},(_,i)=>i+100))]]))
  for(const [file,line] of [['home',10],['index',5],['confirm',7],['batch',40],['injection',80]] as const)assert.ok(result.get(file)?.has(line))
  assert.ok(!result.get('home')?.has(11))
  assert.ok(result.get('home')?.has(9)&&result.get('home')?.has(13))
  assert.ok(!result.has('single')&&!result.has('cancel'))
  assert.ok(result.get('batch')!.size<=120)
})

test('紧凑步骤核对文件和条件编号；仅纠正 gap 后仍保留完整的嵌套路径',async()=>{
  const branches=[['多选'],['多选','确认']]
  const actions=[
    {steps:[[1,8,'effect',3,'错误分支']],branches,gap:''},
    {steps:[[3,8,'effect',1,'错误文件']],branches,gap:''},
    {summary:'多选确认后提交',branches,steps:[[1,6,'condition',0,'校验'],[1,8,'effect',1,'弹窗'],['src/batch.ts',15,'request',2,'提交']],gap:[]},
    {gap:'服务端未知'}
  ]
  let calls=0
  const answer=await trace(start,workspace(),async messages=>{
    if(calls)assert.ok(JSON.parse(messages.at(-1)!.content).feedback)
    assert.ok(calls<actions.length)
    return JSON.stringify({action:'finish',...actions[calls++]})
  },new AbortController().signal,undefined,undefined,undefined,undefined,[
    {...start,snippet:'6: check()\n8: open()'},
    {...start,uri:'file:///demo/src/batch.ts',path:'src/batch.ts',line:15,snippet:'15: submit()'}
  ])
  assert.equal(answer.gap,'服务端未知')
  assert.equal(answer.summary,'多选确认后提交')
  assert.deepEqual(answer.steps.map(s=>[s.path,s.line,s.role,s.branch]),[
    [start.path,6,'condition',undefined],[start.path,8,'effect',['多选']],['src/batch.ts',15,'request',['多选','确认']]
  ])
})

test('条件直接随步骤返回，简单和嵌套路径无需编号，旧条件表的单层名称同样可核验',async()=>{
  const result=await trace(start,workspace(),async messages=>{
    assert.equal(messages.length,2)
    return JSON.stringify({action:'finish',gap:'',steps:[
      [1,5,'condition','','校验'],[1,6,'effect','有权限','打开'],[1,7,'request','有权限 › 已确认','提交'],[1,8,'effect','无权限','关闭']
    ]})
  },new AbortController().signal)
  assert.deepEqual(result.steps.map(s=>s.branch),[undefined,['有权限'],['有权限','已确认'],['无权限']])
  const old=await trace(start,workspace(),async messages=>{
    assert.equal(messages.length,2)
    return JSON.stringify({action:'finish',gap:'',branches:['未选择',['已选择','已确认']],steps:[[1,6,'effect',1,'返回'],[1,7,'request',2,'提交']]})
  },new AbortController().signal)
  assert.deepEqual(old.steps.map(s=>s.branch),[['未选择'],['已选择','已确认']])
})

test('错误条件编号和非法嵌套路径只需重发归属，不可改写原源码位置或描述',async()=>{
  const replies=[
    {steps:[[1,5,'condition',0,'校验'],[1,6,'effect',3,'继续']],branches:['条件A'],summary:'按条件继续',gap:''},
    {routes:['','甲 ›  › 乙']},
    {routes:['','条件A'],file:999}
  ]
  const result=await trace({...start,snippet:'5: check()\n6: proceed()'},workspace(),async messages=>{
    if(replies.length<3)assert.match(JSON.parse(messages.at(-1)!.content).feedback,/routes/)
    assert.ok(replies.length)
    return JSON.stringify({action:'finish',...replies.shift()})
  },new AbortController().signal)
  assert.equal(replies.length,0)
  assert.equal(result.summary,'按条件继续')
  assert.deepEqual(result.steps.map(s=>[s.line,s.text,s.branch]),[[5,'校验',undefined],[6,'继续',['条件A']]])
})

test('完全重叠的补读明确指向已有行，后续新证据仍能读取；不把旧行号视为相同内容',async()=>{
  const same={...start,line:6,snippet:'6: decide()\n7: run()'}
  const query={action:'read',file:1,startLine:6,endLine:7}
  const source=[same,{...same,snippet:'6: decide()\n7: other()\n8: save()'}]
  const result=await trace(start,workspace({read:async()=>source.shift()!}),async messages=>{
    const req=JSON.parse(messages.at(-1)!.content)
    if(req.budget.round===1)return JSON.stringify(query)
    if(req.budget.round===2){
      assert.match(req.feedback,/6-7.*finish/)
      assert.doesNotMatch(req.context[0].code,/run\(\)/)
      return JSON.stringify({...query,endLine:8})
    }
    assert.equal(req.context[0].code,'7: other()\n8: save()')
    assert.equal(req.feedback,undefined)
    return JSON.stringify({action:'finish',steps:[[1,8,'effect',0,'保存']],gap:''})
  },new AbortController().signal,undefined,undefined,undefined,undefined,[same])
  assert.equal(result.steps[0].line,8)
})

test('搜索和定义返回已给出的代码时提示收束；同一命中的新上下文仍按原行号提供',async()=>{
  const first={path:start.path!,line:5,text:'{{ label }}',context:start.snippet}
  const hits=[first,{...first,context:start.snippet+'\n6: changed()'}]
  const tools=workspace({
    search:async()=>({hits:[hits.shift()!],truncated:false}),
    definition:async()=>[start]
  })
  await trace(start,tools,async messages=>{
    const {budget,feedback,hits,context}=JSON.parse(messages.at(-1)!.content)
    const search={action:'search',query:'label'}
    if(budget.round===1)return JSON.stringify(search)
    if(budget.round===2){
      assert.equal(hits[0].context,undefined)
      assert.equal(hits[0].file,1)
      assert.match(feedback,/finish/)
      return JSON.stringify(search)
    }
    if(budget.round===3){
      assert.equal(hits[0].context,'6: changed()')
      assert.equal(feedback,undefined)
      return JSON.stringify({action:'definition',file:1,line:5,symbol:'label'})
    }
    assert.match(feedback,/finish/)
    assert.equal(context[0].line,5)
    return JSON.stringify({action:'finish',steps:[[1,6,'effect','','更新']],gap:''})
  },new AbortController().signal)
})

test('长读取可借用空闲段，但同轮多个文件总计不超过四段',async()=>{
  const reads:number[]=[]
  const tools=workspace({read:async(path,line,_end,_name,blocks)=>{
    reads.push(blocks!)
    return {...start,path,line:line??1}
  }})
  const query={action:'read',path:'src/big.ts',startLine:70,endLine:520}
  const actions=[query,{actions:[query,{...query,path:'src/other.ts'}]},{action:'finish',steps:[],gap:'外部接口'}]
  await trace(start,tools,async()=>{assert.ok(actions.length);return JSON.stringify(actions.shift())},new AbortController().signal)
  assert.equal(reads[0],4)
  assert.equal(reads[1]+reads[2],4)
  assert.ok(reads[2]>=1)
})

test('同一行的不同条件分别保留源码入口，嵌套分支不替代公共步骤',async()=>{
  const answer=await trace(start,workspace(),async()=>JSON.stringify({action:'finish',steps:[
    {file:1,line:6,text:'校验条件',kind:'condition'},
    {file:1,line:7,text:'提交',kind:'request',branch:['已登录',' 通过 ']},
    {file:1,line:7,text:'拒绝',kind:'effect',branch:['已登录','拒绝']},
    {file:1,line:10,text:'去登录',kind:'effect',branch:'未登录'}
  ],gap:''}),new AbortController().signal,undefined,{symbol:'save',intent:'执行流程',column:1})
  assert.deepEqual(answer.steps.map(s=>[s.line,s.branch]),[[6,undefined],[7,['已登录','通过']],[7,['已登录','拒绝']],[10,['未登录']]])
})

test('无效分支结构不能打平为串行结果，修正后仍需核对真实源码位置',async()=>{
  let round=0
  const answer=await trace(start,workspace({resolve:async(path,line)=>{
    if(line===999)throw Error('位置无效')
    return {...start,path,line}
  }}),async messages=>{
    const {feedback}=JSON.parse(messages.at(-1)!.content)
    if(++round===2)assert.match(feedback,/branch/)
    if(round===3)assert.match(feedback,/位置无效/)
    assert.ok(round<=3)
    const step={file:1,line:round===2?999:8,text:'校验失败',kind:'effect',branch:round===1?['非法',{}]:['失败']}
    return JSON.stringify({action:'finish',steps:[step],gap:''})
  },new AbortController().signal)
  assert.equal(round,3)
  assert.equal(answer.steps[0].line,8)
  assert.deepEqual(answer.steps[0].branch,['失败'])
})

test('已核实的分支步骤不因缺少 gap 重写，仍明确标记未报告断点状态',async()=>{
  const second={...start,path:'src/other.ts',uri:'file:///demo/src/other.ts',snippet:'5: submit()'}
  for(const gap of [undefined,null]){
    let calls=0
    const result=await trace(start,workspace(),async messages=>{
      assert.equal(++calls,1)
      const {context}=JSON.parse(messages.at(-1)!.content)
      return JSON.stringify({action:'finish',steps:[{file:context[1].file,line:5,kind:'request',text:'提交'}],gap})
    },new AbortController().signal,undefined,{intent:'执行流程',symbol:'save',column:1},undefined,undefined,[second])
    assert.equal(result.steps[0].path,'src/other.ts')
    assert.match(result.gap,/未说明/)
  }
})

test('错误编号、缺失步骤或空结果不能绕过核验，纠正 gap 时复用步骤且仍核对源码',async()=>{
  let calls=0
  const logs:string[]=[]
  const step={file:1,line:5,text:'提交',kind:'request'}
  const actions=[
    {steps:[{...step,file:99}],gap:''},
    {steps:[{...step,path:'src/wrong.ts'}],gap:''},
    {gap:''},
    {steps:[],gap:null},
    {steps:[step],summary:'向服务提交',gap:['不可直接当作文本']},
    {gap:'后端处理未知'}
  ]
  const answer=await trace(start,workspace(),async messages=>{
    if(calls)assert.ok(JSON.parse(messages.at(-1)!.content).feedback)
    assert.ok(calls<actions.length)
    return JSON.stringify({action:'finish',...actions[calls++]})
  },new AbortController().signal,undefined,undefined,line=>logs.push(line))
  assert.equal(calls,actions.length)
  assert.equal(answer.steps[0].path,start.path)
  assert.equal(answer.summary,'向服务提交')
  assert.equal(answer.gap,'后端处理未知')
  assert.ok(logs.some(l=>l.includes('gap=array')))
  assert.ok(!logs.join('').includes('不可直接当作文本'))
})

test('合并首轮重叠片段，按函数补读时仅新增未见源码，保留其他文件的同号行',async()=>{
  const row={...start,uri:'file:///demo/src/A.ts',path:'src/A.ts',line:8,snippet:'8: before\n9: function pay(){'}
  const tools=workspace({read:async(path,_start,_end,symbol)=>{
    assert.equal(path,row.path);assert.equal(symbol,'pay')
    return {...row,line:9,snippet:'9: function pay(){\n10:   submit()\n11: }'}
  }})
  let round=0
  await trace(start,tools,async messages=>{
    const {context}=JSON.parse(messages.at(-1)!.content)
    if(++round===1){
      assert.deepEqual(context.map((r:{code:string})=>r.code),[start.snippet,row.snippet+'\n11: }','8: before'])
      return JSON.stringify({action:'read',path:row.path,symbol:'pay'})
    }
    assert.equal(context[0].code,'10:   submit()')
    return JSON.stringify({action:'finish',summary:'提交',steps:[{path:row.path,line:10,kind:'request',text:'提交'}],gap:''})
  },new AbortController().signal,undefined,undefined,undefined,undefined,[row,{...row,line:9,snippet:'9: function pay(){\n11: }'},{...start,line:8,snippet:'8: before'}])
  assert.equal(round,2)
})

test('AI 可按需搜索、读取并查询定义，最终步骤核对真实源码位置',async()=>{
  const calls:string[]=[]
  const payloads:string[]=[]
  const tools=workspace({
    search:async(query,filter)=>{calls.push('search:'+query+':'+(filter??''));return {hits:[{path:'src/Card.vue',line:22,text:'props.product.amountText'}],truncated:false}},
    read:async(filePath,start,end)=>{calls.push('read:'+filePath+':'+start+':'+end);return {uri:'file:///demo/'+filePath,path:filePath,offset:0,line:start!,snippet:'22: const displayAmountText = computed(() => props.product.amountText?.trim() || "--")'}},
    definition:async(input)=>{calls.push('definition:'+input.path+':'+input.line+':'+input.symbol);return [{uri:'file:///demo/src/Api.ts',path:'src/Api.ts',offset:0,line:9,snippet:'9: amountText: formatHomeAmountText(resolveProductAmount(item, status))'}]}
  })
  let round=0
  const answer=await trace(start,tools,async messages=>{
    payloads.push(JSON.stringify(messages))
    const request=JSON.parse(messages.at(-1)!.content)
    round++
    if(round===1){
      assert.deepEqual(request.docs,['.codestable/requirements/CONTEXT.md'])
      assert.deepEqual(request.context.map((e:{path:string;line:number})=>[e.path,e.line]),[['src/Page.vue',5]])
      return JSON.stringify({action:'search',query:'displayAmountText',path:'src'})
    }
    if(round===2){
      assert.deepEqual(request.hits,[{file:2,path:'src/Card.vue',line:22,text:'props.product.amountText'}])
      return JSON.stringify({action:'read',file:request.hits[0].file,startLine:18,endLine:30})
    }
    if(round===3){
      assert.deepEqual(request.context.map((e:{path:string})=>e.path),['src/Card.vue'])
      assert.equal(request.context[0].file,2)
      return JSON.stringify({action:'definition',file:2,line:22,symbol:'props.product.amountText'})
    }
    if(round===4){
      assert.deepEqual(request.context.map((e:{path:string})=>e.path),['src/Api.ts'])
      return JSON.stringify({action:'finish',summary:'金额来自接口数据转换',steps:[{path:'src/Api.ts',line:9,kind:'request',text:'读取接口金额字段'}],gap:''})
    }
    throw Error('多余轮次')
  },new AbortController().signal,undefined,{symbol:'displayAmountText',intent:'数据来源',column:1},undefined,['.codestable/requirements/CONTEXT.md'])
  assert.deepEqual(calls,['search:displayAmountText:src','read:src/Card.vue:18:30','definition:src/Card.vue:22:props.product.amountText'])
  assert.equal(answer.summary,'金额来自接口数据转换')
  assert.equal(answer.steps[0].path,'src/Api.ts')
  assert.ok(!payloads.join('').includes('file://'))
})

test('互斥动作错放到同一分支时只纠正路径，错误编号仍会再次核验',async()=>{
  const file={...start,line:6,snippet:'6: if (size===1) one()\n7: else many()',forks:[[6,7] as [number,number]]}
  const steps=[[1,5,'condition',0,'校验'],[1,6,'call',1,'单个'],[1,7,'effect',1,'多个']]
  const branches=[['单个'],['多个']]
  const actions=[{steps,branches,summary:'数量决定去向',gap:''},{routes:[0,1,8],branches},{routes:[0,1,2],branches}]
  const answer=await trace(start,workspace(),async messages=>{
    const request=JSON.parse(messages.at(-1)!.content)
    if(actions.length===3)assert.deepEqual(request.facts,[{file:1,forks:[[6,7]]}])
    else assert.match(request.feedback,/互斥分支.*routes/)
    assert.ok(actions.length)
    return JSON.stringify({action:'finish',...actions.shift()})
  },new AbortController().signal,undefined,undefined,undefined,undefined,[file])
  assert.equal(answer.summary,'数量决定去向')
  assert.deepEqual(answer.steps.map(s=>[s.line,s.branch]),[[5,undefined],[6,['单个']],[7,['多个']]])
})

test('搜索文件编号可局部修正，不能绕过真实位置核验，已有分支和断点保持不变',async()=>{
  const replies=[{action:'search',query:'run'},{action:'finish',branches:[['多选']],summary:'提交',steps:[[1,5,'condition',0,'检查'],[99,18,'request',1,'发起']],gap:'外部接口'},{action:'finish',file:2}]
  const result=await trace(start,workspace({search:async()=>({hits:[{path:'src/other.ts',line:18,text:'run()'}],truncated:false})}),async messages=>{
    const request=JSON.parse(messages.at(-1)!.content)
    if(replies.length===2)assert.equal(request.hits[0].file,2)
    if(replies.length===1)assert.match(request.feedback,/文件编号无效.*只需回复/)
    assert.ok(replies.length)
    return JSON.stringify(replies.shift())
  },new AbortController().signal)
  assert.equal(result.summary,'提交');assert.equal(result.gap,'外部接口')
  assert.deepEqual(result.steps.map(s=>[s.path,s.line,s.branch]),[[start.path,5,undefined],['src/other.ts',18,['多选']]])
})

test('inspect 只补齐与起点一致的缺失位置，不把另一个文件的同名符号定位到起点',async()=>{
  const calls:unknown[]=[]
  const actions=[{action:'inspect',symbol:'label'},{action:'inspect',path:'src/else.vue',symbol:'label'},{action:'finish',steps:[],gap:'无下游'}]
  await trace(start,workspace({inspect:async args=>{calls.push(args);return []}}),async messages=>{
    if(actions.length===1)assert.match(JSON.parse(messages.at(-1)!.content).feedback,/inspect 需要/)
    assert.ok(actions.length)
    return JSON.stringify(actions.shift())
  },new AbortController().signal,undefined,{symbol:'label',intent:'数据来源',column:1})
  assert.deepEqual(calls,[{path:start.path,line:5,symbol:'label'}])
})

test('节点深入只去掉来路中已讲过的前缀，保留当前节点和真实下游',async()=>{
  const upstream=[{path:start.path!,line:2}]
  const result=await trace(start,workspace(),async()=>JSON.stringify({action:'finish',steps:[[1,2,'call',0,'已讲过'],[1,5,'call',0,'当前节点'],[1,6,'effect',0,'真正结果']],gap:''}),new AbortController().signal,undefined,{node:{text:'当前节点'},intent:'执行流程',via:upstream,upstream})
  assert.deepEqual(result.steps.map(s=>s.line),[5,6])
})

test('首轮带入本地预取内容，批量查询在同一轮返回',async()=>{
  const calls:string[]=[]
  const extra:Evidence={uri:'file:///demo/src/Card.vue',path:'src/Card.vue',offset:0,line:22,snippet:'22: const displayAmountText = computed(() => props.product.amountText?.trim() || "--")'}
  const tools=workspace({
    read:async(filePath,startLine=1)=>{calls.push('read');return {uri:'file:///demo/'+filePath,path:filePath,offset:0,line:startLine,snippet:startLine+': read'}},
    definition:async()=>{calls.push('definition');return [{uri:'file:///demo/src/a.ts',path:'src/a.ts',offset:0,line:9,snippet:'9: definition'}]},
    references:async()=>{calls.push('references');return [{uri:'file:///demo/src/b.ts',path:'src/b.ts',offset:0,line:3,snippet:'3: reference'}]},
    inspect:async()=>{calls.push('inspect');return [{uri:'file:///demo/src/c.ts',path:'src/c.ts',offset:0,line:4,snippet:'4: inspect'}]}
  })
  let round=0
  const answer=await trace(start,tools,async messages=>{
    const request=JSON.parse(messages.at(-1)!.content)
    round++
    if(round===1){
      assert.deepEqual(request.context.map((e:{path:string;line:number})=>[e.path,e.line]),[['src/Page.vue',5],['src/Card.vue',22]])
      return JSON.stringify({actions:[
        {action:'definition',path:'src/Page.vue',line:5,symbol:'label'},
        {action:'references',path:'src/Page.vue',line:5,symbol:'label'},
        {action:'inspect',path:'src/Page.vue',line:5,symbol:'label'},
        {action:'read',path:'src/a.ts',startLine:2,endLine:4}
      ]})
    }
    if(round===2){
      assert.deepEqual(request.context.map((e:{path:string})=>e.path),['src/a.ts','src/b.ts','src/c.ts','src/a.ts'])
      return JSON.stringify({action:'finish',summary:'来源已核实',steps:[{path:'src/a.ts',line:9,kind:'source',text:'读取来源'}],gap:''})
    }
    throw Error('多余轮次')
  },new AbortController().signal,undefined,undefined,undefined,undefined,[extra])
  assert.deepEqual(calls,['definition','references','inspect','read'])
  assert.equal(answer.summary,'来源已核实')
})

test('批量查询并行执行，合并结果保持动作顺序',async()=>{
  let active=0,max=0,round=0
  const wait=async()=>{active++;max=Math.max(max,active);await new Promise(resolve=>setTimeout(resolve,20));active--}
  const tools=workspace({
    definition:async()=>{await wait();return [{uri:'file:///demo/src/a.ts',path:'src/a.ts',offset:0,line:9,snippet:'9: definition'}]},
    references:async()=>{await wait();return [{uri:'file:///demo/src/b.ts',path:'src/b.ts',offset:0,line:3,snippet:'3: reference'}]}
  })
  const answer=await trace(start,tools,async messages=>{
    const request=JSON.parse(messages.at(-1)!.content)
    round++
    if(round===1)return JSON.stringify({actions:[
      {action:'definition',path:'src/Page.vue',line:5,symbol:'label'},
      {action:'references',path:'src/Page.vue',line:5,symbol:'label'}
    ]})
    assert.deepEqual(request.context.map((e:{path:string})=>e.path),['src/a.ts','src/b.ts'])
    return JSON.stringify({action:'finish',summary:'已核实',steps:[{path:'src/a.ts',line:9,kind:'source',text:'来源'}],gap:''})
  },new AbortController().signal)
  assert.ok(max>=2)
  assert.equal(answer.summary,'已核实')
})

test('工具查询失败会反馈给模型，模型可在原有轮次内收束',async()=>{
  let round=0
  const answer=await trace(start,workspace({read:async()=>{throw Error('路径不在当前工作区内')}}),async messages=>{
    const request=JSON.parse(messages.at(-1)!.content)
    round++
    if(round===1)return JSON.stringify({action:'read',path:'../secret.ts'})
    assert.match(request.feedback,/路径不在当前工作区内/)
    return JSON.stringify({action:'finish',summary:'',steps:[],gap:'无法读取目标文件'})
  },new AbortController().signal)
  assert.equal(round,2)
  assert.match(answer.gap,/无法读取目标文件/)
})

test('完成时无法核实的源码位置会要求模型修正',async()=>{
  let resolveCalls=0,round=0
  const tools=workspace({
    resolve:async(filePath,line)=>{
      resolveCalls++
      if(line===99)throw Error('行号超出文件范围')
      return {uri:'file:///demo/'+filePath,path:filePath,offset:0,line,snippet:'x'}
    }
  })
  const answer=await trace(start,tools,async messages=>{
    const request=JSON.parse(messages.at(-1)!.content)
    round++
    if(round===1)return JSON.stringify({action:'finish',summary:'x',steps:[{path:'src/Api.ts',line:99,kind:'request',text:'接口'}],gap:''})
    assert.match(request.feedback,/无法核实/)
    return JSON.stringify({action:'finish',summary:'x',steps:[{path:'src/Api.ts',line:9,kind:'request',text:'接口'}],gap:''})
  },new AbortController().signal)
  assert.equal(resolveCalls,2)
  assert.equal(answer.steps[0].line,9)
})

test('顶层动作数组可执行，JSON 后的异常标记会被忽略',async()=>{
  let round=0,reads=0
  const result=await trace(start,workspace({
    read:async(filePath,startLine=1)=>{reads++;return {uri:'file:///demo/'+filePath,path:filePath,offset:0,line:startLine,snippet:startLine+': read'}}
  }),async messages=>{
    round++
    if(round===1)return '[{"action":"read","path":"src/a.ts","startLine":1,"endLine":2}]</｜｜DSML｜｜parameter>\n</｜｜DSML｜｜calls>'
    const request=JSON.parse(messages.at(-1)!.content)
    assert.deepEqual(request.context.map((e:{path:string})=>e.path),['src/a.ts'])
    return JSON.stringify({action:'finish',summary:'已读取',steps:[{path:'src/a.ts',line:1,kind:'source',text:'源码'}],gap:''})
  },new AbortController().signal)
  assert.equal(round,2)
  assert.equal(reads,1)
  assert.equal(result.summary,'已读取')
})

test('动作 JSON 后附带说明文字时只执行该动作',async()=>{
  let searched=false,round=0
  const result=await trace(start,workspace({
    search:async(query,filter)=>{searched=true;assert.deepEqual([query,filter],['guideItems','src']);return {hits:[{path:'src/a.ts',line:1,text:'x'}],truncated:false}}
  }),async messages=>{
    round++
    if(round===1)return '{"action":"search","query":"guideItems","path":"src"}\n\nWait output JSON only. Just JSON.'
    assert.equal(JSON.parse(messages.at(-1)!.content).feedback,undefined)
    return JSON.stringify({action:'finish',summary:'完成',steps:[{path:'src/a.ts',line:1,kind:'source',text:'来源'}],gap:''})
  },new AbortController().signal)
  assert.equal(searched,true)
  assert.equal(result.summary,'完成')
})

test('单个 JSON 代码块可解析，截断或多条指令不执行查询',async()=>{
  const json=JSON.stringify({action:'finish',summary:'来自请求',steps:[{path:'src/demo.ts',line:1,text:'来源'}],gap:''})
  const fenced='```json\r\n'+json+'\r\n```'
  assert.equal((await trace(start,workspace(),async()=>fenced,new AbortController().signal)).steps[0].text,'来源')
  await assert.rejects(trace(start,workspace(),async()=>json.slice(0,-1),new AbortController().signal),/完整的 JSON/)
  await assert.rejects(trace(start,workspace(),async()=>fenced+'\n'+fenced,new AbortController().signal),/完整的 JSON/)
})

test('达到软上限后持续提醒但不强行中止',async()=>{
  let rounds=0,searches=0
  const result=await trace(start,workspace({search:async()=>{searches++;return {hits:[{path:'src/a.ts',line:1,text:'x'}],truncated:false}}}),async messages=>{
    rounds++
    const request=JSON.parse(messages.at(-1)!.content)
    if(rounds<10){
      assert.equal(request.budget.reached,undefined)
      return JSON.stringify({action:'search',query:'x'})
    }
    assert.equal(request.budget.reached,true)
    assert.match(request.budget.notice,/软上限/)
    if(rounds<12)return JSON.stringify({action:'search',query:'x'})
    return JSON.stringify({action:'finish',summary:'已核实',steps:[{path:'src/a.ts',line:1,kind:'source',text:'来源'}],gap:''})
  },new AbortController().signal)
  assert.equal(rounds,12)
  assert.equal(searches,11)
  assert.equal(result.summary,'已核实')
})

test('取消后丢弃迟到的回复',async()=>{
  const stop=new AbortController()
  let searches=0
  await assert.rejects(trace(start,workspace({search:async()=>{searches++;return {hits:[],truncated:false}}}),async()=>{
    stop.abort()
    return JSON.stringify({action:'search',query:'x'})
  },stop.signal),{name:'AbortError'})
  assert.equal(searches,0)
})

test('模拟本地模型搜索并核实位置，源码路径不发给模型',async t=>{
  let calls=0
  const payloads:string[]=[]
  const server=createServer((req,res)=>{
    let body=''
    req.on('data',chunk=>body+=chunk)
    req.on('end',()=>{
      payloads.push(body)
      const content=JSON.stringify(calls++?{
        action:'finish',summary:'列表来自目录',steps:[{path:'src/items.ts',line:8,kind:'source',text:'列表来自目录'}],gap:''
      }:{action:'search',query:'items'})
      res.end(JSON.stringify({choices:[{message:{content}}]}))
    })
  })
  server.listen(0,'127.0.0.1');await once(server,'listening')
  t.after(()=>{server.close()})
  const addr=server.address();assert.ok(addr&&typeof addr==='object')
  const tools=workspace({
    search:async()=>({hits:[{path:'src/items.ts',line:8,text:'export const items = useCatalog()'}],truncated:false}),
    resolve:async(filePath,line)=>({uri:'file:///demo/'+filePath,path:filePath,offset:40,line,snippet:'8: export const items = useCatalog()'})
  })
  const result=await trace(start,tools,chatModel(chatEndpoint('',addr.port),'demo'),new AbortController().signal)
  assert.equal(result.steps[0].path,'src/items.ts')
  assert.equal(result.steps[0].offset,40)
  assert.equal(calls,2)
  assert.deepEqual(JSON.parse(payloads[0]).response_format,{type:'json_object'})
  assert.ok(payloads[1].includes('useCatalog'))
  assert.ok(!payloads.join('').includes('file:///'))
})

test('模型返回空内容时自动重试一次，持续为空则报错',async t=>{
  let calls=0,alwaysEmpty=false
  const bodies:Record<string,unknown>[]=[]
  const logs:string[]=[]
  const server=createServer((req,res)=>{
    let body=''
    req.on('data',chunk=>body+=chunk)
    req.on('end',()=>{
      calls++;bodies.push(JSON.parse(body))
      const content=!alwaysEmpty&&calls===2?'{"ok":true}':''
      res.end(JSON.stringify({choices:[{message:{content},finish_reason:'stop'}]}))
    })
  })
  server.listen(0,'127.0.0.1');await once(server,'listening')
  t.after(()=>{server.close()})
  const addr=server.address();assert.ok(addr&&typeof addr==='object')
  const ask=chatModel(chatEndpoint('',addr.port),'demo',undefined,msg=>logs.push(msg))
  assert.equal(await ask([],new AbortController().signal),'{"ok":true}')
  assert.equal(calls,2)
  assert.deepEqual(bodies[0].response_format,{type:'json_object'})
  assert.ok(logs.some(l=>l.includes('自动重试')))
  alwaysEmpty=true
  await assert.rejects(ask([],new AbortController().signal),/空内容/)
  assert.equal(calls,4)
  // 重用同一 HTTP 服务，第一次为空，第二次返回格式错误的非空内容。
  calls=0;alwaysEmpty=false
  await assert.rejects(trace(start,workspace(),ask,new AbortController().signal),/缺少 action/)
  assert.equal(calls,2)
})

test('仅允许授权工程中的源码文件',async()=>{
  const root=path.resolve('src')
  assert.equal(await inScope(root,path.join(root,'agent.ts')),true)
  assert.equal(await inScope(root,path.resolve('test/agent.test.ts')),false)
  assert.equal(await inScope(process.cwd(),path.resolve('package.json')),false)
})

test('自定义请求头按完整地址隔离，会话 ID 随 AI 操作生成并跨请求复用',async t=>{
  const received:Record<string,string|string[]|undefined>[]=[]
  const server=createServer((req,res)=>{
    received.push(req.headers)
    req.resume()
    const content=received.length===1?'':'{"ok":true}'
    res.end(JSON.stringify({choices:[{message:{content}}]}))
  })
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close())
  const addr=server.address();assert.ok(addr&&typeof addr==='object')
  const endpoint=chatEndpoint('',addr.port)
  const headers={[endpoint.href]:{'CommandCode-Session-Id':'${sessionId}','X-Client':'code-atlas'}}
  const startSession=(url=endpoint)=>chatModel(url,'demo',undefined,undefined,undefined,headers)
  const signal=new AbortController().signal
  const ask=startSession()
  await ask([],signal)
  await ask([],signal)
  await startSession()([],signal)
  await startSession(new URL('/other/chat/completions',endpoint))([],signal)
  const ids=received.map(h=>h['commandcode-session-id'])
  assert.equal(received.length,5)
  assert.match(String(ids[0]),/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.deepEqual(ids.slice(1,3),[ids[0],ids[0]])
  assert.ok(ids[3]&&ids[3]!==ids[0])
  assert.equal(ids[4],undefined)
  assert.deepEqual(received.map(h=>h['x-client']),['code-atlas','code-atlas','code-atlas','code-atlas',undefined])
})

test('自定义请求头拒绝覆盖认证或请求格式，以及无效的配置',()=>{
  const endpoint=chatEndpoint('https://example.org/v1',11434)
  for(const headers of [{authorization:'different'},{'Content-Type':'text/plain'},{HOST:'different.example'},{'Transfer-Encoding':'chunked'},{'X-Test':'a','x-test':'b'}]){
    assert.throws(()=>chatModel(endpoint,'demo','key',undefined,undefined,{[endpoint.href]:headers}),/不可覆盖或重复/)
  }
  for(const headers of [null,[],{'X-Test':123},{'X-Test':'a\r\nb'},{'X Test':'a'}]){
    assert.throws(()=>chatModel(endpoint,'demo','key',undefined,undefined,{[endpoint.href]:headers}))
  }
})

test('模型端点重定向被拒绝，不向第二个地址请求',async t=>{
  let requests=0
  const srv=createServer((req,res)=>{requests++;res.writeHead(307,{Location:'/another'});res.end()})
  srv.listen(0,'127.0.0.1');await once(srv,'listening');t.after(()=>srv.close())
  const addr=srv.address();assert.ok(addr&&typeof addr==='object')
  await assert.rejects(chatModel(chatEndpoint('',addr.port),'demo')([],new AbortController().signal),/307/)
  assert.equal(requests,1)
})

test('DeepSeek 根地址、带路径的代理及完整地址均只拼一次接口路径',()=>{
  for(const [base,target] of [
    ['https://api.deepseek.com/','https://api.deepseek.com/chat/completions'],
    ['https://example.org/gateway/v1/','https://example.org/gateway/v1/chat/completions'],
    ['https://example.org/v1/chat/completions/','https://example.org/v1/chat/completions']
  ])assert.equal(chatEndpoint(base,11434).href,target)
  assert.equal(chatEndpoint('',11434).href,'http://127.0.0.1:11434/v1/chat/completions')
})

test('拒绝明文远端、嵌入凭据或带参数的地址，线上密钥不能为空',()=>{
  for(const url of ['http://example.org','https://user:pwd@example.org','https://example.org/?token=x','https://example.org/#id','not-a-url'])assert.throws(()=>chatEndpoint(url,11434),/Base URL/)
  assert.throws(()=>chatModel(chatEndpoint('https://api.deepseek.com',11434),'demo'),/API Key/)
})
