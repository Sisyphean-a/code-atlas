import {test} from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {ProjectRelationIndex,packageRootForPath,vueEventAt} from '../src/project-index'

const parent=(value:string,specifier='@/components/Child.vue')=>[
  '<script setup lang="ts">',
  `import Child from '${specifier}'`,
  `const ${value} = 'parent'`,
  'function onSubmit() {}',
  '</script>',
  '<template>',
  `  <Child :amount="${value}" @submit="onSubmit" />`,
  '</template>'
].join('\n')
const child=[
  '<script setup lang="ts">',
  'const props = defineProps<{ amount: string }>()',
  "import {data} from '../services/map'",
  'const displayAmountText = computed(() => props.amount || data.amountText)',
  '</script>',
  '<template>{{ displayAmountText }}</template>'
].join('\n')
const mapping=[
  'export const data = {',
  '  amountText: formatAmount(),',
  '}',
  "post('/inpage/home', data)"
].join('\n')

function setup(){
  const index=new ProjectRelationIndex()
  index.updateFile('ec-20','ec-20/src/views/Parent.vue',parent('label'))
  index.updateFile('ec-20','ec-20/src/components/Child.vue',child)
  index.updateFile('ec-20','ec-20/src/services/map.ts',mapping)
  index.updateFile('ec-18','ec-18/src/views/Parent.vue',parent('otherLabel'))
  index.updateFile('ec-18','ec-18/src/components/Child.vue',child)
  index.updateFile('ec-18','ec-18/src/services/map.ts',mapping)
  return index
}

test('从 emit 精确定位第三个监听，反向按同一行的组件实例区分触发与声明',()=>{
  const index=new ProjectRelationIndex()
  const form=`<script setup lang="ts">
const send=defineEmits<{submit:[id:number];(e:'changeName'):void}>()
function handleConfirm(){send('submit', 1)}
</script>`
  const view=`<script setup>
import OrderForm from '@ui/OrderForm.vue'
import Other from './Other.vue'
</script>
<template><Other @submit="wrong"/><order-form @cancel="close" @change="update" @submit="saveOrder" v-on:change-name="rename" /></template>`
  const workspace=process.cwd()
  index.setMappings('app',{workspace,base:path.resolve('app'),hasBaseUrl:false,paths:new Map([['@ui/*',['missing/*','components/*']]])})
  const formPath='app/components/OrderForm.vue',viewPath='app/View.vue'
  index.updateFile('app',formPath,form)
  index.updateFile('app','app/Other.vue',`<script setup>defineEmits(['submit'])</script>`)
  index.updateFile('app',viewPath,view)
  function query(file:string,source:string,start:number){
    const target=vueEventAt(source,start)!
    return index.lookup('app',{path:file,line:source.slice(0,target.offset).split('\n').length,symbol:target.prop,event:target.event})
  }
  for(const start of [form.indexOf('submit'),form.lastIndexOf('submit'),form.lastIndexOf('send')]){
    const hits=query(formPath,form,start)
    assert.deepEqual(hits.map(h=>h.path),[viewPath])
    assert.equal(view.split('\n')[hits[0].line-1].slice(hits[0].column,hits[0].column+6),'submit')
    assert.match(hits[0].label,/saveOrder/)
  }
  assert.deepEqual(query(viewPath,view,view.lastIndexOf('submit')).map(h=>[h.path,h.line]),[[formPath,3],[formPath,2]])
  assert.deepEqual(query(viewPath,view,view.indexOf('submit')).map(h=>h.path),['app/Other.vue'])
  assert.deepEqual(query(viewPath,view,view.indexOf('change-name')).map(h=>h.line),[2])
  assert.match(index.lookup('app',{path:formPath,line:3,symbol:'handleConfirm'})[0].label,/saveOrder/)
  index.updateFile('app',viewPath,view.replace('@submit="saveOrder"',''))
  assert.deepEqual(query(formPath,form,form.lastIndexOf('submit')),[])
})

