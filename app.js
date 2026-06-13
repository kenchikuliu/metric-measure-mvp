const state = {
  image: null,
  imageFile: null,
  imageName: "",
  naturalWidth: 0,
  naturalHeight: 0,
  zoom: 1,
  mode: "calibrate",
  measureSource: "ai",
  pendingPoints: [],
  scale: null,
  ai: {
    running: false,
    imageId: null,
    model: null,
    validRatio: null,
    depthMin: null,
    depthMax: null,
  },
  measurements: [],
  dragStart: null,
  pointer: null,
  backendTimer: null,
  backendLastState: "unknown",
};

const STORAGE_KEYS = {
  backendBaseUrl: "metric-measure-backend-base-url",
};

const els = {
  imageInput: document.getElementById("imageInput"),
  fileName: document.getElementById("fileName"),
  backendBaseUrl: document.getElementById("backendBaseUrl"),
  saveBackendBtn: document.getElementById("saveBackendBtn"),
  aiModel: document.getElementById("aiModel"),
  aiMaxSize: document.getElementById("aiMaxSize"),
  runAiBtn: document.getElementById("runAiBtn"),
  aiStatus: document.getElementById("aiStatus"),
  checkBackendBtn: document.getElementById("checkBackendBtn"),
  backendStatus: document.getElementById("backendStatus"),
  depthPreview: document.getElementById("depthPreview"),
  aiModelLabel: document.getElementById("aiModelLabel"),
  aiValidRatio: document.getElementById("aiValidRatio"),
  aiDepthRange: document.getElementById("aiDepthRange"),
  measureSource: document.getElementById("measureSource"),
  modeButtons: Array.from(document.querySelectorAll("[data-mode]")),
  modeHint: document.getElementById("modeHint"),
  knownLength: document.getElementById("knownLength"),
  knownUnit: document.getElementById("knownUnit"),
  applyScale: document.getElementById("applyScale"),
  scaleStatus: document.getElementById("scaleStatus"),
  results: document.getElementById("results"),
  undoBtn: document.getElementById("undoBtn"),
  clearBtn: document.getElementById("clearBtn"),
  exportBtn: document.getElementById("exportBtn"),
  exportJsonBtn: document.getElementById("exportJsonBtn"),
  fitBtn: document.getElementById("fitBtn"),
  zoomInBtn: document.getElementById("zoomInBtn"),
  zoomOutBtn: document.getElementById("zoomOutBtn"),
  zoomLabel: document.getElementById("zoomLabel"),
  canvasTitle: document.getElementById("canvasTitle"),
  imageMeta: document.getElementById("imageMeta"),
  stageWrap: document.getElementById("stageWrap"),
  canvas: document.getElementById("measureCanvas"),
  emptyState: document.getElementById("emptyState"),
};

const ctx = els.canvas.getContext("2d");
const colors = ["#2563eb", "#0f8b6f", "#b7791f", "#c2413a", "#6d5bd0", "#1f7a8c"];
function getApiBase() {
  const saved = localStorage.getItem(STORAGE_KEYS.backendBaseUrl);
  if (saved) return saved.replace(/\/+$/, "");
  return window.location.protocol === "file:" ? "http://127.0.0.1:8765" : "";
}

function setApiBase(value) {
  const normalized = value.trim().replace(/\/+$/, "");
  if (!normalized) throw new Error("请输入后端地址");
  localStorage.setItem(STORAGE_KEYS.backendBaseUrl, normalized);
  els.backendBaseUrl.value = normalized;
  return normalized;
}

const modeCopy = {
  calibrate: "点击图片上已知长度的两个端点，然后填写真实长度。",
  distance: "点击任意两个点，输出 AI 3D 距离或 2D 标定距离。",
  box: "按住拖拽框选目标，输出 AI/标定宽度、高度和对角线。",
  sample: "点击任意位置，采样当前深度图上的距离值。",
};

