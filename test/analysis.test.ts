import {test} from 'node:test'
import assert from 'node:assert/strict'
import {typescriptTarget,requiredProps,bindings,visible,interpolation,groupFindings} from '../src/analysis'
import {exportedFunction,localComputed,lookupResult,collectionRules,collectionSource,rules} from '../src/value-rules'

test('TS 同行同名的声明、成员调用和读取按光标位置区分，拒绝非符号选区',()=>{
  const source="const save = api.save(saveData); log(save, 'save') // save"
  const at=source.indexOf('save',source.indexOf('api'))
  assert.deepEqual(typescriptTarget(source,at+2),{prop:'save',offset:at,intent:'函数逻辑',declaration:false})
  const first=source.indexOf('save')
  assert.equal(typescriptTarget(source,first,first+4)?.intent,'数据去向')
  assert.equal(typescriptTarget(source,source.indexOf('save,'))?.intent,'数据来源')
  assert.equal(typescriptTarget(source,source.indexOf("'save'")+2),undefined)
  assert.equal(typescriptTarget(source,source.lastIndexOf('save')),undefined)
  assert.equal(typescriptTarget(source,at,at+2),undefined)
})

test('TS 函数声明、箭头函数与方法从实现追逻辑，参数声明追去向',()=>{
  for(const source of ['function run() {}','const run = () => 1','class A { run() {} }']){
    assert.deepEqual(typescriptTarget(source,source.indexOf('run')),{prop:'run',offset:source.indexOf('run'),intent:'函数逻辑',declaration:true})
  }
  const source='function price(金额: number) { return 金额 * 2 }'
  assert.equal(typescriptTarget(source,source.indexOf('金额'))?.intent,'数据去向')
  assert.equal(typescriptTarget(source,source.lastIndexOf('金额'))?.intent,'数据来源')
})

test('插值内空白、括号、变量及行尾都指向同一文案，空行不串选',()=>{
  const line='  {{ buttonLabel }}'
  for(let i=2;i<=line.length;i++)assert.equal(interpolation(line,i),5)
  assert.equal(interpolation('   ',1),undefined)
  assert.equal(interpolation('{{ a }}  {{ b }}',10),12)
  assert.equal(interpolation('{{ a || b }}',4),undefined)
})

test('同名属性按组件导入、实际绑定及布局条件区分',()=>{
  const src = [
    '<script setup lang="ts">',
    'import Card from "./Status.vue"',
    'import Other from "./Other.vue"',
    '</script>',
    '<template><Other v-if="ready" :button-label="other.label"/>',
    '<Card v-else :button-label="panel.buttonLabel" /></template>'
  ].join('\n')
  const result=bindings(src,'buttonLabel')
  assert.deepEqual(result.map(r=>r.imported),['./Other.vue','./Status.vue'])
  assert.equal(result[1].offset,src.indexOf('panel.buttonLabel')+6)
  assert.deepEqual(result[1].conditions,['!(ready)'])
})

test('条件覆盖与默认表指向不同源码，筛选不丢失未确定的写入',()=>{
  const s='const captions={pending:"Details",failed:"Details"};function panel(p:P){const label=captions[p.state];return {caption:p.state === "failed" && p.canEdit ? "Edit card" : label}};const cache={caption:restore()}'
  const hits=rules('file:///demo.ts',s,[s.indexOf('caption:'),s.lastIndexOf('caption:')]);
  const failed=visible(hits,'failed');
  const groups=groupFindings(failed)
  assert.deepEqual([...groups.scenes.keys()],['failed'])
  assert.deepEqual(groups.scenes.get('failed')?.map(r=>r.value),['Edit card','Details'])
  assert.ok(groups.other.some(r=>r.text.includes('restore')))
  assert.ok(groups.checks.length>0)
  assert.deepEqual(failed.filter(r=>r.kind==='value').map(r=>r.offset),[s.indexOf('"Edit card"'),s.lastIndexOf('"Details"')]);
  assert.ok(failed.some(r=>r.kind==='unknown'&&r.text.includes('restore')))
  assert.equal(visible(hits,'pending').filter(r=>r.kind==='value').length,1)
  assert.equal(visible(hits).filter(r=>r.kind==='value').length,3)
})