test('动态、遮蔽和非宏调用不建事件关系，路径别名不能跨包或误回退到默认 @/',()=>{
  const form=`<script setup>
const emit=defineEmits(['submit'])
function local(emit){emit('local')}
for(const emit of list)emit('loop')
emit(name)
</script>`
  for(const name of ['local\'','loop\'','emit(name)'])assert.equal(vueEventAt(form,form.indexOf(name)),undefined)
  const fake=`<script setup>import {defineEmits} from './fake';const send=defineEmits(['submit']);send('submit')</script>`
  assert.equal(vueEventAt(fake,fake.lastIndexOf('submit')),undefined)
  const index=setup(),workspace=process.cwd()
  index.updateFile('ec-20','ec-20/src/components/Child.vue',form)
  index.setMappings('ec-20',{workspace,base:workspace,hasBaseUrl:false,paths:new Map([['@/*',['ec-18/src/*']]])})
  const target=vueEventAt(form,form.indexOf('submit'))!
  assert.deepEqual(index.lookup('ec-20',{path:'ec-20/src/components/Child.vue',line:2,symbol:target.prop,event:target.event}),[])
})

test('关系索引提取组件 props、事件、属性赋值和接口且跨包严格隔离',()=>{
  const index=setup()
  const childMatches=index.lookup('ec-20',{path:'ec-20/src/components/Child.vue',line:5,symbol:'amount'})
  assert.ok(childMatches.some(match=>match.path==='ec-20/src/views/Parent.vue'&&match.line===7&&match.relation==='prop'&&match.label.includes('amount')))
  assert.ok(childMatches.some(match=>match.path==='ec-20/src/components/Child.vue'&&match.line===2&&match.relation==='propDecl'))
  assert.ok(childMatches.some(match=>match.path==='ec-20/src/views/Parent.vue'&&match.relation==='component'))
  assert.ok(childMatches.every(match=>match.path.startsWith('ec-20/')))
  assert.ok(!childMatches.some(match=>match.path.includes('ec-18')))

  const parentMatches=index.lookup('ec-20',{path:'ec-20/src/views/Parent.vue',line:7,symbol:'label'})
  assert.ok(parentMatches.some(match=>match.path==='ec-20/src/views/Parent.vue'&&match.line===3&&match.relation==='definition'))
  assert.ok(parentMatches.some(match=>match.path==='ec-20/src/views/Parent.vue'&&match.line===7&&match.relation==='prop'&&match.consumer===true&&match.label.includes('label')))
  assert.ok(parentMatches.every(match=>match.path.startsWith('ec-20/')))

  const fieldMatches=index.lookup('ec-20',{path:'ec-20/src/components/Child.vue',line:3,symbol:'amountText'})
  assert.ok(fieldMatches.some(match=>match.path==='ec-20/src/services/map.ts'&&match.line===2&&match.relation==='property'))
  assert.ok(fieldMatches.every(match=>match.path.startsWith('ec-20/')))

  const apiMatches=index.lookup('ec-20',{path:'ec-20/src/services/map.ts',line:4,symbol:'post'})
  assert.ok(apiMatches.some(match=>match.path==='ec-20/src/services/map.ts'&&match.line===4&&match.relation==='api'&&match.label.includes('/inpage/home')))
  assert.ok(apiMatches.every(match=>match.path.startsWith('ec-20/')))

  const otherPackage=index.lookup('ec-18',{path:'ec-18/src/views/Parent.vue',line:7,symbol:'otherLabel'})
  assert.ok(otherPackage.length>0)
  assert.ok(otherPackage.every(match=>match.path.startsWith('ec-18/')))
})

test('重命名导入只关联原导出，反查不把本地别名当成另一个导出',()=>{
  const index=new ProjectRelationIndex()
  index.updateFile('','order.ts','export function saveOrder() {}\nexport function submit() {}')
  index.updateFile('','view.ts',"import {submit as saveOrder} from './order'\nsaveOrder()")
  const hits=index.lookup('',{path:'view.ts',symbol:'saveOrder'})
  assert.deepEqual(hits.filter(h=>h.path==='order.ts').map(h=>h.line),[2])
  const consumers=(symbol:string)=>index.lookup('',{path:'order.ts',symbol}).filter(h=>h.relation==='import')
  assert.deepEqual(consumers('submit').map(h=>h.path),['view.ts'])
  assert.deepEqual(consumers('saveOrder'),[])
  index.updateFile('','order.ts','function saveOrder() {}\nconst send=()=>{}\nexport {send as submit, saveOrder as default}')
  assert.deepEqual(index.lookup('',{path:'view.ts',symbol:'saveOrder'}).filter(h=>h.path==='order.ts').map(h=>h.line),[2])
  assert.deepEqual(consumers('send').map(h=>h.path),['view.ts'])
  assert.deepEqual(consumers('saveOrder'),[])
})

