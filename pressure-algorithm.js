import { ANALYSIS_SIZE } from "./image-processing.js";
import { clamp, distanceSquared } from "./utils.js";

const MAX_PRESSURE_TRIANGLE_ANGLE = 120;

// 役割: 複数フレームから黒点数と位置が最も安定した基準点列を選ぶ。
export function selectStableReference(samples) {
  const countGroups = new Map();
  samples.forEach((sample) => {
    const group = countGroups.get(sample.length) || [];
    group.push(sample);
    countGroups.set(sample.length, group);
  });
  const entry = [...countGroups.entries()].sort((a, b) => b[1].length - a[1].length || b[0] - a[0])[0];
  if (!entry) return null;
  const [markerCount, candidates] = entry;
  if (!markerCount || candidates.length < Math.ceil(samples.length / 2)) return null;

  const ordered = candidates.map((sample) => [...sample].sort((a, b) => a.y - b.y || a.x - b.x));
  const average = Array.from({ length: markerCount }, () => ({ x: 0, y: 0 }));
  ordered.forEach((sample) => sample.forEach((point, index) => {
    average[index].x += point.x / ordered.length;
    average[index].y += point.y / ordered.length;
  }));
  return ordered.reduce((best, sample) => {
    const score = sample.reduce((sum, point, index) => sum + distanceSquared(point, average[index]), 0);
    return !best || score < best.score ? { score, sample } : best;
  }, null).sample.map((point) => ({ ...point }));
}

export class PressureModel {
  // 役割: 基準点、三角形、追跡結果、圧力値の状態を初期化する。
  constructor() {
    this.clear();
  }

  // 役割: 初期登録点から三角形分割と圧力計算用状態を作る。
  establish(points) {
    this.references = points.map((point, index) => ({ ...point, index }));
    const topology = buildDelaunay(this.references);
    this.triangles = topology.triangles;
    this.adjacency = topology.adjacency;
    this.tracked = Array(this.references.length).fill(null);
    this.cellPressure = Array(this.triangles.length).fill(0);
    this.cellStrain = Array(this.triangles.length).fill(null);
    this.lastTracked = Array(this.references.length).fill(null);
    this.lastTrackedAt = null;
    this.unloadedSince = null;
    this.lastBaselineUpdateAt = null;
  }

  // 役割: 初期登録・追跡・圧力計算に関する状態を空にする。
  clear() {
    this.references = null;
    this.triangles = [];
    this.adjacency = [];
    this.tracked = [];
    this.cellPressure = [];
    this.cellStrain = [];
    this.lastTracked = [];
    this.lastTrackedAt = null;
    this.unloadedSince = null;
    this.lastBaselineUpdateAt = null;
  }

  // 役割: 黒点を追跡し、各三角セルの面積変化と表示値を更新する。
  update(components, settings, now) {
    if (!this.references) return;
    const candidates = [];
    const maximumDistanceSquared = settings.trackingDistance ** 2;
    this.references.forEach((reference, referenceIndex) => components.forEach((component, componentIndex) => {
      const d2 = distanceSquared(reference, component);
      if (d2 <= maximumDistanceSquared) candidates.push({ referenceIndex, componentIndex, d2 });
    }));
    candidates.sort((a, b) => a.d2 - b.d2);
    const usedReferences = new Set();
    const usedComponents = new Set();
    this.tracked = Array(this.references.length).fill(null);
    candidates.forEach((candidate) => {
      if (usedReferences.has(candidate.referenceIndex) || usedComponents.has(candidate.componentIndex)) return;
      usedReferences.add(candidate.referenceIndex);
      usedComponents.add(candidate.componentIndex);
      this.tracked[candidate.referenceIndex] = components[candidate.componentIndex];
    });

    this.cellStrain = this.triangles.map((triangle) => {
      const first = this.tracked[triangle.a];
      const second = this.tracked[triangle.b];
      const third = this.tracked[triangle.c];
      if (!first || !second || !third) return null;
      const referenceArea = doubleTriangleArea(this.references[triangle.a], this.references[triangle.b], this.references[triangle.c]);
      const currentArea = doubleTriangleArea(first, second, third);
      return referenceArea < 0.001 || !Number.isFinite(currentArea) ? null : currentArea / referenceArea - 1;
    });
    this.cellPressure = this.cellStrain.map((strain, index) => {
      const previous = this.cellPressure[index] || 0;
      if (!Number.isFinite(strain)) return previous * settings.smoothing;
      const instantaneous = clamp(signedDeadband(strain, settings.noiseFloor) * settings.pressureGain, -1, 1);
      return previous * settings.smoothing + instantaneous * (1 - settings.smoothing);
    });
    this.updateUnloadedBaseline(settings, now);
    this.lastTracked = this.tracked.map((point) => point && ({ x: point.x, y: point.y }));
    this.lastTrackedAt = now;
  }

