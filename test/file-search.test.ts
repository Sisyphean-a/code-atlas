import assert from 'node:assert/strict'
import test from 'node:test'
import {mkdtemp,rm,mkdir,writeFile} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {searchWithRipgrep} from '../src/file-search'

test('rg 搜索单文件与目录都返回带路径和行号的命中，缺少 rg 时跳过',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'code-atlas-rg-'))
  try{
    await mkdir(path.join(root,'src'))
    await writeFile(path.join(root,'src','a.ts'),'const x = 1\nconst needle = 2\n')
    await writeFile(path.join(root,'src','b.ts'),'const needle = 3\n')
    const signal=new AbortController().signal
    const single=await searchWithRipgrep(root,'needle','src/a.ts',signal)
    if(!single){t.skip('当前环境没有可用的 rg');return}
    assert.equal(single.truncated,false)
    assert.deepEqual(single.hits,[{path:'src/a.ts',line:2,text:'const needle = 2'}])
    const dir=await searchWithRipgrep(root,'needle','src',signal)
    assert.ok(dir)
    assert.deepEqual(dir.hits.map(hit=>`${hit.path}:${hit.line}`).sort(),['src/a.ts:2','src/b.ts:1'])
  }finally{
    await rm(root,{recursive:true,force:true})
  }
})
