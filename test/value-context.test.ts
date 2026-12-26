import test from 'node:test'
import assert from 'node:assert/strict'
import {valueContext} from '../src/value-context'
import {ProjectRelationIndex} from '../src/project-index'

const files:Record<string,string>={
  'app/Parent.vue':`<script setup lang="ts">
import {usePage as create} from './page'
import Child from './Child.vue'
const {busy:locked}=create()
</script>
<template><Child :busy="locked"/></template>`,
  'app/Child.vue':`<script setup lang="ts">
const props=defineProps<{busy:boolean}>()
const disabled=computed(()=>props.busy || !items.length)
</script><template><button :disabled="disabled"/></template>`,
  'app/page.ts':`import {useTask} from './task'
import {useTask as second} from './other'
export function usePage(){
  const one=useTask()
  const many=second()
  const active=computed(()=>one.running.value || many.running.value)
  return {busy:active}
}`,
  'app/task.ts':`export function useTask(){
  const running=ref(false)
  function run(){
    running.value=true
    try{save()}finally{
      running.value=false
    }
  }
  function unrelated(running){running.value=true}
  onUnmounted(()=>{running.value=false})
  return {running}
}`,
  'app/other.ts':`export function useTask(){
  const state=reactive({busy:false,visible:false})
  const running=computed(()=>state.busy)
  function run(){
    state.visible=true
    state.busy=true
    state.busy=false
  }
  return {running}
}`
}

test('父组件传值经解构、工厂重命名和布尔依赖到达两组写入，不串同名参数或其他属性',async()=>{
  const index=new ProjectRelationIndex()
  for(const [path,text] of Object.entries(files))index.updateFile('app',path,text)
  const path='app/Parent.vue'
  const result=await valueContext({path,expression:'locked',offset:files[path].lastIndexOf('locked')},(from,spec)=>index.importPath('app',from,spec),async p=>files[p],{path:'app/Child.vue',prop:'busy'})
  const writes=(name:string)=>result.find(r=>r.path===name)?.writes.map(w=>w.line)
  assert.deepEqual(writes('app/task.ts'),[4,6,10])
  assert.deepEqual(writes('app/other.ts'),[6,7])
  assert.ok(result.find(r=>r.path==='app/page.ts')?.lines.includes(6))
  assert.ok(result.find(r=>r.path==='app/Child.vue')?.lines.includes(3))
})

test('从子组件 computed 的 props 追到唯一父级；新增第二处绑定后不混合两条来源',async()=>{
  const index=new ProjectRelationIndex(),path='app/Child.vue'
  for(const [file,text] of Object.entries(files))index.updateFile('app',file,text)
  const collect=()=>valueContext({path,expression:'disabled',offset:files[path].lastIndexOf('disabled')},(from,spec)=>index.importPath('app',from,spec),async p=>files[p],undefined,(child,prop)=>index.propSource('app',child,prop))
  assert.equal((await collect()).flatMap(r=>r.writes).length,5)
  index.updateFile('app','app/Unrelated.vue',files['app/Parent.vue'].replace('./Child.vue','./Missing.vue'))
  assert.equal((await collect()).flatMap(r=>r.writes).length,5)
  index.updateFile('app','app/Second.vue',files['app/Parent.vue'])
  assert.deepEqual((await collect()).map(r=>r.path),[path])
})

test('模板点选属性名时保留所属对象，不能把同名变量或列表内局部别名作为来源',async()=>{
  const text=`<script setup>
const busy=ref(false)
const task=reactive({busy:false, other:false})
busy.value=true
task.other=true
task.busy=true
</script><template>
<button :disabled="task.busy"/>
<button v-for="task in tasks" :disabled="task.busy"/>
</template>`
  const trace=(offset:number)=>valueContext({path:'a.vue',expression:'busy',offset},()=>undefined,async()=>text)
  assert.deepEqual((await trace(text.indexOf('busy"')))[0].writes.map(w=>w.line),[6])
  assert.deepEqual(await trace(text.lastIndexOf('busy"')),[])
})

test('模板解包组合函数返回的 shallowRef：整体赋值追到请求，其他字段和嵌套普通 value 不混入',async()=>{
  const sources:Record<string,string>={
    'app/View.vue':`<script setup lang="ts">
import {usePanel} from './panel'
const {state:dialog}=usePanel()
</script><template><Popup :products="dialog.products"/></template>`,
    'app/panel.ts':`import {shallowRef as box} from 'vue'
import {load as fetchList} from './api'
export function usePanel(){
  const state=box()
  async function open(){
    const {list:items}=await fetchList()
    if(!items.length) return
    state.value={products:items, debug:other}
  }
  function change(){
    state.value.title='unrelated'
    state.value.products=[]
  }
  return {state}
}`,
    'app/api.ts':`export function load(){
  return request({
    url:'/list'
  })
}
export function other(){return request('/other')}`
  }
  const index=new ProjectRelationIndex(),path='app/View.vue'
  for(const [file,text] of Object.entries(sources))index.updateFile('app',file,text)
  const collect=()=>valueContext({path,expression:'dialog.products',offset:sources[path].lastIndexOf('products')},(from,spec)=>index.importPath('app',from,spec),async p=>sources[p])
  const rows=await collect(),panel=rows.find(r=>r.path==='app/panel.ts')!
  assert.deepEqual(panel.writes.map(w=>w.line),[8,12])
  for(const n of [5,6,7])assert.ok(panel.lines.includes(n),'缺少函数、请求或守卫 '+n)
  const api=rows.find(r=>r.path==='app/api.ts')!
  assert.ok(api.lines.includes(3)&&!api.lines.includes(6))
  sources['app/panel.ts']=sources['app/panel.ts'].replace("from 'vue'","from './unrelated'")
  assert.deepEqual((await collect()).flatMap(r=>r.writes),[])
})

test('同一 prop 的多个提前返回保留各自所属函数',async()=>{
  const parent='<script setup>const busy=ref(false)</script><template><Child :busy="busy"/></template>'
  const child=`<script setup>
const props=defineProps()
function toggle(){
  if(props.busy)return
}
function close(){
  if(props.busy)return
}
</script>`
  const result=await valueContext({path:'A.vue',expression:'busy',offset:parent.lastIndexOf('busy')},()=>undefined,async p=>p==='A.vue'?parent:child,{path:'B.vue',prop:'busy'})
  const lines=result.find(r=>r.path==='B.vue')!.lines
  for(const n of [3,4,6,7])assert.ok(lines.includes(n))
})

test('TS 从实际选中的词法绑定出发，循环依赖不无限展开，动态属性和无法解析的导入不猜测',async()=>{
  const text=`import {make} from './missing'
const task=make()
const a=computed(()=>b.value)
const b=computed(()=>a.value)
const busy=ref(false)
busy.value=true
function f(){
  const busy=ref(false)
  busy.value=false
  return busy.value || task[key] || a.value
}`
  const trace=(expr:string)=>valueContext({path:'src/main.ts',expression:expr,offset:text.lastIndexOf(expr)},()=>undefined,async()=>text)
  assert.deepEqual((await trace('busy'))[0].writes.map(w=>w.line),[9])
  assert.deepEqual((await trace('a.value'))[0].lines,[3,4])
  assert.ok((await trace('task')).every(r=>!r.writes.length))
})
