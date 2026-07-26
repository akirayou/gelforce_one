import { CameraController } from "./device.js";
import { ANALYSIS_SIZE, ImageProcessor, markerGeometry } from "./image-processing.js";
import { PressureModel, selectStableReference } from "./pressure-algorithm.js";
import { clamp } from "./utils.js";

const STORAGE_KEY = "gelforce-one.settings.v1";
const CAPTURE_FRAME_COUNT = 12;
const DEFAULT_SETTINGS = Object.freeze({
  roiScale: 82, roiOffsetX: 0, roiOffsetY: 0, roiRotation: 0, flipHorizontal: false,
  distortion: 0, centerX: 0, centerY: 0,
  localContrastThreshold: 18, markerRadius: 5, backgroundRadiusPercent: 240, blobRadiusPercent: 70,
  blobThreshold: 18, areaFilterEnabled: true, minAreaPercent: 20, maxAreaPercent: 1000, minCircularity: 0.35,
  trackingDistance: 42, pressureGain: 24, noiseFloor: 0.004, smoothing: 0.65,
  autoZeroStrain: 0.008, autoZeroDelay: 2, autoZeroMotion: 0.7, autoZeroTimeConstant: 60,
});

// 役割: IDから画面要素を短く取得する。
const $ = (id) => document.getElementById(id);
const elements = {
  video: $("cameraVideo"), cameraSelect: $("cameraSelect"), refreshCameras: $("refreshCameras"),
  startCamera: $("startCamera"), stopCamera: $("stopCamera"), message: $("appMessage"),
  pressureCanvas: $("pressureCanvas"), debugCanvas: $("debugCanvas"), calibrationCanvas: $("calibrationCanvas"),
  debugStage: $("debugStage"), calibrationStage: $("calibrationStage"),
  markerCount: $("markerCount"), trackedCount: $("trackedCount"), peakPressure: $("peakPressure"),
  minimumPressure: $("minimumPressure"), averagePressure: $("averagePressure"),
  captureBaseline: $("captureBaseline"), captureBaselineAdjust: $("captureBaselineAdjust"),
  clearBaseline: $("clearBaseline"), resetSettings: $("resetSettings"),
};

// The HTML attributes provide a no-JavaScript fallback. The actual backing-store
// resolution always follows ANALYSIS_SIZE so changing the analysis resolution
// cannot clip the debug or calibration images.
[elements.pressureCanvas, elements.debugCanvas, elements.calibrationCanvas].forEach((canvas) => {
  canvas.width = ANALYSIS_SIZE;
  canvas.height = ANALYSIS_SIZE;
});

const pressureCtx = elements.pressureCanvas.getContext("2d");
const debugCtx = elements.debugCanvas.getContext("2d");
const calibrationCtx = elements.calibrationCanvas.getContext("2d");
const camera = new CameraController(elements.video);
const processor = new ImageProcessor();
const pressure = new PressureModel();
let settings = loadSettings();
let frameHandle = 0;
let lastProcessTime = 0;
let capture = null;

// 役割: 保存済みの調整値を読み込み、旧形式も現在形式へ移行する。
function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (saved && typeof saved === "object") {
      const merged = { ...DEFAULT_SETTINGS, ...saved };
      // v1 stored the same size as a diameter. Preserve existing user tuning.
      if (saved.markerRadius === undefined && Number.isFinite(saved.markerDiameter)) {
        merged.markerRadius = saved.markerDiameter / 2;
      }
      return merged;
    }
  } catch (_) { /* Ignore corrupt local preferences. */ }
  return { ...DEFAULT_SETTINGS };
}

// 役割: 現在の調整値をブラウザのローカル保存領域へ書き込む。
function saveSettings() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
}

// 役割: 画面上部の案内またはエラーメッセージを更新する。
function setMessage(message, isError = false) {
  elements.message.textContent = message;
  elements.message.classList.toggle("is-error", isError);
}

// 役割: 数値設定を画面表示用の単位付き文字列に変換する。
function formatSetting(key, value) {
  if (key === "roiScale") return `${value}%`;
  if (["distortion", "noiseFloor", "smoothing", "autoZeroStrain"].includes(key)) return Number(value).toFixed(key === "distortion" ? 2 : 3);
  if (["centerX", "centerY", "roiOffsetX", "roiOffsetY"].includes(key)) return `${Number(value) > 0 ? "+" : ""}${value}%`;
  if (key === "roiRotation") return `${Number(value) > 0 ? "+" : ""}${value}°`;
  if (["trackingDistance", "markerRadius"].includes(key)) return `${value} px`;
  if (["backgroundRadiusPercent", "blobRadiusPercent", "minAreaPercent", "maxAreaPercent"].includes(key)) return `${value}%`;
  if (key === "blobThreshold") return value === 0 ? "OFF" : String(value);
  if (key === "pressureGain") return `×${value}`;
  if (key === "minCircularity") return Number(value).toFixed(2);
  if (["autoZeroDelay", "autoZeroTimeConstant"].includes(key)) return `${value} 秒`;
  if (key === "autoZeroMotion") return `${value} px/frame`;
  return String(value);
}

