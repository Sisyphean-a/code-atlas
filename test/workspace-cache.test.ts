import {test} from 'node:test'
import assert from 'node:assert/strict'
import {WorkspaceCache} from '../src/workspace-cache'

function deferred<T>(){
  let resolve!: (value:T)=>void
  let reject!: (reason:unknown)=>void
  const promise=new Promise<T>((res,rej)=>{resolve=res;reject=rej})
  return {promise,resolve,reject}
}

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

test('分类清理后在途加载返回新值且不覆盖新值',async()=>{
  const cache=new WorkspaceCache()
  const old=deferred<string>()
  const calls:string[]=[]
  const first=cache.get('files','key',()=>{calls.push('old');return old.promise})
  cache.clear('files')
  const second=cache.get('files','key',async()=>{calls.push('new');return 'new'})
  assert.equal(await second,'new')
  old.resolve('old')
  assert.equal(await first,'new')
  assert.equal(await cache.get('files','key',async()=>{calls.push('other');return 'other'}),'new')
  assert.deepEqual(calls,['old','new'])
})

test('分类清理后在途加载自动重试并缓存新结果',async()=>{
  const cache=new WorkspaceCache()
  const old=deferred<string>()
  let calls=0
  const first=cache.get('files','key',()=>{
    calls++
    return calls===1?old.promise:Promise.resolve('fresh')
  })
  cache.clear('files')
  old.resolve('stale')
  assert.equal(await first,'fresh')
  assert.equal(await cache.get('files','key',async()=>{calls++;return 'unexpected'}),'fresh')
  assert.equal(calls,2)
})

test('全量清理后在途加载不返回旧值且不覆盖新值',async()=>{
  const cache=new WorkspaceCache()
  const old=deferred<string>()
  let calls=0
  const first=cache.get('docs','key',()=>{
    calls++
    return calls===1?old.promise:Promise.resolve('fresh')
  })
  cache.clear()
  old.resolve('stale')
  assert.equal(await first,'fresh')
  assert.equal(await cache.get('docs','key',async()=>{calls++;return 'unexpected'}),'fresh')
  assert.equal(calls,2)
})

test('清理一类不影响其他类的在途加载',async()=>{
  const cache=new WorkspaceCache()
  const gate=deferred<string>()
  let calls=0
  const files=cache.get('files','key',()=>{calls++;return gate.promise})
  cache.clear('lookups')
  gate.resolve('files-value')
  assert.equal(await files,'files-value')
  assert.equal(await cache.get('files','key',async()=>{calls++;return 'unexpected'}),'files-value')
  assert.equal(calls,1)
})

test('并发读取共用一次加载并复用结果',async()=>{
  const cache=new WorkspaceCache()
  const gate=deferred<string>()
  let calls=0
  const load=()=>{calls++;return gate.promise}
  const a=cache.get('lookups','key',load)
  const b=cache.get('lookups','key',load)
  gate.resolve('value')
  assert.deepEqual(await Promise.all([a,b]),['value','value'])
  assert.equal(calls,1)
  assert.equal(await cache.get('lookups','key',load),'value')
  assert.equal(calls,1)
})

test('清理后在途共享加载的多个等待者共用一次新加载',async()=>{
  const cache=new WorkspaceCache()
  const old=deferred<string>()
  const gate=deferred<string>()
  let calls=0
  const load=()=>{calls++;return calls===1?old.promise:gate.promise}
  const a=cache.get('files','key',load)
  const b=cache.get('files','key',load)
  cache.clear('files')
  const c=cache.get('files','key',load)
  old.resolve('stale')
  gate.resolve('fresh')
  assert.deepEqual(await Promise.all([a,b,c]),['fresh','fresh','fresh'])
  assert.equal(calls,2)
})

test('加载失败不缓存且后续可以重试',async()=>{
  const cache=new WorkspaceCache()
  let calls=0
  const failed=()=>{calls++;return Promise.reject(Error('boom'))}
  const results=await Promise.allSettled([
    cache.get('docs','key',failed),
    cache.get('docs','key',failed)
  ])
  assert.ok(results.every(result=>result.status==='rejected'&&result.reason instanceof Error&&result.reason.message==='boom'))
  assert.equal(calls,1)
  assert.equal(await cache.get('docs','key',async()=>{calls++;return 'ok'}),'ok')
  assert.equal(calls,2)
  assert.equal(await cache.get('docs','key',async()=>{calls++;return 'unexpected'}),'ok')
  assert.equal(calls,2)
})

test('连续清理时重试有上限且后续可以恢复加载',async()=>{
  const cache=new WorkspaceCache()
  let calls=0
  const unstable=cache.get('lookups','key',async()=>{
    calls++
    cache.clear('lookups')
    return 'value-'+calls
  })
  await assert.rejects(unstable)
  assert.ok(calls>1&&calls<=3)
  assert.equal(await cache.get('lookups','key',async()=>{calls++;return 'ok'}),'ok')
})
