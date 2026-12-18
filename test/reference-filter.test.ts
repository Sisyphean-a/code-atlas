import assert from 'node:assert/strict'
import test from 'node:test'
import {importMatcher} from '../src/reference-filter'

test('Vue 两个 script 的导入按原文定位，不误伤模板和同一行的使用',()=>{
  const matches=importMatcher('View.vue',[
    '<template>{{ value }}</template>',
    '<script>import value from "./value"</script>',
    '<script setup lang="tsx">import {',
    '  Item as Row',
    '} from "./item"; const view = <Row/>',
    '</script>'
  ].join('\r\n'))
  assert.equal(matches({line:0,character:13}),false)
  assert.equal(matches({line:1,character:15}),true)
  assert.equal(matches({line:3,character:10}),true)
  assert.equal(matches({line:4,character:31}),false)
})

test('TSX 只降级静态导入，保留 JSX、动态导入和注释后的真实使用',()=>{
  const matches=importMatcher('view.tsx',[
    'const view = <Row/>',
    'import type { Props } from "./row"',
    'const lazy = import("./row")',
    '/* import Row */ Row()',
    'import Row = require("./row")'
  ].join('\n'))
  assert.deepEqual([14,14,23,17,7].map((character,line)=>matches({line,character})),[false,true,false,false,true])
})