// 役割: 保存済み設定を各入力欄と数値表示へ反映する。
function synchronizeSettingsControls() {
  document.querySelectorAll("[data-setting]").forEach((input) => {
    const key = input.dataset.setting;
    if (input.type === "checkbox") input.checked = Boolean(settings[key]);
    else input.value = settings[key];
  });
  document.querySelectorAll("[data-output]").forEach((output) => {
    const key = output.dataset.output;
    output.value = formatSetting(key, settings[key]);
    output.textContent = output.value;
  });
  updateAreaFilterControls();
  updateMarkerScaleOutputs();
}

// 役割: 面積フィルタのON/OFFに合わせて面積設定欄を有効・無効化する。
function updateAreaFilterControls() {
  const enabled = Boolean(settings.areaFilterEnabled);
  document.querySelectorAll('[data-setting="minAreaPercent"], [data-setting="maxAreaPercent"]').forEach((input) => {
    input.disabled = !enabled;
    input.closest("label")?.classList.toggle("is-disabled", !enabled);
  });
}

// 役割: マーカー径比の設定を実際のピクセル値とともに表示する。
function updateMarkerScaleOutputs() {
  const geometry = markerGeometry(settings);
  const put = (key, text) => {
    const output = document.querySelector(`[data-output="${key}"]`);
    if (output) { output.value = text; output.textContent = text; }
  };
  put("backgroundRadiusPercent", `${settings.backgroundRadiusPercent}% (${geometry.backgroundRadius} px)`);
  put("blobRadiusPercent", `${settings.blobRadiusPercent}% (${geometry.blobRadius} px)`);
  put("minAreaPercent", `${settings.minAreaPercent}% (${Math.round(geometry.minimumArea)} px²)`);
  put("maxAreaPercent", `${settings.maxAreaPercent}% (${Math.round(geometry.maximumArea)} px²)`);
}

// 役割: 調整入力の変更を設定保存と画面更新へつなぐ。
function setupSettingsControls() {
  document.querySelectorAll("input[data-setting]").forEach((input) => input.addEventListener("input", () => {
    const key = input.dataset.setting;
    settings[key] = input.type === "checkbox" ? input.checked : Number(input.value);
    saveSettings();
    const output = document.querySelector(`[data-output="${key}"]`);
    if (output) { output.value = formatSetting(key, settings[key]); output.textContent = output.value; }
    updateAreaFilterControls();
    updateMarkerScaleOutputs();
  }));
  elements.resetSettings.addEventListener("click", () => {
    settings = { ...DEFAULT_SETTINGS };
    saveSettings();
    synchronizeSettingsControls();
    setMessage("調整値を初期化しました。必要に応じて初期登録を取り直してください。");
  });
}

// 役割: 計測画面と調整画面のタブ切替を設定する。
function setupTabs() {
  document.querySelectorAll(".tab").forEach((tab) => tab.addEventListener("click", () => {
    const isMeasure = tab.dataset.tab === "measure";
    $("measurePanel").classList.toggle("is-hidden", !isMeasure);
    $("adjustPanel").classList.toggle("is-hidden", isMeasure);
    document.querySelectorAll(".tab").forEach((button) => {
      const selected = button === tab;
      button.classList.toggle("is-active", selected);
      button.setAttribute("aria-selected", String(selected));
    });
    if (!isMeasure) renderCalibration();
  }));
}

// 役割: 利用可能なカメラ一覧を画面へ読み込む。
async function refreshCameras() {
  try {
    await camera.refreshOptions(elements.cameraSelect);
  } catch (error) {
    setMessage(`カメラ一覧を取得できませんでした: ${error.message}`, true);
  }
}

// 役割: 選択カメラを開始し、画像処理ループを始める。
async function startCamera() {
  stopCamera();
  try {
    await camera.start(elements.cameraSelect.value);
    processor.initialize(elements.video, settings);
    elements.startCamera.disabled = true;
    elements.stopCamera.disabled = false;
    setMessage("カメラ映像を処理しています。黒点検出を確認して、荷重のない状態で初期登録してください。");
    await refreshCameras();
    frameHandle = requestAnimationFrame(processLoop);
  } catch (error) {
    const description = error.message === "UNSUPPORTED_MEDIA" || error.name === "NotAllowedError"
      ? "カメラを利用できません。localhost/HTTPS とブラウザ権限を確認してください。"
      : `カメラを開始できませんでした: ${error.message}`;
    setMessage(description, true);
  }
}

