import assert from 'node:assert/strict'
import test from 'node:test'
import {flowContext,functionRange,handlerContext} from '../src/flow-context'
import {ProjectRelationIndex} from '../src/project-index'

const files:Record<string,string>={
  'app/Button.vue':`<script setup lang="ts">
const emit=defineEmits(['save'])
function click(){emit('save')}
</script><template><button @click="click"/></template>`,
  'app/View.vue':`<script setup lang="ts">
import Button from './Button.vue'
import { usePage } from './page'
const { actions: panel } = usePage()
</script><template><Button @save="panel.choose"/></template>`,
  'app/page.ts':`import { useActions as setup } from './actions'
import { useApi } from './api'
export function usePage(){
  const api=useApi()
  const actions=setup({
    single: api.send,
    many: api.batch.send
  })
  return {actions}
}`,
  'app/actions.ts':`export function useActions(options){
  function choose(items){
    if(items.length===1)options.single(items)
    else showConfirm(items,confirm)
  }
  function confirm(items){options.many(items)}
  return {choose,confirm}
}`,
  'app/api.ts':`import { useBatch } from './batch'
export function useApi(){
  const batch=useBatch()
  function send(){postOne()}
  return {batch,send}
}`,
  'app/batch.ts':`export function useBatch(){
  function send(){postMany()}
  return {send}
}`,
  'app/unrelated.ts':`export function send(){wrong()}`
}

test('点击经真实父监听、解构别名和注入回调预取单项及确认分支，不按同名符号拼接',async()=>{
  const index=new ProjectRelationIndex()
  for(const [file,text] of Object.entries(files))index.updateFile('app',file,text)
  const matches=index.lookup('app',{path:'app/Button.vue',line:4,symbol:'click'})
  const listeners=matches.flatMap(m=>m.listener?[{path:m.path,expression:m.listener}]:[])
  const rows=await flowContext(listeners,(from,spec)=>index.importPath('app',from,spec),async file=>files[file])
  assert.deepEqual(rows.find(r=>r.path==='app/actions.ts')?.forks,[[3,4]])
  const snippets=rows.flatMap(r=>r.lines.map(n=>files[r.path].split('\n')[n-1])).join('\n')
  for(const expected of ['options.single','showConfirm','options.many','single: api.send','many: api.batch.send','postOne','postMany'])assert.ok(snippets.includes(expected),expected)
  assert.doesNotMatch(snippets,/wrong/)
})

test('二次确认候选按同一接收对象、事件名与组件导入定位，不把声明或其他入口当成触发',()=>{
  const index=new ProjectRelationIndex()
  for(const name of ['Button','Confirm','Other'])index.updateFile('app','app/'+name+'.vue',files['app/Button.vue'])
  index.updateFile('app','app/View.vue',`<script setup lang="ts">
import Button from './Button.vue'
import Confirm from './Confirm.vue'
import Other from './Other.vue'
</script><template>
<Button @save="panel.choose"/>
<Confirm @save="panel.confirm"/>
<Other @save="other.confirm"/>
<Other @save="panel.choose"/>
<Missing @save="panel.confirm"/>
</template>`)
  const match=index.lookup('app',{path:'app/Button.vue',line:4,symbol:'click'}).find(m=>m.listener==='panel.choose')!
  assert.deepEqual(index.companionEvents('app',match),[{listenerLine:7,expression:'panel.confirm',path:'app/Confirm.vue',line:3}])
})

test('长流程中重复调用不挤掉末尾条件、请求和跨行跳转目标',async()=>{
  const source=`<script setup lang="ts">
async function save(){
${'  tick()\n'.repeat(130)}
  switch (mode){
    case 'draft':
      await storeDraft()
      return
    default:
      await submit()
      router.replace({
        path: '/done'
      })
  }
}
</script>`
  const [view]=await flowContext([{path:'app/View.vue',expression:'save'}],()=>undefined,async()=>source)
  const snippet=view.lines.map(n=>source.split('\n')[n-1]).join('\n')
  assert.ok(view.lines.length<=120)
  for(const expected of ['switch (mode)',"case 'draft'",'storeDraft()', 'default:', 'submit()',"path: '/done'"])assert.ok(snippet.includes(expected),expected)
})

