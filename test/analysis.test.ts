import {test} from 'node:test'
import assert from 'node:assert/strict'
import {typescriptTarget,traceIntent,vueScriptTarget,elementChoices,requiredProps,bindings,visible,interpolation,groupFindings} from '../src/analysis'
import {vueSource} from '../src/vue-source'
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

test('Vue script setup 与同内容 TS 的目标、声明标记和意图一致',()=>{
  const code=[
    "import {api} from './api'",
    'const label = api.label',
    'function run(input){ return api.save(label, input) }',
    'const view = computed(() => label)'
  ].join('\n')
  const page='<template><button>{{ label }}</button></template>\n<script setup lang="ts">\n'+code+'\n</script>'
  const vue=vueSource(page),base=page.indexOf(code)
  const spots=[
    code.indexOf('label'),
    code.indexOf('run'),
    code.indexOf('input'),
    code.indexOf('save'),
    code.indexOf('view'),
    code.indexOf('label',code.indexOf('computed'))
  ]
  for(const at of spots){
    const expected=typescriptTarget(code,at)
    assert.ok(expected)
    const actual=vueScriptTarget(page,base+at,vue)
    assert.deepEqual(actual,{...expected,offset:base+expected.offset})
    assert.equal(traceIntent(page,base+at,vue),expected.intent)
  }
  assert.equal(vueScriptTarget(page,0,vue),undefined)
  assert.equal(vueScriptTarget(page,page.indexOf('label',page.indexOf('<template')),vue),undefined)
})

test('整元素按实际绑定、事件和内容拆成单项方向，支持自闭合与外围空白',()=>{
  const source=[
    '<script setup lang="ts">',
    'const canEdit = ref(true)',
    'function submit(){ api.save() }',
    '</script>',
    '<template>',
    '  <button',
    '    v-if="canEdit"',
    '    :disabled="task.busy"',
    '    :title="panel.label"',
    '    @click="submit">',
    '    {{ buttonLabel }}',
    '  </button>',
    '  <input v-model="form.name" :disabled="!task.busy" class="field" @focus="open" />',
    '</template>'
  ].join('\n')
  const tpl=source.indexOf('<template>')
  const start=source.indexOf('  <button'),end=source.indexOf('  </button>')+'  </button>'.length
  const choices=elementChoices(source,start,end)
  assert.deepEqual(choices.map(c=>({symbol:c.symbol,offset:c.offset,intent:c.intent})),[
    {symbol:'canEdit',offset:source.indexOf('canEdit',tpl),intent:'显示条件'},
    {symbol:'task.busy',offset:source.indexOf('task',tpl),intent:'禁用条件'},
    {symbol:'panel.label',offset:source.indexOf('panel',tpl),intent:'数据来源'},
    {symbol:'submit',offset:source.indexOf('submit',tpl),intent:'执行流程'},
    {symbol:'buttonLabel',offset:source.indexOf('buttonLabel',tpl),intent:'数据来源'}
  ])
  assert.deepEqual(choices.map(c=>c.label.split(' · ')[0]),['显示条件','禁用条件','属性','事件','文案'])

  const inputStart=source.indexOf('  <input'),inputEnd=source.indexOf('/>',inputStart)+2
  const input=elementChoices(source,inputStart,inputEnd+'\n'.length)
  assert.deepEqual(input.map(c=>({symbol:c.symbol,offset:c.offset,intent:c.intent})),[
    {symbol:'form.name',offset:source.indexOf('form',tpl),intent:'表单读写'},
    {symbol:'task.busy',offset:source.lastIndexOf('task'),intent:'禁用条件'},
    {symbol:'class',offset:source.indexOf('class',tpl),intent:'数据来源'},
    {symbol:'open',offset:source.indexOf('open',tpl),intent:'执行流程'}
  ])
  assert.ok(choices.every(c=>source.slice(c.offset,c.offset+c.symbol.length)===c.symbol))
})

