import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import {NavigationIndex,type NavigationEntry} from '../src/navigation'

function resolverFor(files: Record<string, string>) {
  return (from: string, specifier: string) => {
    if (!specifier.startsWith('.')) return
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier))
    for (const candidate of [base, base + '.ts', base + '.vue', base + '/index.ts']) {
      if (Object.prototype.hasOwnProperty.call(files, candidate)) return candidate
    }
  }
}

function lineOf(text: string, needle: string) {
  const index = text.indexOf(needle)
  assert.ok(index >= 0, `missing ${needle}`)
  return text.slice(0, index).split('\n').length
}

function indexFiles(files: Record<string, string>) {
  const index = new NavigationIndex()
  for (const [file, text] of Object.entries(files)) index.update(file, text)
  return index
}

function has(entries: NavigationEntry[], file: string, line: number, labelPart: string) {
  return entries.some(entry => entry.path === file && entry.line === line && entry.label.includes(labelPart))
}

test('路由参数及初始化调用按词法声明隔离，局部同名函数不能引入外部请求',()=>{
  const files={
    'app/routes.ts':`export const routes=[{path:'/v',name:'v',component:()=>import('./View.vue')}]`,
    'app/remote.ts':`export function load(){fetch('/api/remote')}`,
    'app/View.vue':`<script setup>
import {load} from './remote'
const route=useRoute(),{query}=route
const real=query.id
function f(query){return query.unrelated}
function g(route){return route.params.other}
onMounted(()=>{const load=()=>fetch('/api/local');load();router.push('/home')})
</script>`
  }
  const entries=indexFiles(files).lookup('v',resolverFor(files))
  const labels=entries.map(e=>e.label).join('\n')
  assert.match(labels,/query.id/);assert.match(labels,/请求 \/api\/local/)
  assert.doesNotMatch(labels,/unrelated|params.other|api\/remote|请求 \/home/)
})

