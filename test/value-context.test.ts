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

test('循环分组和父级函数绑定能核对筛选条件，不串入同名脚本变量',async()=>{
  const files:Record<string,string>={
    'View.vue':`<script setup>
import Item from './Item.vue'
const group=ref(false)
function eligible(row){return row.stock>0}
const available=computed(()=>rows.filter(eligible))
const groups=computed(()=>[{visible:available.value.length>=3}])
</script><template>
<div v-for="group in groups"><Item v-for="row in rows" :enabled="eligible(row)" v-if="group.visible"/></div>
</template>`,
    'Item.vue':`<script setup>
const props=defineProps()
const disabled=computed(()=>!props.enabled)
</script><template><button :disabled="disabled"/></template>`
  }
  const index=new ProjectRelationIndex()
  for(const [path,text] of Object.entries(files))index.updateFile('',path,text)
  async function evidence(path:string,expression:string){
    const rows=await valueContext({path,expression,offset:files[path].lastIndexOf(expression)},(f,s)=>index.importPath('',f,s),async f=>files[f],undefined,(child,key)=>index.propSource('',child,key))
    return rows.find(x=>x.path==='View.vue')?.lines??[]
  }
  const display=await evidence('View.vue','group.visible')
  assert.ok([4,5,6].every(n=>display.includes(n))&&!display.includes(3))
  assert.ok((await evidence('Item.vue','disabled')).includes(4))
  index.updateFile('','View.vue',files['View.vue'].replace('row in rows','eligible in rows'))
  assert.equal(index.propSource('','Item.vue','enabled'),undefined)
})

