// 役割: 数値を指定した最小値から最大値の範囲へ収める。
export function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}

// 役割: 2点間距離の二乗を平方根を使わずに求める。
export function distanceSquared(first, second) {
  const x = first.x - second.x;
  const y = first.y - second.y;
  return x * x + y * y;
}
