import {NodeTypes,parse} from '@vue/compiler-dom'
import ts from 'typescript'

// 只缓存原文坐标，不保留源码和语法树。Vue 两种 script 各自解析，模板不参与。
export function importMatcher(path:string,source:string){
  if(!source.includes('import'))return ()=>false
  const ranges:{start:number;end:number}[]=[]
  function collect(name:string,code:string,base:number){
    const file=ts.createSourceFile(name,code,ts.ScriptTarget.Latest)
    for(const node of file.statements){
      if(ts.isImportDeclaration(node)||ts.isImportEqualsDeclaration(node)){
        ranges.push({start:base+node.getStart(file),end:base+node.end})
      }
    }
  }
  if(/\.vue$/i.test(path)){
    const tree=parse(source,{parseMode:'sfc',onError:()=>{}})
    for(const block of tree.children){
      if(block.type!==NodeTypes.ELEMENT||block.tag!=='script')continue
      const body=block.children[0]
      if(!body)continue
      const lang=block.props.find(p=>p.type===NodeTypes.ATTRIBUTE&&p.name==='lang')
      const ext=lang?.type===NodeTypes.ATTRIBUTE?lang.value?.content:undefined
      collect('script.'+(ext||'js'),body.loc.source,body.loc.start.offset)
    }
  }else collect(path,source,0)
  if(!ranges.length)return ()=>false
  const lines=[0]
  const end=ranges[ranges.length-1].end
  for(const m of source.matchAll(/\r\n?|\n/g)){
    if(m.index>=end)break
    lines.push(m.index+m[0].length)
  }
  return ({line,character}:{line:number;character:number})=>{
    if(line>=lines.length)return false
    const offset=lines[line]+character
    return ranges.some(r=>r.start<=offset&&offset<r.end)
  }
}