test('无依赖的同名属性不推给模型，反向导入优先于依赖文件的属性',()=>{
  const index=new ProjectRelationIndex()
  index.updateFile('','order.ts',"import {data} from './map'\nexport const id=data.id")
  index.updateFile('','map.ts','export const data={id:1}')
  for(let i=0;i<12;i++)index.updateFile('',`noise${i}.ts`,'const row={id:0}')
  index.updateFile('','view.ts',"import {id} from './order'")
  const query={path:'order.ts',symbol:'id'}
  assert.deepEqual(index.lookup('',query).map(h=>h.path),['order.ts','view.ts','map.ts'])
  assert.ok(index.lookup('',{...query,limit:2}).some(h=>h.path==='view.ts'))
})

test('第四个短横线属性双向命中，不受默认展示数量影响',()=>{
  const index=new ProjectRelationIndex(),childPath='app/Child.vue'
  index.updateFile('app',childPath,'<script setup>defineProps<{orderId:number}>()</script>')
  index.updateFile('app','app/View.vue',`<script setup>import Child from './Child.vue'</script>
<template><Child :a="a" :b="b" :c="c" :order-id="row.id"/></template>`)
  const hits=index.lookup('app',{path:childPath,symbol:'orderId',limit:1})
  assert.match(hits[0].label,/order-id.*row.id/)
  assert.ok(index.lookup('app',{path:'app/View.vue',symbol:'order-id'}).some(h=>h.path===childPath&&h.relation==='propDecl'))
})

test('父文件候选不限条数，按静态绑定去重并保留待核实的导入',()=>{
  const index=new ProjectRelationIndex(),childPath='app/Child.vue'
  index.updateFile('app',childPath,'<script setup>defineProps<{orderId:number}>()</script>')
  index.updateFile('app','app/Other.vue','<template/>')
  const view=(name:string,tag:string,spec='./Child.vue')=>`<script setup>import ${name} from '${spec}'</script>
<template><${tag} :a="a" :b="b" :c="c" :order-id="row.id"/><${tag} :orderId="next"/></template>`
  const paths=Array.from({length:10},(_,i)=>`app/View${i}.vue`)
  for(const p of paths)index.updateFile('app',p,view('Child','Child'))
  index.updateFile('app','app/unknown.vue',view('orderItem','order-item','#ui/Child'))
  index.updateFile('app','app/lower.vue',view('child','child'))
  index.updateFile('app','app/wrong.vue',view('Child','Child','./Other.vue'))
  index.updateFile('app','app/missing.vue',view('Child','Other','#ui/Child'))
  index.updateFile('other','other/View.vue',view('Child','Child','#ui/Child'))
  index.updateFile('app','app/complex.vue',view('child','child').replace('row.id','row.id + 1').replace('"next"','"fn()"'))
  const parents=()=>index.parentFiles('app',childPath,'order-id').sort()
  assert.deepEqual(parents(),[...paths,'app/lower.vue','app/unknown.vue'].sort())
  assert.ok(!index.lookup('app',{path:childPath,symbol:'orderId',limit:100}).some(h=>h.path==='app/unknown.vue'))
  index.setMappings('app',{workspace:process.cwd(),base:path.resolve('app'),hasBaseUrl:false,paths:new Map([['#ui/Child',['Other.vue']]])})
  assert.deepEqual(index.parentFiles('app',childPath,'orderId').sort(),[...paths,'app/lower.vue'].sort())
  index.updateFile('app','app/unknown.vue',view('Child','Child').replace('order-id','other').replace('orderId','other'))
  index.removeFile('app','app/lower.vue')
  assert.deepEqual(parents(),paths)
  index.clear('app')
  assert.deepEqual(parents(),[])
})

test('包根匹配选择最长路径前缀',()=>{
  assert.equal(packageRootForPath(['','ec-20','ec-20/sub'],'ec-20/sub/src/a.ts'),'ec-20/sub')
  assert.equal(packageRootForPath(['','ec-20','ec-18'],'ec-18/src/a.ts'),'ec-18')
  assert.equal(packageRootForPath([''],'src/a.ts'),'')
})

test('跨包相对导入不会建立组件关系',()=>{
  const index=setup()
  index.updateFile('ec-20','ec-20/src/views/Cross.vue',parent('crossLabel','../../ec-18/src/components/Child.vue'))
  const matches=index.lookup('ec-18',{path:'ec-18/src/components/Child.vue',line:5,symbol:'amount'})
  assert.ok(!matches.some(match=>match.path==='ec-20/src/views/Cross.vue'))
  const wrongPackage=index.lookup('ec-20',{path:'ec-20/src/views/Cross.vue',line:7,symbol:'crossLabel'})
  assert.ok(wrongPackage.every(match=>match.path.startsWith('ec-20/')))
})

