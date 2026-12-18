import {NodeTypes,parse,type ElementNode} from '@vue/compiler-dom'
import ts from 'typescript'

export type VueSource=ReturnType<typeof vueSource>

// 解析结果只活在一次探索中，不放入历史或工作区索引。脚本在第一次需要时才解析。
export function vueSource(source:string){
  const errors:Error[]=[]
  const tree=parse(source,{parseMode:'sfc',onError:error=>errors.push(error)})
  const files=new Map<ElementNode,ts.SourceFile>()
  function script(block:ElementNode){
    const body=block.children[0]
    if(body?.type!==NodeTypes.TEXT)return
    let file=files.get(block)
    if(!file){
      const jsx=block.props.some(p=>p.type===NodeTypes.ATTRIBUTE&&p.name==='lang'&&/^[jt]sx$/.test(p.value?.content??''))
      file=ts.createSourceFile(jsx?'input.tsx':'input.ts',body.loc.source,ts.ScriptTarget.Latest,true)
      files.set(block,file)
    }
    return file
  }
  return {source,tree,script,
    check(){if(errors.length)throw errors[0]},
    get setup(){
      const block=tree.children.find(n=>n.type===NodeTypes.ELEMENT&&n.tag==='script'&&n.props.some(p=>p.name==='setup'))
      if(block?.type!==NodeTypes.ELEMENT)return
      const file=script(block)
      if(file)return {file,base:block.children[0].loc.start.offset}
    }
  }
}