test('短事件首轮保留完整函数、真实依赖、互斥动作和退出点，不引入同名遮蔽变量',()=>{
  const source=`<script setup>
const locked=ref(false)
const disabled=computed(()=>locked.value)
const choice=ref('unrelated')
function toggle(choice){
  if(disabled.value)return
  if(choice) remove()
  else insert()
}
</script>`
  const result=handlerContext('Card.vue',source,'toggle')!
  assert.deepEqual(result.handler,[5,9])
  assert.deepEqual(result.lines,[2,3,5,6,7,8,9])
  assert.deepEqual(result.forks,[[7,8]])
  assert.deepEqual(result.exits,[6])
})

test('直接导入的短守卫只沿实际绑定取证，形参遮蔽时不选同名导入',async()=>{
  const source=`import {valid as check} from './guard'
function save(){
  if(!check())return
  send()
}`
  const lookup=(text:string)=>flowContext([{path:'view.ts',expression:'save'}],()=> 'guard.ts',async path=>path==='view.ts'?text:'export function valid(){return ready}')
  assert.ok((await lookup(source)).some(r=>r.path==='guard.ts'))
  assert.ok(!(await lookup(source.replace('save()','save(check)'))).some(r=>r.path==='guard.ts'))
  const reserved=Array.from({length:7},(_,i)=>i+'.vue')
  const rows=await flowContext([{path:'view.ts',expression:'save'}],()=> 'guard.ts',async path=>path==='view.ts'?source:'export function valid(){return ready}',reserved)
  assert.ok(!rows.some(r=>r.path==='guard.ts'),'不能挤掉二次触发的预留位置')
})

test('首轮区分提前退出和路由落点，保留异常处理，不把普通数组 push 识别成跳转',async()=>{
  const source=`async function submit(){
  if(busy)return
  try{
    const quote=await getQuote()
    if(!quote){
      await options.router.replace({
        path:'/blocked'
      })
      return
    }
    historyLog.push('/other')
    return router.push('/done')
  }catch(err){
    report(err)
  }
}`
  const [row]=await flowContext([{path:'save.ts',expression:'submit'}],()=>undefined,async()=>source)
  assert.deepEqual(row.jumps,[{line:6,target:'/blocked'},{line:12,target:'/done'}])
  assert.ok(row.exits.includes(2)&&row.exits.includes(9)&&row.exits.includes(13))
})

test('动态监听和无法解析的导入不推测目标，函数读取按 Vue 原文件行号且拒绝同名歧义',async()=>{
  const listeners=['panel[key]','panel.choose'].map(expression=>({path:'app/View.vue',expression}))
  const rows=await flowContext(listeners,()=>undefined,async file=>files[file])
  assert.ok(rows.every(row=>row.path==='app/View.vue'))
  assert.deepEqual(functionRange('Button.vue',files['app/Button.vue'],'click'),{start:3,end:3})
  assert.equal(functionRange('all.ts',files['app/api.ts']+files['app/batch.ts'],'send'),undefined)
})

test('普通函数、箭头、类方法及默认导入与重导出别名统一解析，支持内联监听带参数和解构',async()=>{
  const mods:Record<string,string>={
    'm/base.ts':`export function perform(){ firstStep() }\nexport default async function entry(){ secondStep() }`,
    'm/reexport.ts':`export { perform as alias } from './base'\nexport { default } from './base'`,
    'm/page.ts':`export function usePage(){ return { nested: { save: performSave } } }\nfunction performSave(){ saved() }`,
    'm/view.ts':`import handler, { alias as renamed } from './reexport'\nimport { default as named } from './base'\nimport { usePage } from './page'\nconst { nested: { save } } = usePage()\nexport function go(){ renamed(); handler(); named(); save() }`
  }
  const rows=await flowContext([
    {path:'m/view.ts',expression:'renamed(item)'},
    {path:'m/view.ts',expression:'handler()'},
    {path:'m/view.ts',expression:'save(item)'}
  ],(from,spec)=>spec==='./reexport'?'m/reexport.ts':spec==='./base'?'m/base.ts':spec==='./page'?'m/page.ts':undefined,async file=>mods[file])
  const base=rows.find(r=>r.path==='m/base.ts')!
  assert.ok(base.lines.includes(1)&&base.lines.includes(2))
  const page=rows.find(r=>r.path==='m/page.ts')!
  assert.ok(page.lines.includes(1)&&page.lines.includes(2))
  const context=handlerContext('m/base.ts',mods['m/base.ts'],'entry')!
  assert.deepEqual(context.handler,[2,2])
})

