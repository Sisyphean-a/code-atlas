import assert from 'node:assert/strict'
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises'
import path from 'node:path'
import {test,type TestContext} from 'node:test'
import {mappedPaths,readPathMappings} from '../src/path-mappings'

async function workspace(t:TestContext){
  await mkdir('.tmp',{recursive:true})
  const root=await mkdtemp(path.resolve('.tmp','mappings-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  await mkdir(path.join(root,'app'))
  return root
}

test('JSONC 精确规则和最长前缀优先，保留候选顺序，baseUrl 不覆盖默认别名',async t=>{
  const root=await workspace(t)
  await writeFile(path.join(root,'app','tsconfig.json'),`{
    // 配置相对包目录
    "compilerOptions":{"baseUrl":"./lib","paths":{
      "ui/*":["views/*"],
      "ui/form/*.vue":["../../../outside/*","forms/*","../src/*"],
      "ui/form/A.vue":["fixed.vue"],
      "@/custom/*":["custom/*"],
      "outside":["../../../outside"],
    }},
  }`)
  const {mappings}=await readPathMappings(root,'app')
  const resolve=(name:string)=>mappedPaths(name,mappings)
  assert.deepEqual(resolve('ui/form/A.vue'),['app/lib/fixed.vue'])
  assert.deepEqual(resolve('ui/form/B.vue'),['app/lib/forms/B','app/src/B'])
  assert.deepEqual(resolve('ui/form/B'),['app/lib/views/form/B'])
  assert.deepEqual(resolve('other'),['app/lib/other'])
  assert.deepEqual(resolve('outside'),[])
  assert.deepEqual(resolve('@/custom/A'),['app/lib/custom/A'])
  for(const name of ['@/A','~/A','./A','../A'])assert.equal(resolve(name),undefined)
})

test('包配置覆盖根配置，更新、损坏、删除后不能复用旧规则或残缺 JSONC',async t=>{
  const root=await workspace(t)
  const file=path.join(root,'app','tsconfig.json')
  const config=(dir:string)=>JSON.stringify({compilerOptions:{paths:{'~/*':[dir+'/*']}}})
  const rootFile=path.join(root,'tsconfig.json')
  await writeFile(rootFile,config('app/shared'))
  let snapshot=await readPathMappings(root,'app')
  async function resolve(){
    snapshot=await readPathMappings(root,'app',snapshot)
    return mappedPaths('~/A',snapshot.mappings)
  }
  assert.deepEqual(await resolve(),['app/shared/A'])
  await writeFile(file,config('one'))
  assert.deepEqual(await resolve(),['app/one/A'])
  await writeFile(file,config('two'))
  assert.deepEqual(await resolve(),['app/two/A'])
  await writeFile(file,config('bad').slice(0,-1))
  assert.equal(await resolve(),undefined)
  await rm(file)
  assert.deepEqual(await resolve(),['app/shared/A'])
  await rm(rootFile)
  assert.equal(await resolve(),undefined)
})
