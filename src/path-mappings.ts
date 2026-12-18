import {readFile,realpath} from 'node:fs/promises'
import path from 'node:path'
import ts from 'typescript'

export type PathMappings = {
  readonly workspace:string
  readonly base:string
  readonly hasBaseUrl:boolean
  readonly paths:ReadonlyMap<string,readonly string[]>
}

function relative(workspace:string,file:string){
  const rel=path.relative(workspace,file)
  if(path.isAbsolute(rel)||rel==='..'||rel.startsWith('..'+path.sep))return
  return rel.split(path.sep).join('/')
}

async function configText(workspace:string,file:string){
  try{
    const target=await realpath(file)
    if(relative(workspace,target)===undefined)return
    return await readFile(target,'utf8')
  }catch(error){
    if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error
  }
}

export async function readPathMappings(root:string,packageRoot:string,previous?:MappingSnapshot):Promise<MappingSnapshot>{
  const workspace=await realpath(root)
  let file=path.resolve(workspace,packageRoot,'tsconfig.json')
  let text=await configText(workspace,file)
  if(text===undefined&&packageRoot){
    file=path.join(workspace,'tsconfig.json')
    text=await configText(workspace,file)
  }
  if(previous&&previous.file===file&&previous.text===text)return previous
  const parsed=text===undefined?undefined:ts.parseConfigFileTextToJson('tsconfig.json',text)
  const options=parsed?.error?undefined:parsed?.config?.compilerOptions
  const hasBaseUrl=typeof options?.baseUrl==='string'
  const base=path.resolve(path.dirname(file),hasBaseUrl?options.baseUrl.replaceAll('\\','/'):'.')
  const paths=new Map<string,string[]>()
  for(const [pattern,targets] of Object.entries(options?.paths??{})){
    if(pattern.indexOf('*')!==pattern.lastIndexOf('*'))continue
    if(Array.isArray(targets)&&targets.every(target=>typeof target==='string'&&target.indexOf('*')===target.lastIndexOf('*')))paths.set(pattern,targets)
  }
  return {file,text,mappings:{workspace,base,hasBaseUrl,paths}}
}

type MappingSnapshot = {file:string;text?:string;mappings:PathMappings}

export function mappedPaths(specifier:string,mappings:PathMappings):string[]|undefined{
  if(!specifier||/^\.{1,2}(?:[/\\]|$)/.test(specifier)||path.win32.isAbsolute(specifier))return
  const {workspace,base,hasBaseUrl,paths}=mappings
  let targets=paths.get(specifier)
  let capture:string|undefined
  if(!targets){
    // TypeScript 优先精确规则，通配规则只选固定前缀最长的一条。
    let longest=-1
    for(const [pattern,values] of paths){
      const star=pattern.indexOf('*')
      if(star<=longest||specifier.length<pattern.length-1)continue
      const suffix=pattern.slice(star+1)
      if(!specifier.startsWith(pattern.slice(0,star))||!specifier.endsWith(suffix))continue
      longest=star
      targets=values
      capture=specifier.slice(star,specifier.length-suffix.length)
    }
  }
  if(!targets&&(!hasBaseUrl||specifier.startsWith('@/')||specifier.startsWith('~/')))return
  const result:string[]=[]
  for(const target of targets??[specifier]){
    const value=capture===undefined?target:target.replace('*',()=>capture)
    const rel=relative(workspace,path.resolve(base,value.replaceAll('\\','/')))
    if(rel)result.push(rel)
  }
  return result
}