test('类方法与箭头处理函数保留控制流和词法身份，成员参数遮蔽不跟顶层工厂',async()=>{
  const source=`import { useApi } from './api'
class Controller {
  submit(useApi){
    if(!ready)return
    const { send } = useApi()
    send()
  }
  async confirm(){
    await this.submit(useApi)
  }
}
export const controller=new Controller()
export const arrow=async()=>{ if(ok) return; submit() }
`.replace("import { useApi } from './api'\n",'')
  const files2:Record<string,string>={
    'c/api.ts':`export function useApi(){ return { send(){ realSend() } } }`,
    'c/controller.ts':source,
    'c/view.ts':`import { controller, arrow } from './controller'\ncontroller.confirm()\narrow()`
  }
  const rows=await flowContext([{path:'c/view.ts',expression:'controller.confirm'}],(from,spec)=>spec==='./api'?'c/api.ts':spec==='./controller'?'c/controller.ts':undefined,async f=>files2[f])
  assert.ok(rows.some(r=>r.path==='c/controller.ts'&&r.lines.includes(4)))
  assert.ok(!rows.some(r=>r.path==='c/api.ts'),'参数 useApi 遮蔽顶层导入，不能跨文件跟踪')
  const cls=handlerContext('c/controller.ts',source,'confirm')!
  assert.deepEqual(cls.handler,[7,9])
  assert.ok(cls.lines.includes(8))
  const arrow=handlerContext('c/controller.ts',source,'arrow')!
  assert.deepEqual(arrow.handler,[12,12])
  assert.ok(arrow.controls?.some(c=>c.label.includes('条件')))
})

test('注入回调只跟真实路径和可确认二次操作，不混入无关返回方法或遮蔽参数',async()=>{
  const files3:Record<string,string>={
    'i/actions.ts':`export function useActions(options){
  function choose(){ openDialog(confirm); options.single(); log('unrelated') }
  function confirm(){ options.many() }
  function unrelated(){ options.noise() }
  return { choose, confirm, unrelated }
}`,
    'i/shadow.ts':`export function useShadow(options){
  function choose(options){ options.ghost() }
  return { choose }
}`,
    'i/page.ts':`import { useActions as setup } from './actions'
import { useShadow } from './shadow'
import { useApi } from './api'
export function usePage(){
  const api=useApi()
  const actions=setup({
    single: api.send,
    many: api.batch,
    noise: api.noise
  })
  const shadowed=useShadow({
    ghost: api.noise
  })
  return { actions, shadowed }
}`,
    'i/view.ts':`import { usePage } from './page'
const { actions: { choose: panelChoose }, shadowed: { choose: shadowChoose } } = usePage()`,
    'i/api.ts':`export function useApi(){ return { batch: postBatch, send: postOne, noise: postNoise } }\nfunction postOne(){ one() }\nfunction postBatch(){ batch() }\nfunction postNoise(){ noise() }`
  }
  const rows=await flowContext([{path:'i/view.ts',expression:'panelChoose'},{path:'i/view.ts',expression:'shadowChoose'}],(from,spec)=>spec==='./actions'?'i/actions.ts':spec==='./shadow'?'i/shadow.ts':spec==='./api'?'i/api.ts':spec==='./page'?'i/page.ts':undefined,async f=>files3[f])
  const text=rows.flatMap(r=>r.lines.map(n=>files3[r.path]?.split('\n')[n-1]??'')).join('\n')
  assert.ok(text.includes('options.single'))
  assert.ok(text.includes('postOne')&&text.includes('postBatch'),'保留可确认的二次操作')
  assert.ok(text.includes('options.ghost()'),'选中的处理函数本身仍可核对')
  assert.ok(!text.includes('options.noise')&&!text.includes('ghost: api.noise')&&!text.includes('function postNoise'),text)
})