const unitToMeters = {
  m: 1,
  cm: 0.01,
  mm: 0.001,
  in: 0.0254,
};

function formatMeters(value) {
  if (!Number.isFinite(value)) return "-";
  if (value >= 1) return `${value.toFixed(3)} m`;
  if (value >= 0.01) return `${(value * 100).toFixed(1)} cm`;
  return `${(value * 1000).toFixed(1)} mm`;
}

function formatPercent(value) {
  if (!Number.isFinite(value)) return "-";
  return `${Math.round(value * 100)}%`;
}

function modelDisplayName(value) {
  if (!value) return "-";
  const name = String(value);
  if (name.includes("WildMoGe")) return "WildMoGe";
  if (name.includes("moge-2")) return "MoGe-2";
  return name;
}

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function imagePointFromEvent(event) {
  const rect = els.canvas.getBoundingClientRect();
  return {
    x: (event.clientX - rect.left) / state.zoom,
    y: (event.clientY - rect.top) / state.zoom,
  };
}

function clampPoint(point) {
  return {
    x: Math.max(0, Math.min(state.naturalWidth, point.x)),
    y: Math.max(0, Math.min(state.naturalHeight, point.y)),
  };
}

function setMode(mode) {
  state.mode = mode;
  state.pendingPoints = [];
  state.dragStart = null;
  state.pointer = null;
  els.modeButtons.forEach((button) => {
    button.classList.toggle("active", button.dataset.mode === mode);
  });
  els.modeHint.textContent = modeCopy[mode];
  render();
}

function setControlsEnabled(enabled) {
  [els.fitBtn, els.zoomInBtn, els.zoomOutBtn, els.exportBtn].forEach((button) => {
    button.disabled = !enabled;
  });
  els.runAiBtn.disabled = !enabled || state.ai.running;
  updateActionButtons();
}

function updateActionButtons() {
  const hasWork = state.measurements.length > 0 || state.pendingPoints.length > 0 || state.scale;
  els.undoBtn.disabled = !hasWork;
  els.clearBtn.disabled = !hasWork;
  els.exportJsonBtn.disabled = !state.image;
  els.applyScale.disabled = state.pendingPoints.length !== 2 || !state.image;
  els.runAiBtn.disabled = !state.image || state.ai.running;
}

function fitToStage() {
  if (!state.image) return;
  const pad = 38;
  const wrapWidth = Math.max(320, els.stageWrap.clientWidth - pad);
  const wrapHeight = Math.max(240, els.stageWrap.clientHeight - pad);
  const zoom = Math.min(wrapWidth / state.naturalWidth, wrapHeight / state.naturalHeight, 1.4);
  state.zoom = Math.max(0.08, zoom);
  resizeCanvas();
}

function resizeCanvas() {
  if (!state.image) return;
  els.canvas.width = Math.round(state.naturalWidth * state.zoom);
  els.canvas.height = Math.round(state.naturalHeight * state.zoom);
  els.zoomLabel.textContent = `${Math.round(state.zoom * 100)}%`;
  render();
}