test('按名称和动态路径定位路由、嵌套布局、守卫、懒加载组件及初始化请求', () => {
  const files: Record<string, string> = {
    'app/router/routes.ts': `import Layout from '../layouts/Layout.vue'
import Home from '../views/Home.vue'
import { authGuard } from './guards'

export const routes = [
  {
    path: '/',
    component: Layout,
    children: [
      { path: '', name: 'home', component: Home },
      {
        path: 'detail/:id',
        name: 'detail',
        component: () => import('../views/Detail.vue'),
        beforeEnter: authGuard,
      },
      { path: 'legacy/:id', redirect: { name: 'detail' } },
    ],
  },
]`,
    'app/router/index.ts': `import { createRouter, createWebHistory } from 'vue-router'
import { routes } from './routes'

export const router = createRouter({
  history: createWebHistory(),
  routes,
})

router.beforeEach((to) => {
  if (!to.params.id && to.query.redirect) return '/'
})`,
    'app/router/guards.ts': `export function authGuard(to) {
  return to.params.id
}`,
    'app/layouts/Layout.vue': `<script setup lang="ts">
import { onMounted } from 'vue'
import { useRoute } from 'vue-router'
import { fetchLayout } from '../api/layout'
const route = useRoute()
const tab = route.query.tab
onMounted(fetchLayout)
</script>
<template><router-view /></template>`,
    'app/views/Home.vue': `<script setup lang="ts">
import { useRoute } from 'vue-router'
const route = useRoute()
const home = route.query.home
</script>
<template><div /></template>`,
    'app/views/Detail.vue': `<script setup lang="ts">
import { onMounted, watch } from 'vue'
import { useRoute } from 'vue-router'
import { loadDetail } from '../api/detail'
const route = useRoute()
const id = route.params.id
const keyword = route.query.keyword
onMounted(loadDetail)
watch(() => route.params.id, loadDetail, { immediate: true })
</script>
<template>{{ route.query.tab }}</template>`,
    'app/views/Unrelated.vue': `<script setup lang="ts">
import { onMounted } from 'vue'
import { useRoute } from 'vue-router'
const route = useRoute()
const id = route.params.id
onMounted(() => fetch('/api/unrelated'))
</script>`,
    'app/api/detail.ts': `export const loadDetail = async () => {
  const response = await fetch('/api/detail')
  return response.json()
}`,
    'app/api/layout.ts': `export async function fetchLayout() {
  return fetch('/api/layout')
}`,
  }
  const index = indexFiles(files)
  const resolve = resolverFor(files)
  const entries = index.lookup('detail', resolve)
  const routesText = files['app/router/routes.ts']

  assert.ok(has(entries, 'app/router/routes.ts', lineOf(routesText, "path: 'detail/:id'"), '路由 detail /detail/:id'))
  assert.ok(has(entries, 'app/router/routes.ts', lineOf(routesText, "path: 'detail/:id'"), '动态参数：id'))
  assert.ok(has(entries, 'app/router/routes.ts', lineOf(routesText, "path: '/'"), '父级路由'))
  assert.ok(has(entries, 'app/router/index.ts', lineOf(files['app/router/index.ts'], 'createRouter('), 'createRouter'))
  assert.ok(has(entries, 'app/router/routes.ts', lineOf(routesText, 'beforeEnter: authGuard'), 'beforeEnter'))
  assert.ok(has(entries, 'app/router/guards.ts', 1, '路由守卫函数 authGuard'))
  assert.ok(has(entries, 'app/router/index.ts', lineOf(files['app/router/index.ts'], 'router.beforeEach'), '全局守卫 beforeEach'))
  assert.ok(entries.some(entry => entry.path === 'app/router/index.ts' && entry.label.includes('守卫接收 params.id')))
  assert.ok(entries.some(entry => entry.path === 'app/router/index.ts' && entry.label.includes('守卫接收 query.redirect')))

  assert.ok(has(entries, 'app/views/Detail.vue', 1, '懒加载目标组件'))
  assert.ok(has(entries, 'app/layouts/Layout.vue', 1, '目标组件'))
  assert.ok(has(entries, 'app/views/Detail.vue', lineOf(files['app/views/Detail.vue'], 'route.params.id'), '接收 params.id'))
  assert.ok(has(entries, 'app/views/Detail.vue', lineOf(files['app/views/Detail.vue'], 'route.query.keyword'), '接收 query.keyword'))
  assert.ok(has(entries, 'app/views/Detail.vue', lineOf(files['app/views/Detail.vue'], 'route.query.tab'), '接收 query.tab'))
  assert.ok(has(entries, 'app/views/Detail.vue', lineOf(files['app/views/Detail.vue'], 'onMounted(loadDetail)'), '页面初始化 onMounted'))
  assert.ok(has(entries, 'app/views/Detail.vue', lineOf(files['app/views/Detail.vue'], 'watch('), '路由参数监听 params'))
  assert.ok(has(entries, 'app/api/detail.ts', lineOf(files['app/api/detail.ts'], "fetch('/api/detail')"), '请求 /api/detail'))
  assert.ok(has(entries, 'app/layouts/Layout.vue', lineOf(files['app/layouts/Layout.vue'], 'route.query.tab'), '接收 query.tab'))
  assert.ok(has(entries, 'app/api/layout.ts', lineOf(files['app/api/layout.ts'], "fetch('/api/layout')"), '请求 /api/layout'))

  assert.ok(!entries.some(entry => entry.path === 'app/views/Unrelated.vue'))
  assert.ok(!entries.some(entry => entry.label.includes('query.home')))

  const concrete = index.lookup('/detail/42', resolve)
  assert.ok(has(concrete, 'app/views/Detail.vue', 1, '懒加载目标组件'))
  assert.ok(has(concrete, 'app/router/routes.ts', lineOf(routesText, "path: 'detail/:id'"), '路由 detail /detail/:id'))

  const legacy = index.lookup('/legacy/7', resolve)
  assert.ok(has(legacy, 'app/router/routes.ts', lineOf(routesText, "redirect: { name: 'detail' }"), '重定向 → 名称 detail'))
  assert.ok(legacy.some(entry => entry.label.includes('重定向目标路由 detail /detail/:id')))
  assert.ok(legacy.some(entry => entry.path === 'app/views/Detail.vue' && entry.label.includes('重定向目标候选')))

  assert.deepEqual(index.lookup('missing-route', resolve), [])
})

test('严格使用 resolve，不把未解析或同名的其他组件串到当前路由', () => {
  const files: Record<string, string> = {
    'pkg/router.ts': `import { createRouter } from 'vue-router'
export const routes = [
  { path: '/missing/:id', name: 'missing', component: () => import('./views/Missing.vue') },
]`,
    'pkg/views/Missing.vue': `<script setup lang="ts">
import { useRoute } from 'vue-router'
const route = useRoute()
const id = route.params.id
</script>`,
    'other/views/Missing.vue': `<script setup lang="ts">
import { useRoute } from 'vue-router'
const route = useRoute()
const id = route.params.id
const other = route.query.other
</script>`,
  }
  const index = indexFiles(files)
  // 故意不解析 .vue 导入，即使同名文件已索引。
  const entries = index.lookup('missing', () => undefined)
  assert.ok(entries.some(entry => entry.path === 'pkg/router.ts' && entry.line === 3 && entry.label.includes('未解析')))
  assert.ok(!entries.some(entry => entry.path === 'pkg/views/Missing.vue'))
  assert.ok(!entries.some(entry => entry.path === 'other/views/Missing.vue'))

  const strict = index.lookup('missing', (from, spec) => {
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec))
    if (base === 'pkg/views/Missing.vue') return 'pkg/views/Missing.vue'
    return
  })
  assert.ok(strict.some(entry => entry.path === 'pkg/views/Missing.vue'))
  assert.ok(!strict.some(entry => entry.path === 'other/views/Missing.vue'))
})

