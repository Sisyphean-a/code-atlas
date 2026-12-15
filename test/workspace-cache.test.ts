import {test} from 'node:test'
import assert from 'node:assert/strict'
import {WorkspaceCache} from '../src/workspace-cache'

test('工作区缓存按类别复用，清理一类不影响其他类',async()=>{
  const cache=new WorkspaceCache()
  let files=0,lookups=0
  const loadFiles=async()=>++files
  const loadLookups=async()=>++lookups
  assert.equal(await cache.get('files','key',loadFiles),1)
  assert.equal(await cache.get('lookups','key',loadLookups),1)
  assert.equal(await cache.get('files','key',loadFiles),1)
  cache.clear('lookups')
  assert.equal(await cache.get('files','key',loadFiles),1)
  assert.equal(await cache.get('lookups','key',loadLookups),2)
  cache.clear()
  assert.equal(await cache.get('files','key',loadFiles),2)
})
