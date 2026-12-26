import assert from 'node:assert/strict'
import test from 'node:test'
import {flowContext,functionRange} from '../src/flow-context'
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
    else showConfirm(items)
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
  assert.deepEqual(index.companionEvents('app',match),[{listenerLine:7,path:'app/Confirm.vue',line:3}])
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

test('动态监听和无法解析的导入不推测目标，函数读取按 Vue 原文件行号且拒绝同名歧义',async()=>{
  const listeners=['panel[key]','panel.choose'].map(expression=>({path:'app/View.vue',expression}))
  const rows=await flowContext(listeners,()=>undefined,async file=>files[file])
  assert.ok(rows.every(row=>row.path==='app/View.vue'))
  assert.deepEqual(functionRange('Button.vue',files['app/Button.vue'],'click'),{start:3,end:3})
  assert.equal(functionRange('all.ts',files['app/api.ts']+files['app/batch.ts'],'send'),undefined)
})