test('增量更新和删除只影响对应包的文件关系',()=>{
  const index=setup()
  index.updateFile('ec-20','ec-20/src/services/map.ts','export const data = {\n  otherField: 1,\n}')
  assert.ok(!index.lookup('ec-20',{path:'ec-20/src/components/Child.vue',line:3,symbol:'amountText'}).some(match=>match.path==='ec-20/src/services/map.ts'))
  assert.ok(index.lookup('ec-20',{path:'ec-20/src/components/Child.vue',line:3,symbol:'otherField'}).some(match=>match.path==='ec-20/src/services/map.ts'&&match.line===2))
  assert.ok(index.lookup('ec-18',{path:'ec-18/src/components/Child.vue',line:3,symbol:'amountText'}).some(match=>match.path==='ec-18/src/services/map.ts'))
  index.removeFile('ec-20','ec-20/src/services/map.ts')
  assert.ok(!index.lookup('ec-20',{path:'ec-20/src/components/Child.vue',line:3,symbol:'otherField'}).some(match=>match.path==='ec-20/src/services/map.ts'))
  assert.equal(index.count('ec-20'),2)
  assert.equal(index.count('ec-18'),3)
})

test('同名函数未触发事件时不按事件名寻找父监听，真实触发仍然定位',()=>{
  const index=new ProjectRelationIndex()
  const child=`<script setup lang="ts">
const emit=defineEmits(['submit'])
function submit(){}
function confirm(){emit('submit')}
</script>`
  index.updateFile('app','app/Child.vue',child)
  index.updateFile('app','app/View.vue',`<script setup>import Child from './Child.vue'</script><template><Child @submit="onSubmit"/></template>`)
  const quiet=index.lookup('app',{path:'app/Child.vue',symbol:'submit'})
  assert.ok(!quiet.some(match=>match.path==='app/View.vue'&&match.relation==='event'))
  assert.ok(index.lookup('app',{path:'app/Child.vue',symbol:'confirm'}).some(match=>match.path==='app/View.vue'&&match.listener==='onSubmit'&&match.consumer===true))
})

test('interface/type 宏与可解析导入类型声明 props 和 events',()=>{
  const index=new ProjectRelationIndex(),childPath='app/Child.vue',typesPath='app/contracts.ts'
  index.updateFile('app',childPath,`<script setup lang="ts">
import type {Props,Emits} from './contracts'
const props=defineProps<Props>()
const emit=defineEmits<Emits>()
function send(){emit('save')}
</script>`)
  index.updateFile('app',typesPath,`export interface Props { orderId:string }
export type Emits = { (e:'save'):void }`)
  index.updateFile('app','app/View.vue',`<script setup>import Child from './Child.vue'</script><template><Child :order-id="row.id" @save="persist"/></template>`)
  const hits=index.lookup('app',{path:childPath,symbol:'orderId'})
  assert.ok(hits.some(match=>match.path===typesPath&&match.relation==='propDecl'))
  assert.ok(hits.some(match=>match.path==='app/View.vue'&&match.relation==='prop'&&match.label.includes('order-id')))
  assert.ok(index.lookup('app',{path:childPath,symbol:'send'}).some(match=>match.path==='app/View.vue'&&match.listener==='persist'))
  index.updateFile('app',typesPath,`export interface Props { orderId:string; title:string }
export type Emits = { (e:'save'):void; (e:'close'):void }`)
  assert.ok(index.lookup('app',{path:childPath,symbol:'title'}).some(match=>match.path===typesPath&&match.relation==='propDecl'))
})

