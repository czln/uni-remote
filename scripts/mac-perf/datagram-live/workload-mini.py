#!/usr/bin/env python3
"""Realistic 4K daily-use desktop workload server for Mac mini live A/B/C/D tests.

Serves a self-contained, zero-external-dependency multi-pane macOS workspace over
localhost HTTP containing:
  1. Long syntax-highlighted code & technical documentation scrolling view
  2. Interactive text editor with instant character echo and live frame counter
  3. Smooth 60/120 Hz pointer-draggable workspace cards
  4. Rich editorial & high-detail procedural photography feed (cached canvas bitmaps)

Supports --auto-scroll (yields immediately when real mouse/wheel/key input arrives
over Uni Remote), --duration <sec>, --no-open, and headless --self-test.
"""

from __future__ import annotations

import argparse
import html
import http.server
import json
import os
import signal
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
from typing import Any

LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
ALLOWED_BROWSERS = frozenset({"default", "Safari", "Google Chrome", "Arc", "Firefox"})
MAX_HEARTBEAT_BYTES = 4096


def build_workspace_html(*, auto_scroll: bool, theme: str, idle_resume_sec: float) -> str:
    """Return the complete self-contained HTML for the 4K multi-pane workspace."""
    init_config = json.dumps(
        {
            "autoScroll": bool(auto_scroll),
            "theme": theme if theme in ("dark", "light") else "dark",
            "idleResumeMs": max(500, int(round(idle_resume_sec * 1000))),
        },
        separators=(",", ":"),
    )
    safe_theme = html.escape(theme if theme in ("dark", "light") else "dark", quote=True)
    template = r"""<!DOCTYPE html>
<html lang="zh-CN" data-theme="__SAFE_THEME__">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Workbench · 4K 日常桌面负载</title>
<style>
:root {
  --bg: #0f1218;
  --bg-elev: #161b24;
  --bg-pane: #131820;
  --bg-card: #1c2330;
  --bg-input: #0c1016;
  --border: #263042;
  --border-strong: #374661;
  --text: #e6ecf5;
  --text-muted: #93a2ba;
  --text-dim: #66758f;
  --accent: #4f8cff;
  --accent-soft: rgba(79, 140, 255, 0.16);
  --ok: #38d39f;
  --warn: #f5b942;
  --danger: #ff6b7a;
  --code-kw: #c792ea;
  --code-fn: #82aaff;
  --code-str: #c3e88d;
  --code-num: #f78c6c;
  --code-cm: #677691;
  --code-ty: #ffcb6b;
  --shadow: 0 10px 28px rgba(0, 0, 0, 0.35);
  --font-sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif;
  --font-mono: "SF Mono", ui-monospace, Menlo, Monaco, Consolas, monospace;
}
html[data-theme="light"] {
  --bg: #eef2f7;
  --bg-elev: #ffffff;
  --bg-pane: #f8fafd;
  --bg-card: #ffffff;
  --bg-input: #ffffff;
  --border: #d5deea;
  --border-strong: #b4c2d6;
  --text: #162030;
  --text-muted: #4c5d75;
  --text-dim: #73839b;
  --accent: #2563eb;
  --accent-soft: rgba(37, 99, 235, 0.12);
  --ok: #0e9f6e;
  --warn: #c27803;
  --danger: #e02424;
  --code-kw: #7c3aed;
  --code-fn: #1d4ed8;
  --code-str: #15803d;
  --code-num: #c2410c;
  --code-cm: #64748b;
  --code-ty: #b45309;
  --shadow: 0 8px 24px rgba(15, 23, 42, 0.10);
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-sans);
  font-size: 13px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
.app-shell {
  display: grid;
  grid-template-rows: 46px 1fr;
  grid-template-columns: 230px 1fr;
  width: 100vw;
  height: 100vh;
}
.topbar {
  grid-column: 1 / -1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 14px;
  background: var(--bg-elev);
  border-bottom: 1px solid var(--border);
  user-select: none;
}
.brand {
  display: flex;
  align-items: center;
  gap: 10px;
  font-weight: 600;
  letter-spacing: -0.01em;
}
.dots { display: flex; gap: 6px; }
.dot { width: 10px; height: 10px; border-radius: 50%; }
.dot.r { background: #ff5f57; }
.dot.y { background: #febc2e; }
.dot.g { background: #28c840; }
.telemetry-strip {
  display: flex;
  align-items: center;
  gap: 8px;
  font-family: var(--font-mono);
  font-size: 12px;
}
.pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 9px;
  border-radius: 999px;
  background: var(--bg-card);
  border: 1px solid var(--border);
  color: var(--text);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.pill strong { color: var(--accent); font-weight: 600; }
.pill.state-auto { border-color: var(--ok); color: var(--ok); }
.pill.state-user { border-color: var(--warn); color: var(--warn); }
.pill.state-paused { border-color: var(--border-strong); color: var(--text-muted); }
.controls {
  display: flex;
  align-items: center;
  gap: 6px;
}
button, select {
  font-family: var(--font-sans);
  font-size: 12px;
  color: var(--text);
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 4px 10px;
  cursor: pointer;
}
button:hover, select:hover { border-color: var(--accent); }
.sidebar {
  background: var(--bg-elev);
  border-right: 1px solid var(--border);
  padding: 12px 10px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  overflow-y: auto;
}
.side-section h3 {
  margin: 0 0 6px 6px;
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--text-dim);
}
.tree-list { list-style: none; margin: 0; padding: 0; }
.tree-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 8px;
  border-radius: 6px;
  color: var(--text-muted);
  font-size: 12px;
  cursor: pointer;
}
.tree-item:hover, .tree-item.active {
  background: var(--accent-soft);
  color: var(--text);
}
.tree-badge {
  font-family: var(--font-mono);
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--bg-card);
  border: 1px solid var(--border);
  color: var(--text-dim);
}
.stat-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
}
.stat-box {
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 7px 8px;
}
.stat-box .k { font-size: 10px; color: var(--text-dim); }
.stat-box .v {
  font-family: var(--font-mono);
  font-size: 14px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.workspace-grid {
  display: grid;
  grid-template-columns: 1.15fr 0.85fr;
  grid-template-rows: 1.15fr 0.85fr;
  gap: 10px;
  padding: 10px;
  overflow: hidden;
}
.pane {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--bg-pane);
  border: 1px solid var(--border);
  border-radius: 10px;
  overflow: hidden;
}
.pane-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 12px;
  background: var(--bg-elev);
  border-bottom: 1px solid var(--border);
  font-size: 12px;
  font-weight: 600;
  user-select: none;
}
.pane-meta {
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 400;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}
/* Pane 1: Code & Docs */
.docs-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 16px 20px 48px 20px;
  scroll-behavior: auto;
}
.doc-title {
  margin: 0 0 6px 0;
  font-size: 20px;
  letter-spacing: -0.02em;
}
.doc-lead {
  margin: 0 0 14px 0;
  color: var(--text-muted);
  font-size: 13px;
}
.callout {
  padding: 10px 12px;
  margin: 12px 0;
  border-left: 3px solid var(--accent);
  background: var(--accent-soft);
  border-radius: 0 6px 6px 0;
  font-size: 12.5px;
}
.doc-section h2 {
  margin: 20px 0 8px 0;
  font-size: 15px;
  padding-bottom: 4px;
  border-bottom: 1px solid var(--border);
}
.doc-table {
  width: 100%;
  border-collapse: collapse;
  margin: 10px 0 14px 0;
  font-size: 12px;
}
.doc-table th, .doc-table td {
  text-align: left;
  padding: 6px 8px;
  border: 1px solid var(--border);
}
.doc-table th { background: var(--bg-card); color: var(--text-muted); font-weight: 600; }
.code-block {
  background: var(--bg-input);
  border: 1px solid var(--border);
  border-radius: 8px;
  margin: 10px 0 16px 0;
  overflow: hidden;
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.55;
}
.code-bar {
  display: flex;
  justify-content: space-between;
  padding: 4px 10px;
  background: var(--bg-card);
  border-bottom: 1px solid var(--border);
  font-size: 11px;
  color: var(--text-muted);
}
.code-lines { padding: 8px 0; }
.code-row {
  display: grid;
  grid-template-columns: 44px 1fr;
  padding: 0 12px 0 0;
}
.code-row:hover { background: var(--accent-soft); }
.ln {
  text-align: right;
  padding-right: 12px;
  color: var(--text-dim);
  user-select: none;
  font-variant-numeric: tabular-nums;
}
.src { white-space: pre-wrap; word-break: break-word; }
.kw { color: var(--code-kw); }
.fn { color: var(--code-fn); }
.str { color: var(--code-str); }
.num { color: var(--code-num); }
.cm { color: var(--code-cm); }
.ty { color: var(--code-ty); }
/* Pane 2: Interactive Editor & Keystroke Echo */
.echo-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 12px;
  background: var(--bg-card);
  border-bottom: 1px solid var(--border);
  font-family: var(--font-mono);
  font-size: 11.5px;
}
.echo-tape {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 2px 8px;
  border-radius: 5px;
  background: var(--bg-input);
  border: 1px solid var(--border-strong);
  color: var(--ok);
  font-weight: 600;
}
.editor-split {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 1.15fr 0.85fr;
}
#editor-input {
  width: 100%;
  height: 100%;
  resize: none;
  border: 0;
  border-right: 1px solid var(--border);
  outline: none;
  padding: 12px 14px;
  background: var(--bg-input);
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 12.5px;
  line-height: 1.6;
}
#editor-input:focus { box-shadow: inset 0 0 0 1px var(--accent); }
.editor-preview {
  overflow-y: auto;
  padding: 12px 14px;
  font-size: 12.5px;
  color: var(--text-muted);
}
.editor-preview h4 { margin: 0 0 6px 0; color: var(--text); font-size: 13px; }
.editor-preview p { margin: 4px 0; white-space: pre-wrap; word-break: break-word; }
/* Pane 3: Draggable Workspace Cards */
.board-surface {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  background-image: radial-gradient(circle at 1px 1px, var(--border) 1px, transparent 0);
  background-size: 20px 20px;
  touch-action: none;
}
.board-lanes {
  position: absolute;
  inset: 0;
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  pointer-events: none;
}
.lane {
  border-right: 1px dashed var(--border);
  padding: 8px 10px;
}
.lane:last-child { border-right: 0; }
.lane-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-dim);
  text-transform: uppercase;
  letter-spacing: 0.05em;
}
.workspace-card {
  position: absolute;
  left: 0;
  top: 0;
  width: clamp(164px, 29%, 215px);
  padding: 10px 11px;
  background: var(--bg-card);
  border: 1px solid var(--border-strong);
  border-radius: 10px;
  box-shadow: var(--shadow);
  cursor: grab;
  user-select: none;
  will-change: transform;
}
.workspace-card.dragging {
  cursor: grabbing;
  border-color: var(--accent);
  box-shadow: 0 16px 38px rgba(0, 0, 0, 0.45);
}
.card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 5px;
}
.tag {
  font-size: 10px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent);
}
.tag.ok { background: rgba(56, 211, 159, 0.15); color: var(--ok); }
.tag.warn { background: rgba(245, 185, 66, 0.16); color: var(--warn); }
.card-title { font-weight: 600; font-size: 12.5px; margin-bottom: 4px; }
.card-desc { font-size: 11.5px; color: var(--text-muted); margin-bottom: 8px; }
.card-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--text-dim);
}
/* Pane 4: Rich Photo & Editorial Feed */
.feed-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 12px 14px 40px 14px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.article-card {
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: 10px;
  overflow: hidden;
}
.photo-canvas {
  display: block;
  width: 100%;
  height: 175px;
  background: #101622;
}
.article-body { padding: 11px 13px 13px 13px; }
.article-kicker {
  font-size: 10.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--accent);
  margin-bottom: 3px;
}
.article-title { margin: 0 0 5px 0; font-size: 15px; line-height: 1.3; }
.article-copy { margin: 0 0 8px 0; font-size: 12.5px; color: var(--text-muted); }
.article-meta {
  display: flex;
  justify-content: space-between;
  font-size: 11px;
  color: var(--text-dim);
  font-family: var(--font-mono);
}
</style>
</head>
<body>
<div class="app-shell">
  <header class="topbar">
    <div class="brand">
      <div class="dots" aria-hidden="true"><span class="dot r"></span><span class="dot y"></span><span class="dot g"></span></div>
      <span>Workbench · 4K 真实桌面对照</span>
    </div>
    <div class="telemetry-strip">
      <span class="pill">FRAME <strong id="frame-counter">#000000</strong></span>
      <span class="pill">rAF <strong id="fps-meter">0.0</strong> FPS</span>
      <span class="pill">CLK <strong id="clock-readout">--:--:--.---</strong></span>
      <span class="pill state-auto" id="activity-pill">AUTO-SCROLL</span>
    </div>
    <div class="controls">
      <select id="preset-select" aria-label="活动模式">
        <option value="mixed" selected>综合日常 (阅读+卡片+资讯)</option>
        <option value="reading">稳态阅读滚动</option>
        <option value="still">静止审阅</option>
      </select>
      <button type="button" id="btn-auto">暂停自动滚动</button>
      <button type="button" id="btn-theme">切换明暗</button>
      <button type="button" id="btn-reset">重置卡片</button>
    </div>
  </header>

  <aside class="sidebar">
    <div class="side-section">
      <h3>工作区文件</h3>
      <ul class="tree-list" id="file-tree">
        <li class="tree-item active" data-jump="sec-arch"><span>datagram-transport.md</span><span class="tree-badge">RFC</span></li>
        <li class="tree-item" data-jump="sec-sender"><span>Sender.mm</span><span class="tree-badge">ObjC++</span></li>
        <li class="tree-item" data-jump="sec-fec"><span>Fragments.hpp</span><span class="tree-badge">C++20</span></li>
        <li class="tree-item" data-jump="sec-receiver"><span>Receiver.hpp</span><span class="tree-badge">C++20</span></li>
        <li class="tree-item" data-jump="sec-bench"><span>abba-protocol.md</span><span class="tree-badge">SOP</span></li>
      </ul>
    </div>
    <div class="side-section">
      <h3>实时交互回显</h3>
      <div class="stat-grid">
        <div class="stat-box"><div class="k">按键次数</div><div class="v" id="stat-keys">0</div></div>
        <div class="stat-box"><div class="k">滚动事件</div><div class="v" id="stat-scrolls">0</div></div>
        <div class="stat-box"><div class="k">卡片拖动</div><div class="v" id="stat-drags">0</div></div>
        <div class="stat-box"><div class="k">距上次输入</div><div class="v" id="stat-idle">0.0s</div></div>
      </div>
    </div>
    <div class="side-section">
      <h3>画布信息</h3>
      <div class="stat-box">
        <div class="k">逻辑视口 / DPR</div>
        <div class="v" id="stat-viewport">—</div>
      </div>
    </div>
  </aside>

  <main class="workspace-grid">
    <!-- Pane 1: Long code & documentation scrolling view -->
    <section class="pane" id="pane-docs" aria-label="长代码与技术文档阅读区">
      <div class="pane-header">
        <span>技术文档与源码阅读 · datagram-transport.md</span>
        <span class="pane-meta" id="docs-pos">scroll 0 / 0 px</span>
      </div>
      <div class="docs-scroll" id="docs-scroll"></div>
    </section>

    <!-- Pane 3: Smooth draggable workspace cards -->
    <section class="pane" id="pane-board" aria-label="可拖动工作区卡片">
      <div class="pane-header">
        <span>任务白板 · 120Hz 平滑拖动卡片</span>
        <span class="pane-meta" id="board-pos">pointer idle</span>
      </div>
      <div class="board-surface" id="board-surface">
        <div class="board-lanes">
          <div class="lane"><div class="lane-title">进行中 · In Progress</div></div>
          <div class="lane"><div class="lane-title">联调核验 · Review</div></div>
          <div class="lane"><div class="lane-title">已就绪 · Ready</div></div>
        </div>
      </div>
    </section>

    <!-- Pane 2: Interactive text editor with visible frame counter & echo -->
    <section class="pane" id="pane-editor" aria-label="交互式文本编辑与按键回显">
      <div class="pane-header">
        <span>交互式笔记编辑器 · 按键即时回显</span>
        <span class="pane-meta" id="editor-meta">Last Key: — · Seq #0 · Frame #000000</span>
      </div>
      <div class="echo-banner">
        <span>ECHO</span>
        <div class="echo-tape" id="echo-tape">在此输入任意文字测试远控打字回显（支持中英文与快捷键）…</div>
        <span id="echo-delta">Δt — ms</span>
      </div>
      <div class="editor-split">
        <textarea id="editor-input" spellcheck="false" aria-label="交互文本编辑区"># 4K 日常远控体验记录

- 场景：阅读长文档 + 拖动白板卡片 + 实时打字 + 图文流浏览
- 验证目标：Wi-Fi 抖动慢窗下 QUIC 数据报 + FEC 的卡顿抑制与快速恢复

## 待观察现象
1. 快速滚轮上下翻阅代码时，字迹清晰且无连续长停顿。
2. 鼠标连续拖动卡片跨越三栏时，跟手度与帧间隔保持平稳。
3. 连续敲击键盘输入字符时，上方 ECHO 条与帧号同步刷新。
</textarea>
        <div class="editor-preview" id="editor-preview"></div>
      </div>
    </section>

    <!-- Pane 4: Rich photo & editorial article feed -->
    <section class="pane" id="pane-feed" aria-label="高清图文与摄影资讯流">
      <div class="pane-header">
        <span>高清摄影与深度专栏流 · 4K 纹理复杂度</span>
        <span class="pane-meta" id="feed-pos">scroll 0 / 0 px</span>
      </div>
      <div class="feed-scroll" id="feed-scroll"></div>
    </section>
  </main>
</div>

<script>
(() => {
  const INIT = __INIT_CONFIG__;
  const params = new URLSearchParams(window.location.search);
  let autoScrollEnabled = params.has('autoScroll') ? params.get('autoScroll') !== '0' : INIT.autoScroll;
  let preset = params.get('preset') || 'mixed';
  const idleResumeMs = Number(params.get('idleResumeMs')) || INIT.idleResumeMs;
  if (params.get('theme') === 'light' || params.get('theme') === 'dark') {
    document.documentElement.dataset.theme = params.get('theme');
  }

  const $ = id => document.getElementById(id);
  const frameCounterEl = $('frame-counter');
  const fpsMeterEl = $('fps-meter');
  const clockEl = $('clock-readout');
  const activityPill = $('activity-pill');
  const docsScroll = $('docs-scroll');
  const feedScroll = $('feed-scroll');
  const boardSurface = $('board-surface');
  const editorInput = $('editor-input');
  const editorPreview = $('editor-preview');
  const echoTape = $('echo-tape');
  const echoDelta = $('echo-delta');
  const editorMeta = $('editor-meta');
  const docsPos = $('docs-pos');
  const feedPos = $('feed-pos');
  const boardPos = $('board-pos');
  const statKeys = $('stat-keys');
  const statScrolls = $('stat-scrolls');
  const statDrags = $('stat-drags');
  const statIdle = $('stat-idle');
  const statViewport = $('stat-viewport');
  const presetSelect = $('preset-select');
  const btnAuto = $('btn-auto');

  presetSelect.value = ['mixed', 'reading', 'still'].includes(preset) ? preset : 'mixed';

  let frameCount = 0;
  let measuredFps = 0;
  let fpsFrames = 0;
  let fpsWindowStart = performance.now();
  let lastUserInputAt = -1e9;
  let keyCount = 0;
  let scrollEventCount = 0;
  let dragEventCount = 0;
  let lastKeyAt = 0;
  let echoBuffer = '';
  let activeDrag = null;
  let programmaticScroll = false;

  function markUserInput() {
    lastUserInputAt = performance.now();
  }

  function isUserActive(now) {
    return (now - lastUserInputAt) < idleResumeMs;
  }

  // --- 1. Populate realistic long technical documentation & syntax-highlighted code ---
  function makeCodeBlock(filename, lang, lines) {
    const wrap = document.createElement('div');
    wrap.className = 'code-block';
    const bar = document.createElement('div');
    bar.className = 'code-bar';
    const left = document.createElement('span');
    left.textContent = filename;
    const right = document.createElement('span');
    right.textContent = lang + ' · ' + lines.length + ' 行';
    bar.append(left, right);
    const body = document.createElement('div');
    body.className = 'code-lines';
    lines.forEach((tokens, idx) => {
      const row = document.createElement('div');
      row.className = 'code-row';
      const ln = document.createElement('span');
      ln.className = 'ln';
      ln.textContent = String(idx + 1);
      const src = document.createElement('span');
      src.className = 'src';
      for (const [cls, text] of tokens) {
        if (!cls) src.append(document.createTextNode(text));
        else {
          const s = document.createElement('span');
          s.className = cls;
          s.textContent = text;
          src.append(s);
        }
      }
      row.append(ln, src);
      body.append(row);
    });
    wrap.append(bar, body);
    return wrap;
  }

  function buildDocs() {
    const frag = document.createDocumentFragment();
    const header = document.createElement('div');
    header.id = 'sec-arch';
    const h1 = document.createElement('h1');
    h1.className = 'doc-title';
    h1.textContent = '局域网低延迟 4K120 桌面传输设计备忘（RFC 9221 + 字节背压）';
    const lead = document.createElement('p');
    lead.className = 'doc-lead';
    lead.textContent = '记录 Apple Silicon 双机 3840×2160@120 桌面流在 Wi-Fi 瞬时抖动下的排队、FEC 恢复与帧龄预算分析。';
    const callout = document.createElement('div');
    callout.className = 'callout';
    callout.textContent = '设计原则：单个 Wi-Fi 丢包不应阻塞后续关键帧与交互回显；所有数据报负载统一受限于协商后的 512–1200 字节 MTU，避免分片与跨链路黑洞。';
    header.append(h1, lead, callout);
    frag.append(header);

    const table = document.createElement('table');
    table.className = 'doc-table';
    const thead = document.createElement('thead');
    const thr = document.createElement('tr');
    ['对照组', 'mediaMode', '传输与背压机制', '预期状态标记', '慢窗目标'].forEach(t => {
      const th = document.createElement('th');
      th.textContent = t;
      thr.append(th);
    });
    thead.append(thr);
    const tbody = document.createElement('tbody');
    [
      ['Arm A', '0', 'TLS/TCP 默认可靠流 + 帧数额度', 'route-tcp', '基线对照'],
      ['Arm B', '4', 'TLS/TCP + BDP 字节背压准入', 'route-credit', '验证大帧/抖动背压收益'],
      ['Arm C', '2', 'QUIC DATAGRAM 无 FEC + 快速 IDR 同步', 'route-datagram', '隔离无队头阻塞收益'],
      ['Arm D', '1', 'QUIC DATAGRAM + 10+1 组内 XOR FEC', 'route-fec', '慢窗卡顿与回显 P95 降幅 >= 30%'],
    ].forEach(cols => {
      const tr = document.createElement('tr');
      cols.forEach(c => {
        const td = document.createElement('td');
        td.textContent = c;
        tr.append(td);
      });
      tbody.append(tr);
    });
    table.append(thead, tbody);
    frag.append(table);

    const sections = [
      {
        id: 'sec-sender',
        title: '1. 发送端字节预算与在途窗口（Sender.mm）',
        copy: '在高刷 4K 桌面中，静止后的首帧 IDR 往往达到 140–220 KB，而连续滚动时的 P 帧为 20–55 KB。单纯按帧数限制在途额度容易在瞬时 Wi-Fi 停顿后过早锁死编码器，按 BDP 字节窗口结合租约过期（horizon）可防止单帧丢包导致永久停摆。',
        file: 'native/mac/datagram/Sender.mm',
        lang: 'Objective-C++',
        code: [
          [['cm', '// BDP byte budget scales smoothly between 60 FPS and 120 FPS.']],
          [['kw', 'uint64_t'], ['', ' '], ['fn', 'computeBudgetBytes'], ['', '('], ['ty', 'uint32_t'], ['', ' kbps, '], ['ty', 'uint32_t'], ['', ' fps) {']],
          [['', '  '], ['kw', 'const uint64_t'], ['', ' horizonUs = std::clamp<'], ['ty', 'uint64_t'], ['', '>('], ['num', '20000'], ['', ' + '], ['num', '2000000'], ['', ' / fps, '], ['num', '30000'], ['', ', '], ['num', '60000'], ['', ');']],
          [['', '  '], ['kw', 'const uint64_t'], ['', ' raw = ('], ['kw', 'static_cast'], ['', '<'], ['ty', 'uint64_t'], ['', '>(kbps) * horizonUs * '], ['num', '105'], ['', ') / '], ['num', '800000'], ['', ';']],
          [['', '  '], ['kw', 'return'], ['', ' std::clamp<'], ['ty', 'uint64_t'], ['', '>(raw, '], ['num', '128'], ['', ' * '], ['num', '1024'], ['', ', '], ['num', '768'], ['', ' * '], ['num', '1024'], ['', ');']],
          [['', '}']],
          [['', '']],
          [['kw', 'bool'], ['', ' '], ['ty', 'Sender'], ['', '::'], ['fn', 'admit'], ['', '('], ['ty', 'uint64_t'], ['', ' nowUs) {']],
          [['', '  std::lock_guard<std::mutex> lock(mu_);']],
          [['', '  '], ['kw', 'if'], ['', ' (closed_ || localPackets_ >= kMaxLocalPackets) '], ['kw', 'return false'], ['', ';']],
          [['', '  pruneExpiredLocked(nowUs);']],
          [['', '  '], ['kw', 'if'], ['', ' (flight_.empty()) '], ['kw', 'return true'], ['', '; '], ['cm', '// Never deadlock a large keyframe']],
          [['', '  '], ['kw', 'return'], ['', ' flight_.size() < '], ['num', '16'], ['', ' && inflightBytes_ < budgetBytes_;']],
          [['', '}']],
        ],
      },
      {
        id: 'sec-fec',
        title: '2. 帧内分片与 10+1 XOR FEC（Fragments.hpp）',
        copy: '每个编码帧附加 72 字节定长包头后，按协商 MTU 切分为多个数据分片。每满 10 个数据片输出 1 个 XOR 校验片，使单组内任意单包丢失可在接收端零 RTT 原地恢复，额外带宽控制在 10%–12% 以内。',
        file: 'native/mac/datagram/Fragments.hpp',
        lang: 'C++20',
        code: [
          [['kw', 'constexpr'], ['', ' '], ['ty', 'size_t'], ['', ' kDataPerGroup = '], ['num', '10'], ['', ';']],
          [['kw', 'constexpr'], ['', ' '], ['ty', 'uint16_t'], ['', ' kMinPayloadLimit = '], ['num', '512'], ['', ';']],
          [['kw', 'constexpr'], ['', ' '], ['ty', 'uint16_t'], ['', ' kMaxNegotiatedLimit = '], ['num', '1200'], ['', ';']],
          [['', '']],
          [['kw', 'void'], ['', ' '], ['fn', 'xorAccumulate'], ['', '('], ['ty', 'uint8_t'], ['', '* dst, '], ['kw', 'const'], ['', ' '], ['ty', 'uint8_t'], ['', '* src, '], ['ty', 'size_t'], ['', ' len) {']],
          [['', '  '], ['kw', 'for'], ['', ' ('], ['ty', 'size_t'], ['', ' i = '], ['num', '0'], ['', '; i < len; ++i) {']],
          [['', '    dst[i] ^= src[i];']],
          [['', '  }']],
          [['', '}']],
          [['', '']],
          [['cm', '// Every datagram carries frame seq, group id, shard index, and exact length.']],
          [['kw', 'struct'], ['', ' '], ['ty', 'ShardHeader'], ['', ' {']],
          [['', '  '], ['ty', 'uint64_t'], ['', ' seq;']],
          [['', '  '], ['ty', 'uint16_t'], ['', ' totalData;']],
          [['', '  '], ['ty', 'uint16_t'], ['', ' index;']],
          [['', '  '], ['ty', 'uint16_t'], ['', ' payloadBytes;']],
          [['', '  '], ['ty', 'uint8_t'], ['', ' flags; '], ['cm', '// bit0=keyframe, bit1=parity']],
          [['', '};']],
        ],
      },
      {
        id: 'sec-receiver',
        title: '3. 接收端有界重组与静止末帧恢复（Receiver.hpp）',
        copy: '当突发 Wi-Fi 抖动导致同一 FEC 组丢失两片以上，或静止画面前的最后一帧彻底丢失时，接收端结合控制信道心跳携带的 sender watermark 在宽限期后主动发起 syncRequest，由发送端补发一帧干净 IDR 消除残留误差。',
        file: 'native/mac/datagram/Receiver.hpp',
        lang: 'C++20',
        code: [
          [['kw', 'bool'], ['', ' '], ['ty', 'Receiver'], ['', '::'], ['fn', 'requestSync'], ['', '('], ['ty', 'uint64_t'], ['', ' nowUs) {']],
          [['', '  '], ['kw', 'if'], ['', ' (nowUs < nextSyncAllowedUs_) '], ['kw', 'return false'], ['', ';']],
          [['', '  '], ['kw', 'const bool'], ['', ' tailMissing = watermark_ > deliveredSeq_ && (nowUs - watermarkAtUs_) >= tailGraceUs_;']],
          [['', '  '], ['kw', 'if'], ['', ' (!brokenChain_ && !tailMissing) '], ['kw', 'return false'], ['', ';']],
          [['', '  nextSyncAllowedUs_ = nowUs + kSyncCooldownUs;']],
          [['', '  ++stats_.repairs;']],
          [['', '  '], ['kw', 'return true'], ['', ';']],
          [['', '}']],
        ],
      },
      {
        id: 'sec-bench',
        title: '4. ABBA 交错对照协议与采样对齐（run-abba.cjs）',
        copy: '由于主控 MacBook 通过 5 GHz Wi-Fi 接入局域网，外部无线环境存在明显时变漂移。四组对照必须采用多轮 Williams 平衡 + ABBA 镜像顺序，并在每槽同步运行 /sbin/ping -n --apple-time -K RV -i 0.115 划分稳窗（<20ms）与慢窗（>=20ms 或超时）。',
        file: 'scripts/mac-perf/datagram-live/run-abba.cjs',
        lang: 'JavaScript',
        code: [
          [['kw', 'const'], ['', ' ARMS = {']],
          [['', '  A: { mediaMode: '], ['num', '0'], ['', ', expectedRoute: '], ['str', "'route-tcp'"], ['', ' },']],
          [['', '  B: { mediaMode: '], ['num', '4'], ['', ', expectedRoute: '], ['str', "'route-credit'"], ['', ' },']],
          [['', '  C: { mediaMode: '], ['num', '2'], ['', ', expectedRoute: '], ['str', "'route-datagram'"], ['', ' },']],
          [['', '  D: { mediaMode: '], ['num', '1'], ['', ', expectedRoute: '], ['str', "'route-fec'"], ['', ' },']],
          [['', '};']],
          [['cm', '// Round 1: 60 FPS [A,B,D,C] -> 120 FPS [C,D,B,A] (exact palindrome)']],
          [['cm', '// Round 2: 120 FPS [B,C,A,D] -> 60 FPS [D,A,C,B]']],
          [['cm', '// Round 3: 60 FPS [C,D,B,A] -> 120 FPS [A,B,D,C]']],
        ],
      },
    ];

    // Duplicate extended engineering appendix notes so the document has genuine long scroll depth (~2500px+).
    for (const sec of sections) {
      const wrap = document.createElement('section');
      wrap.className = 'doc-section';
      wrap.id = sec.id;
      const h2 = document.createElement('h2');
      h2.textContent = sec.title;
      const p = document.createElement('p');
      p.textContent = sec.copy;
      wrap.append(h2, p, makeCodeBlock(sec.file, sec.lang, sec.code));
      frag.append(wrap);
    }

    const appendix = document.createElement('section');
    appendix.className = 'doc-section';
    const ah2 = document.createElement('h2');
    ah2.textContent = '5. 附录：实机排查清单与日志样本';
    appendix.append(ah2);
    for (let i = 1; i <= 14; i++) {
      const p = document.createElement('p');
      p.textContent = `检查项 #${String(i).padStart(2, '0')}：确认两台 Mac 签名 CDHash 一致、虚拟主屏分辨率锁定 3840×2160、en0 无线信道未触发漫游且 AWDL 状态稳定；观察 status 文件中是否出现 route-fallback 或 dg-fail-* 异常事件，并在每槽结束后及时从性能面板导出完整 CSV 样本以供 datagram-analyze.py 按秒对齐。`;
      appendix.append(p);
    }
    frag.append(appendix);
    docsScroll.replaceChildren(frag);
  }

  // --- 2. Interactive Editor Live Preview & Instant Keystroke Echo ---
  function renderEditorPreview() {
    const text = editorInput.value;
    const lines = text.split('\n');
    const frag = document.createDocumentFragment();
    for (const line of lines) {
      if (line.startsWith('#')) {
        const h = document.createElement('h4');
        h.textContent = line.replace(/^#+\s*/, '');
        frag.append(h);
      } else {
        const p = document.createElement('p');
        p.textContent = line || ' ';
        frag.append(p);
      }
    }
    editorPreview.replaceChildren(frag);
  }

  function onEditorKey(event) {
    markUserInput();
    const now = performance.now();
    const dt = lastKeyAt ? (now - lastKeyAt) : 0;
    lastKeyAt = now;
    keyCount += 1;
    const label = event.key === ' ' ? 'Space' : event.key;
    if (event.key.length === 1) {
      echoBuffer = (echoBuffer + event.key).slice(-44);
    } else if (event.key === 'Backspace') {
      echoBuffer = echoBuffer.slice(0, -1);
    } else if (event.key === 'Enter') {
      echoBuffer = (echoBuffer + '↵').slice(-44);
    }
    echoTape.textContent = echoBuffer || `[${label}]`;
    echoDelta.textContent = `Δt ${dt.toFixed(1)} ms`;
    editorMeta.textContent = `Last Key: ${label} · Seq #${keyCount} · Frame #${String(frameCount).padStart(6, '0')}`;
    statKeys.textContent = String(keyCount);
  }

  editorInput.addEventListener('keydown', onEditorKey);
  editorInput.addEventListener('input', () => {
    markUserInput();
    renderEditorPreview();
  });

  // --- 3. Smooth Draggable Workspace Cards ---
  const CARD_SPECS = [
    { id: 'card-1', tag: 'Arm D · FEC', tone: 'ok', title: '10+1 组内校验恢复', desc: '单包丢失零 RTT 原地修复，监测开销 <= 15%', lane: 0, rx: 0.03, ry: 0.14 },
    { id: 'card-2', tag: 'Arm B · Credit', tone: '', title: 'TCP 字节背压准入', desc: '按 BDP 字节预算替代固定帧数硬上限', lane: 1, rx: 0.36, ry: 0.14 },
    { id: 'card-3', tag: '4K120', tone: 'warn', title: '慢窗卡顿对比分析', desc: '对齐 ping >= 20ms 窗口的 freezeMaxMs', lane: 2, rx: 0.69, ry: 0.14 },
    { id: 'card-4', tag: 'Arm C', tone: '', title: '无 FEC 纯数据报基线', desc: '区分无队头阻塞与前向纠错各自收益', lane: 0, rx: 0.03, ry: 0.54 },
    { id: 'card-5', tag: 'Sync', tone: 'ok', title: '静止末帧快速刷新', desc: 'watermark 超时触发单帧干净 IDR', lane: 1, rx: 0.36, ry: 0.54 },
    { id: 'card-6', tag: 'AWDL', tone: 'warn', title: 'Wi-Fi 信道与抖动快照', desc: '每槽前后留存 en0 / awdl0 / RSSI 状态', lane: 2, rx: 0.69, ry: 0.54 },
  ];
  const cardState = [];
  let topZ = 10;

  function placeCard(entry, x, y) {
    const rect = boardSurface.getBoundingClientRect();
    const maxX = Math.max(8, rect.width - entry.el.offsetWidth - 8);
    const maxY = Math.max(28, rect.height - entry.el.offsetHeight - 8);
    entry.x = Math.max(8, Math.min(maxX, x));
    entry.y = Math.max(28, Math.min(maxY, y));
    entry.el.style.transform = `translate3d(${entry.x.toFixed(1)}px, ${entry.y.toFixed(1)}px, 0)`;
    entry.coordEl.textContent = `${Math.round(entry.x)}, ${Math.round(entry.y)}`;
  }

  function resetCards() {
    const rect = boardSurface.getBoundingClientRect();
    cardState.forEach(entry => {
      const x = Math.round(rect.width * entry.spec.rx);
      const y = Math.round(rect.height * entry.spec.ry);
      placeCard(entry, x, y);
    });
  }

  function buildCards() {
    for (const spec of CARD_SPECS) {
      const card = document.createElement('article');
      card.className = 'workspace-card';
      card.id = spec.id;
      const top = document.createElement('div');
      top.className = 'card-top';
      const tag = document.createElement('span');
      tag.className = 'tag' + (spec.tone ? ' ' + spec.tone : '');
      tag.textContent = spec.tag;
      const handle = document.createElement('span');
      handle.style.color = 'var(--text-dim)';
      handle.textContent = '⋮⋮';
      top.append(tag, handle);

      const title = document.createElement('div');
      title.className = 'card-title';
      title.textContent = spec.title;
      const desc = document.createElement('div');
      desc.className = 'card-desc';
      desc.textContent = spec.desc;
      const foot = document.createElement('div');
      foot.className = 'card-foot';
      const idLbl = document.createElement('span');
      idLbl.textContent = spec.id.toUpperCase();
      const coordEl = document.createElement('span');
      coordEl.textContent = '0, 0';
      foot.append(idLbl, coordEl);

      card.append(top, title, desc, foot);
      boardSurface.append(card);

      const entry = { spec, el: card, coordEl, x: 0, y: 0 };
      cardState.push(entry);

      card.addEventListener('pointerdown', ev => {
        markUserInput();
        card.setPointerCapture(ev.pointerId);
        card.style.zIndex = String(++topZ);
        card.classList.add('dragging');
        activeDrag = {
          entry,
          pointerId: ev.pointerId,
          startX: ev.clientX,
          startY: ev.clientY,
          originX: entry.x,
          originY: entry.y,
        };
        boardPos.textContent = `drag ${spec.id} @ (${Math.round(entry.x)}, ${Math.round(entry.y)})`;
      });
      card.addEventListener('pointermove', ev => {
        if (!activeDrag || activeDrag.entry !== entry || activeDrag.pointerId !== ev.pointerId) return;
        markUserInput();
        dragEventCount += 1;
        statDrags.textContent = String(dragEventCount);
        placeCard(entry, activeDrag.originX + (ev.clientX - activeDrag.startX), activeDrag.originY + (ev.clientY - activeDrag.startY));
        boardPos.textContent = `drag ${spec.id} @ (${Math.round(entry.x)}, ${Math.round(entry.y)})`;
      });
      const endDrag = ev => {
        if (!activeDrag || activeDrag.entry !== entry || activeDrag.pointerId !== ev.pointerId) return;
        card.classList.remove('dragging');
        activeDrag = null;
        boardPos.textContent = `dropped ${spec.id} @ (${Math.round(entry.x)}, ${Math.round(entry.y)})`;
      };
      card.addEventListener('pointerup', endDrag);
      card.addEventListener('pointercancel', endDrag);
    }
    requestAnimationFrame(resetCards);
    window.addEventListener('resize', resetCards);
  }

  // --- 4. Rich High-Detail Procedural Photography & Editorial Feed (Cached Once) ---
  function seededRandom(seed) {
    let s = seed >>> 0;
    return () => {
      s = (Math.imul(1664525, s) + 1013904223) >>> 0;
      return s / 4294967296;
    };
  }

  function paintPhotoScene(canvas, kind, seed) {
    const w = 720, h = 280;
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    const rnd = seededRandom(seed);

    if (kind === 'alpine') {
      const sky = ctx.createLinearGradient(0, 0, 0, h * 0.7);
      sky.addColorStop(0, '#102447');
      sky.addColorStop(0.45, '#3b5c8a');
      sky.addColorStop(0.82, '#d4846a');
      sky.addColorStop(1, '#f4c68c');
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, w, h);

      // Soft sun glow & clouds
      const sun = ctx.createRadialGradient(w * 0.72, h * 0.48, 8, w * 0.72, h * 0.48, 170);
      sun.addColorStop(0, 'rgba(255,244,214,0.92)');
      sun.addColorStop(0.35, 'rgba(255,190,128,0.38)');
      sun.addColorStop(1, 'rgba(255,190,128,0)');
      ctx.fillStyle = sun;
      ctx.fillRect(0, 0, w, h);

      // Layered mountain ridges with atmospheric haze
      const ridgeColors = ['#2f3d59', '#23314a', '#182438', '#0e1726'];
      ridgeColors.forEach((col, layer) => {
        ctx.beginPath();
        const base = h * (0.46 + layer * 0.09);
        ctx.moveTo(0, h);
        let y = base;
        for (let x = 0; x <= w; x += 6) {
          y += (rnd() - 0.5) * (16 - layer * 2.5);
          const ridge = base + Math.sin(x * (0.008 + layer * 0.003) + layer * 2.1) * (24 - layer * 4) + (y - base) * 0.25;
          ctx.lineTo(x, ridge);
        }
        ctx.lineTo(w, h);
        ctx.closePath();
        ctx.fillStyle = col;
        ctx.fill();
      });

      // Reflective alpine lake with horizontal ripples
      const lakeY = Math.round(h * 0.73);
      const lake = ctx.createLinearGradient(0, lakeY, 0, h);
      lake.addColorStop(0, '#445774');
      lake.addColorStop(0.5, '#1e2c42');
      lake.addColorStop(1, '#0b121e');
      ctx.fillStyle = lake;
      ctx.fillRect(0, lakeY, w, h - lakeY);
      for (let i = 0; i < 180; i++) {
        const rx = rnd() * w;
        const ry = lakeY + rnd() * (h - lakeY);
        const rw = 12 + rnd() * 68;
        ctx.fillStyle = i % 3 === 0 ? 'rgba(248,205,152,0.16)' : 'rgba(180,205,235,0.09)';
        ctx.fillRect(rx, ry, rw, 1.3);
      }
    } else if (kind === 'architecture') {
      const bg = ctx.createLinearGradient(0, 0, w, h);
      bg.addColorStop(0, '#0d1526');
      bg.addColorStop(0.55, '#1d2d4a');
      bg.addColorStop(1, '#31496b');
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, w, h);

      // Glass tower facade grid with warm interior rooms
      for (let bx = 24; bx < w - 40; bx += 115) {
        const bw = 82 + Math.floor(rnd() * 24);
        const top = 18 + Math.floor(rnd() * 64);
        const grad = ctx.createLinearGradient(bx, top, bx + bw, h);
        grad.addColorStop(0, '#1f2d42');
        grad.addColorStop(1, '#0d1420');
        ctx.fillStyle = grad;
        ctx.fillRect(bx, top, bw, h - top);
        ctx.strokeStyle = 'rgba(148,179,218,0.22)';
        ctx.strokeRect(bx, top, bw, h - top);
        for (let wy = top + 10; wy < h - 10; wy += 13) {
          for (let wx = bx + 7; wx < bx + bw - 10; wx += 14) {
            const lit = rnd();
            if (lit > 0.52) {
              ctx.fillStyle = lit > 0.84 ? 'rgba(255,214,143,0.72)' : 'rgba(146,198,255,0.42)';
              ctx.fillRect(wx, wy, 9, 7);
            } else {
              ctx.fillStyle = 'rgba(12,18,28,0.55)';
              ctx.fillRect(wx, wy, 9, 7);
            }
          }
        }
      }
      // Soft dusk bokeh highlights
      for (let i = 0; i < 42; i++) {
        ctx.beginPath();
        ctx.arc(rnd() * w, rnd() * h, 4 + rnd() * 18, 0, Math.PI * 2);
        ctx.fillStyle = i % 2 === 0 ? 'rgba(255,204,128,0.10)' : 'rgba(110,180,255,0.09)';
        ctx.fill();
      }
    } else if (kind === 'coastal') {
      const sky = ctx.createLinearGradient(0, 0, 0, h * 0.56);
      sky.addColorStop(0, '#1a3852');
      sky.addColorStop(0.55, '#4c7a96');
      sky.addColorStop(1, '#d8c2a6');
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, w, h * 0.56);
      const sea = ctx.createLinearGradient(0, h * 0.56, 0, h);
      sea.addColorStop(0, '#2a566f');
      sea.addColorStop(0.5, '#193b4f');
      sea.addColorStop(1, '#102533');
      ctx.fillStyle = sea;
      ctx.fillRect(0, h * 0.56, w, h * 0.44);
      // Textured wave crests and headland
      for (let y = h * 0.58; y < h; y += 4) {
        ctx.strokeStyle = 'rgba(225,240,248,0.14)';
        ctx.beginPath();
        for (let x = 0; x <= w; x += 14) {
          const dy = Math.sin(x * 0.04 + y * 0.25) * 1.8 + (rnd() - 0.5) * 2.2;
          if (x === 0) ctx.moveTo(x, y + dy);
          else ctx.lineTo(x, y + dy);
        }
        ctx.stroke();
      }
      ctx.fillStyle = '#18242b';
      ctx.beginPath();
      ctx.moveTo(0, h * 0.62);
      ctx.quadraticCurveTo(w * 0.18, h * 0.42, w * 0.36, h * 0.58);
      ctx.lineTo(0, h * 0.72);
      ctx.closePath();
      ctx.fill();
    } else {
      // Editorial studio macro / botanical lighting gradient + detailed foliage strokes
      const bg = ctx.createRadialGradient(w * 0.35, h * 0.3, 20, w * 0.5, h * 0.5, w * 0.7);
      bg.addColorStop(0, '#2c4a3e');
      bg.addColorStop(0.55, '#162824');
      bg.addColorStop(1, '#0b1214');
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, w, h);
      for (let i = 0; i < 65; i++) {
        const cx = rnd() * w;
        const cy = rnd() * h;
        const rx = 20 + rnd() * 56;
        const ry = 8 + rnd() * 20;
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(rnd() * Math.PI);
        const lg = ctx.createLinearGradient(-rx, 0, rx, 0);
        lg.addColorStop(0, `hsla(${135 + Math.floor(rnd() * 38)}, 42%, ${22 + Math.floor(rnd() * 24)}%, 0.62)`);
        lg.addColorStop(1, `hsla(${148 + Math.floor(rnd() * 30)}, 54%, ${42 + Math.floor(rnd() * 22)}%, 0.30)`);
        ctx.fillStyle = lg;
        ctx.beginPath();
        ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }

    // Subtle photographic grain so HEVC encoder sees realistic high-frequency natural texture
    const img = ctx.getImageData(0, 0, w, h);
    const data = img.data;
    for (let i = 0; i < data.length; i += 4) {
      const grain = (rnd() - 0.5) * 14;
      data[i] = Math.max(0, Math.min(255, data[i] + grain));
      data[i + 1] = Math.max(0, Math.min(255, data[i + 1] + grain));
      data[i + 2] = Math.max(0, Math.min(255, data[i + 2] + grain));
    }
    ctx.putImageData(img, 0, 0);
  }

  function buildFeed() {
    const articles = [
      {
        kicker: '摄影与显示工程',
        kind: 'alpine',
        seed: 101,
        title: '高动态范围渐变与 4K HEVC 暗部细节保留',
        copy: '黄昏山脊与水面波纹同时包含大面积平滑色阶与细碎高频纹理，是日常看图、修图与视频剪辑中最容易暴露色带和码率突刺的真实内容。',
        metaLeft: '3840×2160 · 10-bit 渐变模拟',
        metaRight: '阅读 6 分钟',
      },
      {
        kicker: '城市建筑光影',
        kind: 'architecture',
        seed: 202,
        title: '高密度文字、细网格与玻璃幕墙边缘锐度测试',
        copy: '建筑立面密集窗格叠加柔焦光斑，能够直观检验高刷新率滚动时的边缘振铃、时间域压缩涂抹以及丢包后 IDR 刷新是否产生明显闪烁。',
        metaLeft: '高对比细节 · 锐度核验',
        metaRight: '阅读 4 分钟',
      },
      {
        kicker: '自然海岸纪实',
        kind: 'coastal',
        seed: 303,
        title: '持续海浪纹理下的帧间运动估计与带宽波动',
        copy: '当画面大面积向上平滑滚动时，细密水平波纹会显著抬升 P 帧体积，真实复现浏览长图文网页与社交媒体信息流时的瞬时码率尖峰。',
        metaLeft: '运动纹理 · 码率尖峰',
        metaRight: '阅读 5 分钟',
      },
      {
        kicker: '微距材质与色彩',
        kind: 'botanical',
        seed: 404,
        title: '低饱和度绿叶暗调纹理与 4:2:0 色度子采样观感',
        copy: '微距摄影中的柔和散景与重叠叶片在滚动时对编码器量化参数尤为敏感，适合检验日常网页阅读与设计稿评审的综合观感。',
        metaLeft: '微距层次 · 色彩还原',
        metaRight: '阅读 7 分钟',
      },
      {
        kicker: '双机无线链路笔记',
        kind: 'alpine',
        seed: 505,
        title: '5 GHz Wi-Fi 信道漫游、AWDL 扫描与慢窗卡顿关联',
        copy: '实测表明无线抖动往往集中在数十至数百毫秒的突发窗口内；结合每秒 ping 基线分窗评估，才能把传输协议差异与环境噪声干净剥离。',
        metaLeft: 'ABBA 对照 · 稳窗/慢窗',
        metaRight: '阅读 8 分钟',
      },
    ];
    const frag = document.createDocumentFragment();
    for (const item of articles) {
      const card = document.createElement('article');
      card.className = 'article-card';
      const canvas = document.createElement('canvas');
      canvas.className = 'photo-canvas';
      paintPhotoScene(canvas, item.kind, item.seed);
      const body = document.createElement('div');
      body.className = 'article-body';
      const kicker = document.createElement('div');
      kicker.className = 'article-kicker';
      kicker.textContent = item.kicker;
      const h3 = document.createElement('h3');
      h3.className = 'article-title';
      h3.textContent = item.title;
      const p = document.createElement('p');
      p.className = 'article-copy';
      p.textContent = item.copy;
      const meta = document.createElement('div');
      meta.className = 'article-meta';
      const ml = document.createElement('span');
      ml.textContent = item.metaLeft;
      const mr = document.createElement('span');
      mr.textContent = item.metaRight;
      meta.append(ml, mr);
      body.append(kicker, h3, p, meta);
      card.append(canvas, body);
      frag.append(card);
    }
    feedScroll.replaceChildren(frag);
  }

  // --- 5. Natural Auto-Scroll & Gentle Workspace Motion (yields immediately to real input) ---
  let docsDir = 1;
  let feedDir = 1;
  let lastFrameTs = performance.now();
  let lastHeartbeatTs = 0;

  function updateAutoUi(now) {
    btnAuto.textContent = autoScrollEnabled ? '暂停自动滚动' : '恢复自动滚动';
    if (!autoScrollEnabled || preset === 'still') {
      activityPill.textContent = 'PAUSED / STILL';
      activityPill.className = 'pill state-paused';
    } else if (isUserActive(now)) {
      activityPill.textContent = 'USER INPUT ACTIVE';
      activityPill.className = 'pill state-user';
    } else {
      activityPill.textContent = 'AUTO-SCROLL';
      activityPill.className = 'pill state-auto';
    }
  }

  function formatClock() {
    const d = new Date();
    const pad = (n, w = 2) => String(n).padStart(w, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
  }

  function step(now) {
    const dt = Math.min(0.05, Math.max(0.001, (now - lastFrameTs) / 1000));
    lastFrameTs = now;
    frameCount += 1;
    fpsFrames += 1;
    if (now - fpsWindowStart >= 500) {
      measuredFps = (fpsFrames * 1000) / (now - fpsWindowStart);
      fpsMeterEl.textContent = measuredFps.toFixed(1);
      fpsFrames = 0;
      fpsWindowStart = now;
      statViewport.textContent = `${window.innerWidth}×${window.innerHeight} @${window.devicePixelRatio || 1}x`;
    }
    frameCounterEl.textContent = '#' + String(frameCount).padStart(6, '0');
    clockEl.textContent = formatClock();
    const idleSec = lastUserInputAt < 0 ? 0 : Math.max(0, (now - lastUserInputAt) / 1000);
    statIdle.textContent = lastUserInputAt < 0 ? '—' : idleSec.toFixed(1) + 's';
    updateAutoUi(now);

    if (autoScrollEnabled && preset !== 'still' && !isUserActive(now) && !activeDrag) {
      const t = now / 1000;
      // Natural reading cadence: smooth scroll with periodic brief reading pauses.
      const cadenceDocs = Math.max(0, Math.sin(t * 0.9) * 0.55 + 0.65);
      const maxDocs = Math.max(0, docsScroll.scrollHeight - docsScroll.clientHeight);
      if (maxDocs > 4) {
        programmaticScroll = true;
        let next = docsScroll.scrollTop + docsDir * cadenceDocs * 92 * dt;
        if (next >= maxDocs) { next = maxDocs; docsDir = -1; }
        else if (next <= 0) { next = 0; docsDir = 1; }
        docsScroll.scrollTop = next;
        programmaticScroll = false;
      }

      if (preset === 'mixed') {
        const cadenceFeed = Math.max(0, Math.cos(t * 0.72) * 0.5 + 0.65);
        const maxFeed = Math.max(0, feedScroll.scrollHeight - feedScroll.clientHeight);
        if (maxFeed > 4) {
          programmaticScroll = true;
          let nextF = feedScroll.scrollTop + feedDir * cadenceFeed * 74 * dt;
          if (nextF >= maxFeed) { nextF = maxFeed; feedDir = -1; }
          else if (nextF <= 0) { nextF = 0; feedDir = 1; }
          feedScroll.scrollTop = nextF;
          programmaticScroll = false;
        }
        // Gentle smooth card glide simulating realistic drag motion when idle
        if (cardState.length > 0) {
          const rect = boardSurface.getBoundingClientRect();
          const c0 = cardState[0];
          const spanX = Math.max(20, rect.width - c0.el.offsetWidth - 28);
          const spanY = Math.max(20, rect.height - c0.el.offsetHeight - 48);
          const phase = (Math.sin(t * 0.55) + 1) * 0.5;
          const ease = phase * phase * (3 - 2 * phase);
          const gx = 12 + ease * spanX * 0.62;
          const gy = 34 + (Math.sin(t * 0.85) * 0.5 + 0.5) * spanY * 0.42;
          placeCard(c0, gx, gy);
        }
      }
    }

    docsPos.textContent = `scroll ${Math.round(docsScroll.scrollTop)} / ${Math.max(0, docsScroll.scrollHeight - docsScroll.clientHeight)} px`;
    feedPos.textContent = `scroll ${Math.round(feedScroll.scrollTop)} / ${Math.max(0, feedScroll.scrollHeight - feedScroll.clientHeight)} px`;

    if (now - lastHeartbeatTs >= 2000) {
      lastHeartbeatTs = now;
      fetch('/api/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          frameCount,
          fps: Number(measuredFps.toFixed(2)),
          userActive: isUserActive(now),
          keystrokes: keyCount,
          scrollEvents: scrollEventCount,
          dragEvents: dragEventCount,
          docsScrollY: Math.round(docsScroll.scrollTop),
          feedScrollY: Math.round(feedScroll.scrollTop),
          viewport: [window.innerWidth, window.innerHeight, window.devicePixelRatio || 1],
        }),
      }).catch(() => {});
    }
    requestAnimationFrame(step);
  }

  // Real user input listeners immediately pause auto-scroll so remote interaction is never fought
  for (const evType of ['wheel', 'pointerdown', 'keydown']) {
    window.addEventListener(evType, markUserInput, { passive: true });
  }
  for (const pane of [docsScroll, feedScroll]) {
    pane.addEventListener('scroll', () => {
      if (programmaticScroll) return;
      markUserInput();
      scrollEventCount += 1;
      statScrolls.textContent = String(scrollEventCount);
    }, { passive: true });
  }

  $('file-tree').addEventListener('click', ev => {
    const item = ev.target.closest('.tree-item');
    if (!item) return;
    markUserInput();
    document.querySelectorAll('.tree-item').forEach(el => el.classList.remove('active'));
    item.classList.add('active');
    const target = $(item.dataset.jump);
    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  btnAuto.addEventListener('click', () => {
    autoScrollEnabled = !autoScrollEnabled;
    if (autoScrollEnabled) lastUserInputAt = -1e9;
  });
  presetSelect.addEventListener('change', () => {
    preset = presetSelect.value;
    if (preset !== 'still') lastUserInputAt = -1e9;
  });
  $('btn-theme').addEventListener('click', () => {
    const cur = document.documentElement.dataset.theme;
    document.documentElement.dataset.theme = cur === 'dark' ? 'light' : 'dark';
  });
  $('btn-reset').addEventListener('click', () => {
    markUserInput();
    resetCards();
  });

  buildDocs();
  renderEditorPreview();
  buildCards();
  buildFeed();
  requestAnimationFrame(step);
})();
</script>
</body>
</html>
"""
    return template.replace("__SAFE_THEME__", safe_theme).replace("__INIT_CONFIG__", init_config)


