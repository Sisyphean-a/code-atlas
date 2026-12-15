import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {once} from 'node:events'
import path from 'node:path'
import {inScope,chatEndpoint,chatModel,trace,type Evidence} from '../src/agent'

const start:Evidence={uri:'file:///demo/Panel.vue',offset:21,line:5,snippet:'5: const rows = items.value'}
const found:Evidence={uri:'file:///demo/items.ts',offset:40,line:8,snippet:'8: export const items = useCatalog()'}
const next={action:'definition',id:0,line:5,symbol:'items'}
const finish={action:'finish',steps:[{id:1,text:'列表来自目录'}],gap:'未看到请求'}

import {traceIntent,handlerInfo,returnedHandler} from '../src/analysis'

import {generationParams} from '../src/agent'
import {functionCalls} from '../src/analysis'

test('生成参数区分原生关闭和兼容接口等级，不混发',()=>{
  assert.deepEqual(generationParams(),{max_tokens:4096})
  assert.deepEqual(generationParams('disabled'),{max_tokens:4096,thinking:{type:'disabled'}})
  assert.deepEqual(generationParams('low',2048),{max_tokens:2048,reasoning_effort:'low'})
})

test('只定位当前处理函数直接调用的成员',()=>{
  const code='function press(){nav.avatar();function other(){nav.skip()}}'
  assert.deepEqual(functionCalls(code,code.indexOf('press')).members,[code.indexOf('avatar')])
})

