# DESIGN.md — 清理助手 Pro 设计契约

## 设计读
读作：桌面系统工具（Windows 磁盘清理）面向「看不懂文件」的普通用户，工具型精密语言，倾向 Linear 式极简 + 数据密集后台的混合（高信息密度、细边框、单强调色、等宽数字）。

## 三旋钮
DESIGN_VARIANCE: 4   # 1 对称 – 10 艺术化混乱 —— 工具型应用，秩序清晰
MOTION_INTENSITY: 4  # 1 静态 – 10 电影级物理 —— 克制动效，只做状态反馈
VISUAL_DENSITY: 7    # 1 画廊 – 10 驾驶舱 —— 紧凑列表 + 1px 分隔线

## 色彩空间：OKLCH
内容区（暖纸白）：
- 背景 base:      oklch(0.965 0.004 85)
- 卡片 surface:   oklch(0.995 0.002 85)
- 次级 surface:   oklch(0.975 0.004 85)
- 前景 fg:        oklch(0.24 0.022 265)
- 次前景 fg2:     oklch(0.40 0.022 265)
- muted:          oklch(0.54 0.018 265)
- 分隔线 line:    oklch(0.905 0.007 85)  /  line-2: oklch(0.945 0.005 85)

铬合金框架（深墨蓝，非纯黑）：
- chrome:         oklch(0.20 0.022 258)
- chrome-2:       oklch(0.255 0.026 258)
- chrome-ink:     oklch(0.93 0.008 258)
- chrome-muted:   oklch(0.68 0.015 258)
- chrome-accent:  oklch(0.78 0.11 250)

语义色（单一强调色 = 钴蓝；风险色严格语义）：
- accent:         oklch(0.50 0.17 255)   hover: oklch(0.45 0.17 255)
- accent-soft:    oklch(0.945 0.03 255)
- ok（放心删）:   oklch(0.50 0.13 155)   soft: oklch(0.955 0.035 155)
- warn（看说明）: oklch(0.53 0.12 72)    soft: oklch(0.96 0.045 85)
- bad（别手删）:  oklch(0.52 0.19 25)    soft: oklch(0.96 0.03 25)

## 字体比例
- 展示 H2:   19px / 650 / tracking -0.01em
- 面板 H3:   16px / 650
- 正文:      13px / 1.55  →  "Noto Sans SC", "Microsoft YaHei UI", "Segoe UI", system-ui
- 辅助:      11.5px / 1.65
- 标签:      10.5px / letter-spacing .08em
- 数字:      font-variant-numeric: tabular-nums（所有体积/计数/时间）
- 等宽:      ui-monospace, Consolas（路径/命令）

## 间距刻度（4px 基准）
4 / 8 / 12 / 14 / 16 / 20 / 24

## 圆角
卡片 12 / 控件 8 / 小标签 5 / 胶囊 99

## 层级与阴影
- 边框：1px line（低对比细线），强调态用 accent / 软色环
- 阴影：分层环境阴影，按墨色着色（非浓黑）：
  0 1px 2px oklch(0.3 0.02 260 / 5%), 0 6px 18px oklch(0.3 0.02 260 / 5%)
- z-index：sticky 2 / bottombar 20 / backdrop 40 / dialog 50 / toast 60

## 动效
- 过渡 150–220ms，缓动 cubic-bezier(.16,1,.3,1)
- 只动 transform / opacity / background / border-color
- 按钮 active 有按压缩放；hover 有反馈
- 尊重 prefers-reduced-motion

## 图标
- **界面图标**：统一使用 Phosphor Icons（regular，currentColor，16–18px）；不用彩色 emoji 当图标
- **应用图标**（`assets/清理助手图标.svg` 源 → `assets/render-icon.js` 渲染 PNG → `assets/make-ico.js` 生成 7 尺寸 `icon.ico`）：
  - 墨色圆角方砖 `#101620`（oklch 0.20 0.022 258，圆角 224/1024）
  - 暖纸白 `#f5f3f0` 的几何扫帚（手柄 + 张开扫头 + 3 道分缝），斜 38°，铺满对角
  - 单一钴蓝 `#0060c1` 只用在箍环一处，做视觉焦点
  - 纯平涂色：无渐变、无高光、无星点、无圆形徽章堆叠；16px 下靠「斜线 + 张开扫头」剪影识别

## 反模式（本契约禁止）
- 紫蓝渐变 / 橙色渐变按钮 / 多强调色打架
- 彩色 emoji 当图标 / 渐变圆形 logo
- 嵌套卡片 / 三等分对称卡 / 纯黑背景 / 浓黑阴影
- 低对比灰字（muted 不低于 4.5:1 可读性区间）
