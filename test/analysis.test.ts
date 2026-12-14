import {test} from 'node:test'
import assert from 'node:assert/strict'
import {bindings,rules,visible} from '../src/analysis'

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
