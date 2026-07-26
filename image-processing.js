import { clamp } from "./utils.js";

export const ANALYSIS_SIZE = 720;

// 役割: マーカー半径から検出フィルタの実ピクセル寸法を計算する。
export function markerGeometry(settings) {
  const innerRadius = clamp(settings.markerRadius, 2, 40);
  const diameter = innerRadius * 2;
  const nominalArea = Math.PI * innerRadius ** 2;
  const minimumArea = nominalArea * settings.minAreaPercent / 100;
  const maximumArea = Math.max(minimumArea, nominalArea * settings.maxAreaPercent / 100);
  const blobRadius = Math.max(innerRadius + 1, Math.round(diameter * settings.blobRadiusPercent / 100));
  const backgroundRadius = Math.max(blobRadius + 2, Math.round(diameter * settings.backgroundRadiusPercent / 100));
  return { innerRadius, diameter, nominalArea, minimumArea, maximumArea, blobRadius, backgroundRadius };
}

export class ImageProcessor {
  // 役割: 画像処理用Canvas、バッファ、検出結果を初期化する。
  constructor(size = ANALYSIS_SIZE) {
    this.size = size;
    this.rawCanvas = document.createElement("canvas");
    this.rawCtx = this.rawCanvas.getContext("2d", { willReadFrequently: true });
    this.correctedCanvas = document.createElement("canvas");
    this.correctedCanvas.width = this.correctedCanvas.height = size;
    this.correctedCtx = this.correctedCanvas.getContext("2d", { willReadFrequently: true });
    this.rawSquare = { centerX: 0, centerY: 0, size: 0, rotation: 0 };
    this.buffers = null;
    this.frame = null;
    this.components = [];
  }

  // 役割: カメラ解像度に合わせて処理用バッファと切出し範囲を準備する。
  initialize(video, settings) {
    const analysisScale = Math.min(1, 720 / Math.max(video.videoWidth, video.videoHeight));
    this.rawCanvas.width = Math.max(1, Math.round(video.videoWidth * analysisScale));
    this.rawCanvas.height = Math.max(1, Math.round(video.videoHeight * analysisScale));
    this.buffers = this.createBuffers();
    this.updateCrop(settings);
  }

  // 役割: 1フレームを補正し、黒点マーカーを検出する。
  process(video, settings) {
    this.updateCrop(settings);
    // 「中央正方形（補正前）」の元になる、縮小済みカメラフレーム。
    this.rawCtx.drawImage(video, 0, 0, this.rawCanvas.width, this.rawCanvas.height);
    const raw = this.rawCtx.getImageData(0, 0, this.rawCanvas.width, this.rawCanvas.height);
    // 「歪み補正後」: correctedImage / correctedCanvas をここで生成する。
    this.frame = this.correctCentralSquare(raw, settings);
    this.correctedCtx.putImageData(this.frame, 0, 0);
    this.components = this.detectMarkers(this.frame.data, settings);
    return this.components;
  }

  // 役割: 設定値から元画像上の正方形切出し位置と回転を更新する。
  updateCrop(settings) {
    const baseLength = Math.min(this.rawCanvas.width, this.rawCanvas.height);
    this.rawSquare.size = Math.max(1, Math.floor(baseLength * (settings.roiScale / 100)));
    this.rawSquare.centerX = this.rawCanvas.width / 2 + baseLength * (settings.roiOffsetX / 100);
    this.rawSquare.centerY = this.rawCanvas.height / 2 + baseLength * (settings.roiOffsetY / 100);
    this.rawSquare.rotation = settings.roiRotation * Math.PI / 180;
  }