// 役割: 画像処理ループとカメラ入力を停止し、画面状態を戻す。
function stopCamera() {
  if (frameHandle) cancelAnimationFrame(frameHandle);
  frameHandle = 0;
  camera.stop();
  elements.startCamera.disabled = false;
  elements.stopCamera.disabled = true;
}

// 役割: 約30fpsで画像処理、追跡、圧力計算、各画面描画を行う。
function processLoop(now) {
  frameHandle = requestAnimationFrame(processLoop);
  if (!camera.active || elements.video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || now - lastProcessTime < 33) return;
  lastProcessTime = now;
  processor.process(elements.video, settings);
  updateCapture();
  pressure.update(processor.components, settings, now);
  updateMetrics();
  renderPressure();
  renderDebug();
  renderCalibration();
}

// 役割: 無負荷状態の初期登録用フレーム収集を開始する。
function beginCapture() {
  if (!camera.active) { setMessage("先にカメラを開始してください。", true); return; }
  capture = { samples: [], framesLeft: CAPTURE_FRAME_COUNT };
  setMessage(`初期登録中です。ゲルを動かさずに ${CAPTURE_FRAME_COUNT} フレームを取得します。`);
}

// 役割: 初期登録用フレームを集め、安定した基準点を確定する。
function updateCapture() {
  if (!capture) return;
  capture.samples.push(processor.components.map((point) => ({ ...point })));
  capture.framesLeft -= 1;
  if (capture.framesLeft > 0) return;
  const reference = selectStableReference(capture.samples);
  capture = null;
  if (!reference) {
    setMessage("黒点数が安定しませんでした。検出条件を調整して、もう一度初期登録してください。", true);
    return;
  }
  pressure.establish(reference);
  updateMetrics();
  setMessage(`${reference.length} 個の黒点マーカーを初期登録しました。圧力表示を開始しています。`);
}

// 役割: 登録済みの基準点と圧力計算状態を解除する。
function clearReference() {
  pressure.clear();
  capture = null;
  updateMetrics();
  setMessage("初期登録を解除しました。ゲルを静止させて新しく初期登録してください。");
}

// 役割: 三角セルを色で塗った圧力マップを描画する。
function renderPressure() {
  if (!pressure.references?.length) {
    const gradient = pressureCtx.createLinearGradient(0, 0, ANALYSIS_SIZE, ANALYSIS_SIZE);
    gradient.addColorStop(0, "#101a35"); gradient.addColorStop(1, "#070b15");
    pressureCtx.fillStyle = gradient; pressureCtx.fillRect(0, 0, ANALYSIS_SIZE, ANALYSIS_SIZE);
    pressureCtx.fillStyle = "#c8d3eb"; pressureCtx.font = "600 16px system-ui"; pressureCtx.textAlign = "center";
    pressureCtx.fillText("初期登録を待っています", ANALYSIS_SIZE / 2, ANALYSIS_SIZE / 2 - 4);
    pressureCtx.fillStyle = "#8d9ab8"; pressureCtx.font = "13px system-ui";
    pressureCtx.fillText("黒点の検出を確認してから登録してください", ANALYSIS_SIZE / 2, ANALYSIS_SIZE / 2 + 22);
    return;
  }
  pressureCtx.fillStyle = "#080e1b";
  pressureCtx.fillRect(0, 0, ANALYSIS_SIZE, ANALYSIS_SIZE);
  pressure.triangles.forEach((triangle, index) => {
    const first = pressure.tracked[triangle.a] || pressure.references[triangle.a];
    const second = pressure.tracked[triangle.b] || pressure.references[triangle.b];
    const third = pressure.tracked[triangle.c] || pressure.references[triangle.c];
    const tracked = pressure.tracked[triangle.a] && pressure.tracked[triangle.b] && pressure.tracked[triangle.c];
    pressureCtx.beginPath(); pressureCtx.moveTo(first.x, first.y); pressureCtx.lineTo(second.x, second.y); pressureCtx.lineTo(third.x, third.y); pressureCtx.closePath();
    pressureCtx.fillStyle = tracked ? pressureCssColor(pressure.cellPressure[index]) : "#17223b";
    pressureCtx.fill(); pressureCtx.strokeStyle = "rgba(228, 245, 255, .28)"; pressureCtx.lineWidth = 0.7; pressureCtx.stroke();
  });
  drawReferenceOverlay(pressureCtx, true);
}

