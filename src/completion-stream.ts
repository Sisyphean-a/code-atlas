// 只按流量反馈进度，不把模型增量（可能含推理、源码或不完整动作）交给界面或执行器。
export class CompletionStream {
  private pending=''
  private content=''
  private finish:string|null=null
  private usage:unknown
  private done=false
  private received=0
  constructor(private progress:(chars:number)=>void){}

  push(chunk:string){
    const lines=(this.pending+chunk).split('\n')
    this.pending=lines.pop()!
    if(this.pending.length>128000)throw Error('模型响应过大')
    for(const line of lines){
      if(!line.startsWith('data:'))continue
      const data=line.slice(5).trim()
      if(data==='[DONE]'){this.done=true;continue}
      if(this.done)throw Error('模型返回了结束标记后的数据')
      let frame
      try{frame=JSON.parse(data)}catch{throw Error('模型返回了无效的流式数据')}
      const choice=frame?.choices?.[0]
      const delta=choice?.delta
      if(frame?.usage)this.usage=frame.usage
      if(choice?.finish_reason)this.finish=choice.finish_reason
      const content=delta?.content??''
      if(typeof content!=='string')throw Error('模型返回了无效的流式内容')
      this.received+=content.length+(delta?.reasoning_content?.length??0)
      if(this.received>128000)throw Error('模型响应过大')
      if(content){
        this.content+=content
        this.progress(this.content.length)
      }
    }
  }
  result(){
    if(this.pending)this.push('\n')
    if(!this.done)throw Error('模型响应流未正常结束')
    return {choices:[{message:{content:this.content},finish_reason:this.finish}],usage:this.usage}
  }
}