  // 役割: 選択された処理段階の画像と必要な重ね表示を描画する。
  renderStage(ctx, stage, settings, overlays = {}) {
    if (!this.frame || !this.buffers) return;

    // 「中央正方形（補正前）」
    if (stage === "raw") {
      this.drawRawSquare(ctx, settings);
      return;
    }

    // 「歪み補正後」
    if (stage === "corrected") {
      ctx.drawImage(this.correctedCanvas, 0, 0);
      return;
    }

    // 「黒点検出」 / 「追跡・三角セル」
    if (stage === "detected" || stage === "tracking") {
      ctx.drawImage(this.correctedCanvas, 0, 0);
      if (stage === "detected") overlays.detected?.(ctx);
      else overlays.tracking?.(ctx);
      return;
    }

    const target = this.buffers.debugImage.data;
    for (let index = 0, pixel = 0; index < this.buffers.gray.length; index += 1, pixel += 4) {
      let value;
      switch (stage) {
        // 「輝度」
        case "gray":
          value = this.buffers.gray[index];
          break;
        // 「局所背景差分（黒いほど候補）」
        case "local":
          value = 255 - this.buffers.localContrast[index];
          break;
        // 「丸形フィルタ（黒いほど候補）」
        case "blob":
          value = 255 - this.buffers.blobResponse[index];
          break;
        // 「しきい値」
        case "threshold":
          value = this.buffers.mask[index] ? 0 : 255;
          break;
        // 「面積・円形度フィルタ後」
        case "cleaned":
        default:
          value = this.buffers.cleaned[index] ? 0 : 255;
      }
      target[pixel] = target[pixel + 1] = target[pixel + 2] = value;
      target[pixel + 3] = 255;
    }
    ctx.putImageData(this.buffers.debugImage, 0, 0);
  }

