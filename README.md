# Code Atlas

VSCode 本地预览版。安装 VSIX 和 Vue - Official，打开含 tsconfig.json 的 Vue 3 工作区。将光标放在模板的表达式上，执行“Code Atlas: 探索文案来源”（Alt+Enter 或右键菜单）会自动进入深度追踪；在资源管理器的 Code Atlas 视图使用筛选、跳转和历史。编辑器内不显示内联探索按钮。

范围：直接导入的 Vue 单文件组件、模板中的简单属性绑定、TypeScript 对象文案表与条件覆盖，本地 computed 的选项查找与空值默认文案，以及部分 computed 数组文案（map、find 和同文件 switch 返回值）。显示的是源码候选，不是运行时观测。未覆盖自动注册、动态组件或所有状态组合。

## 深度追踪：DeepSeek 或兼容服务

在 VSCode 用户设置中搜索 codeAtlas。使用 DeepSeek 官方服务时，基础地址填 https://api.deepseek.com，模型 ID 用服务商当前提供的 Chat Completions 模型名。自定义 HTTPS 地址可以包含代理路径、/v1 或完整 /chat/completions；插件只在缺少时追加 /chat/completions。模型名留空时不启动追踪。基础地址留空仍连接 127.0.0.1 上的 codeAtlas.port（默认 11434）。

1. 在命令面板运行“Code Atlas: 设置 API Key”。密钥按最终接口地址存入 VSCode SecretStorage，不写进 settings.json。更换域名或路径后需对新地址设置密钥。清除时先切换至对应地址，再运行“Code Atlas: 清除当前地址的 API Key”。
2. 在 Vue 模板按 Alt+Enter 或右键探索；本地定位完成后会自动发起深度追踪。有多条父级传参时选择分支，其余直接从当前选中位置开始。选定后直接向配置的模型发送选中位置和相关源码片段，不再弹出授权确认；未配置模型或密钥时保留本地结果。也可以在 Code Atlas 视图点望远镜重新追踪。
3. 深度追踪不依赖本地预识别出的业务规则：模型可在当前工作区内只读搜索源码、读取指定文件范围、查询定义和引用继续找路，但不能访问工作区外、执行命令或修改文件。一次追踪最多 10 次模型请求，后续上下文可能含敏感源码并产生费用。插件不跟随重定向。请求按 DeepSeek JSON Output 规范发送 `response_format: {"type":"json_object"}`，提示词包含 JSON 输出样例；不支持该参数的兼容服务可能返回 HTTP 错误。模型偶发返回空内容时会自动重试一次，日志会记录这次重试。搜索工具在本机找到 `rg` 命令时优先用 `rg` 加速，否则使用内置扫描；两者都只读当前工作区，并会合并编辑器里尚未保存的内容。最终步骤由本地核对源码位置后在“AI 推断”中展示，请点击源码核对。

如果目标工程存在 `.codestable/requirements/CONTEXT.md` 或与当前包匹配的 `.codestable/requirements/contexts/*.md`，深度追踪会把这些文档的工作区相对路径列给 AI，由 AI 按需只读打开，用于理解业务术语、页面流程和规则；没有这些文档时自动跳过。文档只作为参考资料，不能代替对源码的核对。

深度追踪有结果时，面板只展示 AI 推断路径和断点；追踪未完成或未配置模型时才显示本地已识别的关系作为回退。长内容自动换行，点击“详细说明”或“取值条件”展开，点击下方文件名跳到源码。“尚未确认”表示当前证据不足，和语言服务报错是两回事。结果只在当前结果展示的源码变化时失效，查看其他源码不会清空。

仅支持受信任的本地工作区。本地模型若转发请求，也需要核实其隐私策略。

命令面板执行“Code Atlas: 查看追踪日志”，按编号查看每次深度追踪的系统提示词、各轮新增上下文、模型原文、结束原因、工具查询和错误。日志包含源码片段，分享前请脱敏；可在输出面板清空。

在设置中搜索 codeAtlas.reasoningEffort。默认沿用服务商配置。DeepSeek 原生关闭思考选 disabled，兼容接口可按其支持范围选 none 或 low。codeAtlas.maxTokens 默认 4096，限制每次输出。日志记录实际发送的选项和服务端报告的用量。

使用 Node.js 22.19+：npm ci、npm test、npm run pack。产物为 dist/code-atlas.vsix。
