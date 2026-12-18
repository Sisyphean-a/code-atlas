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

test('讲解仅附带同文件直接依赖和模板绑定，不带辅助函数体、注释、相邻属性和被遮蔽的值',async()=>{
  const source=`<template><button @click="save(row)" :title="privateTitle"/></template>
<script setup lang="ts">
interface Order { /* privateNote */ total: number }
const row = 99876
const rate = ref<number>(43210)
function round(value:number) { privateLog(); return Math.round(value) }
function save(row:Order) { return round(row.total * rate.value) }
</script>`
  const start=source.indexOf('return round')
  const target=selectFunction(source,start,start+12,true)!
  await teach(target,'',async messages=>{
    const {sameFileHints,code}=JSON.parse(messages[1].content)
    assert.equal(sameFileHints.length,4)
    assert.match(sameFileHints.join('\n'),/interface Order[\s\S]*total: number/)
    assert.ok(sameFileHints.some((item:string)=>item.includes('round(value: number)')))
    assert.ok(sameFileHints.some((item:string)=>item.includes('rate = ref<number>')))
    assert.ok(sameFileHints.some((item:string)=>item.includes('@click="save(…)"')))
    assert.doesNotMatch(JSON.stringify(messages),/private|99876|43210|Math.round/)
    assert.equal(code,'7: function save(row:Order) { return round(row.total * rate.value) }')
    return JSON.stringify({summary:'计算',steps:[{line:7,text:'计算'}],concepts:[],example:{line:7,code:'save(row)',text:'示例'}})
  },signal)
})

test('选区依赖优先，超长类型整体跳过，参考最多四条且不超过 1000 字符',()=>{
  const source=`type Huge = {${'veryLongName: number;'.repeat(80)}}
const a=1,b=2,c=3,d=4,e=5
function f(input:Huge){return a+b+c+d+e}`
  const start=source.lastIndexOf('d+e')
  const {hints}=selectFunction(source,start,start+3)!
  assert.deepEqual(hints.slice(0,2),['d = 4','e = 5'])
  assert.equal(hints.length,4)
  assert.ok(JSON.stringify(hints).length<=1000)
  assert.doesNotMatch(hints.join(''),/Huge/)
})

test('讲解本地移除围栏和尾逗号，不改代码里的引号、反斜杠和逗号',async()=>{
  const target=selectFunction('function f(){return 1}',0,22)!
  let calls=0
  const code='request("GET", "C:\\demo")\nconst s = ",} ,]"'
  const reply={summary:'发请求',steps:[{line:1,text:'读取'}],concepts:[],example:{line:1,text:'例子',code}}
  const raw=JSON.stringify(reply).replace('}],"concepts"','},],"concepts"').slice(0,-1)+',}'
  const answer=await teach(target,'',async()=>{calls++;return '```json\n'+raw+'\n```'},signal)
  assert.deepEqual(answer,reply)
  assert.equal(calls,1)
})

test('未转义引号重新生成讲解，越界回复仍需通过校验，取消或网络异常不重试',async()=>{
  const target=selectFunction('function f(){return 1}',0,22)!
  const valid={summary:'请求',steps:[{line:1,text:'读取'}],concepts:[],example:{line:1,text:'示例',code:'request("GET")'}}
  for(const raw of ['{"summary":"request("GET")"}',JSON.stringify({...valid,steps:[{line:2,text:'越界'}]})]){
    let calls=0
    assert.deepEqual(await teach(target,'懂 JS',async messages=>{
      if(++calls===1)return raw
      assert.match(JSON.stringify(messages),/懂 JS/)
      assert.doesNotMatch(JSON.stringify(messages),/GET/)
      return JSON.stringify(valid)
    },signal),valid)
    assert.equal(calls,2)
  }
  const controller=new AbortController()
  let calls=0
  await assert.rejects(teach(target,'',async()=>{calls++;controller.abort();return '{'},controller.signal),{name:'AbortError'})
  await assert.rejects(teach(target,'',async()=>{calls++;throw Error('HTTP 502')},signal),/HTTP 502/)
  assert.equal(calls,2)
})

test('讲解拒绝越界跳转和工具请求，不扩展为项目搜索',async()=>{
  const source='const price = () => 1'
  const target=selectFunction(source,0,source.length)!
  for(const answer of [{action:'search',query:'price'},{summary:'价格',steps:[{line:1,text:'返回'}],concepts:[],example:{line:2,code:'price()',text:'越界'}}]){
    await assert.rejects(teach(target,'',async()=>JSON.stringify(answer),signal),/超出当前函数/)
  }
})
