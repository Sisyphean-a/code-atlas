import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {ProjectRelationIndex} from '../src/project-index'
import {flowContext} from '../src/flow-context'
import {NavigationIndex} from '../src/navigation'

// 可重复的工程规模对照，不用绝对毫秒值作为 CI 门禁。
const percentile=(values:number[],p:number)=>values.length?+values.slice().sort((a,b)=>a-b)[Math.ceil(values.length*p)-1].toFixed(2):null
const child=`<script setup>const emit=defineEmits(['next']);function proceed(){emit('next')}</script>`
const page=`<script setup>import Button from './Leaf.vue';function act(){send()}</script><template><Button @next="act"/></template>`
const other=page.replace('Leaf','Other')
function bench(size:number){
  const index=new ProjectRelationIndex(),routes=new NavigationIndex()
  const update=(path:string,source:string)=>{index.updateFile('app',path,source);routes.update(path,source)}
  const lookup=()=>index.lookup('app',{path:'app/Leaf.vue',line:1,symbol:'proceed',limit:Infinity}).filter(m=>m.listener)
  const t=performance.now()
  update('app/Leaf.vue',child);update('app/Other.vue',child);update('app/View.vue',page)
  for(let n=3;n<size;n++)update('app/Page'+n+'.vue',other)
  const buildMs=Math.round(performance.now()-t)
  const query=performance.now()
  assert.deepEqual(lookup().map(m=>m.path),['app/View.vue'])
  const firstMs=+(performance.now()-query).toFixed(2)
  const hot:number[]=[],edits:number[]=[]
  for(let i=0;i<40;i++){
    const start=performance.now();lookup();hot.push(performance.now()-start)
  }
  for(let i=0;i<20;i++){
    const start=performance.now();update('app/View.vue',i%2?page:other)
    assert.equal(lookup().length,i%2);edits.push(performance.now()-start)
  }
  return {size,buildMs,firstMs,hotP50:percentile(hot,.5),hotP95:percentile(hot,.95),editAndLookupP95:percentile(edits,.95),processHeapMB:Math.round(process.memoryUsage().heapUsed/1048576)}
}
async function main(){
  console.table([100,1000,3000].map(bench))
  const variants=['task.commit','task.commit($event)','e => task.commit(e)','handle','arrow','direct']
  let correct=0,wrong=0
  for(const expression of variants){
    const files:Record<string,string>={
      'app/View.vue':`<script setup>\nimport {useTask,direct} from './task'\nconst task=useTask()\nfunction handle(){task.commit()}\nconst arrow=()=>task.commit()\n</script>`,
      'app/task.ts':`export function useTask(){\n function commit(){ request('/submit') }\n return {commit}\n}\nexport function direct(){request('/submit')}`,
      'app/Unrelated.ts':`export function direct(){request('/other')}`
    }
    const index=new ProjectRelationIndex()
    for(const [path,source] of Object.entries(files))index.updateFile('app',path,source)
    const rows=await flowContext([{path:'app/View.vue',expression}],(from,spec)=>index.importPath('app',from,spec),async path=>files[path])
    if(rows.some(r=>r.path==='app/task.ts'&&r.lines.includes(expression==='direct'?5:2)))correct++
    else console.error('未命中：',expression)
    if(rows.some(r=>r.path==='app/Unrelated.ts'))wrong++
  }
  console.log('等价调用首轮命中',correct,'/',variants.length,'无关文件误关联',wrong)
  assert.equal(wrong,0);assert.equal(correct,variants.length)
  if(!process.argv[2])return
  const log=await readFile(process.argv[2],'utf8')
  const runs=[...log.matchAll(/耗时汇总 · 总计 (\d+) ms · 模型调用 (\d+) 次/g)]
  const evidence=[...log.matchAll(/证据覆盖 · 写入 (\d+)\/(\d+) · 跳转 (\d+)\/(\d+) · 仅位置 (\d+)/g)]
  const sum=(n:number)=>evidence.reduce((total,m)=>total+Number(m[n]),0)
  if(evidence.length)console.log('模型结果覆盖本地候选：写入',sum(1),'/',sum(2),'跳转',sum(3),'/',sum(4),'仅位置',sum(5))
  const tokens=[...log.matchAll(/Token 输入 (\d+)，输出 (\d+)/g)]
  const latency=runs.map(m=>+m[1])
  console.log({queries:runs.length,p50:percentile(latency,.5),p95:percentile(latency,.95),calls:runs.reduce((n,m)=>n+Number(m[2]),0),usageSamples:tokens.length,input:tokens.reduce((n,m)=>n+Number(m[1]),0),output:tokens.reduce((n,m)=>n+Number(m[2]),0)})
}
void main()