test('写入反查调用守卫、生命周期和异常分流，不跟随同名局部函数',async()=>{
  const text=`const visible=ref(false)
function show(){visible.value=true}
function attempt(){
  if(alreadySeen()){return}
  remember()
  show()
}
function init(){attempt()}
onMounted(init)
function unrelated(show){show()}
function recover(){
  try{submit()}catch(e){
    if(cancelled(e)){return}
    visible.value=true
  }
}
visible.value`
  const [row]=await valueContext({path:'a.ts',expression:'visible',offset:text.lastIndexOf('visible')},()=>undefined,async()=>text)
  assert.deepEqual(row.writes.map(w=>w.line),[2,14])
  assert.ok([4,5,6,8,9,13].every(n=>row.lines.includes(n)))
  assert.ok(!row.lines.includes(10))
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

test('解构默认值、展开覆盖顺序、静态下标、Object.assign 和集合变更保留转换证据',async()=>{
  const text=`const base={busy:false}
const fallback=true
const {busy:locked=fallback}=base
const merged={...base,busy:true}
const over={busy:false,...{busy:true}}
const state=reactive({tags:[]})
const indexed=state['busy']
const shown=merged.busy
const picked=over.busy
state['busy']=true
state.busy=false
Object.assign(state,{busy:true})
state.tags.push('a')
state.tags=['b',...state.tags]
const names=state.tags`
  const trace=(needle:string,expr:string)=>valueContext({path:'src/a.ts',expression:expr,offset:text.indexOf(needle)},()=>undefined,async()=>text)
  const staticRows=(await valueContext({path:'src/a.ts',expression:'state',offset:text.indexOf("state['busy']=true")},()=>undefined,async()=>text))[0]
  assert.ok(staticRows.lines.includes(10)&&staticRows.lines.includes(11)&&staticRows.lines.includes(12))
  assert.ok(staticRows.transforms?.some(t=>t.label.includes('静态下标')))
  assert.ok(staticRows.transforms?.some(t=>t.label.includes('Object.assign')))
  const defaultRows=await trace('locked=fallback','locked')
  assert.ok(defaultRows.some(r=>r.transforms?.some(t=>t.label.includes('默认值'))))
  const mergedRows=(await trace('merged.busy','busy'))[0]
  assert.ok(mergedRows.lines.includes(4)&&!mergedRows.lines.includes(5))
  const overRows=(await trace('over.busy','busy'))[0]
  assert.ok(overRows.lines.includes(5)&&overRows.transforms?.some(t=>t.label.includes('展开覆盖')))
  const tagsRows=(await valueContext({path:'src/a.ts',expression:'tags',offset:text.indexOf('const names=state.tags')+12},()=>undefined,async()=>text))[0]
  assert.ok(tagsRows.writes.map(w=>w.line).includes(13)&&tagsRows.writes.map(w=>w.line).includes(14))
  assert.ok(tagsRows.transforms?.some(t=>t.label.includes('集合变更')))
})


test('filter/map 字段与条件、函数实参返回、间接 computed 和 toRef(s) 保持词法绑定',async()=>{
  const text=`const state=reactive({items:[],count:0})
state.count++
state.items.push({name:'a',active:true})
state.items[0].active=false
const names=computed(()=>state.items.filter(item=>item.active).map(item=>({label:item.name})))
const pick=(o)=>o.count
const result=pick(state)
const getter=()=>state.count
const doubled=computed(getter)
const view=toRef(state,'count')
view.value=3
const {count:alias}=toRefs(state)
alias.value=4`
  const trace=(needle:string,expr:string,delta=0)=>valueContext({path:'src/a.ts',expression:expr,offset:text.indexOf(needle)+delta},()=>undefined,async()=>text)
  const labels=await trace('const names=computed', 'names',6)
  const first=labels[0]
  assert.ok(first.lines.includes(3)&&first.lines.includes(4)&&first.lines.includes(5))
  assert.ok(first.transforms?.some(t=>t.label.includes('过滤条件')))
  assert.ok(first.transforms?.some(t=>t.label.includes('字段映射')))
  const result=await trace('const result=pick(state)','result',6)
  assert.ok(result[0].transforms?.some(t=>t.label.includes('函数')))
  assert.ok(result[0].lines.includes(1)&&result[0].lines.includes(2))
  const doubled=await trace('const doubled=computed(getter)','doubled',6)
  assert.ok(doubled[0].transforms?.some(t=>t.label.includes('间接 computed')))
  assert.ok(doubled[0].lines.includes(2))
  const view=await trace('view.value=3','view')
  assert.ok(view.some(r=>r.writes.some(w=>w.line===11)))
  assert.ok(view[0].transforms?.some(t=>t.label.includes('toRef')))
  assert.ok(view.some(r=>r.lines.includes(1)))
  assert.ok(view.some(r=>r.transforms?.some(t=>t.label.includes('toRef'))))
  const alias=await trace('alias.value=4','alias')
  assert.ok(alias.some(r=>r.writes.some(w=>w.line===13)))
  assert.ok(alias.some(r=>r.transforms?.some(t=>t.label.includes('toRefs'))))
})

test('watch 和 watchEffect 关联依赖、回调参数与触发位置',async()=>{
  const text=`const source=ref(0)
const mirrored=ref(0)
watch(source,v=>{mirrored.value=v})
watchEffect(()=>{document.title=String(source.value)})`
  const sourceRows=await valueContext({path:'src/a.ts',expression:'source',offset:text.indexOf('source=ref')},()=>undefined,async()=>text)
  assert.ok(sourceRows[0].transforms?.some(t=>t.label.includes('watch 监听')))
  assert.ok(sourceRows[0].transforms?.some(t=>t.label.includes('watchEffect')))
  const mirroredRows=await valueContext({path:'src/a.ts',expression:'mirrored',offset:text.indexOf('mirrored=ref')},()=>undefined,async()=>text)
  assert.ok(mirroredRows.some(r=>r.writes.some(w=>w.line===3)))
  assert.ok(mirroredRows.some(r=>r.transforms?.some(t=>t.label.includes('watch'))))
})

test('Pinia setup、options、state、action、storeToRefs 与持久化可追踪',async()=>{
  const sources:Record<string,string>={
    'app/Counter.vue':`<script setup lang="ts">
import {useCounter} from './setup'
import {useOptions} from './options'
import {storeToRefs} from 'pinia'
const store=useCounter()
const {count}=storeToRefs(store)
const state=useOptions()
store.count=5
count.value++
const total=state.total
</script>`,
    'app/setup.ts':`import {defineStore} from 'pinia'
export const useCounter=defineStore('counter',()=>{
  const count=ref(0)
  const doubled=computed(()=>count.value*2)
  function inc(){count.value++}
  return {count,doubled,inc}
},{persist:{paths:['count','doubled']}})`,
    'app/options.ts':`import {defineStore} from 'pinia'
export const useOptions=defineStore('options',{
  state:()=>({total:0,label:''}),
  getters:{doubled:(state)=>state.total*2},
  actions:{
    add(){this.total++},
    set(v){this.total=v}
  },
  persist:true
})`
  }
  const index=new ProjectRelationIndex()
  for(const [path,text] of Object.entries(sources))index.updateFile('app',path,text)
  const run=(path:string,needle:string,expr:string,delta=0)=>valueContext({path,expression:expr,offset:sources[path].indexOf(needle)+delta},(from,spec)=>index.importPath('app',from,spec),async p=>sources[p])
  const setupRows=await run('app/Counter.vue','const {count}=storeToRefs','count',8)
  const setupRow=setupRows.find(r=>r.path==='app/setup.ts')!
  assert.ok(setupRow.writes.some(w=>w.line===5))
  assert.ok(setupRow.transforms?.some(t=>t.label.includes('Pinia')))
  assert.ok(setupRows.find(r=>r.path==='app/Counter.vue')?.writes.some(w=>w.line===8))
  const optRows=await run('app/Counter.vue','const total=state.total','total',6)
  const opt=optRows.find(r=>r.path==='app/options.ts')!
  assert.ok(opt.writes.some(w=>w.line===6)&&opt.writes.some(w=>w.line===7))
  assert.ok(opt.transforms?.some(t=>t.label.includes('持久化')))
  assert.ok(opt.transforms?.some(t=>t.label.includes('action')))
})

test('模板直接引用经重导出的共享 ref，证据行保留在真实声明文件',async()=>{
  const view=`<script setup>import { busy } from './barrel'</script><template><button :disabled="busy"/></template>`
  const files:Record<string,string>={'View.vue':view,'barrel.ts':`export {active as busy} from './state'`,'state.ts':`\n\n\nexport const active=ref(false)\nfunction run(){active.value=true}`}
  const idx=new ProjectRelationIndex()
  for(const [path,text] of Object.entries(files))idx.updateFile('',path,text)
  const rows=await valueContext({path:'View.vue',offset:view.lastIndexOf('busy'),expression:'busy'},(from,spec)=>idx.importPath('',from,spec),async path=>files[path])
  assert.deepEqual(rows.find(r=>r.path==='state.ts')?.writes.map(w=>w.line),[5])
  for(const row of rows)assert.ok(row.lines.every(n=>n<=files[row.path].split('\n').length))
})

test('共享状态、请求参数与响应映射关联跨文件来源',async()=>{
  const sources:Record<string,string>={
    'app/View.vue':`<script setup lang="ts">
import {useList} from './api'
import {shared} from './shared'
const view=shared
const picked=view.count
async function open(){
  const labels=await useList({id:userId,page:1})
  return labels
}
shared.count=2
</script>`,
    'app/shared.ts':`export const shared=reactive({count:0})
export function bump(){shared.count++}`,
    'app/api.ts':`export function useList(params){
  return request({
    url:'/list',
    method:'post',
    params:{id:params.id,page:params.page}
  })
}`
  }
  const index=new ProjectRelationIndex()
  for(const [path,text] of Object.entries(sources))index.updateFile('app',path,text)
  const run=(needle:string,expr:string,delta=0)=>valueContext({path:'app/View.vue',expression:expr,offset:sources['app/View.vue'].indexOf(needle)+delta},(from,spec)=>index.importPath('app',from,spec),async p=>sources[p])
  const sharedRows=await run('const picked=view.count','picked',6)
  assert.ok(sharedRows.some(r=>r.path==='app/shared.ts'&&r.writes.some(w=>w.line===2)))
  assert.ok(sharedRows.some(r=>r.path==='app/View.vue'&&r.writes.some(w=>w.line===10)))
  assert.ok(sharedRows.some(r=>r.transforms?.some(t=>t.label.includes('共享状态'))))
  const requestRows=await run('return labels','labels',7)
  const api=requestRows.find(r=>r.path==='app/api.ts')!
  for(const n of [1,2,3,4,5])assert.ok(api.lines.includes(n),'缺少请求配置行 '+n)
  assert.ok(api.transforms?.some(t=>t.label.includes('请求参数')))
  assert.ok(api.transforms?.some(t=>t.label.includes('响应映射')))
})

test('inject 字符串沿 provider 返回的父脚本绑定追踪并保持隔离',async()=>{
  const parent=`const provided=ref(false)
function change(){provided.value=true}`
  const child=`const injected=inject('flag')
injected.value=false
const fallback=inject('missing',()=>true)`
  const rows=await valueContext({path:'app/Child.ts',expression:'injected',offset:child.indexOf('injected.value=false')},()=>undefined,async p=>p==='app/Parent.ts'?parent:child,undefined,undefined,(path,key)=>path==='app/Child.ts'&&key==='flag'?{path:'app/Parent.ts',line:1,expression:'provided'}:undefined)
  const p=rows.find(r=>r.path==='app/Parent.ts')!
  assert.ok(p.writes.some(w=>w.line===2))
  assert.ok(rows.find(r=>r.path==='app/Child.ts')?.transforms?.some(t=>t.label.includes('inject flag')))
  const unknown=await valueContext({path:'app/Child.ts',expression:'fallback',offset:child.indexOf('const fallback')+6},()=>undefined,async p=>p==='app/Parent.ts'?parent:child,undefined,undefined,()=>undefined)
  assert.ok(!unknown.some(r=>r.path==='app/Parent.vue'))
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