test('v-model:title 和 defineModel 生成属性与更新事件，动态参数不建立静态关系',()=>{
  const index=new ProjectRelationIndex(),childPath='app/Child.vue'
  const child=`<script setup lang="ts">
const title=defineModel<string>('title')
const value=defineModel()
</script>`
  index.updateFile('app',childPath,child)
  index.updateFile('app','app/View.vue',`<script setup>import Child from './Child.vue'</script>
<template><Child v-model:title="title" v-model:[field]="value"/></template>`)
  const titleHits=index.lookup('app',{path:childPath,symbol:'title'})
  assert.ok(titleHits.some(match=>match.path==='app/View.vue'&&match.relation==='prop'&&match.label.includes('title')))
  assert.ok(titleHits.some(match=>match.path===childPath&&match.relation==='propDecl'))
  assert.ok(index.parentFiles('app',childPath,'title').includes('app/View.vue'))
  assert.ok(!index.lookup('app',{path:childPath,symbol:'modelValue'}).some(match=>match.path==='app/View.vue'&&match.label.includes('modelValue')))
  assert.equal(vueEventAt(child,child.indexOf("'title'")+1)?.prop,'update:title')
  const dynamic=`<script setup>import Child from './Child.vue'</script>
<template><Child v-model:[field]="value" :[prop]="value" @[event]="handler"/></template>`
  index.updateFile('app','app/Dynamic.vue',dynamic)
  assert.equal(vueEventAt(dynamic,dynamic.indexOf('[event]')),undefined)
  const target=vueEventAt(child,child.indexOf("'title'")+1)!
  assert.ok(index.lookup('app',{path:childPath,line:2,symbol:target.prop,event:target.event}).some(match=>match.path==='app/View.vue'))
})

test('接口识别排除 router/image 并识别 request({url})',()=>{
  const index=new ProjectRelationIndex(),file='app/api.ts'
  index.updateFile('app',file,`router.push('/admin')
image('/banner.png')
request({url:'/api/orders'})
request('/api/list')`)
  const apis=index.lookup('app',{path:file,symbol:'request',limit:20}).filter(match=>match.relation==='api')
  assert.ok(apis.some(match=>match.label.includes('/api/orders')))
  assert.ok(apis.some(match=>match.label.includes('/api/list')))
  assert.ok(!apis.some(match=>match.label.includes('/admin')||match.label.includes('/banner')))
})

test('插槽作用域传值与组件标签双向 lookup 关联父子文件',()=>{
  const index=new ProjectRelationIndex(),childPath='app/Child.vue'
  index.updateFile('app',childPath,`<script setup lang="ts">
const current=row.value
</script><template><slot name="item" :entry="current" :label="current.name"/></template>`)
  index.updateFile('app','app/View.vue',`<script setup lang="ts">import Child from './Child.vue'</script>
<template><Child><template #item="{ entry }">{{ entry.name }}</template></Child></template>`)
  const childHits=index.lookup('app',{path:childPath,symbol:'entry'})
  assert.ok(childHits.some(match=>match.path==='app/View.vue'&&match.relation==='slotProp'&&match.consumer===true&&match.label.includes('entry')))
  const valueHits=index.lookup('app',{path:childPath,symbol:'current'})
  assert.ok(valueHits.some(match=>match.path===childPath&&match.relation==='slotProp'&&match.label.includes('entry')))
  const parentHits=index.lookup('app',{path:'app/View.vue',symbol:'entry'})
  assert.ok(parentHits.some(match=>match.path===childPath&&match.relation==='slotProp'&&match.label.includes('entry')))
  assert.ok(parentHits.some(match=>match.path==='app/View.vue'&&match.relation==='slotProp'&&match.consumer===true))
  assert.ok(index.lookup('app',{path:'app/View.vue',symbol:'Child'}).some(match=>match.path===childPath&&match.relation==='component'))
})

test('provide/inject 只返回唯一祖先的静态 provider',()=>{
  const index=new ProjectRelationIndex()
  index.updateFile('app','app/Grand.vue',`<script setup lang="ts">
import {provide} from 'vue'
import Parent from './Parent.vue'
provide('theme', 'dark')
if(cond) provide('ignored', 'x')
</script><template><Parent/></template>`)
  index.updateFile('app','app/Parent.vue',`<script setup lang="ts">
import Child from './Child.vue'
</script><template><Child/></template>`)
  index.updateFile('app','app/Child.vue',`<script setup lang="ts">
const value=inject('theme')
</script>`)
  index.updateFile('app','app/Other.vue',`<script setup lang="ts">import {provide} from 'vue';provide('theme','other')</script>`)
  assert.deepEqual(index.provider('app','app/Child.vue','theme'),{path:'app/Grand.vue',line:4,expression:"'dark'"})
  assert.equal(index.provider('app','app/Child.vue','ignored'),undefined)
  assert.equal(index.provider('app','app/Child.vue','missing'),undefined)
  index.updateFile('app','app/Parent.vue',`<script setup lang="ts">
import {provide} from 'vue'
import Child from './Child.vue'
provide('theme', theme)
</script><template><Child/></template>`)
  assert.equal(index.provider('app','app/Child.vue','theme'),undefined)
})
