import { randomUUID } from 'node:crypto'
import { request as http, validateHeaderName, validateHeaderValue } from 'node:http'
import { request as https } from 'node:https'
import {CompletionStream} from './completion-stream'

export type Ask = (messages:Message[],signal:AbortSignal,budget?:{retried:boolean})=>Promise<string>
export type Message = {role:'system'|'assistant'|'user';content:string}

// 仅空配置走原来的环回端口。外部服务必须使用 HTTPS，保留代理路径前缀。
export function chatEndpoint(base:string,port:number):URL {
  const value=base.trim()
  if(!value){
    if(!Number.isInteger(port)||port<1||port>65535)throw Error('请检查本机端口')
    return new URL('http://127.0.0.1:'+port+'/v1/chat/completions')
  }
  const invalid='Base URL 需要 HTTPS 地址，不能含凭据、查询参数或片段'
  if(!/^https:\/\//i.test(value)||/[\s\\?#]/.test(value))throw Error(invalid)
  let url:URL
  try{url=new URL(value)}catch{throw Error(invalid)}
  if(url.username||url.password)throw Error(invalid)
  const prefix=url.pathname.replace(/\/+$/,'')
  url.pathname=prefix.endsWith('/chat/completions')?prefix:prefix+'/chat/completions'
  return url
}

export function generationParams(effort='default',maxTokens=4096){
  if(!Number.isInteger(maxTokens)||maxTokens<256||maxTokens>65536)throw Error('输出额度应在 256 到 65536 之间')
  const limits={max_tokens:maxTokens,response_format:{type:'json_object'}}
  if(effort==='default')return limits
  if(effort==='disabled')return {...limits,thinking:{type:'disabled'}}
  if(!['none','minimal','low','medium','high','max'].includes(effort))throw Error('无效的思考等级')
  return {...limits,reasoning_effort:effort}
}

export class Truncated extends Error {}

const reservedHeaders=new Set([
  'authorization','content-type','host','content-length','transfer-encoding',
  'connection','keep-alive','expect','trailer','te','upgrade','proxy-connection','proxy-authorization'
])

export function chatModel(endpoint:URL,model:string,apiKey?:string,log?:(text:string)=>void,params=generationParams(),requestHeaders:Record<string,unknown>={},onProgress?:(message:string)=>void):Ask {
  const remote=endpoint.protocol==='https:'
  if(!remote&&(endpoint.protocol!=='http:'||endpoint.hostname!=='127.0.0.1'))throw Error('仅允许 HTTPS 或本机服务')
  if(!model.trim())throw Error('请填写模型名称')
  if(remote&&(!apiKey||!/^[!-~]+$/.test(apiKey)))throw Error('请设置有效的 API Key')
  const request=remote?https:http
  const streaming=endpoint.origin==='https://api.deepseek.com'
  const headers:Record<string,string>=Object.create(null)
  headers['content-type']='application/json'
  if(remote)headers.authorization='Bearer '+apiKey
  const configured=requestHeaders?.[endpoint.href]
  if(configured!==undefined){
    if(!configured||typeof configured!=='object'||Array.isArray(configured))throw Error('请将 codeAtlas.requestHeaders 中的接口配置写成请求头对象')
    let sessionId:string|undefined
    for(const [name,value] of Object.entries(configured)){
      validateHeaderName(name)
      const key=name.toLowerCase()
      if(reservedHeaders.has(key)||Object.hasOwn(headers,key))throw Error('请求头不可覆盖或重复：'+name)
      if(typeof value!=='string')throw Error('请求头的值必须是字符串：'+name)
      validateHeaderValue(name,value)
      headers[key]=value==='${sessionId}'?(sessionId??=randomUUID()):value
    }
  }
  let requests=0
  return (messages,signal,budget={retried:false})=>new Promise((resolve,reject)=>{
    const attempt=()=>{
      const started=performance.now(),id=++requests
      let connected:number|undefined,sent:number|undefined,reused=false
      const ms=(from:number|undefined,to:number|undefined)=>from===undefined||to===undefined||to<from?'未测得':Math.round(to-from)+' ms'
      const label='模型请求 #'+id
      log?.(label+' · 开始'+(streaming?'（流式）':'（非流式）'))
      onProgress?.(label+' · HTTP 请求开始')
      const req=request(endpoint,{method:'POST',signal,headers},res=>{
        const headersAt=performance.now()
        onProgress?.('模型请求 #'+id+' · 收到响应头（HTTP '+res.statusCode+'）')
        log?.('耗时 · 模型请求 #'+id+' · 准备与建连 '+ms(started,connected)+(reused?'（复用连接）':'')+' · 发送 '+ms(connected,sent)+' · 等待响应头 '+ms(sent,headersAt))
        res.on('error',reject)
        if(res.statusCode!==200){res.resume();reject(Error('模型返回 HTTP '+res.statusCode));return}
        let data='',bodyStarted=false,lastProgress:number|undefined
        const stream=streaming?new CompletionStream(chars=>{
          const now=performance.now()
          if(lastProgress===undefined)log?.('耗时 · '+label+' · 首个内容片段 '+ms(started,now))
          if(lastProgress===undefined||now-lastProgress>=250){
            lastProgress=now
            onProgress?.(label+' · 已生成 '+chars+' 字符')
          }
        }):undefined
        res.setEncoding('utf8')
        res.on('data',chunk=>{
          if(stream){
            try{stream.push(chunk)}catch(error){res.destroy(error as Error)}
            return
          }
          if(!bodyStarted){
            bodyStarted=true
            onProgress?.('模型请求 #'+id+' · 首次收到响应正文')
          }
          data+=chunk
          if(data.length>128000)res.destroy(Error('模型响应过大'))
        })
        res.on('end',()=>{
          const end=performance.now()
          log?.('耗时 · 模型请求 #'+id+' · 接收响应体 '+ms(headersAt,end)+' · 本次总计 '+ms(started,end))
          try{
            const response=stream?stream.result():JSON.parse(data)
            const choice=response.choices?.[0],usage=response.usage
            log?.('Token 输入 '+(usage?.prompt_tokens??'未知')+'，输出 '+(usage?.completion_tokens??'未知')+'，其中推理 '+(usage?.completion_tokens_details?.reasoning_tokens??'未知')+'，缓存命中 '+(usage?.prompt_cache_hit_tokens??'未知')+'，缓存未命中 '+(usage?.prompt_cache_miss_tokens??'未知'))
            log?.('结束原因 finish_reason: '+(choice?.finish_reason??'服务未提供'))
            const answer=choice?.message?.content
            if(choice?.finish_reason==='length'){
              log?.('模型输出已截断，长度 '+(typeof answer==='string'?answer.length:0))
              reject(new Truncated('模型达到长度限制，已保留已有位置。请降低思考等级或调整输出额度。'))
              return
            }
            if(typeof answer!=='string'||!answer.trim()){
              if(!budget.retried&&!signal.aborted){
                budget.retried=true
                log?.('模型返回空内容（可能是输出不合法被 JSON 模式清空），自动重试一次')
                attempt()
                return
              }
              reject(Error('模型返回了空内容，请稍后重试或查看追踪日志。'))
              return
            }
            resolve(answer)
          }catch(error){reject(stream?error:Error('未收到有效的 Chat Completions 回复'))}
        })
      })
      req.on('socket',socket=>{
        reused=req.reusedSocket
        if(reused||!socket.connecting){connected=performance.now();return}
        socket.once(remote?'secureConnect':'connect',()=>{connected=performance.now()})
      })
      req.once('finish',()=>{sent=performance.now()})
      req.on('error',reject)
      req.end(JSON.stringify({model,messages,stream:streaming,...(streaming?{stream_options:{include_usage:true}}:{}),...params}))
    }
    attempt()
  })
}