// 役割: 計測画面の選択済みデバッグ画像を描画する。
function renderDebug() {
  processor.renderStage(debugCtx, elements.debugStage.value, settings, { detected: drawComponentOverlay, tracking: drawTrackingOverlay });
}

// 役割: 調整画面の画像と歪み確認用グリッドを描画する。
function renderCalibration() {
  if (!processor.frame) {
    calibrationCtx.fillStyle = "#090f1c"; calibrationCtx.fillRect(0, 0, ANALYSIS_SIZE, ANALYSIS_SIZE);
    calibrationCtx.fillStyle = "#a9b5d0"; calibrationCtx.font = "14px system-ui"; calibrationCtx.textAlign = "center";
    calibrationCtx.fillText("カメラ映像を開始するとプレビューが表示されます", ANALYSIS_SIZE / 2, ANALYSIS_SIZE / 2);
    return;
  }
  const stage = elements.calibrationStage.value;
  processor.renderStage(calibrationCtx, stage, settings, { detected: drawComponentOverlay, tracking: drawTrackingOverlay });
  if (stage !== "corrected") return;
  calibrationCtx.save();
  calibrationCtx.strokeStyle = "rgba(99, 244, 190, .55)"; calibrationCtx.lineWidth = 1;
  const gridSpacing = ANALYSIS_SIZE / 10;
  for (let position = gridSpacing; position < ANALYSIS_SIZE; position += gridSpacing) {
    calibrationCtx.beginPath(); calibrationCtx.moveTo(position, 0); calibrationCtx.lineTo(position, ANALYSIS_SIZE);
    calibrationCtx.moveTo(0, position); calibrationCtx.lineTo(ANALYSIS_SIZE, position); calibrationCtx.stroke();
  }
  const lensX = ANALYSIS_SIZE * (settings.flipHorizontal ? 1 - (0.5 + settings.centerX / 100) : 0.5 + settings.centerX / 100);
  const lensY = ANALYSIS_SIZE * (0.5 + settings.centerY / 100);
  calibrationCtx.strokeStyle = "#f9d75d"; calibrationCtx.beginPath();
  calibrationCtx.moveTo(lensX - 7, lensY); calibrationCtx.lineTo(lensX + 7, lensY);
  calibrationCtx.moveTo(lensX, lensY - 7); calibrationCtx.lineTo(lensX, lensY + 7); calibrationCtx.stroke();
  calibrationCtx.restore();
}

// 役割: 検出した黒点の位置、番号、設定半径を画像へ重ねる。
function drawComponentOverlay(ctx) {
  ctx.save();
  processor.components.forEach((point, index) => {
    ctx.strokeStyle = "#64f2bd"; ctx.lineWidth = 1.6; ctx.beginPath();
    ctx.arc(point.x, point.y, Math.max(4, Math.sqrt(point.area / Math.PI) + 2), 0, Math.PI * 2); ctx.stroke();
    ctx.fillStyle = "#d9fff2"; ctx.font = "11px system-ui"; ctx.fillText(String(index + 1), point.x + 6, point.y - 6);
  });
  drawMarkerSizeOverlay(ctx, processor.components);
  ctx.fillStyle = "rgba(7, 13, 24, .8)"; ctx.fillRect(6, 6, 172, 23);
  ctx.fillStyle = "#e5fff8"; ctx.font = "12px system-ui";
  ctx.fillText(`検出: ${processor.components.length} 点 / r ${settings.markerRadius}px`, 12, 21);
  ctx.restore();
}

// 役割: 基準点・追跡点・三角セルの対応関係を画像へ重ねる。
function drawTrackingOverlay(ctx) {
  if (!pressure.references) { drawComponentOverlay(ctx); return; }
  ctx.save(); ctx.lineWidth = 1;
  pressure.triangles.forEach((triangle, index) => {
    const a = pressure.tracked[triangle.a] || pressure.references[triangle.a];
    const b = pressure.tracked[triangle.b] || pressure.references[triangle.b];
    const c = pressure.tracked[triangle.c] || pressure.references[triangle.c];
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.lineTo(c.x, c.y); ctx.closePath();
    ctx.fillStyle = pressureCssColor(pressure.cellPressure[index]); ctx.globalAlpha = 0.36; ctx.fill();
    ctx.globalAlpha = 1; ctx.strokeStyle = "rgba(133, 215, 255, .7)"; ctx.stroke();
  });
  pressure.references.forEach((reference, index) => {
    const current = pressure.tracked[index];
    ctx.strokeStyle = "#99b6d8"; ctx.beginPath(); ctx.arc(reference.x, reference.y, 3, 0, Math.PI * 2); ctx.stroke();
    if (current) {
      ctx.strokeStyle = "#f4fff9"; ctx.beginPath(); ctx.moveTo(reference.x, reference.y); ctx.lineTo(current.x, current.y); ctx.stroke();
      ctx.fillStyle = "#eefff9"; ctx.beginPath(); ctx.arc(current.x, current.y, 2.5, 0, Math.PI * 2); ctx.fill();
    }
  });
  drawMarkerSizeOverlay(ctx, pressure.tracked.filter(Boolean));
  ctx.restore();
}