test('异步与回调传递统一：await、Promise.all、then/catch 与传入回调均沿真实目标预取',async()=>{
  const files4:Record<string,string>={
    'a/api.ts':`export function load(){ loading() }\nexport function notify(){ notifying() }\nexport function ok(){ success() }\nexport function fail(){ failure() }\nexport function after(){ done() }`,
    'a/run.ts':`import { load, notify, ok, fail, after } from './api'
export async function start(){
  schedule(async () => {
    await load()
    await Promise.all([load(), notify()])
    notify().then(ok).catch(fail)
    after()
  })
}
function schedule(task){ task() }`
  }
  const rows=await flowContext([{path:'a/run.ts',expression:'start'}],(from,spec)=>spec==='./api'?'a/api.ts':undefined,async f=>files4[f])
  const api=rows.find(r=>r.path==='a/api.ts')!
  assert.ok(api.lines.includes(1)&&api.lines.includes(2),'应预取异步与回调目标')
  const run=rows.find(r=>r.path==='a/run.ts')!
  assert.ok(run.lines.includes(1)&&run.lines.includes(5))
})

test('控制流覆盖条件、switch、三元、循环跳出继续、异常收尾、并行和异步回调，并给出不误认必经的 controls',async()=>{
  const source=`async function submit(mode, items, busy){
  if(busy) return
  const label = mode === 'a'
    ? first()
    : second()
  switch (mode){
    case 'x':
      runX()
      break
    default:
      runY()
  }
  for(const item of items){
    if(!item) continue
    if(item.done) break
    await handle(item)
  }
  try{
    await Promise.all([loadA(), loadB()])
    loadC().then(ok).catch(fail)
  }catch(err){
    report(err)
    return
  }finally{
    cleanup()
  }
  router.push('/done')
}`
  const [row]=await flowContext([{path:'a/save.ts',expression:'submit'}],()=>undefined,async()=>source)
  const labels=row.controls?.map(c=>c.label)??[]
  for(const expected of ['条件','汇合','循环','继续循环','跳出循环','提前退出','异常处理','异常收尾','并行','异步回调','异常回调','路由跳转'])
    assert.ok(labels.some(label=>label.includes(expected)),expected)
  assert.ok(labels.every(label=>!label.includes('必经')))
  assert.ok(row.forks.some(([a,b])=>source.split('\n')[a-1].includes('runX')&&source.split('\n')[b-1].includes('runY')))
  assert.ok(row.forks.some(([a,b])=>source.split('\n')[a-1].includes('first')&&source.split('\n')[b-1].includes('second')))
  assert.ok(row.exits.some(n=>source.split('\n')[n-1].includes('if(busy)')))
  assert.ok(row.exits.some(n=>source.split('\n')[n-1].includes('catch')))
  assert.deepEqual(row.jumps,row.jumps.filter(j=>j.target==='/done'))
  assert.ok(row.jumps.length===1)
  for(const c of row.controls??[])assert.ok(row.lines.includes(c.line))
  const handler=handlerContext('a/save.ts',source,'submit')!
  assert.ok(handler.controls?.some(c=>c.label.includes('并行')))
})

test('路由包装解析静态目标，Vue 生命周期触发回调',async()=>{
  const nav=`function go(to){ router.replace({ path: to }) }
function leave(){ go('/cancel') }
function save(ok){
  if(ok) go('/done')
  else leave()
}`
  const [navRow]=await flowContext([{path:'n/nav.ts',expression:'save'}],()=>undefined,async()=>nav)
  assert.deepEqual(new Set(navRow.jumps.map(j=>j.target)),new Set(['/done','/cancel']))
  const vue=`<script setup lang="ts">
import { onMounted } from 'vue'
function init(){
  if(ready) load()
}
onMounted(async () => {
  await init()
})
</script>`
  const [row]=await flowContext([{path:'n/View.vue',expression:'onMounted'}],()=>undefined,async()=>vue)
  const lines=row.lines.map(n=>vue.split('\n')[n-1]).join('\n')
  assert.ok(lines.includes('onMounted')&&lines.includes('init()')&&lines.includes('load()'))
  assert.ok(row.controls?.some(c=>c.label.includes('生命周期')))
})