test('识别 Options API 组件守卫、模板接收、命名视图和 created 初始化请求', () => {
  const files: Record<string, string> = {
    'app/router.ts': `import { createRouter } from 'vue-router'
import Page from './views/Page.vue'
export const routes = [
  {
    path: '/page/:slug?',
    name: 'page',
    components: { default: Page, side: () => import('./views/Side.vue') },
  },
]
export const router = createRouter({ routes })`,
    'app/views/Page.vue': `<script>
export default {
  beforeRouteEnter(to) {
    return to.params.slug
  },
  async created() {
    await this.load()
  },
  methods: {
    async load() {
      return fetch('/api/page')
    },
  },
}
</script>
<template>{{ $route.params.slug }} {{ $route.query.page }}</template>`,
    'app/views/Side.vue': `<script setup lang="ts">
import { useRoute } from 'vue-router'
const route = useRoute()
const side = route.query.side
</script>`,
  }
  const index = indexFiles(files)
  const resolve = resolverFor(files)
  const page = index.lookup('page', resolve)
  const routerText = files['app/router.ts']
  const pageText = files['app/views/Page.vue']

  assert.ok(has(page, 'app/router.ts', lineOf(routerText, "path: '/page/:slug?'"), '动态参数：slug'))
  assert.ok(has(page, 'app/views/Page.vue', 1, '目标组件'))
  assert.ok(has(page, 'app/views/Side.vue', 1, '命名视图 side: 懒加载目标组件'))
  assert.ok(page.some(entry => entry.label.includes('组件守卫 beforeRouteEnter')))
  assert.ok(has(page, 'app/views/Page.vue', lineOf(pageText, 'return to.params.slug'), '接收 params.slug'))
  assert.ok(page.some(entry => entry.path === 'app/views/Page.vue' && entry.line === lineOf(pageText, '$route.params.slug') && entry.label.includes('接收 params.slug')))
  assert.ok(page.some(entry => entry.path === 'app/views/Page.vue' && entry.line === lineOf(pageText, '$route.query.page') && entry.label.includes('接收 query.page')))
  assert.ok(has(page, 'app/views/Page.vue', lineOf(pageText, 'async created()'), '页面初始化 created'))
  assert.ok(has(page, 'app/views/Page.vue', lineOf(pageText, "fetch('/api/page')"), '请求 /api/page'))
  assert.ok(page.some(entry => entry.path === 'app/views/Side.vue' && entry.label.includes('接收 query.side')))

  const root = index.lookup('/page', resolve)
  assert.ok(root.some(entry => entry.path === 'app/views/Page.vue' && entry.label.includes('目标组件')))
})

test('更新与删除文件后事实同步，不保留旧读取和旧请求', () => {
  const files: Record<string, string> = {
    'app/router.ts': `import { createRouter } from 'vue-router'
import View from './View.vue'
export const routes = [{ path: '/view/:id', name: 'view', component: View }]
export const router = createRouter({ routes })`,
    'app/View.vue': `<script setup lang="ts">
import { onMounted } from 'vue'
import { useRoute } from 'vue-router'
import { loadOld } from './old'
const route = useRoute()
const id = route.params.id
onMounted(loadOld)
</script>`,
    'app/old.ts': `export async function loadOld() { return fetch('/api/old') }`,
  }
  const index = indexFiles(files)
  const resolve = resolverFor(files)
  const before = index.lookup('view', resolve)
  assert.ok(before.some(entry => entry.path === 'app/View.vue' && entry.label.includes('params.id')))
  assert.ok(before.some(entry => entry.path === 'app/old.ts' && entry.label.includes('/api/old')))

  const nextView = `<script setup lang="ts">
import { useRoute } from 'vue-router'
const route = useRoute()
const slug = route.query.slug
</script>`
  index.update('app/View.vue', nextView)
  const afterUpdate = index.lookup('view', resolve)
  assert.ok(!afterUpdate.some(entry => entry.path === 'app/View.vue' && entry.label.includes('params.id')))
  assert.ok(!afterUpdate.some(entry => entry.path === 'app/old.ts'))
  assert.ok(afterUpdate.some(entry => entry.path === 'app/View.vue' && entry.line === 4 && entry.label.includes('query.slug')))

  index.remove('app/View.vue')
  const afterRemove = index.lookup('view', resolve)
  assert.ok(!afterRemove.some(entry => entry.path === 'app/View.vue'))
  assert.ok(afterRemove.some(entry => entry.path === 'app/router.ts' && entry.label.includes('未解析')))

  index.remove('app/router.ts')
  assert.deepEqual(index.lookup('view', resolve), [])
})
