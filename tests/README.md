# 回归验证

3.3.1 的 `settings-feedback-regressions.mjs` 检查「相关规则」的默认值和保存后的重载。`npm run test:startup` 从 3.3 升级，验证片段和全文下重开透视仍保留选择，切换开关只保存设置，不写聊天或追加 AI 请求。

3.3 的 `rules-regressions.mjs` 覆盖同词分范围、重叠排除、引号、受保护变量和简繁兼容。`rewrite-v3.mjs` 检查三种模式的触发、越界拦截和回退。`deep-clean-regressions.mjs` 验证程序替换改变长度后的对白和排除词坐标。`npm run test:startup` 从 3.2.3 升级到当前构建，验证子规则编辑、搜索直编、导入导出、复制与预设切换。

3.2.3 的 `edited-body.mjs` 覆盖片段与全文中的逐句规则名、同句多次修改、混合来源、删句、名称转义和失效记录。`npm run test:startup` 从上一版加载缓存后切换到当前构建，验证「相关规则」开关、编辑、撤回与恢复，并核对模拟模型调用次数。

3.2.1 测试包含首页规则切换、分组排序、搜索、取消编辑、逐句来源、重复句定位和巡检统计。发布构建使用 Bun（本版使用 1.4.5），仅在改动运行代码、样式或模板后需要先运行 `npm run build`，将生成的当前目录及清单一起提交。安装扩展无需构建。

3.2.2 的巡检回归已纳入现有命令。`rewrite-v3.mjs` 检查三种模式、终稿时机、窗口归属、重复键、多句补改、整句删除、对白和正文保护、空结果与迟到响应。`edited-body.mjs` 检查改写来源与撤回恢复。`preset-globals.mjs` 检查提示词选择和预设保存。`deep-clean-regressions.mjs` 检查助手分支范围、程序投影、跨批次删除及逐条审核。`ui-column.mjs` 覆盖桌面和窄屏清单编辑及提示词对比。模拟请求验证发送内容、次数与写回，不评估真实模型的语言判断。

测试只使用中性示例、模拟接口和隔离数据，不需要真实模型密钥，也不调用收费模型。
浏览器及 YAML 包只作为开发依赖；扩展运行时继续使用宿主已有能力。

```sh
npm install
npx playwright install chromium
npm test
npm run test:ui
```

`npm test` 运行不依赖外部插件源码的单元测试。下面两项集成测试需要显式指定只读源码：

```sh
RULE_ROUTER_SOURCE=/path/to/cultivation-rule-router/index.js \
VERIDIS_SSE_SOURCE=/path/to/Luker/public/scripts/lib/event-source-stream.js \
npm run test:integration
```

路由测试在 VM 中运行真实规则路由的生成回调。流式测试直接加载 Luker 的独立 `EventSourceStream` 模块，覆盖 UTF-8 分片、结束标记、普通 JSON 回退、错误与取消。只测流式时可在 PowerShell 中单独运行下面的命令。

```powershell
$env:VERIDIS_SSE_SOURCE = 'C:\path\to\Luker\public\scripts\lib\event-source-stream.js'
node --test tests/streaming.mjs
```

3.1 的消息处理测试已纳入 `npm test`。可用 `node --test tests/rewrite-v3.mjs` 单独检查预览、AI 开关、提前或延迟回填、取消、续写、保护范围和请求重试。

千千结 DOM/事件契约测试需要固定版本的 `inline-renderer.js`、`backend-client.js`，放在同一个目录中：

```sh
BLAI_MYRIAD_REFERENCE=/path/to/pinned-myriad-source \
BLAI_COMPAT_OUTPUT=test-results/myriad.json \
npm run test:myriad
```

它运行原渲染器与存储客户端，宿主及存储数据响应受控；它不是 Android APK 或真实后台服务测试。

完整入口 A/B 测试需要原版检出目录、当前检出目录及固定的 Luker CSS/jQuery：

```sh
BLAI_AB_BASE=/path/to/workspace \
BLAI_AB_ORIGINAL=Veridis-Rewrite-original-46182c6 \
BLAI_AB_CANDIDATE=/path/to/current-checkout \
BLAI_AB_REFERENCE=/path/to/folder-with-jquery.js-and-luker-style.css \
npm run test:startup
```

该测试按清单加载原版和当前版本。先让同一个浏览器缓存旧版资源 4 小时，再切换为当前版本，验证语义规则、模拟改写、后台比较、来源与撤回恢复。随后模拟打开 700 楼聊天与 DOM 变化，使用 6 倍 CPU 限速检查布局读取、观察器与非预期保存。

可选环境变量：

| 变量 | 用途 |
| --- | --- |
| `BLAI_TEST_CHROME` | 使用已有 Chrome/Chromium 可执行文件；未设置则使用 Playwright 安装的 Chromium |
| `BLAI_TEST_MODULES` | 外部已安装 Playwright 的 `node_modules/` 路径 |
| `VERIDIS_YAML_MODULE` | 宿主已安装的 `yaml` 包路径；未设置则使用开发依赖 |
| `BLAI_TEST_OUTPUT` | 界面检查的输出目录 |

示例使用 POSIX 环境变量写法；PowerShell 中使用 `$env:变量名='值'` 后运行相同的 npm 命令。


## 兼容性与整句回归

`npm test` 包含本地时间显示、整句选取、目标外回抄、单次请求、取消和过期写回检查。测试正文为合成示例。

TauriTavern 路由契约测试另行运行 `npm run test:tauri`。设置 `VERIDIS_TAURI_REFERENCE` 为外部 fixture 目录，并从固定提交 `fff9af0333be97697be2313981699ab0ce35c236` 下载以下文件，分别保存为：

- `tauri240-ai-routes.js`：[ai-routes.js](https://github.com/Darkatse/TauriTavern/blob/fff9af0333be97697be2313981699ab0ce35c236/src/tauri/main/routes/ai-routes.js)
- `tauri240-generation-lifecycle.js`：[generation-lifecycle-service.js](https://github.com/Darkatse/TauriTavern/blob/fff9af0333be97697be2313981699ab0ce35c236/src/tauri/main/services/ai/generation-lifecycle-service.js)

该测试运行固定版本的真实路由与生命周期源码，原生桥接及模型响应由测试替身提供，不代表真实 Tauri 应用或 Android 设备实测。第三方源码不随本仓库重新分发。
