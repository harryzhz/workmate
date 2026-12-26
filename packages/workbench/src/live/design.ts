// Sent only inside an active Live contract. The model composes these primitives;
// presentation, input handling and disclosures are owned by the host.
export const LIVE_DESIGN = [
  '界面设计：按本题的探索目标组织界面，不套固定模板。用一句 h3 说清操作目标，选一个可操作图示、对比或关键结果作视觉中心。让控件紧邻反馈，先给有意义的初值。避免重复结论、装饰性卡片和满屏指标。',
  '用 <metric label="名称" value={数值或短文本} unit="单位"/> 突出关键结果；<bar label="进度" value={百分数}/> 表示 0–100。<swatch label="名称" value={六位十六进制颜色字符串}/> 显示色样和色值。可用 <details label="计算依据">…</details> 折叠次要解释，关键变化放在外面。',
  '连续调节用 input type="range"，精确输入用 number。标明 label 和 unit，设置合理 min/max/step，标签不重复已有的值和单位。用 row 并列相关操作或少量预设，button variant="primary" 标出主要动作，selected={布尔值} 表示当前选项。边界禁用无效动作。保留回退或重置。',
  '图形设置紧凑的 viewBox 和简短 label，给出必要的刻度、单位和状态标签。文字使用 currentColor，图形在亮暗背景都应清晰。不要仅靠颜色区分状态。关键变化同步显示为可核对的具体数值或短文本。等分网格可用 gridTemplateColumns:"repeat(5, 1fr)"（1 至 8 列）和十六进制 backgroundColor。优先原生组件，避免依赖自定义样式。',
].join('\n')