class WorkloadServer(http.server.ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        server_address: tuple[str, int],
        *,
        auto_scroll: bool,
        theme: str,
        idle_resume_sec: float,
        duration_sec: float,
    ) -> None:
        self.started_at = time.time()
        self.auto_scroll = auto_scroll
        self.theme = theme
        self.idle_resume_sec = idle_resume_sec
        self.duration_sec = duration_sec
        self.state_lock = threading.Lock()
        self.client_state: dict[str, Any] = {}
        self.html_cache: dict[tuple[bool, str], bytes] = {}
        super().__init__(server_address, WorkloadHandler)

    def get_page(self, auto_scroll: bool, theme: str) -> bytes:
        key = (auto_scroll, theme)
        cached = self.html_cache.get(key)
        if cached is None:
            cached = build_workspace_html(
                auto_scroll=auto_scroll,
                theme=theme,
                idle_resume_sec=self.idle_resume_sec,
            ).encode("utf-8")
            self.html_cache[key] = cached
        return cached


class WorkloadHandler(http.server.BaseHTTPRequestHandler):
    server: WorkloadServer  # type: ignore[assignment]

    def log_message(self, format: str, *args: Any) -> None:
        # Suppress noisy per-request stderr logs during benchmarking.
        return

    def _send_bytes(self, status: int, content_type: str, body: bytes) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        if content_type.startswith("text/html"):
            self.send_header(
                "Content-Security-Policy",
                "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
                "img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
            )
        self.end_headers()
        self.wfile.write(body)

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._send_bytes(status, "application/json; charset=utf-8", body)

    def do_GET(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path in ("/", "/index.html"):
            qs = urllib.parse.parse_qs(parsed.query)
            auto_scroll = self.server.auto_scroll
            if "autoScroll" in qs:
                auto_scroll = qs["autoScroll"][0] != "0"
            theme = qs.get("theme", [self.server.theme])[0]
            if theme not in ("dark", "light"):
                theme = self.server.theme
            self._send_bytes(200, "text/html; charset=utf-8", self.server.get_page(auto_scroll, theme))
            return

        if parsed.path == "/health":
            self._send_json(
                200,
                {
                    "ok": True,
                    "uptimeSec": round(time.time() - self.server.started_at, 3),
                    "autoScroll": self.server.auto_scroll,
                    "durationSec": self.server.duration_sec,
                },
            )
            return

        if parsed.path == "/api/state":
            with self.server.state_lock:
                client = dict(self.server.client_state)
            self._send_json(
                200,
                {
                    "ok": True,
                    "uptimeSec": round(time.time() - self.server.started_at, 3),
                    "autoScroll": self.server.auto_scroll,
                    "theme": self.server.theme,
                    "client": client,
                },
            )
            return

        self._send_json(404, {"ok": False, "error": "not_found"})

    def do_POST(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path != "/api/heartbeat":
            self._send_json(404, {"ok": False, "error": "not_found"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._send_json(400, {"ok": False, "error": "invalid_length"})
            return
        if length < 0 or length > MAX_HEARTBEAT_BYTES:
            self._send_json(413, {"ok": False, "error": "payload_too_large"})
            return
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send_json(400, {"ok": False, "error": "invalid_json"})
            return
        if not isinstance(data, dict):
            self._send_json(400, {"ok": False, "error": "invalid_object"})
            return
        allowed_keys = (
            "frameCount",
            "fps",
            "userActive",
            "keystrokes",
            "scrollEvents",
            "dragEvents",
            "docsScrollY",
            "feedScrollY",
            "viewport",
        )
        sanitized = {k: data[k] for k in allowed_keys if k in data}
        sanitized["updatedAtEpochSec"] = round(time.time(), 3)
        with self.server.state_lock:
            self.server.client_state = sanitized
        self._send_json(200, {"ok": True})


def open_non_intrusive(url: str, browser: str = "default") -> bool:
    """Open the workload URL in background (-g) on macOS without stealing focus."""
    if sys.platform != "darwin":
        return False
    if browser not in ALLOWED_BROWSERS:
        raise ValueError(f"Unsupported browser: {browser}")
    cmd = ["/usr/bin/open", "-g"]
    if browser != "default":
        cmd.extend(["-a", browser])
    cmd.append(url)
    result = subprocess.run(cmd, check=False, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    return result.returncode == 0


def run_self_test() -> dict[str, Any]:
    """Verify localhost HTTP serving, HTML structure, and API endpoints without GUI."""
    server = WorkloadServer(
        ("127.0.0.1", 0),
        auto_scroll=True,
        theme="dark",
        idle_resume_sec=4.0,
        duration_sec=0.0,
    )
    port = int(server.server_address[1])
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    thread.start()
    try:
        base = f"http://127.0.0.1:{port}"
        with urllib.request.urlopen(f"{base}/?autoScroll=1", timeout=5) as resp:
            if resp.status != 200:
                raise AssertionError(f"GET / returned {resp.status}")
            ctype = resp.headers.get("Content-Type", "")
            if "text/html" not in ctype:
                raise AssertionError(f"Unexpected Content-Type: {ctype}")
            body = resp.read().decode("utf-8")

        required_markers = [
            'id="pane-docs"',
            'id="pane-board"',
            'id="pane-editor"',
            'id="pane-feed"',
            'id="frame-counter"',
            'id="editor-input"',
            'id="echo-tape"',
            "workspace-card",
            "photo-canvas",
            '"autoScroll":true',
        ]
        missing = [m for m in required_markers if m not in body]
        if missing:
            raise AssertionError(f"Missing expected workspace markers: {missing}")
        if "http://" in body or "https://" in body:
            raise AssertionError("Workspace HTML must remain 100% offline with no external URLs")

        with urllib.request.urlopen(f"{base}/health", timeout=5) as resp:
            health = json.loads(resp.read().decode("utf-8"))
            if not health.get("ok"):
                raise AssertionError(f"/health not ok: {health}")

        req = urllib.request.Request(
            f"{base}/api/heartbeat",
            data=json.dumps({"frameCount": 120, "fps": 119.8, "keystrokes": 5}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            hb = json.loads(resp.read().decode("utf-8"))
            if not hb.get("ok"):
                raise AssertionError(f"/api/heartbeat failed: {hb}")

        with urllib.request.urlopen(f"{base}/api/state", timeout=5) as resp:
            state = json.loads(resp.read().decode("utf-8"))
            client = state.get("client", {})
            if client.get("frameCount") != 120 or client.get("keystrokes") != 5:
                raise AssertionError(f"/api/state mismatch: {state}")

        return {
            "ok": True,
            "port": port,
            "htmlBytes": len(body.encode("utf-8")),
            "markersVerified": len(required_markers),
            "guiOpened": False,
        }
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2.0)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Serve a realistic 4K daily-use desktop workload for Uni Remote live ABBA tests.",
    )
    parser.add_argument("--host", default="127.0.0.1", help="Loopback bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=18765, help="Bind port, 0 for ephemeral (default: 18765)")
    parser.add_argument(
        "--auto-scroll",
        action="store_true",
        help="Enable smooth natural reading/workspace motion that pauses on real user input",
    )
    parser.add_argument(
        "--idle-resume",
        type=float,
        default=4.0,
        help="Seconds after user input before auto-scroll gently resumes (default: 4.0)",
    )
    parser.add_argument(
        "--duration",
        type=float,
        default=0.0,
        help="Optional auto-exit duration in seconds; 0 runs until interrupted (default: 0)",
    )
    parser.add_argument("--theme", choices=("dark", "light"), default="dark", help="Initial workspace theme")
    parser.add_argument(
        "--browser",
        choices=sorted(ALLOWED_BROWSERS),
        default="default",
        help="macOS app passed to `open -g` when opening the window (default: default)",
    )
    parser.add_argument(
        "--no-open",
        action="store_true",
        help="Serve on localhost without opening a browser window",
    )
    parser.add_argument(
        "--self-test",
        action="store_true",
        help="Run headless localhost HTTP & HTML verification without opening any GUI window",
    )
    args = parser.parse_args(argv)
    if args.host not in LOOPBACK_HOSTS:
        parser.error(f"--host must be a loopback address ({', '.join(sorted(LOOPBACK_HOSTS))})")
    if not (0 <= args.port <= 65535):
        parser.error("--port must be between 0 and 65535")
    if args.duration < 0:
        parser.error("--duration must be >= 0")
    if args.idle_resume < 0.5:
        parser.error("--idle-resume must be >= 0.5")
    return args


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if args.self_test:
        result = run_self_test()
        print(json.dumps(result, ensure_ascii=False))
        return 0

    server = WorkloadServer(
        (args.host, args.port),
        auto_scroll=args.auto_scroll,
        theme=args.theme,
        idle_resume_sec=args.idle_resume,
        duration_sec=args.duration,
    )
    bound_host, bound_port = server.server_address[:2]
    qs = urllib.parse.urlencode(
        {
            "autoScroll": "1" if args.auto_scroll else "0",
            "theme": args.theme,
            "idleResumeMs": int(round(args.idle_resume * 1000)),
        }
    )
    display_host = f"[{bound_host}]" if ":" in bound_host else bound_host
    url = f"http://{display_host}:{bound_port}/?{qs}"

    stop_event = threading.Event()

    def request_stop(_signum: int, _frame: Any) -> None:
        if not stop_event.is_set():
            stop_event.set()
            threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGINT, request_stop)
    signal.signal(signal.SIGTERM, request_stop)

    timer: threading.Timer | None = None
    if args.duration > 0:
        timer = threading.Timer(args.duration, lambda: request_stop(0, None))
        timer.daemon = True
        timer.start()

    opened = False
    if not args.no_open:
        opened = open_non_intrusive(url, args.browser)

    print(
        json.dumps(
            {
                "event": "ready",
                "pid": os.getpid(),
                "url": url,
                "autoScroll": args.auto_scroll,
                "durationSec": args.duration,
                "windowOpened": opened,
            },
            ensure_ascii=False,
        ),
        flush=True,
    )
    try:
        server.serve_forever(poll_interval=0.2)
    finally:
        if timer is not None:
            timer.cancel()
        server.server_close()
    print(
        json.dumps(
            {
                "event": "stopped",
                "uptimeSec": round(time.time() - server.started_at, 3),
            },
            ensure_ascii=False,
        ),
        flush=True,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