test('复杂绑定只返回可定位的实际标识符/路径，成员选择命中并保留根起点',()=>{
  const source=[
    '<script setup lang="ts">',
    'const task = reactive({ busy: false, label: "" })',
    'function save(){ api.save(task.label) }',
    '</script>',
    '<template>',
    '<button v-if="!task.ready && canEdit" :disabled="count + 1 > 0" @click="() => actions.save()">保存</button>',
    '<button :disabled="task.busy" @click="actions.submit" :title="panel?.title">{{ user.name }}</button>',
    '</template>'
  ].join('\n')
  const tpl=source.indexOf('<template>')
  const firstStart=source.indexOf('<button',tpl),firstEnd=source.indexOf('</button>',firstStart)+9
  const first=elementChoices(source,firstStart,firstEnd)
  assert.deepEqual(first.map(c=>({symbol:c.symbol,offset:c.offset,intent:c.intent})),[
    {symbol:'task.ready',offset:source.indexOf('task.ready',tpl),intent:'显示条件'},
    {symbol:'count',offset:source.indexOf('count',tpl),intent:'禁用条件'},
    {symbol:'actions.save',offset:source.indexOf('actions.save',tpl),intent:'执行流程'},
    {symbol:'保存',offset:source.indexOf('保存',tpl),intent:'数据来源'}
  ])
  for(const choice of first)assert.equal(source.slice(choice.offset,choice.offset+choice.symbol.length),choice.symbol)

  const secondStart=source.indexOf('<button',firstEnd)
  const pick=(word:string)=>{
    const at=source.indexOf(word,secondStart)
    const result=elementChoices(source,at,at+word.length)
    assert.equal(result.length,1)
    return result[0]
  }
  const disabled=pick('task.busy')
  assert.equal(disabled.symbol,'task.busy')
  assert.equal(disabled.offset,source.indexOf('task.busy',secondStart))
  assert.equal(disabled.intent,'禁用条件')
  assert.equal(pick('actions.submit').intent,'执行流程')
  assert.equal(pick('actions.submit').offset,source.indexOf('actions',secondStart))
  const title=pick('panel?.title')
  assert.equal(title.symbol,'panel.title')
  assert.equal(title.offset,source.indexOf('panel',secondStart))
  assert.equal(title.intent,'数据来源')
  assert.equal(pick('user.name').offset,source.indexOf('user',secondStart))
  assert.equal(pick('user.name').intent,'数据来源')

  const scriptStart=source.indexOf('<script setup')+'<script setup lang="ts">'.length
  const memberAt=source.indexOf('task.label',scriptStart)
  const member=elementChoices(source,memberAt,memberAt+'task.label'.length)
  assert.deepEqual(member.map(c=>({symbol:c.symbol,offset:c.offset,intent:c.intent})),[{symbol:'task.label',offset:memberAt,intent:'数据来源'}])
  const callAt=source.indexOf('api.save',scriptStart)
  const call=elementChoices(source,callAt,callAt+'api.save'.length)
  assert.equal(call[0].intent,'函数逻辑')
  assert.equal(call[0].offset,callAt)

  const fn=source.indexOf('function save',scriptStart),fnEnd=source.indexOf('}',fn)+1
  assert.deepEqual(elementChoices(source,fn,fnEnd),[])
  assert.deepEqual(elementChoices(source,source.indexOf('api.save(task.label)',scriptStart),source.indexOf('api.save(task.label)',scriptStart)+'api.save(task.label)'.length),[])
  assert.deepEqual(elementChoices('function run(){ return task.busy }',0,35),[])
  const arrowAt=source.indexOf('() => actions.save()',tpl)
  assert.deepEqual(elementChoices(source,arrowAt,arrowAt+'() => actions.save()'.length),[])
})

test('纯 TS 文件只按完整成员表达式选区命中，不抢函数片段',()=>{
  const source=[
    '// api.save 注释',
    'function run(){',
    '  return api.save(task.label)',
    '}',
    'const label = api.save',
    "const text = 'api.save'"
  ].join('\n')
  const pick=(word:string,from=0)=>{
    const at=source.indexOf(word,from)
    const result=elementChoices(source,at,at+word.length)
    assert.equal(result.length,1)
    return {at,choice:result[0]}
  }
  const call=pick('api.save',source.indexOf('return'))
  assert.equal(call.choice.symbol,'api.save')
  assert.equal(call.choice.offset,call.at)
  assert.equal(call.choice.intent,'函数逻辑')
  const member=pick('task.label',source.indexOf('return'))
  assert.equal(member.choice.symbol,'task.label')
  assert.equal(member.choice.offset,member.at)
  assert.equal(member.choice.intent,'数据来源')
  const read=pick('api.save',source.indexOf('const label'))
  assert.equal(read.choice.intent,'数据来源')

  const fn=source.indexOf('function run'),fnEnd=source.indexOf('}',fn)+1
  assert.deepEqual(elementChoices(source,fn,fnEnd),[])
  const callAt=source.indexOf('api.save(task.label)')
  assert.deepEqual(elementChoices(source,callAt,callAt+'api.save(task.label)'.length),[])
  assert.deepEqual(elementChoices(source,source.indexOf('api.save',source.indexOf('return')),source.indexOf('api.save',source.indexOf('return'))+3),[])
  assert.deepEqual(elementChoices(source,source.indexOf('api.save',source.indexOf("'")),source.indexOf('api.save',source.indexOf("'"))+'api.save'.length),[])
  assert.equal(elementChoices('function run(){ return task.busy }',0,35).length,0)
})

test('带前导注释的 SFC 仍可拆解元素并命中脚本成员表达式',()=>{
  const source=[
    '<!-- 页面注释 -->',
    '<template>',
    '  <button v-if="canEdit" @click="submit">保存</button>',
    '</template>',
    '<script setup lang="ts">',
    'function submit(){ api.save() }',
    '</script>'
  ].join('\n')
  const tpl=source.indexOf('<template>')
  const start=source.indexOf('<button',tpl),end=source.indexOf('</button>',start)+9
  const choices=elementChoices(source,start,end)
  assert.deepEqual(choices.map(c=>({symbol:c.symbol,offset:c.offset,intent:c.intent})),[
    {symbol:'canEdit',offset:source.indexOf('canEdit'),intent:'显示条件'},
    {symbol:'submit',offset:source.indexOf('submit',tpl),intent:'执行流程'},
    {symbol:'保存',offset:source.indexOf('保存'),intent:'数据来源'}
  ])
  const memberAt=source.indexOf('api.save')
  const member=elementChoices(source,memberAt,memberAt+'api.save'.length)
  assert.equal(member.length,1)
  assert.equal(member[0].symbol,'api.save')
  assert.equal(member[0].intent,'函数逻辑')
  assert.equal(member[0].offset,memberAt)
})