  // 役割: 歪み補正前の中央正方形を表示用Canvasへ描く。
  drawRawSquare(ctx, settings) {
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, this.size, this.size);
    ctx.save();
    ctx.translate(this.size / 2, this.size / 2);
    if (settings.flipHorizontal) ctx.scale(-1, 1);
    ctx.rotate(-this.rawSquare.rotation);
    ctx.drawImage(
      this.rawCanvas,
      this.rawSquare.centerX - this.rawSquare.size / 2,
      this.rawSquare.centerY - this.rawSquare.size / 2,
      this.rawSquare.size,
      this.rawSquare.size,
      -this.size / 2,
      -this.size / 2,
      this.size,
      this.size,
    );
    ctx.restore();
  }

  // 役割: フレーム間で再利用する画像処理用配列を確保する。
  createBuffers() {
    const pixelCount = this.size * this.size;
    return {
      // 「輝度」
      gray: new Uint8Array(pixelCount),
      // 「局所背景差分（黒いほど候補）」
      localContrast: new Uint8Array(pixelCount),
      // 「丸形フィルタ（黒いほど候補）」
      blobResponse: new Uint8Array(pixelCount),
      // 「しきい値」
      mask: new Uint8Array(pixelCount),
      // 「面積・円形度フィルタ後」
      cleaned: new Uint8Array(pixelCount),
      visited: new Uint8Array(pixelCount),
      queue: new Int32Array(pixelCount),
      integral: new Uint32Array((this.size + 1) * (this.size + 1)),
      correctedImage: this.correctedCtx.createImageData(this.size, this.size),
      debugImage: this.correctedCtx.createImageData(this.size, this.size),
    };
  }

  // 役割: 中央正方形に回転・反転・半径方向歪み補正を適用する。
  correctCentralSquare(raw, settings) {
    // 「歪み補正後」の画素バッファ。範囲外は白で初期化する。
    const output = this.buffers.correctedImage;
    const source = raw.data;
    const target = output.data;
    const lensX = 0.5 + settings.centerX / 100;
    const lensY = 0.5 + settings.centerY / 100;
    const cosine = Math.cos(this.rawSquare.rotation);
    const sine = Math.sin(this.rawSquare.rotation);
    let targetIndex = 0;

    for (let y = 0; y < this.size; y += 1) {
      const ny = (y + 0.5) / this.size;
      for (let x = 0; x < this.size; x += 1) {
        const nx = (x + 0.5) / this.size;
        const sampleX = settings.flipHorizontal ? 1 - nx : nx;
        const dx = sampleX - lensX;
        const dy = ny - lensY;
        const radial = 1 + settings.distortion * (dx * dx + dy * dy) * 4;
        const cropX = (lensX + dx * radial - 0.5) * this.rawSquare.size;
        const cropY = (lensY + dy * radial - 0.5) * this.rawSquare.size;
        const sourceX = Math.round(this.rawSquare.centerX + cropX * cosine - cropY * sine - 0.5);
        const sourceY = Math.round(this.rawSquare.centerY + cropX * sine + cropY * cosine - 0.5);
        if (Number.isFinite(sourceX) && Number.isFinite(sourceY) && sourceX >= 0 && sourceY >= 0 && sourceX < raw.width && sourceY < raw.height) {
          const sourceIndex = (sourceY * raw.width + sourceX) * 4;
          target[targetIndex] = source[sourceIndex];
          target[targetIndex + 1] = source[sourceIndex + 1];
          target[targetIndex + 2] = source[sourceIndex + 2];
        } else {
          target[targetIndex] = target[targetIndex + 1] = target[targetIndex + 2] = 255;
        }
        target[targetIndex + 3] = 255;
        targetIndex += 4;
      }
    }
    return output;
  }

  // 役割: 補正済み画像から黒点候補を連結成分として抽出・選別する。
  detectMarkers(imageData, settings) {
    const { gray, localContrast, blobResponse, mask, cleaned, visited, queue } = this.buffers;
    const pixelCount = gray.length;
    visited.fill(0);
    cleaned.fill(0);
    // 「輝度」: 歪み補正後のRGB画像を1チャンネルの輝度へ変換する。
    for (let index = 0, dataIndex = 0; index < pixelCount; index += 1, dataIndex += 4) {
      gray[index] = Math.round(imageData[dataIndex] * 0.2126 + imageData[dataIndex + 1] * 0.7152 + imageData[dataIndex + 2] * 0.0722);
    }
    // 「局所背景差分（黒いほど候補）」と「丸形フィルタ（黒いほど候補）」を作る。
    this.applyLocalMarkerFilters(settings);
    const geometry = markerGeometry(settings);
    // 「しきい値」: 局所コントラストと丸形応答の両方を満たす画素を残す。
    for (let index = 0; index < pixelCount; index += 1) {
      mask[index] = localContrast[index] >= settings.localContrastThreshold && blobResponse[index] >= settings.blobThreshold ? 1 : 0;
    }

    const components = [];
    for (let start = 0; start < pixelCount; start += 1) {
      if (!mask[start] || visited[start]) continue;
      let head = 0;
      let tail = 0;
      queue[tail++] = start;
      visited[start] = 1;
      let sumX = 0;
      let sumY = 0;
      let minX = this.size;
      let maxX = 0;
      let minY = this.size;
      let maxY = 0;
      let perimeter = 0;

      while (head < tail) {
        const current = queue[head++];
        const x = current % this.size;
        const y = (current - x) / this.size;
        sumX += x;
        sumY += y;
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
        const north = y > 0 ? current - this.size : -1;
        const south = y < this.size - 1 ? current + this.size : -1;
        const west = x > 0 ? current - 1 : -1;
        const east = x < this.size - 1 ? current + 1 : -1;
        if (north < 0 || !mask[north]) perimeter += 1;
        if (south < 0 || !mask[south]) perimeter += 1;
        if (west < 0 || !mask[west]) perimeter += 1;
        if (east < 0 || !mask[east]) perimeter += 1;
        for (let neighbourY = Math.max(0, y - 1); neighbourY <= Math.min(this.size - 1, y + 1); neighbourY += 1) {
          let neighbour = neighbourY * this.size + Math.max(0, x - 1);
          for (let neighbourX = Math.max(0, x - 1); neighbourX <= Math.min(this.size - 1, x + 1); neighbourX += 1, neighbour += 1) {
            if (mask[neighbour] && !visited[neighbour]) {
              visited[neighbour] = 1;
              queue[tail++] = neighbour;
            }
          }
        }
      }

      const width = maxX - minX + 1;
      const height = maxY - minY + 1;
      const circularity = perimeter > 0 ? (4 * Math.PI * tail) / (perimeter * perimeter) : 0;
      const isMarker = (!settings.areaFilterEnabled
        || (tail >= geometry.minimumArea && tail <= geometry.maximumArea))
        && Math.min(width, height) / Math.max(width, height) >= 0.28
        && circularity >= settings.minCircularity;
      if (isMarker) {
        // 「面積・円形度フィルタ後」: 採用された連結成分だけを書き戻す。
        for (let index = 0; index < tail; index += 1) cleaned[queue[index]] = 1;
        components.push({ x: sumX / tail, y: sumY / tail, area: tail, width, height, circularity });
      }
    }
    return components;
  }

  // 役割: 局所背景差分と簡易丸形フィルタの応答画像を生成する。
  applyLocalMarkerFilters(settings) {
    const { gray, localContrast, blobResponse, integral } = this.buffers;
    const stride = this.size + 1;
    // 「局所背景差分」の背景平均と「丸形フィルタ」の中心・周辺平均を
    // 高速に求めるための積分画像を生成する。
    integral.fill(0);
    for (let y = 0; y < this.size; y += 1) {
      let rowSum = 0;
      for (let x = 0; x < this.size; x += 1) {
        rowSum += gray[y * this.size + x];
        integral[(y + 1) * stride + x + 1] = integral[y * stride + x + 1] + rowSum;
      }
    }
    const geometry = markerGeometry(settings);
    // マーカー円半径をそのまま中心領域（inner radius）に使う。
    const innerRadius = geometry.innerRadius;
    for (let y = 0, index = 0; y < this.size; y += 1) {
      for (let x = 0; x < this.size; x += 1, index += 1) {
        //const background = this.rectangleMean(integral, stride, x, y, geometry.backgroundRadius);
        const background = this.rectangleMin(gray, this.size, x, y, geometry.backgroundRadius);
        const centre = this.rectangleMean(integral, stride, x, y, innerRadius);
        const surround = this.rectangleMean(integral, stride, x, y, geometry.blobRadius);
        //const surround = this.rectangleMin(gray, stride, x, y, geometry.blobRadius);
        // 「局所背景差分（黒いほど候補）」の画素値を生成する。
        localContrast[index] = clamp(Math.round(background - centre ), 0, 255);
        // 「丸形フィルタ（黒いほど候補）」の画素値を生成する。
        blobResponse[index] = clamp(Math.round(surround - centre), 0, 255);
      }
    }
  }
  // 役割: 指定矩形の四隅から最も暗い輝度を背景の目安として返す。
  rectangleMin(gray,stride,x,y,radius){
    const left = Math.max(0, x - radius);
    const right = Math.min(this.size - 1, x + radius);
    const top = Math.max(0, y - radius);
    const bottom = Math.min(this.size - 1, y + radius);
    //4隅の点の輝度値を取得して最小値を求める
    const minValue = Math.min(
      gray[ top * stride +left], 
      gray[ top * stride + right], 
      gray[ bottom * stride + left], 
      gray[ bottom * stride + right]);
    return minValue;
  }
  // 役割: 積分画像から指定矩形の平均輝度を高速に求める。
  rectangleMean(integral, stride, x, y, radius) {
    const left = Math.max(0, x - radius);
    const right = Math.min(this.size - 1, x + radius);
    const top = Math.max(0, y - radius);
    const bottom = Math.min(this.size - 1, y + radius);
    const sum = integral[(bottom + 1) * stride + right + 1]
      - integral[top * stride + right + 1]
      - integral[(bottom + 1) * stride + left]
      + integral[top * stride + left];
    return sum / ((right - left + 1) * (bottom - top + 1));
  }
}
