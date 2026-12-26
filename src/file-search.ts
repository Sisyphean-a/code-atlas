import { spawn } from 'node:child_process'

export type RgSearchResult = {
  hits:{path:string;line:number;text:string}[]
  truncated:boolean
}

let rgUnavailable=false
const sourceGlobs=['*.vue','*.ts','*.tsx','*.js','*.jsx']
const excluded=['node_modules','dist','build','coverage','.git','.tmp'].flatMap(name=>['--glob','!**/'+name+'/**'])

// 优先用 rg 加速工作区搜索；没有 rg 或执行失败时返回 undefined，由调用方走内置扫描。
export function searchWithRipgrep(rootPath:string,query:string,prefix:string, signal:AbortSignal):Promise<RgSearchResult|undefined>{
  if(rgUnavailable)return Promise.resolve(undefined)
  return new Promise((resolve,reject)=>{
    // Rule: 强制输出文件名，rg 在只搜索单个文件时默认省略文件名会导致前缀解析漏掉命中。
    const args=['--with-filename','--no-heading','--line-number','--color','never','--no-ignore','--ignore-case','--fixed-strings',...sourceGlobs.flatMap(g=>['--glob',g]),...excluded,'--',query,prefix||'.']
    let child:ReturnType<typeof spawn>
    try{child=spawn('rg',args,{cwd:rootPath,windowsHide:true,stdio:['ignore','pipe','pipe']})}catch{resolve(undefined);return}
    let settled=false,buffer='',hits:RgSearchResult['hits']=[],truncated=false
    const finish=(result:RgSearchResult|undefined)=>{
      if(settled)return
      settled=true
      cleanup()
      resolve(result)
    }
    const fail=(error:Error)=>{
      if(settled)return
      settled=true
      cleanup()
      reject(error)
    }
    const abort=()=>{
      child.kill()
      fail(signal.reason instanceof Error?signal.reason:new Error('搜索已取消'))
    }
    const cleanup=()=>{
      signal.removeEventListener('abort',abort)
      child.removeAllListeners('error')
      child.removeAllListeners('close')
    }
    signal.addEventListener('abort',abort,{once:true})
    if(signal.aborted){abort();return}
    child.stdout?.setEncoding('utf8')
    const consume=(chunk:string)=>{
      buffer+=chunk
      let nl
      while((nl=buffer.indexOf('\n'))>=0){
        const line=buffer.slice(0,nl).replace(/\r$/,'')
        buffer=buffer.slice(nl+1)
        if(!line)continue
        const match=/^(.*?):(\d+):(.*)$/.exec(line)
        if(!match)continue
        if(hits.length>=40){
          truncated=true
          child.kill()
          finish({hits,truncated:true})
          return
        }
        hits.push({path:match[1].replaceAll('\\','/').replace(/^\.\//,''),line:Number(match[2]),text:match[3].trim().slice(0,240)})
      }
    }
    child.stdout?.on('data',chunk=>{if(!settled)consume(String(chunk))})
    child.on('error',(error:NodeJS.ErrnoException)=>{
      if(signal.aborted){fail(signal.reason instanceof Error?signal.reason:new Error('搜索已取消'));return}
      if(error.code==='ENOENT')rgUnavailable=true
      finish(undefined)
    })
    child.on('close',code=>{
      if(settled)return
      if(buffer.trim()){
        consume(buffer+'\n')
        if(settled)return
      }
      if(code===0||code===1)finish({hits,truncated})
      else finish(undefined)
    })
  })
}
