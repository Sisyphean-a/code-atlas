import {test} from 'node:test'
import assert from 'node:assert/strict'
import {ProjectRelationIndex,packageRootForPath} from '../src/project-index'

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
  'const displayAmountText = computed(() => props.amount)',
  '</script>',
  '<template>{{ displayAmountText }}</template>'
].join('\n')
const mapping=[
  'const data = {',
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
  assert.ok(parentMatches.some(match=>match.path==='ec-20/src/views/Parent.vue'&&match.line===7&&match.relation==='prop'&&match.label.includes('label')))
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
  index.updateFile('ec-20','ec-20/src/services/map.ts','const data = {\n  otherField: 1,\n}')
  assert.ok(!index.lookup('ec-20',{path:'ec-20/src/components/Child.vue',line:3,symbol:'amountText'}).some(match=>match.path==='ec-20/src/services/map.ts'))
  assert.ok(index.lookup('ec-20',{path:'ec-20/src/components/Child.vue',line:3,symbol:'otherField'}).some(match=>match.path==='ec-20/src/services/map.ts'&&match.line===2))
  assert.ok(index.lookup('ec-18',{path:'ec-18/src/components/Child.vue',line:3,symbol:'amountText'}).some(match=>match.path==='ec-18/src/services/map.ts'))
  index.removeFile('ec-20','ec-20/src/services/map.ts')
  assert.ok(!index.lookup('ec-20',{path:'ec-20/src/components/Child.vue',line:3,symbol:'otherField'}).some(match=>match.path==='ec-20/src/services/map.ts'))
  assert.equal(index.count('ec-20'),2)
  assert.equal(index.count('ec-18'),3)
})