// 役割: 入力したマーカー半径を黄色い破線円で表示する。
function drawMarkerSizeOverlay(ctx, points) {
  const radius = markerGeometry(settings).innerRadius;
  ctx.save(); ctx.setLineDash([3, 3]); ctx.strokeStyle = "#ffd85d"; ctx.lineWidth = 1.1;
  points.forEach((point) => { ctx.beginPath(); ctx.arc(point.x, point.y, radius, 0, Math.PI * 2); ctx.stroke(); });
  ctx.restore();
}

// 役割: 圧力マップ上に追跡中のマーカー位置を重ねる。
function drawReferenceOverlay(ctx, includeLabels) {
  if (!pressure.references) return;
  ctx.save();
  pressure.references.forEach((point, index) => {
    const current = pressure.tracked[index];
    ctx.strokeStyle = "rgba(237, 251, 255, .92)"; ctx.lineWidth = 1.2; ctx.beginPath();
    ctx.arc(current?.x ?? point.x, current?.y ?? point.y, 2.8, 0, Math.PI * 2); ctx.stroke();
  });
  if (includeLabels) {
    ctx.fillStyle = "rgba(3, 7, 13, .62)"; ctx.fillRect(9, 9, 101, 27);
    ctx.fillStyle = "#effff9"; ctx.font = "600 12px system-ui"; ctx.fillText(`markers: ${pressure.references.length}`, 16, 27);
  }
  ctx.restore();
}

// 役割: 符号付き圧力値を青・暗色・赤のRGB値へ変換する。
function pressureColor(value) {
  const signed = clamp(Number.isFinite(value) ? value : 0, -1, 1);
  const neutral = [23, 35, 61];
  const endpoint = signed < 0 ? [49, 92, 230] : [229, 74, 67];
  const amount = Math.abs(signed);
  return neutral.map((channel, index) => Math.round(channel + (endpoint[index] - channel) * amount));
}

// 役割: 圧力値をCanvasで使えるRGB文字列へ変換する。
function pressureCssColor(value) {
  const [red, green, blue] = pressureColor(value);
  return `rgb(${red} ${green} ${blue})`;
}

// 役割: マーカー数と圧力の最大・最小・平均を画面へ表示する。
function updateMetrics() {
  const referenceCount = pressure.references?.length || 0;
  const active = pressure.cellPressure;
  const peak = active.length ? Math.max(...active) : 0;
  const minimum = active.length ? Math.min(...active) : 0;
  const average = active.length ? active.reduce((sum, value) => sum + value, 0) / active.length : 0;
  elements.markerCount.textContent = referenceCount ? `${referenceCount} 点` : "—";
  elements.trackedCount.textContent = referenceCount ? `${pressure.tracked.filter(Boolean).length}/${referenceCount}` : "—";
  elements.peakPressure.textContent = referenceCount ? `+${peak.toFixed(2)}` : "—";
  elements.minimumPressure.textContent = referenceCount ? minimum.toFixed(2) : "—";
  elements.averagePressure.textContent = referenceCount ? average.toFixed(2) : "—";
}

// 役割: ボタン、カメラ選択、設定入力のイベントを登録する。
function setupEventListeners() {
  elements.startCamera.addEventListener("click", startCamera);
  elements.stopCamera.addEventListener("click", () => { stopCamera(); setMessage("カメラを停止しました。"); });
  elements.refreshCameras.addEventListener("click", refreshCameras);
  elements.cameraSelect.addEventListener("change", () => { if (camera.active) startCamera(); });
  elements.captureBaseline.addEventListener("click", beginCapture);
  elements.captureBaselineAdjust.addEventListener("click", beginCapture);
  elements.clearBaseline.addEventListener("click", clearReference);
  setupSettingsControls();
  setupTabs();
}

// 役割: 初期画面・設定・イベント・カメラ一覧を準備する。
function initialize() {
  synchronizeSettingsControls();
  setupEventListeners();
  renderCalibration();
  renderPressure();
  refreshCameras();
}

initialize();
