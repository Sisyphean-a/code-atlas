import type {Ask,Message} from './model'

type Log=(message:string)=>void

// 仅取唯一、完整的对象或数组。字符串内部的引号、逗号和代码原样保留。
function unwrap(raw:string){
  const stack:string[]=[]
  let start=-1,end=-1,quoted=false,last='',part=0,clean=''
  for(let i=0;i<raw.length;i++){
    const c=raw[i]
    if(quoted){
      if(c==='\\')i++
      else if(c==='"')quoted=false
      continue
    }
    if(c==='{'||c==='['){
      if(end!==-1)return
      if(start===-1)start=part=i
      stack.push(c==='{'?'}':']')
    }else if(c==='}'||c===']'){
      if(stack.pop()!==c)return
      if(!stack.length)end=i+1
    }else if(stack.length){
      if(c==='"')quoted=true
      if(c===','&&last!==','&&last!=='{'&&last!=='['){
        let j=i+1
        while(j<raw.length&&/[ \t\r\n]/.test(raw[j]))j++
        if(raw[j]===stack.at(-1)){
          clean+=raw.slice(part,i)
          part=i+1
        }
      }
    }
    if(!/\s/.test(c))last=c
  }
  if(end===-1)return
  return clean+raw.slice(part,end)
}

function diagnostic(error:unknown,raw:string){
  const message=error instanceof SyntaxError?error.message:''
  const pos=message.match(/at position (\d+)(?: \(line \d+ column \d+\))?$/)?.[1]
  const kind=message.startsWith('Expected')?'分隔符或属性错误':message.startsWith('Unterminated')||message.startsWith('Unexpected end')?'内容不完整':'语法错误'
  return `JSON 解析失败：${kind}，长度 ${raw.length}`+(pos===undefined?'':`，位置 ${pos}`)
}

export async function askJson<T>(ask:Ask,messages:Message[],signal:AbortSignal,validate:(value:unknown)=>T|undefined,invalid:string,log?:Log):Promise<T>{
  const budget={retried:false}
  let request=messages
  for(;;){
    signal.throwIfAborted()
    const raw=await ask(request,signal,budget)
    signal.throwIfAborted()
    let value:unknown,issue=''
    try{value=JSON.parse(raw)}catch(error){
      issue=diagnostic(error,raw)
      const piece=unwrap(raw)
      if(piece&&piece!==raw){
        try{
          value=JSON.parse(piece)
          issue=''
          log?.('JSON 已在本地规范化：移除外围文字或尾逗号')
        }catch{ /* 保留原始响应的错误位置，不猜测字符串内容。 */ }
      }
    }
    if(!issue){
      const data=validate(value)
      if(data!==undefined)return data
      issue=invalid
    }
    log?.(issue)
    if(budget.retried)throw Error((issue===invalid?invalid:'模型回复不是完整的 JSON')+'，重试一次后仍失败，请查看追踪日志。')
    budget.retried=true
    log?.('模型输出格式不合法，自动重试一次')
    const correction='上一次回复未通过校验：'+issue+'。按原任务重新生成一个合法 JSON 对象，严格遵守字段和行号要求。字符串中的双引号、反斜杠和换行必须按 JSON 规则转义。不要附加说明或 Markdown 围栏。'
    // 不回传失败正文，也不把纠错请求写进下一轮工具历史。
    request=messages.map((message,i)=>i===0?{...message,content:message.content+'\n'+correction}:message)
  }
}