test('筛选保留未知活动来源但不计入匹配文案',()=>{
  const s='const promo={caption:"Special"};const base={caption:canUse ? "Yes" : "No"}'
  const rows=rules('demo.ts',s,[s.indexOf('caption:'),s.lastIndexOf('caption:')])
  const picked=visible(rows,'failed');
  assert.equal(picked.filter(r=>r.kind==='value').length,0)
  assert.equal(picked.filter(r=>r.kind==='unknown').length,3)
  assert.equal(visible(rows).filter(r=>r.kind==='value').length,3)
})

test('未命中声明时不得通过同名字段猜测',()=>{
  const s='const x={caption:"ignore"}; use(x.caption)';assert.deepEqual(rules('demo.ts',s,[s.lastIndexOf('caption')]),[])
})

test('同一说明属性在两个位置使用：仅用当前元素的正向条件收窄同源状态',()=>{
  const child='<template><p v-if="!below">{{ note }}</p><p v-if="note && below">{{ note }}</p></template>'
  const parent=[
    '<script setup lang="ts">',
    'import Card from "./Card.vue"',
    'const bottom = computed(() => props.data.state === "a" || props.data.state === "b")',
    'const message = computed(() => props.data.rows.map(r=>format(r)).find(r=>r.copy)?.copy ?? "")',
    'function format(r:Row){ if(!r.time)return r;return {...r,copy:clock()} }',
    '</script><template><Card :note="message" :below="bottom" /></template>'
  ].join('\n')
  const binding=bindings(parent,'note')[0]
  const src='function make(arg){switch(arg.state){case "a":return [{copy:"A"}];case "b":return [{copy:"B"}];case "c":return [{copy:"C"}]}} function model(p){return {state:p.state,rows:make(p)}}'
  function query(offset:number,code=src){
    const q=collectionSource('card.vue',parent,binding,requiredProps(child,offset))!
    assert.equal(parent.slice(q.position,q.position+4),'rows')
    return collectionRules('model.ts',code,[code.indexOf('rows:')],q).filter(r=>r.value).map(r=>r.value)
  }
  assert.deepEqual(query(child.lastIndexOf('note')),['A','B'])
  assert.deepEqual(query(child.indexOf('note')),['A','B','C'])
  assert.deepEqual(query(child.lastIndexOf('note'),src.replace('state:p.state','state:other.state')),['A','B','C'])
})

test('本地计算属性先查选项，再处理空值，别名不改变函数身份',()=>{
  const src=["<script setup lang='ts'>","import { computed as derive } from 'vue'","import { lookup as caption } from './labels'",'const text=derive(()=>caption(props.items,props.value) ?? "Choose")','</script>','<template>{{ text }}</template>'].join('\r\n')
  const result=localComputed('card.vue',src,'text')!
  assert.equal(result.rows[0].offset,src.indexOf('text='))
  assert.equal(result.rows.find(r=>r.kind==='value')?.offset,src.indexOf('"Choose"'))
  assert.equal(result.call?.name,'lookup')
  const helper='export function lookup(list, code){return list.find(x=>x.id===code)?.caption}'
  const hit=lookupResult('labels.ts',helper,helper.indexOf('lookup'),'lookup',result.call!.args)
  assert.equal(hit?.offset,helper.indexOf('caption'))
  assert.equal(hit?.value,'props.items → caption')
  assert.equal(lookupResult('labels.ts',helper.replace('===','!=='),helper.indexOf('lookup'),'lookup',result.call!.args),undefined)
  assert.equal(localComputed('card.vue',src,'items'),undefined)
})

test('本地导入只确认具名导出的实现，不采用同名内部函数',()=>{
  const s='export function label(items,code) {return items.find(x=>x.key===code)?.text}'
  assert.equal(exportedFunction(s,'label'),s.indexOf('label'))
  assert.equal(exportedFunction(s.replace('export ',''),'label'),undefined)
  assert.equal(exportedFunction(s.replace('export ','export default '),'label'),undefined)
  assert.equal(exportedFunction(s,'unknown'),undefined)
})
