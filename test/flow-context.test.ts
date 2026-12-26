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
  const snippets=rows.flatMap(r=>r.lines.map(n=>files[r.path].split('\n')[n-1])).join('\n')
  for(const expected of ['options.single','showConfirm','options.many','single: api.send','many: api.batch.send','postOne','postMany'])assert.ok(snippets.includes(expected),expected)
  assert.doesNotMatch(snippets,/wrong/)
})

test('动态监听和无法解析的导入不推测目标，函数读取按 Vue 原文件行号且拒绝同名歧义',async()=>{
  const listeners=['panel[key]','panel.choose'].map(expression=>({path:'app/View.vue',expression}))
  const rows=await flowContext(listeners,()=>undefined,async file=>files[file])
  assert.ok(rows.every(row=>row.path==='app/View.vue'))
  assert.deepEqual(functionRange('Button.vue',files['app/Button.vue'],'click'),{start:3,end:3})
  assert.equal(functionRange('all.ts',files['app/api.ts']+files['app/batch.ts'],'send'),undefined)
})
