import {test} from 'node:test'
import assert from 'node:assert/strict'
import {renderPanel} from '../src/panel'
import type {Finding} from '../src/analysis'
import {selectFunction} from '../src/lesson'

test('函数讲解中的行内代码、问题和示例不执行 HTML，折叠内容仍指向原函数行号',()=>{
  const source='const other = 1; function f() {\r\n  return 1\r\n}'
  const target=selectFunction(source,source.indexOf('return'),source.indexOf('1\r'))!
  const answer={
    summary:'返回 `<img onerror=alert()>`',
    steps:[{line:1,text:'调用 `f()`'}],
    concepts:[{line:2,question:'</summary><script>bad()</script>',text:'**<iframe>**'}],
    example:{line:2,text:'结果为 1',code:'</code></pre><img src=x>'}
  }
  const {html,targets}=renderPanel('','','',[],1,{target,answer,uri:'file:///demo.ts',file:'demo.ts'})
  assert.doesNotMatch(html,/<img|<iframe|<script>bad/)
  assert.match(html,/&lt;img onerror=alert\(\)&gt;/)
  assert.deepEqual(targets.map(t=>t.offset),[source.indexOf('function'),source.indexOf('  return'),source.indexOf('  return')])
})

test('文案和模型输出只作为文本，跳转使用当前结果中的源码位置',()=>{
  const label='<b>中文 & 选项</b>'
  const row:Finding={uri:'file:///test.vue',offset:33,text:label,kind:'value',guards:['a < b']}
  const view=renderPanel('options','',label,[{title:'文案',expanded:true,entries:[{row,label,location:'test.vue:3'}]}],4)
  assert.ok(view.html.includes('&lt;b&gt;中文 &amp; 选项&lt;/b&gt;'))
  assert.ok(!view.html.includes(label))
  assert.ok(view.html.includes('a &lt; b'))
  assert.ok(!view.html.includes(row.uri))
  assert.deepEqual(view.targets,[row])
})

test('先展示推断和可跳转的来源，再折叠断点和本地提示',()=>{
  const row:Finding={uri:'file:///demo.ts',offset:80,text:'获取选项',kind:'unknown'}
  const view=renderPanel('items','本地未找到绑定','加载时机',[{title:'数据来源',expanded:true,inferred:true,conclusion:'来自 <API>',entries:[{row,role:'request',label:row.text,location:'demo.ts:8'}]}],6)
  assert.match(view.html,/来自 &lt;API&gt;.*数据来源.*接口.*获取选项.*demo.ts:8.*<details class="gap" >.*加载时机.*本地未找到绑定/s)
  assert.deepEqual(view.targets,[row])
})

test('同文案不同来源仍能单独跳转，长解释保留完整后文',()=>{
  const label='选项由父组件传入。'+'同一组件可能在不同页面使用。'.repeat(6)+'最终字段仍需核对。'
  const entries=[12,76].map(offset=>({row:{uri:'file:///test.vue',offset,text:label,kind:'unknown' as const},label,location:'test.vue:'+offset}))
  const view=renderPanel('options','','',[{title:'推断',expanded:true,inferred:true,entries}],5)
  assert.deepEqual(view.targets.map(t=>t.offset),[12,76])
  assert.ok(view.html.includes('最终字段仍需核对。'))
  assert.ok(view.html.includes('详细说明'))
})
