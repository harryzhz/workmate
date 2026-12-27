export const LIVE_DESIGN = [
  '界面设计要让画面本身说明问题。首屏放本题最有用的可操作画面，初值直接展现结论。控件紧邻反馈，给出必要的单位、刻度和状态。不要重复正文、堆解释段落、折叠说明、装饰性大标题或成排指标卡。',
  '按题材选表现形式。物理、几何、天文、算法可用 Canvas 2D 或 SVG 动态重绘，配少量滑块或切换。趋势和对比可用 SVG 折线、柱图或散点，点选或悬停联动关键读数。关系、架构和流程可用贝塞尔流向图、分层拓扑或图与列表切换，高亮所选路径。试算与权衡让参数和结果同屏即时变化。',
  '用宿主 CSS 变量 var(--wm-bg)、--wm-surface、--wm-ink、--wm-muted、--wm-border、--wm-accent、--wm-ok、--wm-warn、--wm-danger、--wm-font、--wm-mono。窄侧栏从 320px 到 900px 和宽屏均自适应，避免横向溢出。保证亮暗对比，不只靠颜色传意。',
  'Canvas 用 getComputedStyle(document.documentElement) 取色，监听窗口 resize 与 wm:themechange 原位重绘，保留当前选择。动画用 requestAnimationFrame，尊重减弱动态效果偏好。所有操作都应支持触屏和键盘。',
].join('\n')