  // 役割: 無負荷で静止した状態だけ基準点をIIRでゆっくり補正する。
  updateUnloadedBaseline(settings, now) {
    const hasAllMarkers = this.tracked.length > 0 && this.tracked.every(Boolean);
    const hasAllCells = this.cellStrain.length > 0 && this.cellStrain.every(Number.isFinite);
    let maximumFrameMotion = Infinity;
    if (this.lastTrackedAt !== null && hasAllMarkers) {
      maximumFrameMotion = this.tracked.reduce((maximum, point, index) => {
        const previous = this.lastTracked[index];
        return previous ? Math.max(maximum, Math.sqrt(distanceSquared(point, previous))) : Infinity;
      }, 0);
    }
    const maximumAreaChange = hasAllCells ? Math.max(...this.cellStrain.map((strain) => Math.abs(strain))) : Infinity;
    const isUnloadedAndStill = hasAllMarkers && hasAllCells
      && maximumAreaChange <= settings.autoZeroStrain
      && maximumFrameMotion <= settings.autoZeroMotion;
    if (!isUnloadedAndStill) {
      this.unloadedSince = null;
      this.lastBaselineUpdateAt = null;
      return;
    }
    if (this.unloadedSince === null) {
      this.unloadedSince = now;
      this.lastBaselineUpdateAt = now;
      return;
    }
    if (now - this.unloadedSince < settings.autoZeroDelay * 1000) return;

    const alpha = 1 - Math.exp(-Math.max(0, now - this.lastBaselineUpdateAt) / (settings.autoZeroTimeConstant * 1000));
    this.references.forEach((reference, index) => {
      const current = this.tracked[index];
      reference.x += (current.x - reference.x) * alpha;
      reference.y += (current.y - reference.y) * alpha;
    });
    this.lastBaselineUpdateAt = now;
  }
}

// 役割: 小さな正負の変化をゼロ付近へ寄せるデッドバンドを適用する。
function signedDeadband(value, threshold) {
  return Math.abs(value) <= threshold ? 0 : Math.sign(value) * (Math.abs(value) - threshold);
}

// 役割: 三角形面積の2倍を符号なしで計算する。
function doubleTriangleArea(first, second, third) {
  return Math.abs((second.x - first.x) * (third.y - first.y) - (second.y - first.y) * (third.x - first.x));
}

// 役割: 基準点をDelaunay三角形分割し、近傍関係も作る。
function buildDelaunay(points) {
  const count = points.length;
  const adjacency = Array.from({ length: count }, () => new Set());
  if (count < 3) return { triangles: [], adjacency: adjacency.map((set) => [...set]) };
  const superPoints = [
    { x: -ANALYSIS_SIZE * 3, y: ANALYSIS_SIZE * 3 },
    { x: ANALYSIS_SIZE / 2, y: -ANALYSIS_SIZE * 3 },
    { x: ANALYSIS_SIZE * 4, y: ANALYSIS_SIZE * 3 },
  ];
  const all = [...points, ...superPoints];
  let triangles = [makeTriangle(count, count + 1, count + 2, all)];
  for (let pointIndex = 0; pointIndex < count; pointIndex += 1) {
    const bad = triangles.filter((triangle) => circumcircleContains(triangle, pointIndex, all));
    const edges = new Map();
    bad.forEach((triangle) => [[triangle.a, triangle.b], [triangle.b, triangle.c], [triangle.c, triangle.a]].forEach(([a, b]) => {
      const key = a < b ? `${a}:${b}` : `${b}:${a}`;
      const edge = edges.get(key) || { a, b, uses: 0 };
      edge.uses += 1;
      edges.set(key, edge);
    }));
    const badSet = new Set(bad);
    triangles = triangles.filter((triangle) => !badSet.has(triangle));
    edges.forEach((edge) => { if (edge.uses === 1) triangles.push(makeTriangle(edge.a, edge.b, pointIndex, all)); });
  }
  triangles = triangles
    .filter((triangle) => triangle.a < count && triangle.b < count && triangle.c < count)
    .filter((triangle) => isPressureTriangle(triangle, points));
  triangles.forEach((triangle) => {
    adjacency[triangle.a].add(triangle.b); adjacency[triangle.b].add(triangle.a);
    adjacency[triangle.b].add(triangle.c); adjacency[triangle.c].add(triangle.b);
    adjacency[triangle.c].add(triangle.a); adjacency[triangle.a].add(triangle.c);
  });
  return { triangles, adjacency: adjacency.map((set) => [...set]) };
}

// 役割: 頂点の並び順をそろえた三角形オブジェクトを作る。
function makeTriangle(a, b, c, points) {
  const orientation = (points[b].x - points[a].x) * (points[c].y - points[a].y) - (points[b].y - points[a].y) * (points[c].x - points[a].x);
  return orientation >= 0 ? { a, b, c } : { a, b: c, c: b };
}

// 役割: 内角120度以上の不安定な三角形を圧力計算から除外する。
function isPressureTriangle(triangle, points) {
  const [first, second, third] = [points[triangle.a], points[triangle.b], points[triangle.c]];
  const limit = Math.cos(MAX_PRESSURE_TRIANGLE_ANGLE * Math.PI / 180);
  return triangleAngleCosine(first, second, third) > limit
    && triangleAngleCosine(second, third, first) > limit
    && triangleAngleCosine(third, first, second) > limit;
}

// 役割: ある頂点の内角の余弦値を求める。
function triangleAngleCosine(vertex, first, second) {
  const firstX = first.x - vertex.x;
  const firstY = first.y - vertex.y;
  const secondX = second.x - vertex.x;
  const secondY = second.y - vertex.y;
  const denominator = Math.hypot(firstX, firstY) * Math.hypot(secondX, secondY);
  return denominator < 0.0001 ? -1 : (firstX * secondX + firstY * secondY) / denominator;
}

// 役割: 点が三角形の外接円内にあるかを判定する。
function circumcircleContains(triangle, pointIndex, points) {
  const a = points[triangle.a]; const b = points[triangle.b]; const c = points[triangle.c]; const point = points[pointIndex];
  const ax = a.x - point.x; const ay = a.y - point.y;
  const bx = b.x - point.x; const by = b.y - point.y;
  const cx = c.x - point.x; const cy = c.y - point.y;
  const determinant = (ax * ax + ay * ay) * (bx * cy - by * cx)
    - (bx * bx + by * by) * (ax * cy - ay * cx)
    + (cx * cx + cy * cy) * (ax * by - ay * bx);
  return determinant > 0.00001;
}