test('格式错误时仍记录发送上下文、模型原文和解析异常',async()=>{
  const logs:string[]=[]
  const raw='说明文字：{"action":"finish"'
  await assert.rejects(trace(start,async()=>[],async()=>raw,new AbortController().signal,undefined,undefined,undefined,msg=>logs.push(msg)),/完整的 JSON/)
  assert.ok(logs.some(l=>l.includes('新增上下文')&&l.includes('context')))
  assert.ok(logs.some(l=>l.includes('模型原文')&&l.includes(raw)))
  assert.match(logs.at(-1)!,/JSON 解析失败/)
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

test('同一行的预览值和采集事件分别追踪，只有解构不算执行结果',async()=>{
  const code='<template><Step :preview="preview" @capture="takePhoto" /></template>'
  const offset=code.indexOf('takePhoto')
  assert.equal(traceIntent(code,code.lastIndexOf('preview')),'数据来源')
  const intent=traceIntent(code,offset)
  assert.equal(intent,'执行流程')
  const origin={uri:'file:///demo.vue',line:1,offset,snippet:'1: '+code}
  const run=(kind:string)=>trace(origin,async(_,op,name)=>{
    assert.deepEqual([op,name],['definition','takePhoto'])
    return [{uri:'file:///page.ts',line:2,offset:16,snippet:'2: const {takePhoto}=useForm()\n3: function open(){camera.start()}'}]
  },async messages=>{
    const request=JSON.parse(messages[1].content)
    assert.equal(request.focus.symbol,'takePhoto')
    return JSON.stringify({action:'finish',summary:'采集',steps:[{id:1,kind,line:kind==='effect'?3:2,text:'采集'}],gap:''})
  },new AbortController().signal,undefined,{symbol:'takePhoto',intent,column:offset+1})
  assert.equal((await run('pass')).steps.length,0)
  assert.equal((await run('effect')).steps[0].line,3)
})

test('追踪步骤可以定位到片段内的写入行，不能跳出片段',async()=>{
  const source={uri:'file:///demo.ts',offset:0,line:1,snippet:'1: let items\n2: items = load()'}
  const run=(line:number)=>trace(source,async()=>[],async()=>JSON.stringify({action:'finish',summary:'来自请求',steps:[{id:0,line,kind:'request',text:'获取选项'}],gap:''}),new AbortController().signal)
  const answer=await run(2)
  assert.deepEqual([answer.summary,answer.steps[0].line,answer.steps[0].role],['来自请求',2,'request'])
  await assert.rejects(run(3),/片段之外/)
})

test('单个 JSON 代码块可解析，截断或多条指令不执行查询',async()=>{
  const start={uri:'file:///Demo.vue',offset:0,line:1,snippet:'1: items'}
  const run=(reply:string)=>trace(start,async()=>{throw Error('不应查询')},async()=>reply,new AbortController().signal)
  const json=JSON.stringify({action:'finish',steps:[{id:0,text:'来源'}],gap:''})
  const fenced='```json\r\n'+json+'\r\n```'
  assert.equal((await run(fenced)).steps[0].text,'来源')
  await assert.rejects(run(json.slice(0,-1)),/完整的 JSON/)
  await assert.rejects(run(fenced+'\n'+fenced),/完整的 JSON/)
})

test('已知父绑定与子组件使用处一同进入首轮，新增证据仍能准确跳转',async()=>{
  const parent={uri:'file:///sample/Form.vue',line:18,offset:88,snippet:'18: <Picker :options="areas" />'}
  const usage={uri:'file:///sample/Picker.vue',line:7,offset:42,snippet:'7: <li v-for="item in options">'}
  const store={uri:'file:///sample/store.ts',line:25,offset:202,snippet:'25: const areas = loadCatalog()'}
  let count=0
  const answer=await trace(parent,async (source,op,symbol,line)=>{
    assert.deepEqual([source,op,symbol,line],[parent,'definition','areas',18]);return [store]
  },async messages=>{
    const request=JSON.parse(messages.at(-1)!.content)
    assert.ok(!JSON.stringify(messages).includes('file:///'))
    if(!count++){
      assert.deepEqual(request.binding,{parentId:0,expression:'areas',childId:1,prop:'options'})
      assert.deepEqual(request.context.map((e:{code:string})=>e.code),[parent.snippet,usage.snippet])
      return JSON.stringify({action:'definition',id:0,symbol:'areas',line:18})
    }
    assert.deepEqual(request.context.map((e:{id:number})=>e.id),[2])
    return JSON.stringify({action:'finish',gap:'',steps:[{id:1,text:'使用处'},{id:0,text:'父组件'},{id:2,text:'上游'}]})
  },new AbortController().signal,{prop:'options',field:'areas',usage})
  assert.deepEqual(answer.steps.map(s=>s.offset),[42,88,202])
})

test('模拟本地模型查询定义并引用真实位置，源码路径不发给模型',async t=>{
  let calls=0
  const payloads:string[]=[]
  const server=createServer((req,res)=>{
    let body='';req.on('data',s=>body+=s)
    req.on('end',()=>{
      payloads.push(body)
      const content=JSON.stringify(calls++?finish:next)
      res.end(JSON.stringify({choices:[{message:{content}}]}))
    })
  })
  server.listen(0,'127.0.0.1');await once(server,'listening')
  t.after(()=>{server.close()})
  const addr=server.address();assert.ok(addr&&typeof addr==='object')
  const result=await trace(start,async (src,op,symbol,line)=>{
    assert.equal(src,start);assert.deepEqual([op,symbol,line],['definition','items',5]);return [found]
  },chatModel(chatEndpoint('',addr.port),'demo'),new AbortController().signal)
  assert.equal(result.steps[0].uri,found.uri);assert.equal(result.steps[0].offset,40)
  assert.equal(result.gap,finish.gap);assert.equal(calls,2)
  assert.ok(payloads[1].includes('useCatalog'));assert.ok(!payloads.join('').includes('file:///'))
})

test('成员表达式按完整路径消歧，唯一匹配时修正行号',async()=>{
  const source={...start,snippet:'8: a.open(); form.open()'}
  let calls=0
  const result=await trace(source,async(_,op,name,line,column)=>{
    assert.deepEqual([op,name,line,column],['definition','open',8,15]);return []
  },async messages=>{
    const request=JSON.parse(messages.at(-1)!.content)
    if(calls++===0)return JSON.stringify({action:'definition',id:0,line:8,symbol:'open'})
    if(calls===2){assert.match(request.feedback,/唯一/);return JSON.stringify({action:'definition',id:0,line:7,symbol:'form.open'})}
    return JSON.stringify({action:'finish',steps:[],gap:'未找到实现'})
  },new AbortController().signal)
  assert.equal(calls,3);assert.equal(result.gap,'未找到实现')
})

test('无效查询不读取源码，预算耗尽保留已定位的定义',async()=>{
  let reads=0,rounds=0
  const hit={...start,uri:'file:///other.ts'}
  const result=await trace(start,async()=>{reads++;return [hit]},async()=>JSON.stringify(rounds++?{...next,id:55}:next),new AbortController().signal)
  assert.equal(reads,1);assert.equal(rounds,6);assert.equal(result.steps[0].uri,hit.uri)
  assert.match(result.gap,/编号/)
  await assert.rejects(trace(start,async()=>[],async()=>JSON.stringify(finish),new AbortController().signal),/无效/)
})

test('取消后丢弃迟到的回复，重复查询及时停止',async()=>{
  const stop=new AbortController()
  let reads=0
  await assert.rejects(trace(start,async()=>{reads++;return []},async()=>{stop.abort();return JSON.stringify(next)},stop.signal),{name:'AbortError'})
  assert.equal(reads,0)
  const repeated=await trace(start,async()=>{reads++;return []},async()=>JSON.stringify(next),new AbortController().signal)
  assert.match(repeated.gap,/已查询/)
  assert.equal(reads,1)
})

test('仅允许授权工程中的源码文件',async()=>{
  const root=path.resolve('src')
  assert.equal(await inScope(root,path.join(root,'agent.ts')),true)
  assert.equal(await inScope(root,path.resolve('test/agent.test.ts')),false)
  assert.equal(await inScope(process.cwd(),path.resolve('package.json')),false)
})

test('模型端点重定向被拒绝，不向第二个地址请求',async t=>{
  let requests=0
  const srv=createServer((req,res)=>{requests++;res.writeHead(307,{Location:'/another'});res.end()})
  srv.listen(0,'127.0.0.1');await once(srv,'listening');t.after(()=>{srv.close()})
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
