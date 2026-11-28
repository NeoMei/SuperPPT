# 专业风格与 HTML 生成可编辑 PPTX 规范

当用户选择 **专业风格**（`professional`，`engine: "html"`）时，SuperPPT 走 **HTML → 原生可编辑 OOXML PPTX** 路径（0 次外部生图调用）。

## 核心铁律（源自 executive-pptx 工程规范）

1. **可编辑正文与图表**
   - 所有文本、卡片、胶囊标签、表格、箭头、柱状对比图、100% 堆叠比例条与环形图，均由引擎转为 原生可编辑 OOXML 对象。
   - 仅两类纯视觉装饰允许使用高分 PNG：
     1. 无文字 `16:9` 几何封面底图（`2560×1440`，`<div data-pptx-bg="cover" data-palette="mid">`）；
     2. `1:1` 极简圆底矢量图标（`140×140` RGBA，`<i data-pptx-icon="sparkles">`），嵌入时严格 `width === height`。
2. **版式多样性与呼吸感**
   - 整套 PPT 先规划页面结构映射，**禁止连续两页使用相同版式**。
   - 保持 `25%–35%` 留白与 `0.6 in`（`58 px`）左右页边距；画布严格 `1280×720 px`（对应 `12192000 × 6858000 EMU`，`screen16x9`）。
   - 避免中文短句在窄栏末尾出现 1–2 个汉字的「孤字换行」。
3. **精细化 OOXML 质感（引擎自动保障）**
   - 圆角按短边动态归一化（`radius_in / min(w, h)`），宽卡与窄卡弧度一致；
   - 卡片顶部/左侧色条内嵌并圆角化，不戳出卡片圆角；
   - 显式写入 `a:latin` / `a:ea` / `a:cs` 东亚字体三元组（默认 `PingFang SC`）；
   - 白底卡片带 `8%` 透明度柔和原生阴影，空装饰条清零默认文本内边距。
4. **版式参考**
   - Hero 深色几何封面 / 主线叙事+编号议程 / 顶部 KPI+左环形图+右分类卡 / 痛点诊断→架构升级对照 / 5 步主链路+功能矩阵 / 2×2 四象限能力卡 / 人机边界 VS 双栏 / 全流程痛点×能力原生表格矩阵 / 分层全景架构蓝图 / 4 步横向递进流 / 三支柱竖卡+横向能力带 / 大数字 Hero 竖卡+右双卡 / 战略双阶段时间轴 / 投入产权+原生横柱对比图 / 模式卡+原生 100% 堆叠比例条 / 双轨并列卡 / 行动清单 / 递进路线图。

## HTML 声明式标记约定（1280×720 画布）

- 根容器：`<div class="slide" data-pptx-slide style="width:1280px;height:720px;position:relative;overflow:hidden;">`
- 无文字几何封面底图：`<div data-pptx-bg="cover" data-palette="cool|mid|warm"></div>`
- 1:1 极简圆底图标（内置 15 种：`alert` / `wrench` / `flow` / `sparkles` / `scan` / `excel` / `map` / `doc` / `bot` / `user_check` / `cloud` / `server` / `handshake` / `check_circle` / `rocket`）：
  `<i data-pptx-icon="sparkles" style="width:42px;height:42px;display:block"></i>`
- 原生环形图（`holeSize=62` + 环心 KPI）：
  `<div data-pptx-chart="doughnut" data-categories='["AI自动","人工复核"]' data-values='[80,20]' data-colors='["#0D9488","#0F294A"]' data-hole-size="62" data-center-big="80%" data-center-sub="自动化率" style="width:220px;height:220px"></div>`
- 原生 100% 堆叠比例条：
  `<div data-pptx-chart="stacked-bar" data-segments='[{"ratio":0.7,"label":"70% 自动化","color":"#0D9488"},{"ratio":0.3,"label":"30% 专家复核","color":"#0F294A"}]' style="width:520px;height:44px"></div>`
- 原生柱状对比图：
  `<div data-pptx-chart="bar-chart" data-orientation="horizontal" data-items='[{"label":"方案A","value":85,"displayValue":"85%","color":"#0D9488"}]' style="width:520px;height:180px"></div>`
- 原生方向箭头：`<div data-pptx-shape="right-arrow" data-color="#0D9488" style="width:24px;height:24px"></div>`
- 原生表格：按从左至右的列序编写，使用标准 `<table><tr><th>...</th></tr><tr><td>...</td></tr></table>`

## 批次执行

使用本机 Google Chrome 或 Chromium 计算 HTML 布局并渲染 PPTX 预览。可通过 `SUPERPPT_CHROME_PATH` 指定浏览器可执行文件。每页使用一个 `1280×720` 的 `data-pptx-slide` 容器。用内联样式或文档内的 CSS 排版，节点坐标相对于此容器。将裁剪限制在幻灯片画布，卡片和文字框内的内容应完整可见。需要叠放时将背景节点写在前面，前景节点写在后面。使用实色文字、边框和填充，允许完全透明的背景。富文本行内标签用于字体样式，底色或描边放在独立卡片或标签框。使用内置图标和封面底图。正文、表格、箭头和图表数据遵循上方标记约定。

专业风格使用上述元素和样式约定编写逐页 HTML。正文支持字体、字号、颜色、粗体、斜体、对齐和换行。表达旧值或作废条款时，请写明“原价”“已撤回”等含义。单元格支持实线边框、实色填充和四边内边距。复用已有网页时，先把所需内容整理到这套幻灯片格式中。

从 job 读取锁定的配色、档位及逐页提示词，参考用户给出的资料与已确认的样页。为每个未完成的页面编写静态 HTML。已提供的静态 HTML 可按页面使用相同的容器和元素约定转换。

```typescript
import { pageRequestPrompt, readBatchCheckpoint, readBatchJob, readPageProgress, renderTaskHtmlPage } from './src/generation/task-batch.js';

const job = await readBatchJob(root, jobId);
const checkpoint = await readBatchCheckpoint(root, jobId);
const pageSpec = job.pages.find(item => !checkpoint.completed[item.slideId]);
if (pageSpec) {
  const prompt = pageRequestPrompt(job, pageSpec.slideId);
  // Agent 根据 prompt 编写 htmlSource，随后提交这一页。
  const { page, warnings } = await renderTaskHtmlPage(root, jobId, pageSpec.slideId, htmlSource);
  // 检查 warnings 以及生成后的 PPTX 预览。整套生成时逐页展示。
  if (job.kind === 'deck') {
    const progress = await readPageProgress(root, jobId, page.slideId);
    // 把 progress.previewMarkdown 与当前页码发到对话，再继续下一页。
  }
}
```

转换成功后会保存 HTML、单页可编辑 PPTX 和预览图，同时提交 checkpoint。若转换失败，修正该页 HTML 后可以在同一批次重试。读 checkpoint 复用成功页，整批结果使用 `requestCount: 0`。新生成页直接用 checkpoint 中的 `pages[slideId]`，job 自带的缓存页使用 `{ slideId, status: 'cached', artifact: pageSpec.cached, provider: null, channel: null }`。

样页和整套沿用 `review-images` 验收。预览根据导出的 PPTX 对象生成，需检查文字换行、遮挡和图表语义，尤其留意报告中的潜在文字溢出。验收通过后自动组装整套 PPTX。单页重生成使用同一接口，候选文件仍须在 `edit-review` 确认。
