import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {chatEndpoint,chatModel} from '../src/model'
import {CompletionStream} from '../src/completion-stream'

const usage={
  prompt_tokens:33,
  completion_tokens:17,
  completion_tokens_details:{reasoning_tokens:5},
  prompt_cache_hit_tokens:0,
  prompt_cache_miss_tokens:33
}

test('流式响应跨块拼接正文和用量，隔离推理；中断不能把半条动作交给执行器',()=>{
  const counts:number[]=[]
  const stream=new CompletionStream(n=>counts.push(n))
  const events=[
    {choices:[{delta:{reasoning_content:'不应进入答案'}}]},
    {choices:[{delta:{content:'{"action":'}}]},
    {choices:[{delta:{content:'"finish"}'},finish_reason:'stop'}]},
    {choices:[],usage}
  ].map(data=>'data: '+JSON.stringify(data)+'\r\n\r\n').join('')
  for(const char of ': keepalive\n\n'+events)stream.push(char)
  assert.throws(()=>stream.result(),/未正常结束/)
  stream.push('data: [DONE]')
  assert.deepEqual(stream.result(),{choices:[{message:{content:'{"action":"finish"}'},finish_reason:'stop'}],usage})
  assert.deepEqual(counts,[10,19])
  assert.throws(()=>new CompletionStream(()=>{}).push('data: not-json\n'),/无效/)
})

test('本机 HTTP 使用默认 agent 复用连接，并记录复用套接字的各阶段耗时',async t=>{
  let connections=0
  const payloads:string[]=[]
  const server=createServer((req,res)=>{
    let raw=''
    req.on('data',chunk=>raw+=chunk)
    req.on('end',()=>{
      payloads.push(raw)
      res.writeHead(200,{'content-type':'application/json'})
      res.end(JSON.stringify({choices:[{message:{content:'{"ok":true}'},finish_reason:'stop'}],usage}))
    })
  })
  server.on('connection',()=>{connections++})
  server.listen(0,'127.0.0.1');await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const addr=server.address();assert.ok(addr&&typeof addr==='object')

  const endpoint=chatEndpoint('',addr.port)
  const signal=new AbortController().signal
  const messages=[{role:'user' as const,content:'ping'}]
  const firstLogs:string[]=[],secondLogs:string[]=[]
  const answer=await chatModel(endpoint,'demo',undefined,line=>firstLogs.push(line))(messages,signal)
  assert.equal(answer,'{"ok":true}')
  assert.equal(await chatModel(endpoint,'demo',undefined,line=>secondLogs.push(line))(messages,signal),'{"ok":true}')

  assert.equal(payloads.length,2)
  for(const raw of payloads){
    const body=JSON.parse(raw)
    assert.equal(body.stream,false)
    assert.deepEqual(body.response_format,{type:'json_object'})
  }
  assert.equal(connections,1,'两次请求应复用同一条 TCP 连接')
  for(const logs of [firstLogs,secondLogs]){
    assert.ok(logs.every(line=>!line.includes('未测得')),'各阶段耗时应完整记录')
  }
  const reused=secondLogs.find(line=>line.includes('准备与建连'))
  assert.ok(reused)
  assert.match(reused,/准备与建连 \d+ ms（复用连接） · 发送 \d+ ms · 等待响应头 \d+ ms/)
})

test('记录 DeepSeek 缓存 Token 与正文首次进度，保留非流式协议且不泄露正文',async t=>{
  const marker='RESPONSE_BODY_SECRET_7f3a'
  const content=JSON.stringify({secret:marker})
  const body=JSON.stringify({choices:[{message:{content},finish_reason:'stop'}],usage})
  const requests:Record<string,unknown>[]=[]
  const server=createServer((req,res)=>{
    let raw=''
    req.on('data',chunk=>raw+=chunk)
    req.on('end',()=>{
      requests.push(JSON.parse(raw))
      res.writeHead(200,{'content-type':'application/json'})
      const split=Math.floor(body.length/2)
      res.write(body.slice(0,split))
      setTimeout(()=>res.end(body.slice(split)),20)
    })
  })
  server.listen(0,'127.0.0.1');await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const addr=server.address();assert.ok(addr&&typeof addr==='object')

  const logs:string[]=[],progress:string[]=[]
  const endpoint=chatEndpoint('',addr.port)
  const ask=chatModel(endpoint,'demo',undefined,line=>logs.push(line),undefined,undefined,message=>progress.push(message))
  const answer=await ask([{role:'user',content:'说明实现'}],new AbortController().signal)

  assert.equal(answer,content)
  assert.equal(requests.length,1)
  assert.equal(requests[0].stream,false)
  assert.deepEqual(requests[0].response_format,{type:'json_object'})
  assert.equal(progress.length,3,'响应正文分块到达时只反馈首次正文')
  assert.ok(progress[0].includes('HTTP 请求开始'))
  assert.ok(progress[1].includes('收到响应头'))
  assert.ok(progress[2].includes('首次收到响应正文'))
  assert.ok(progress.every(message=>!message.includes(marker)),'进度不能泄露正文')
  const joined=logs.join('\n')
  assert.ok(!joined.includes(marker),'日志不能泄露正文')
  assert.match(joined,/Token 输入 33，输出 17，其中推理 5，缓存命中 0，缓存未命中 33/)
  assert.match(joined,/耗时 · 模型请求 #1 · 准备与建连 \d+ ms · 发送 \d+ ms · 等待响应头 \d+ ms/)
  assert.match(joined,/耗时 · 模型请求 #1 · 接收响应体 \d+ ms · 本次总计 \d+ ms/)
})
