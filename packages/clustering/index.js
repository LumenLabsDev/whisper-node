'use strict';

/** Copy points into one flat array, rejecting ragged or non-finite input. */
function flatten(points, dimensions) {
  const data = new Float64Array(points.length * dimensions);
  let offset = 0;
  for (const point of points) {
    if (!dimensions || point.length !== dimensions) throw new Error('k-means requires finite points of equal dimensions');
    for (let d = 0; d < dimensions; d++) {
      if (!Number.isFinite(point[d])) throw new Error('k-means requires finite points of equal dimensions');
      data[offset++] = point[d];
    }
  }
  return data;
}

/** Squared distance between point `i` of `a` and point `j` of `b`, both flat arrays. */
function squaredDistance(a, i, b, j, dimensions) {
  let distance = 0;
  for (let d = 0, p = i * dimensions, q = j * dimensions; d < dimensions; d++, p++, q++) {
    const difference = a[p] - b[q];
    distance += difference * difference;
  }
  return distance;
}

/** Bounded Lloyd k-means with deterministic, farthest-point initialization. */
function kmeans(points, k, { maxIterations = 100 } = {}) {
  if (!Array.isArray(points) || !points.length) throw new Error('k-means requires at least one point');
  if (!Number.isInteger(k) || k < 1) throw new Error('k must be a positive integer');
  if (!Number.isInteger(maxIterations) || maxIterations < 1) throw new Error('maxIterations must be a positive integer');
  const count = points.length;
  const dimensions = points[0].length;
  const data = flatten(points, dimensions);
  const centroids = new Float64Array(Math.min(k, count) * dimensions);
  centroids.set(data.subarray(0, dimensions));
  let size = 1;

  // Each new centroid is the point farthest from the ones already chosen.
  const distances = new Float64Array(count).fill(Infinity);
  while (size < Math.min(k, count)) {
    let farthest = 0;
    for (let i = 0; i < count; i++) {
      distances[i] = Math.min(distances[i], squaredDistance(data, i, centroids, size - 1, dimensions));
      if (distances[i] > distances[farthest]) farthest = i;
    }
    if (distances[farthest] === 0) break;
    centroids.set(data.subarray(farthest * dimensions, (farthest + 1) * dimensions), size * dimensions);
    size++;
  }

  const clusters = new Int32Array(count).fill(-1);
  const sums = new Float64Array(size * dimensions);
  const counts = new Uint32Array(size);
  for (let iteration = 0, changed = true; changed && iteration < maxIterations; iteration++) {
    changed = false;
    sums.fill(0);
    counts.fill(0);
    for (let i = 0; i < count; i++) {
      let closest = 0;
      let distance = Infinity;
      for (let c = 0; c < size; c++) {
        const candidate = squaredDistance(data, i, centroids, c, dimensions);
        if (candidate < distance) { closest = c; distance = candidate; }
      }
      if (clusters[i] !== closest) { clusters[i] = closest; changed = true; }
      counts[closest]++;
      for (let d = 0; d < dimensions; d++) sums[closest * dimensions + d] += data[i * dimensions + d];
    }
    for (let c = 0; c < size; c++) {
      if (!counts[c]) continue;
      for (let d = 0; d < dimensions; d++) centroids[c * dimensions + d] = sums[c * dimensions + d] / counts[c];
    }
  }
  return {
    clusters: Array.from(clusters),
    centroids: Array.from({ length: size }, (_, c) => Array.from(centroids.subarray(c * dimensions, (c + 1) * dimensions))),
  };
}

module.exports = { kmeans };
