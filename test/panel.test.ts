import {test} from 'node:test'
import assert from 'node:assert/strict'
import {renderPanel} from '../src/panel'
import type {Finding} from '../src/analysis'
import {selectFunction} from '../src/lesson'
import {NodeTypes,parse,type ElementNode} from '@vue/compiler-dom'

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

test('修改建议复用已取证步骤的跳转目标，模型文字不能生成操作',()=>{
  const row:Finding={uri:'file:///rule.ts',offset:80,text:'改门槛：<img src=x>',kind:'unknown'}
  const view=renderPanel('visible','','',[{title:'显示条件',expanded:true,inferred:true,entries:[{row,role:'condition',label:row.text,location:'rule.ts:8'}]}],1)
  assert.match(view.html,/data-id="0">门槛 · rule.ts:8/)
  assert.ok(!view.html.includes('<img'))
  assert.deepEqual(view.targets,[row])
})

test('先展示推断和可跳转的来源，再折叠断点和本地提示',()=>{
  const row:Finding={uri:'file:///demo.ts',offset:80,text:'获取选项',kind:'unknown'}
  const view=renderPanel('items','本地未找到绑定','加载时机',[{title:'数据来源',expanded:true,inferred:true,conclusion:'来自 <API>',entries:[{row,role:'request',label:row.text,location:'demo.ts:8'}]}],6)
  assert.match(view.html,/来自 &lt;API&gt;.*数据来源.*接口.*获取选项.*demo.ts:8.*<details class="gap" >.*加载时机.*本地未找到绑定/s)
  assert.deepEqual(view.targets,[row])
})

test('嵌套分支单独折叠，交错的同名步骤按目标绑定，公共汇合点不会被并入分支',()=>{
  const paths=[undefined,['允许'],['拒绝'],['允许','成功'],['允许','失败'],undefined,['允许']]
  const entries=paths.map((branch,offset)=>({branch,row:{uri:'file:///demo.ts',offset,text:'保存',kind:'unknown' as const},label:'保存',location:'demo.ts:'+(offset+1)}))
  const {html,targets}=renderPanel('save','','',[{title:'执行流程',expanded:true,inferred:true,entries}],9)
  const tree=parse(html)
  const nodes=(node:ElementNode|typeof tree,tag:string)=>node.children.filter((child):child is ElementNode=>child.type===NodeTypes.ELEMENT&&child.tag===tag)
  const body=nodes(nodes(tree,'html')[0],'body')[0]
  const read=(list:ElementNode):unknown[]=>nodes(list,'li').map(li=>{
    const [fold]=nodes(li,'details')
    if(fold){
      const title=nodes(fold,'summary')[0].children[0]
      assert.equal(title.type,NodeTypes.TEXT)
      return [title.content,read(nodes(fold,'ol')[0])]
    }
    const [jump,drill]=nodes(nodes(nodes(li,'div')[0],'div').at(-1)!,'button')
    const link=jump.loc.source.match(/data-id="(\d+)"/)!;const more=drill.loc.source.match(/data-drill="(\d+)"/)!
    assert.equal(link[1],more[1])
    return targets[Number(link[1])].offset
  })
  assert.deepEqual(read(nodes(nodes(body,'details')[0],'ol')[0]),[0,['允许',[1,['成功',[3]],['失败',[4]]]],['拒绝',[2]],5,['允许',[6]]])
})

test('分支名和上层路径只能作文本，深入和返回都不暴露源码 URI',()=>{
  const attack='</summary><img src=x onerror="bad()">'
  const row:Finding={uri:'file:///local/private.ts',text:attack,kind:'unknown',offset:4}
  const origin={row,location:'private.ts:3',branch:[attack]}
  const view=renderPanel(attack,'','',[{title:'节点深入',inferred:true,expanded:true,entries:[{...origin,label:attack}]}],5,undefined,{parents:[attack],origin})
  assert.doesNotMatch(view.html,/<img|file:\/\/\//)
  assert.match(view.html,/&lt;img/)
  assert.match(view.html,/data-level="0"/)
  assert.deepEqual(view.targets,[row,row])
})

test('同文案不同来源仍能单独跳转，长解释保留完整后文',()=>{
  const label='选项由父组件传入。'+'同一组件可能在不同页面使用。'.repeat(6)+'最终字段仍需核对。'
  const entries=[12,76].map(offset=>({row:{uri:'file:///test.vue',offset,text:label,kind:'unknown' as const},label,location:'test.vue:'+offset}))
  const view=renderPanel('options','','',[{title:'推断',expanded:true,inferred:true,entries}],5)
  assert.deepEqual(view.targets.map(t=>t.offset),[12,76])
  assert.ok(view.html.includes('最终字段仍需核对。'))
  assert.ok(view.html.includes('详细说明'))
})
