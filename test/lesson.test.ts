import {test} from 'node:test'
import assert from 'node:assert/strict'
import {selectFunction,teach} from '../src/lesson'

const signal=new AbortController().signal

test('Vue 选中局部语句只讲所在函数，保留原始行号、关注点和用户自述，不发送相邻源码',async()=>{
  const code='export const total = (xs: number[]) => {\r\n  return xs.reduce((a,b) => a+b, 0)\r\n}'
  const source='<template>不发送模板</template>\r\n<script lang="ts">\r\nconst password="不发送前文"; '+code+'; const next="不发送后文"\r\n</script>'
  const selection='return xs.reduce((a,b) => a+b, 0)'
  const start=source.indexOf(selection)
  const target=selectFunction(source,start,start+selection.length,true)!
  assert.equal(target.name,'total')
  assert.equal(source.slice(target.offset,target.offset+5),'total')
  const background='熟悉循环，不理解 reduce'
  const answer=await teach(target,background,async messages=>{
    const data=JSON.parse(messages[1].content)
    assert.equal(data.background,background)
    assert.deepEqual(data.selection,{line:4,text:selection})
    assert.equal(data.code,'3: export const total = (xs: number[]) => {\n4:   '+selection+'\n5: };')
    assert.doesNotMatch(JSON.stringify(messages),/不发送前文|不发送后文|不发送模板/)
    return JSON.stringify({summary:'求和',steps:[{line:4,text:'累加'}],concepts:[{line:4,question:'为什么传 0？',text:'以 0 为初始值'}],example:{line:4,code:'total([1,2])',text:'[1,2] 得到 3'}})
  },signal)
  assert.equal(answer.example.line,4)
})

test('整段方法和内部回调分别定位到最小完整函数，不跨相邻函数或未闭合的函数边界',()=>{
  const method='sum(xs: number[]) { return xs.map(x => x * 2) }'
  const source='class A {\n  '+method+'\n  other() {}\n}'
  const start=source.indexOf('x * 2')
  assert.equal(selectFunction(source,start,start+5)?.code,'x => x * 2')
  assert.equal(selectFunction(source,source.indexOf('  sum'),source.indexOf('  other'))?.code,method)
  assert.equal(selectFunction(source,start,source.indexOf('other')+5),undefined)
  assert.equal(selectFunction('function f(){ a();\nfunction unrelated(){}',14,18),undefined)
  assert.equal(selectFunction('const x = 1',0,11),undefined)
})

test('讲解拒绝越界跳转和工具请求，不扩展为项目搜索',async()=>{
  const source='const price = () => 1'
  const target=selectFunction(source,0,source.length)!
  for(const answer of [{action:'search',query:'price'},{summary:'价格',steps:[{line:1,text:'返回'}],concepts:[],example:{line:2,code:'price()',text:'越界'}}]){
    await assert.rejects(teach(target,'',async()=>JSON.stringify(answer),signal),/超出当前函数/)
  }
})