function drawPoint(point, color, label) {
  const x = point.x * state.zoom;
  const y = point.y * state.zoom;
  ctx.save();
  ctx.fillStyle = color;
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(x, y, 5, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  if (label) {
    ctx.font = "12px system-ui, sans-serif";
    ctx.fillStyle = "#111827";
    ctx.strokeStyle = "rgba(255,255,255,0.9)";
    ctx.lineWidth = 4;
    ctx.strokeText(label, x + 8, y - 8);
    ctx.fillText(label, x + 8, y - 8);
  }
  ctx.restore();
}

function drawLine(a, b, color, label, dashed = false) {
  const ax = a.x * state.zoom;
  const ay = a.y * state.zoom;
  const bx = b.x * state.zoom;
  const by = b.y * state.zoom;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  if (dashed) ctx.setLineDash([8, 6]);
  ctx.beginPath();
  ctx.moveTo(ax, ay);
  ctx.lineTo(bx, by);
  ctx.stroke();
  drawPoint(a, color);
  drawPoint(b, color);
  if (label) drawLabel((ax + bx) / 2, (ay + by) / 2, label, color);
  ctx.restore();
}

function drawBox(box, color, label, widthLabel, heightLabel) {
  const x = Math.min(box.a.x, box.b.x) * state.zoom;
  const y = Math.min(box.a.y, box.b.y) * state.zoom;
  const w = Math.abs(box.b.x - box.a.x) * state.zoom;
  const h = Math.abs(box.b.y - box.a.y) * state.zoom;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.fillStyle = `${color}18`;
  ctx.fillRect(x, y, w, h);
  ctx.strokeRect(x, y, w, h);
  drawLabel(x + w / 2, y - 10, label, color);
  if (widthLabel && w > 30) drawLabel(x + w / 2, y + h + 16, widthLabel, color);
  if (heightLabel && h > 30) drawLabel(x + w + 12, y + h / 2, heightLabel, color);
  ctx.restore();
}

function drawLabel(x, y, text, color) {
  ctx.save();
  ctx.font = "12px system-ui, sans-serif";
  const metrics = ctx.measureText(text);
  const width = metrics.width + 12;
  const height = 22;
  const left = Math.max(4, Math.min(els.canvas.width - width - 4, x - width / 2));
  const top = Math.max(4, Math.min(els.canvas.height - height - 4, y - height / 2));
  ctx.fillStyle = "rgba(255,255,255,0.94)";
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  roundRect(left, top, width, height, 5);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = "#17202a";
  ctx.fillText(text, left + 6, top + 15);
  ctx.restore();
}

function roundRect(x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function render() {
  if (!state.image) return;
  ctx.clearRect(0, 0, els.canvas.width, els.canvas.height);
  ctx.drawImage(state.image, 0, 0, els.canvas.width, els.canvas.height);

  state.measurements.forEach((item) => {
    const color = item.color;
    if (item.type === "distance") {
      drawLine(item.a, item.b, color, item.label);
    } else if (item.type === "sample") {
      drawPoint(item.point, color, item.label);
    } else if (item.type === "box") {
      drawBox(item, color, item.label, item.widthLabel, item.heightLabel);
    }
  });

  if (state.scale) {
    drawLine(state.scale.a, state.scale.b, "#111827", `比例尺 ${state.scale.label}`, true);
  }

  if (state.pendingPoints.length === 1) {
    drawPoint(state.pendingPoints[0], "#c2413a", "1");
    if (state.pointer) {
      drawLine(state.pendingPoints[0], state.pointer, "#c2413a", "", true);
    }
  } else if (state.pendingPoints.length === 2) {
    drawLine(state.pendingPoints[0], state.pendingPoints[1], "#c2413a", "待应用比例尺");
  }

  if (state.dragStart && state.pointer) {
    drawBox(
      { a: state.dragStart, b: state.pointer },
      "#c2413a",
      "框选中",
      "",
      "",
    );
  }
}

function renderResults() {
  if (state.measurements.length === 0) {
    els.results.className = "results empty";
    els.results.innerHTML = "<span>暂无结果</span>";
    return;
  }

  els.results.className = "results";
  els.results.innerHTML = state.measurements
    .map((item, index) => {
      let detail = "";
      if (item.type === "box") {
        detail = `宽 ${item.widthLabel} · 高 ${item.heightLabel} · 对角线 ${item.diagonalLabel}`;
        if (item.confidence != null) detail += ` · 置信 ${formatPercent(item.confidence)}`;
      } else if (item.type === "sample") {
        detail =
          item.source === "ai"
            ? `AI 深度采样 · ${item.depthLabel}${item.samplePixel ? ` · 像素 ${item.samplePixel.x}, ${item.samplePixel.y}` : ""}`
            : `采样值 · ${item.depthLabel}`;
      } else {
        detail =
          item.source === "ai"
            ? `AI 3D · 深度 ${item.depthLabels.join(" / ")}`
            : `像素距离 ${item.pixelLength.toFixed(1)} px`;
      }
      return `
        <article class="result-item">
          <span class="result-color" style="background:${item.color}"></span>
          <div>
            <div class="result-title">
              <span>${index + 1}. ${item.name}</span>
              <span>${item.label}</span>
            </div>
            <div class="result-detail">${detail}</div>
          </div>
        </article>
      `;
    })
    .join("");
}

function applyScale() {
  if (state.pendingPoints.length !== 2) return;
  const known = Number.parseFloat(els.knownLength.value);
  const unit = els.knownUnit.value;
  if (!Number.isFinite(known) || known <= 0) {
    els.scaleStatus.textContent = "请输入大于 0 的已知长度。";
    els.scaleStatus.style.color = "var(--red)";
    return;
  }
  const pixelLength = distance(state.pendingPoints[0], state.pendingPoints[1]);
  if (pixelLength < 2) {
    els.scaleStatus.textContent = "两个标定点太近，请重新选择。";
    els.scaleStatus.style.color = "var(--red)";
    return;
  }
  const meters = known * unitToMeters[unit];
  state.scale = {
    a: state.pendingPoints[0],
    b: state.pendingPoints[1],
    metersPerPixel: meters / pixelLength,
    pixelLength,
    label: `${known} ${unit}`,
  };
  state.pendingPoints = [];
  els.scaleStatus.textContent = `已标定：1 px = ${state.scale.metersPerPixel.toPrecision(4)} m`;
  els.scaleStatus.style.color = "var(--green)";
  setMode("distance");
  updateActionButtons();
  render();
}

async function apiPost(path, body) {
  const response = await fetch(`${getApiBase()}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.detail || `HTTP ${response.status}`);
  }
  return data;
}

function setAiStatus(text, color = "") {
  els.aiStatus.textContent = text;
  els.aiStatus.style.color = color;
}

function setBackendStatus(text, color = "") {
  els.backendStatus.textContent = text;
  els.backendStatus.style.color = color;
}

function summarizeBackendHealth(data) {
  const status = data.model_status || "unknown";
  if (status === "ready") {
    return {
      text: `后端在线 · ${data.device || "unknown"} · ${data.model_loaded || "未加载模型"} 已就绪`,
      color: "var(--green)",
    };
  }
  if (status === "loading") {
    return {
      text: `后端在线 · 模型加载中 · ${data.model_loaded || "准备中"}`,
      color: "var(--amber)",
    };
  }
  if (status === "error") {
    return {
      text: `后端在线 · 模型错误：${data.model_error || "unknown"}`,
      color: "var(--red)",
    };
  }
  return {
    text: `后端在线 · ${data.device || "unknown"} · ${data.model_loaded || "未加载模型"}`,
    color: "var(--green)",
  };
}

function refreshAiSummary(data = null) {
  if (!data) {
    els.aiModelLabel.textContent = "-";
    els.aiValidRatio.textContent = "-";
    els.aiDepthRange.textContent = "-";
    return;
  }
  els.aiModelLabel.textContent = modelDisplayName(data.model);
  els.aiValidRatio.textContent = formatPercent(data.valid_ratio);
  els.aiDepthRange.textContent =
    data.depth_min != null && data.depth_max != null
      ? `${formatMeters(data.depth_min)} - ${formatMeters(data.depth_max)}`
      : "-";
}

async function runAiDepth() {
  if (!state.imageFile || state.ai.running) return;
  state.ai.running = true;
  updateActionButtons();
  setAiStatus("正在加载模型并推理，首次运行会下载权重，可能需要几分钟。", "var(--amber)");
  els.depthPreview.classList.add("hidden");

  const form = new FormData();
  form.append("image", state.imageFile);
  form.append("model_name", els.aiModel.value);
  form.append("max_size", els.aiMaxSize.value);
  form.append("resolution_level", "9");

  try {
    const response = await fetch(`${getApiBase()}/api/analyze`, {
      method: "POST",
      body: form,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.detail || `HTTP ${response.status}`);
    }
    state.ai = {
      running: false,
      imageId: data.image_id,
      model: data.model,
      validRatio: data.valid_ratio,
      depthMin: data.depth_min,
      depthMax: data.depth_max,
    };
    refreshAiSummary(data);
    els.depthPreview.src = data.depth_preview;
    els.depthPreview.classList.remove("hidden");
    els.measureSource.value = "ai";
    state.measureSource = "ai";
    const range =
      data.depth_min != null && data.depth_max != null
        ? `深度约 ${formatMeters(data.depth_min)} - ${formatMeters(data.depth_max)}`
        : "深度范围未知";
    setAiStatus(`AI 已就绪：${range}，有效像素 ${formatPercent(data.valid_ratio)}。`, "var(--green)");
  } catch (error) {
    state.ai.running = false;
    const hint =
      window.location.protocol === "file:"
        ? "请先运行 start.ps1 启动后端，或检查后端地址是否正确。"
        : "请检查后端终端输出。";
    setAiStatus(`AI 推理失败：${error.message}。${hint}`, "var(--red)");
  } finally {
    state.ai.running = false;
    updateActionButtons();
  }
}

async function checkBackend() {
  setBackendStatus("正在检测后端...", "var(--amber)");
  try {
    const response = await fetch(`${getApiBase()}/api/health`, { cache: "no-store" });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.detail || `HTTP ${response.status}`);
    }
    const summary = summarizeBackendHealth(data);
    setBackendStatus(summary.text, summary.color);
    state.backendLastState = data.model_status || "unknown";
  } catch (error) {
    setBackendStatus(
      `后端不可用：${error.message}。先启动 server.py 或 start.ps1。`,
      "var(--red)",
    );
  }
}

async function pollBackendHealth() {
  try {
    const response = await fetch(`${getApiBase()}/api/health`, { cache: "no-store" });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) return;
    const nextState = data.model_status || "unknown";
    if (nextState !== state.backendLastState) {
      state.backendLastState = nextState;
      const summary = summarizeBackendHealth(data);
      setBackendStatus(summary.text, summary.color);
      if (nextState === "ready") {
        setAiStatus(`模型已就绪：${data.model_loaded || "unknown"}。`, "var(--green)");
      } else if (nextState === "loading") {
        setAiStatus("模型加载中，第一次运行可能很慢。", "var(--amber)");
      } else if (nextState === "error") {
        setAiStatus(`模型错误：${data.model_error || "unknown"}`, "var(--red)");
      }
    }
  } catch {
    // Ignore background polling failures.
  }
}

function loadBackendBaseUrl() {
  const value = localStorage.getItem(STORAGE_KEYS.backendBaseUrl);
  if (value) els.backendBaseUrl.value = value;
}

async function addDistanceMeasurement(a, b) {
  if (els.measureSource.value === "ai") {
    if (!state.ai.imageId) {
      setAiStatus("请先点击“运行 AI 深度”。", "var(--amber)");
      return;
    }
    try {
      setAiStatus("正在计算 3D 距离...", "var(--amber)");
      const data = await apiPost("/api/measure/distance", {
        image_id: state.ai.imageId,
        points: [a, b],
      });
      const color = colors[state.measurements.length % colors.length];
      state.measurements.push({
        type: "distance",
        source: "ai",
        name: "AI 3D 两点距离",
        a,
        b,
        meters: data.meters,
        label: formatMeters(data.meters),
        depthLabels: data.depths.map(formatMeters),
        color,
      });
      setAiStatus("AI 测距完成。", "var(--green)");
      renderResults();
      return;
    } catch (error) {
      setAiStatus(`AI 测距失败：${error.message}`, "var(--red)");
      return;
    }
  }

  if (!state.scale) {
    els.scaleStatus.textContent = "请先在标定模式设置比例尺。";
    els.scaleStatus.style.color = "var(--amber)";
    return;
  }
  const pixelLength = distance(a, b);
  const meters = pixelLength * state.scale.metersPerPixel;
  const color = colors[state.measurements.length % colors.length];
  state.measurements.push({
    type: "distance",
    source: "scale",
    name: "两点距离",
    a,
    b,
    pixelLength,
    meters,
    label: formatMeters(meters),
    color,
  });
  renderResults();
}

async function addBoxMeasurement(a, b) {
  if (els.measureSource.value === "ai") {
    if (!state.ai.imageId) {
      setAiStatus("请先点击“运行 AI 深度”。", "var(--amber)");
      return;
    }
    const widthPx = Math.abs(b.x - a.x);
    const heightPx = Math.abs(b.y - a.y);
    if (widthPx < 4 || heightPx < 4) return;
    try {
      setAiStatus("正在计算框选目标 3D 尺寸...", "var(--amber)");
      const data = await apiPost("/api/measure/box", {
        image_id: state.ai.imageId,
        x1: a.x,
        y1: a.y,
        x2: b.x,
        y2: b.y,
      });
      const color = colors[state.measurements.length % colors.length];
      const widthLabel = formatMeters(data.width_meters);
      const heightLabel = formatMeters(data.height_meters);
      state.measurements.push({
        type: "box",
        source: "ai",
        name: "AI 3D 框选尺寸",
        a,
        b,
        label: `${widthLabel} x ${heightLabel}`,
        widthLabel,
        heightLabel,
        diagonalLabel: formatMeters(data.diagonal_meters),
        confidence: data.confidence,
        color,
      });
      setAiStatus("AI 框选测量完成。", "var(--green)");
      renderResults();
      return;
    } catch (error) {
      setAiStatus(`AI 框选失败：${error.message}`, "var(--red)");
      return;
    }
  }

  if (!state.scale) {
    els.scaleStatus.textContent = "请先在标定模式设置比例尺。";
    els.scaleStatus.style.color = "var(--amber)";
    return;
  }
  const widthPx = Math.abs(b.x - a.x);
  const heightPx = Math.abs(b.y - a.y);
  if (widthPx < 4 || heightPx < 4) return;
  const width = widthPx * state.scale.metersPerPixel;
  const height = heightPx * state.scale.metersPerPixel;
  const diagonal = Math.hypot(width, height);
  const color = colors[state.measurements.length % colors.length];
  state.measurements.push({
    type: "box",
    source: "scale",
    name: "框选尺寸",
    a,
    b,
    label: `${formatMeters(width)} x ${formatMeters(height)}`,
    widthLabel: formatMeters(width),
    heightLabel: formatMeters(height),
    diagonalLabel: formatMeters(diagonal),
    color,
  });
  renderResults();
}

async function addSampleMeasurement(point) {
  if (els.measureSource.value === "ai") {
    if (!state.ai.imageId) {
      setAiStatus("请先点击“运行 AI 深度”。", "var(--amber)");
      return;
    }
    try {
      setAiStatus("正在采样深度点...", "var(--amber)");
      const data = await apiPost("/api/measure/sample", {
        image_id: state.ai.imageId,
        point,
      });
      const color = colors[state.measurements.length % colors.length];
      state.measurements.push({
        type: "sample",
        source: "ai",
        name: "AI 深度采样",
        point,
        depth: data.depth_meters,
        depthLabel: formatMeters(data.depth_meters),
        label: formatMeters(data.depth_meters),
        samplePixel: data.sample_pixel,
        pointMeters: data.point_meters,
        color,
      });
      setAiStatus("深度采样完成。", "var(--green)");
      renderResults();
      return;
    } catch (error) {
      setAiStatus(`深度采样失败：${error.message}`, "var(--red)");
      return;
    }
  }

  if (!state.scale) {
    els.scaleStatus.textContent = "请先在标定模式设置比例尺。";
    els.scaleStatus.style.color = "var(--amber)";
    return;
  }
  const color = colors[state.measurements.length % colors.length];
  const depth = point.y * state.scale.metersPerPixel;
  state.measurements.push({
    type: "sample",
    source: "scale",
    name: "像素采样",
    point,
    depth,
    depthLabel: formatMeters(depth),
    label: formatMeters(depth),
    color,
  });
  renderResults();
}

async function handleCanvasClick(event) {
  if (!state.image || state.mode === "box") return;
  const point = clampPoint(imagePointFromEvent(event));
  state.pendingPoints.push(point);
  if (state.pendingPoints.length > 2) state.pendingPoints = [point];

  if (state.mode === "distance" && state.pendingPoints.length === 2) {
    await addDistanceMeasurement(state.pendingPoints[0], state.pendingPoints[1]);
    state.pendingPoints = [];
  } else if (state.mode === "sample") {
    state.pendingPoints = [point];
    await addSampleMeasurement(point);
    state.pendingPoints = [];
  }
  updateActionButtons();
  render();
}

function handlePointerDown(event) {
  if (!state.image || state.mode !== "box") return;
  state.dragStart = clampPoint(imagePointFromEvent(event));
  state.pointer = state.dragStart;
  els.canvas.setPointerCapture(event.pointerId);
  render();
}

function handlePointerMove(event) {
  if (!state.image) return;
  state.pointer = clampPoint(imagePointFromEvent(event));
  if (state.pendingPoints.length === 1 || state.dragStart) render();
}

async function handlePointerUp(event) {
  if (!state.image || state.mode !== "box" || !state.dragStart) return;
  const end = clampPoint(imagePointFromEvent(event));
  await addBoxMeasurement(state.dragStart, end);
  state.dragStart = null;
  state.pointer = null;
  updateActionButtons();
  renderResults();
  render();
}

function loadImage(file) {
  if (!file) return;
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    URL.revokeObjectURL(url);
    state.image = img;
    state.imageFile = file;
    state.imageName = file.name;
    state.naturalWidth = img.naturalWidth;
    state.naturalHeight = img.naturalHeight;
    state.pendingPoints = [];
    state.measurements = [];
    state.scale = null;
    state.ai = {
      running: false,
      imageId: null,
      model: null,
      validRatio: null,
      depthMin: null,
      depthMax: null,
    };
    refreshAiSummary();
    state.dragStart = null;
    state.pointer = null;
    els.fileName.textContent = file.name;
    els.canvasTitle.textContent = file.name;
    els.imageMeta.textContent = `${img.naturalWidth} x ${img.naturalHeight}px`;
    els.emptyState.classList.add("hidden");
    els.scaleStatus.textContent = "还没有标定。";
    els.scaleStatus.style.color = "";
    setAiStatus("已加载图片，可运行 AI 深度估算。");
    els.depthPreview.classList.add("hidden");
    els.depthPreview.removeAttribute("src");
    renderResults();
    setControlsEnabled(true);
    fitToStage();
  };
  img.onerror = () => {
    URL.revokeObjectURL(url);
    els.fileName.textContent = "图片加载失败";
  };
  img.src = url;
}

function resetAll() {
  state.pendingPoints = [];
  state.measurements = [];
  state.scale = null;
  state.dragStart = null;
  state.pointer = null;
  state.ai.imageId = null;
  state.ai.model = null;
  state.ai.validRatio = null;
  state.ai.depthMin = null;
  state.ai.depthMax = null;
  refreshAiSummary();
  els.scaleStatus.textContent = "还没有标定。";
  els.scaleStatus.style.color = "";
  renderResults();
  updateActionButtons();
  render();
}

function undo() {
  if (state.pendingPoints.length > 0) {
    state.pendingPoints.pop();
  } else if (state.measurements.length > 0) {
    state.measurements.pop();
  } else if (state.scale) {
    state.scale = null;
    els.scaleStatus.textContent = "还没有标定。";
    els.scaleStatus.style.color = "";
  }
  renderResults();
  updateActionButtons();
  render();
}

function exportCanvas() {
  if (!state.image) return;
  const link = document.createElement("a");
  link.download = `measurement-${Date.now()}.png`;
  link.href = els.canvas.toDataURL("image/png");
  link.click();
}

function exportJson() {
  if (!state.image) return;
  const payload = {
    exportedAt: new Date().toISOString(),
    image: {
      name: state.imageName,
      width: state.naturalWidth,
      height: state.naturalHeight,
    },
    backend: {
      baseUrl: getApiBase(),
    },
    scale: state.scale
      ? {
          label: state.scale.label,
          metersPerPixel: state.scale.metersPerPixel,
          pixelLength: state.scale.pixelLength,
        }
      : null,
    ai: {
      running: state.ai.running,
      imageId: state.ai.imageId,
      model: state.ai.model,
      validRatio: state.ai.validRatio,
      depthMin: state.ai.depthMin,
      depthMax: state.ai.depthMax,
    },
    measurements: state.measurements.map((item) => ({
      type: item.type,
      source: item.source,
      name: item.name,
      label: item.label,
      widthLabel: item.widthLabel || null,
      heightLabel: item.heightLabel || null,
      diagonalLabel: item.diagonalLabel || null,
      pixelLength: item.pixelLength || null,
      meters: item.meters || null,
      confidence: item.confidence ?? null,
      a: item.a,
      b: item.b,
    })),
  };

  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: "application/json;charset=utf-8",
  });
  const link = document.createElement("a");
  link.download = `measurement-${Date.now()}.json`;
  link.href = URL.createObjectURL(blob);
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

els.imageInput.addEventListener("change", (event) => loadImage(event.target.files[0]));
els.runAiBtn.addEventListener("click", runAiDepth);
els.checkBackendBtn.addEventListener("click", checkBackend);
els.saveBackendBtn.addEventListener("click", () => {
  try {
    setApiBase(els.backendBaseUrl.value);
    setBackendStatus(`后端地址已保存：${getApiBase()}`, "var(--green)");
  } catch (error) {
    setBackendStatus(error.message, "var(--red)");
  }
});
els.measureSource.addEventListener("change", () => {
  state.measureSource = els.measureSource.value;
});
els.modeButtons.forEach((button) => {
  button.addEventListener("click", () => setMode(button.dataset.mode));
});
els.applyScale.addEventListener("click", applyScale);
els.canvas.addEventListener("click", handleCanvasClick);
els.canvas.addEventListener("pointerdown", handlePointerDown);
els.canvas.addEventListener("pointermove", handlePointerMove);
els.canvas.addEventListener("pointerup", handlePointerUp);
els.canvas.addEventListener("pointerleave", () => {
  if (!state.dragStart) state.pointer = null;
});
els.fitBtn.addEventListener("click", fitToStage);
els.zoomInBtn.addEventListener("click", () => {
  if (!state.image) return;
  state.zoom = Math.min(5, state.zoom * 1.2);
  resizeCanvas();
});
els.zoomOutBtn.addEventListener("click", () => {
  if (!state.image) return;
  state.zoom = Math.max(0.08, state.zoom / 1.2);
  resizeCanvas();
});
els.clearBtn.addEventListener("click", resetAll);
els.undoBtn.addEventListener("click", undo);
els.exportBtn.addEventListener("click", exportCanvas);
els.exportJsonBtn.addEventListener("click", exportJson);
window.addEventListener("resize", () => {
  if (state.image) fitToStage();
});

setControlsEnabled(false);
renderResults();
refreshAiSummary();
loadBackendBaseUrl();
setBackendStatus("未检测。");
state.backendTimer = window.setInterval(pollBackendHealth, 5000);
