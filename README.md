# Code Atlas

VSCode 本地预览版。安装 VSIX 和 Vue - Official，打开含 tsconfig.json 的 Vue 3 工作区。将光标放在模板的文案属性上，执行“Code Atlas: 探索文案来源”（Alt+Enter）。在资源管理器的 Code Atlas 视图使用筛选、跳转和历史。

范围：直接导入的 Vue 单文件组件、模板中的简单属性绑定、TypeScript 对象文案表与条件覆盖。显示的是源码候选，不是运行时观测。未覆盖自动注册、动态组件或所有状态组合。

使用 Node.js 22.19+：npm ci、npm test、npm run pack。产物为 dist/code-atlas.vsix。
