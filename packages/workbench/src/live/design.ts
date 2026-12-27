// Sent only inside an active Live contract. The model composes these primitives;
// presentation, input handling and disclosures are owned by the host.
export const LIVE_DESIGN = [
  '界面设计：让画面本身即说明。按本题选择能操作的视觉主体，把必要控件放在反馈旁，初值能直接展示问题。背景、依据和推导留在回复正文。页面不重复正文，不堆解释段落、折叠说明、装饰性标题或成排指标。',
  '需要显示数据时，按含义选用 metric（label、value、unit）、bar（label、value 为百分数）或 swatch（label、value 为六位十六进制色值）。',
  '连续调节用 input type="range"，精确输入用 number。标明 label 和 unit，设置合理 min/max/step，标签不重复已有的值和单位。选项可用 button 的 selected={布尔值} 表示状态。边界禁用无效动作。',
  '图形设置紧凑的 viewBox 和简短 label，给出必要的刻度、单位和状态标签。文字使用 currentColor，图形在亮暗背景都应清晰。不要仅靠颜色区分状态。关键变化同步显示为可核对的具体数值或短文本。等分网格可用 gridTemplateColumns:"repeat(5, 1fr)"（1 至 8 列）和十六进制 backgroundColor。优先原生组件，避免依赖自定义样式。',
].join('\n')
