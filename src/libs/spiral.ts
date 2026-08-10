import { absMaxPoint, type Point2d } from './points';
import pointPresets from './presets/point.json';
import textPresets from './presets/text.json';

export const SPIRAL_TYPES = ['archimedean', 'logarithmic', 'fermat', 'hyperbolic', 'lituus', 'theodorus', 'fibonacci'] as const;
export type SpiralType = (typeof SPIRAL_TYPES)[number];

/**
 * 슬라이더 프리셋. 값은 src/libs/presets/*.json 에 있다.
 * Record<SpiralType, InputOptions>로 받으므로 JSON에 나선이 빠지거나 필드가 모자라면 컴파일이 실패한다.
 */
const POINT_PRESETS: Record<SpiralType, InputOptions> = pointPresets;
const TEXT_PRESETS: Record<SpiralType, InputOptions> = textPresets;

type SpiralParams = {
  mode: 'text' | 'point';
  a?: number;
  b?: number;
  theta?: number;
  thetaStep?: number;
  n?: number;
  textYWidth?: number;
  inversed?: boolean;
};

export type InputOptions = {
  a: number;
  aStep: number;
  maxA: number;
  minA: number;
  b: number;
  bStep: number;
  maxB: number;
  minB: number;
  initTheta: number;
  initThetaStep: number;
  maxInitTheta: number;
  minInitTheta: number;
  thetaStep: number;
  thetaStepStep: number;
  maxThetaStep: number;
  minThetaStep: number;
  n: number;
  textYWidth: number;
  textYWidthStep: number;
  maxTextYWidth: number;
  minTextYWidth: number;
};

export type OptionDescription = {
  a: string;
  b: string;
  theta: string;
  thetaStep: string;
};

/**
 * 극좌표 나선을 호길이(arc length) 기준으로 샘플링하기 위한 곡선 정의.
 * r(θ)와 그 도함수 r'(θ)를 알면 속도 √(r² + r'²)를 구할 수 있고,
 * 이를 이용해 글자를 일정한 간격으로 배치할 수 있다.
 */
type PolarCurve = {
  r: (theta: number) => number;
  dr: (theta: number) => number;
  /** θ가 이 값 이하로 내려가면 정의역을 벗어나는 곡선(fermat, hyperbolic, lituus)에 지정한다. */
  thetaMin?: number;
};

/** 좌표 수집에 필요한 최소 옵션. 각 나선 파라미터 타입이 구조적으로 이 형태를 만족한다. */
type CollectParams = {
  mode: 'text' | 'point';
  n: number;
  textYWidth: number;
};

/** thetaStep은 각도 증분이 아니라 글자 사이 호길이 간격이므로 모든 나선이 같은 설명을 쓴다. */
const SPACING_DESCRIPTION = '텍스트 간격, 읽는 방향(음수: 시계방향, 양수: 반시계방향)';

/** 한 번의 호길이 전진을 몇 개의 RK4 부분 스텝으로 나눌지. 클수록 정확하지만 느리다. */
const ARC_SUBSTEPS = 16;
/** 속도가 이보다 작으면 사실상 정지한 것으로 보고 전진을 멈춘다(0 나눗셈 방지). */
const MIN_ARC_SPEED = 1e-9;
/** 정의역 경계에서 특이점을 피하기 위해 띄우는 최소 간격. */
const THETA_DOMAIN_EPSILON = 1e-6;
/** 이산 나선의 폴리라인을 생성할 최대 꼭짓점 수(무한 루프 방지). */
const MAX_POLYLINE_VERTICES = 100000;
/** 연속으로 이만큼 중복 좌표가 나오면 중복을 그대로 받아들여 진행을 보장한다. */
const DUPLICATE_LIMIT = 10;
/** 중복 제거를 위해 원본 글자 수의 최대 몇 배까지 재시도할지. */
const EXPANSION_LIMIT = 10;

/** 극좌표 곡선의 호길이 속도 ds/dθ = √(r² + r'²). */
function polarArcSpeed(curve: PolarCurve, theta: number): number {
  const r = curve.r(theta);
  const dr = curve.dr(theta);
  const speed = Math.sqrt(r * r + dr * dr);
  return Number.isFinite(speed) ? speed : Infinity;
}

/** θ를 곡선의 정의역 안으로 밀어 넣는다. */
function clampTheta(curve: PolarCurve, theta: number): number {
  if (curve.thetaMin === undefined) {
    return theta;
  }
  const lowerBound = curve.thetaMin + THETA_DOMAIN_EPSILON;
  return theta < lowerBound ? lowerBound : theta;
}

/**
 * dθ/ds = 1 / √(r² + r'²) 를 4차 룽게-쿠타로 적분해 호길이 ds 만큼 전진한 θ를 구한다.
 * 각도 등간격이 아니라 호길이 등간격이므로 글자 사이 실제 거리가 일정해진다.
 */
function advanceThetaByArcLength(curve: PolarCurve, theta: number, ds: number): number {
  const stepSize = ds / ARC_SUBSTEPS;
  const slope = (value: number) => {
    const speed = polarArcSpeed(curve, clampTheta(curve, value));
    return speed > MIN_ARC_SPEED && Number.isFinite(speed) ? 1 / speed : 0;
  };

  let next = theta;
  for (let i = 0; i < ARC_SUBSTEPS; i++) {
    const k1 = slope(next);
    const k2 = slope(next + (stepSize / 2) * k1);
    const k3 = slope(next + (stepSize / 2) * k2);
    const k4 = slope(next + stepSize * k3);
    next = clampTheta(curve, next + (stepSize / 6) * (k1 + 2 * k2 + 2 * k3 + k4));
  }
  return next;
}

/**
 * 극좌표 곡선 위를 일정한 호길이 간격으로 걸어가며 좌표를 하나씩 내놓는 함수를 만든다.
 * θ는 항상 증가 방향으로 진행한다. 네 나선 모두 이 방향의 유효 호길이가 훨씬 길기 때문이다.
 * spacing의 부호는 회전 방향에만 쓰인다. 음수면 x축 대칭으로 뒤집어 시계 방향 나선이 된다.
 */
function createPolarWalker(curve: PolarCurve, thetaStart: number, spacing: number): () => Point2d {
  const step = Math.abs(spacing);
  const rotation = spacing < 0 ? -1 : 1;
  let theta = clampTheta(curve, thetaStart);

  return () => {
    const r = curve.r(theta);
    const point = { x: r * Math.cos(theta), y: rotation * r * Math.sin(theta) };
    theta = advanceThetaByArcLength(curve, theta, step);
    return point;
  };
}

/**
 * 이산 작도(theodorus, fibonacci)처럼 r(θ) 수식이 없는 곡선용.
 * 꼭짓점을 필요한 만큼만 지연 생성하면서, 주어진 누적 호길이 위치를 선형 보간해 돌려준다.
 */
function createPolylineWalker(nextVertex: () => Point2d, maxVertices: number): (distance: number) => Point2d {
  const vertices: Point2d[] = [nextVertex()];
  const cumulative: number[] = [0];
  let exhausted = false;
  let cursor = 0;

  const extendTo = (distance: number) => {
    while (!exhausted && cumulative[cumulative.length - 1] < distance && vertices.length < maxVertices) {
      const previous = vertices[vertices.length - 1];
      const current = nextVertex();
      if (!Number.isFinite(current.x) || !Number.isFinite(current.y)) {
        exhausted = true;
        break;
      }
      cumulative.push(cumulative[cumulative.length - 1] + Math.hypot(current.x - previous.x, current.y - previous.y));
      vertices.push(current);
    }
  };

  return (distance: number) => {
    extendTo(distance);
    const total = cumulative[cumulative.length - 1];
    if (!(distance < total)) {
      return vertices[vertices.length - 1];
    }
    if (distance < cumulative[cursor]) {
      cursor = 0;
    }
    while (cursor + 2 < cumulative.length && cumulative[cursor + 1] <= distance) {
      cursor++;
    }
    const segmentLength = cumulative[cursor + 1] - cumulative[cursor];
    const ratio = segmentLength > 0 ? (distance - cumulative[cursor]) / segmentLength : 0;
    return {
      x: vertices[cursor].x + (vertices[cursor + 1].x - vertices[cursor].x) * ratio,
      y: vertices[cursor].y + (vertices[cursor + 1].y - vertices[cursor].y) * ratio,
    };
  };
}

/** 이산 작도 나선을 일정 호길이 간격으로 재샘플링하는 함수를 만든다. */
function createResampledWalker(nextVertex: () => Point2d, spacing: number): () => Point2d {
  const walk = createPolylineWalker(nextVertex, MAX_POLYLINE_VERTICES);
  const step = Math.abs(spacing);
  const direction = spacing < 0 ? -1 : 1;
  let travelled = 0;

  return () => {
    const point = walk(travelled);
    travelled += step;
    return { x: point.x, y: direction * point.y };
  };
}

/**
 * 좌표 생성기에서 n개의 좌표를 모은다.
 * point 모드는 실수 좌표를 그대로, text 모드는 반올림 후 중복 좌표를 건너뛴다.
 * 반드시 정확히 n개를 반환한다.
 */
function collectPoints(next: () => Point2d, params: CollectParams): Point2d[] {
  const points: Point2d[] = [];
  if (!Number.isFinite(params.n) || params.n <= 0) {
    return points;
  }

  if (params.mode === 'point') {
    for (let i = 0; i < params.n; i++) {
      points.push(next());
    }
    return points;
  }

  const yScale = params.textYWidth > 0 ? params.textYWidth : 1;
  const maxAttempts = params.n * EXPANSION_LIMIT;
  let attempts = 0;
  let duplicated = 0;
  let previous: Point2d | null = null;

  while (points.length < params.n) {
    if (attempts >= maxAttempts) {
      // 중복이 과도하게 발생하면 남은 글자를 마지막 좌표에 몰아넣고 종료한다.
      const filler = previous ?? { x: 0, y: 0 };
      while (points.length < params.n) {
        points.push({ x: filler.x, y: filler.y });
      }
      break;
    }
    attempts++;

    const raw = next();
    const rounded = { x: Math.round(raw.x), y: Math.round(raw.y / yScale) };
    const isInvalid = !Number.isFinite(rounded.x) || !Number.isFinite(rounded.y);
    const isDuplicate = previous !== null && rounded.x === previous.x && rounded.y === previous.y;

    if (isInvalid || isDuplicate) {
      duplicated++;
      if (duplicated > DUPLICATE_LIMIT && previous !== null) {
        points.push({ x: previous.x, y: previous.y });
        duplicated = 0;
      }
      continue;
    }

    previous = rounded;
    duplicated = 0;
    points.push(rounded);
  }

  return points;
}

type SampleArchimedeanSpiralParams = {
  mode: 'text' | 'point';
  a: number;
  b: number;
  thetaStep: number;
  n: number;
  textYWidth: number;
};

export function sampleArchimedeanSpiral(params: SampleArchimedeanSpiralParams): Point2d[] {
  const points: Point2d[] = [];
  let x = 0;
  let y = 0;
  let r = 0;
  let targetS = 0;
  let theta = 0;

  if (params.mode === 'point') {
    for (let i = 0; i < params.n; i++) {
      targetS = i * params.thetaStep;
      theta = targetS / Math.sqrt(params.a * params.a + params.b * params.b);

      // Newton iteration
      for (let j = 0; j < 1000; j++) {
        const t = params.a + params.b * theta;
        const sqrt = Math.sqrt(t * t + params.b * params.b);
        const log = Math.log(t + sqrt);
        const f = (t * sqrt + params.b * params.b * log) / (2 * params.b) - targetS;
        const fp = Math.sqrt(t * t + params.b * params.b);
        const next = theta - f / fp;

        if (Math.abs(next - theta) < 1e-6) {
          theta = next;
          break;
        }
        theta = next;
      }

      r = params.a + params.b * theta;
      x = r * Math.cos(theta);
      y = r * Math.sin(theta);
      points.push({ x, y });
    }
  }
  if (params.mode === 'text') {
    const limitN = params.n * 10;
    let moddedN = params.n;
    let moddedCounter = 0;
    let prevX = NaN;
    let prevY = NaN;
    for (let i = 0; i < moddedN; i++) {
      if (i > limitN) {
        for (let j = i; j < moddedN; j++) {
          points.push({ x: Math.round(x), y: Math.round(y / params.textYWidth) });
        }
        break;
      }
      if (moddedCounter > 10) {
        points.push({ x: Math.round(x), y: Math.round(y / params.textYWidth) });
        moddedCounter = 0;
        continue;
      }
      targetS = i * params.thetaStep;
      theta = targetS / Math.sqrt(params.a * params.a + params.b * params.b);
      for (let j = 0; j < 1000; j++) {
        const t = params.a + params.b * theta;
        const sqrt = Math.sqrt(t * t + params.b * params.b);
        const log = Math.log(t + sqrt);
        const f = (t * sqrt + params.b * params.b * log) / (2 * params.b) - targetS;
        const fp = Math.sqrt(t * t + params.b * params.b);
        const next = theta - f / fp;

        if (Math.abs(next - theta) < 1e-6) {
          theta = next;
          break;
        }
        theta = next;
      }

      r = params.a + params.b * theta;
      x = r * Math.cos(theta);
      y = r * Math.sin(theta);

      if (Math.round(x) === Math.round(prevX) && Math.round(y / params.textYWidth) === Math.round(prevY / params.textYWidth)) {
        moddedN++;
        moddedCounter++;
        continue;
      }
      prevX = x;
      prevY = y;
      points.push({ x: Math.round(x), y: Math.round(y / params.textYWidth) });
    }
  }

  return points;
}

type ArchimedeanSpiralParams = {
  mode: 'text' | 'point';
  a: number;
  b: number;
  theta: number;
  thetaStep: number;
  n: number;
  textYWidth: number;
};

export function ArchimedeanSpiral(params: ArchimedeanSpiralParams): Point2d[] {
  const points: Point2d[] = [];
  let x = 0;
  let y = 0;
  let r = 0;
  let angle = 0;

  if (params.mode === 'point') {
    for (let i = 0; i < params.n; i++) {
      angle = params.theta + i * params.thetaStep;
      r = params.a + params.b * angle;
      x = r * Math.cos(angle);
      y = r * Math.sin(angle);
      points.push({ x, y });
    }
  }
  if (params.mode === 'text') {
    const limitN = params.n * 10;
    let moddedN = params.n;
    let moddedCounter = 0;
    let prevX = NaN;
    let prevY = NaN;
    for (let i = 0; i < moddedN; i++) {
      if (i > limitN) {
        // console.log('중복 한계:' + i);
        for (let j = i; j < moddedN; j++) {
          points.push({ x: Math.round(x), y: Math.round(y / params.textYWidth) }); // 중복 좌표에 대해 원본 문자열 길이의 10배 이상 시점부터는 이전과 동일한 값으로 채움
        }
        break;
      }
      if (moddedCounter > 10) {
        // console.log('중복 10회:' + i);
        points.push({ x: Math.round(x), y: Math.round(y / params.textYWidth) }); // 중복 좌표가 10번 이상 발생 시점부터는 이전과 동일한 값으로 push
        moddedCounter = 0;
        continue;
      }
      angle = params.theta + i * params.thetaStep;
      r = params.a + params.b * angle;
      x = r * Math.cos(angle);
      y = r * Math.sin(angle);
      if (Math.round(x) === Math.round(prevX) && Math.round(y / params.textYWidth) === Math.round(prevY / params.textYWidth)) {
        moddedN++;
        moddedCounter++;
        continue;
      }
      prevX = x;
      prevY = y;
      points.push({ x: Math.round(x), y: Math.round(y / params.textYWidth) });
    }
  }
  return points;
}

type LogarithmicSpiralParams = {
  mode: 'text' | 'point';
  a: number;
  b: number;
  theta: number;
  thetaStep: number;
  n: number;
  textYWidth: number;
};

/** 로그 나선 r = a·e^(bθ). thetaStep은 각도가 아니라 호길이 간격이다. */
export function LogarithmicSpiral(params: LogarithmicSpiralParams): Point2d[] {
  if (!params.a || !params.thetaStep || !params.n) {
    return [];
  }

  const curve: PolarCurve = {
    r: (theta) => params.a * Math.exp(params.b * theta),
    dr: (theta) => params.a * params.b * Math.exp(params.b * theta),
  };
  return collectPoints(createPolarWalker(curve, params.theta, params.thetaStep), params);
}

type FermatSpiralParams = {
  mode: 'text' | 'point';
  a: number;
  theta: number;
  thetaStep: number;
  n: number;
  textYWidth: number;
};

/** 페르마 나선 r = a√θ. θ ≥ 0 에서만 정의된다. */
export function FermatSpiral(params: FermatSpiralParams): Point2d[] {
  if (!params.a || !params.thetaStep || !params.n) {
    return [];
  }

  const curve: PolarCurve = {
    r: (theta) => params.a * Math.sqrt(theta),
    dr: (theta) => params.a / (2 * Math.sqrt(theta)),
    thetaMin: 0,
  };
  return collectPoints(createPolarWalker(curve, params.theta, params.thetaStep), params);
}

type HyperbolicSpiralParams = {
  mode: 'text' | 'point';
  a: number;
  theta: number;
  thetaStep: number;
  n: number;
  textYWidth: number;
};

/** 쌍곡 나선 r = a/θ. θ가 커질수록 중심으로 말려 들어간다. */
export function HyperbolicSpiral(params: HyperbolicSpiralParams): Point2d[] {
  if (!params.a || !params.theta || !params.thetaStep || !params.n) {
    return [];
  }

  const curve: PolarCurve = {
    r: (theta) => params.a / theta,
    dr: (theta) => -params.a / (theta * theta),
    thetaMin: 0,
  };
  return collectPoints(createPolarWalker(curve, params.theta, params.thetaStep), params);
}

type LituusSpiralParams = {
  mode: 'text' | 'point';
  a: number;
  theta: number;
  thetaStep: number;
  n: number;
  textYWidth: number;
};

/** 리투스 나선 r = a/√θ. θ가 커질수록 중심으로 말려 들어간다. */
export function LituusSpiral(params: LituusSpiralParams): Point2d[] {
  if (!params.a || !params.theta || !params.thetaStep || !params.n) {
    return [];
  }

  const curve: PolarCurve = {
    r: (theta) => params.a / Math.sqrt(theta),
    dr: (theta) => -params.a / (2 * theta * Math.sqrt(theta)),
    thetaMin: 0,
  };
  return collectPoints(createPolarWalker(curve, params.theta, params.thetaStep), params);
}

type SpiralOfTheodorusParams = {
  mode: 'text' | 'point';
  thetaStep: number;
  n: number;
  textYWidth: number;
};

/** 테오도로스 나선의 작도 꼭짓점을 순서대로 내놓는 생성기. */
function createTheodorusVertexSource(): () => Point2d {
  let index = 0;
  let angle = 0;
  let x = 0;
  let y = 0;

  return () => {
    index++;
    angle += Math.atan(1 / Math.sqrt(index));
    x += Math.cos(angle) * Math.sqrt(index);
    y += Math.sin(angle) * Math.sqrt(index);
    return { x, y };
  };
}

/**
 * 테오도로스 나선. r(θ) 수식이 없는 이산 작도이므로
 * 작도 결과를 폴리라인으로 보고 등호길이 지점을 선형 보간해 재샘플링한다.
 */
export function SpiralOfTheodorus(params: SpiralOfTheodorusParams): Point2d[] {
  if (!params.thetaStep || !params.n) {
    return [];
  }
  return collectPoints(createResampledWalker(createTheodorusVertexSource(), params.thetaStep), params);
}

type FibonacciSpiralParams = {
  mode: 'text' | 'point';
  thetaStep: number;
  n: number;
  textYWidth: number;
};

/** 피보나치 사각형 작도의 꼭짓점을 순서대로 내놓는 생성기. */
function createFibonacciVertexSource(): () => Point2d {
  let previous = 0;
  let current = 1;
  let angle = 0;
  let x = 0;
  let y = 0;

  return () => {
    const temp = previous;
    previous = current;
    current = temp + current;
    angle += Math.PI / 2;
    x += current * Math.cos(angle);
    y += current * Math.sin(angle);
    return { x, y };
  };
}

/** 피보나치 나선. 테오도로스와 같은 이유로 폴리라인 재샘플링을 사용한다. */
export function FibonacciSpiral(params: FibonacciSpiralParams): Point2d[] {
  if (!params.thetaStep || !params.n) {
    return [];
  }
  return collectPoints(createResampledWalker(createFibonacciVertexSource(), params.thetaStep), params);
}

export function getRequiredOpions(spiralType: SpiralType): string[] {
  switch (spiralType) {
    case 'archimedean':
      return ['a', 'b', 'thetaStep', 'n'];
    case 'logarithmic':
      return ['a', 'b', 'theta', 'thetaStep', 'n'];
    case 'fermat':
    case 'hyperbolic':
    case 'lituus':
      return ['a', 'theta', 'thetaStep', 'n'];
    case 'theodorus':
    case 'fibonacci':
      return ['thetaStep', 'n'];
    default:
      return ['a', 'b', 'theta', 'thetaStep', 'n'];
  }
}

export function spiralFunction(spiralType: SpiralType, options: SpiralParams) {
  const setOptions = {
    mode: options.mode,
    a: options.a ?? 1,
    b: options.b ?? 0.2,
    theta: options.theta ?? 0.1,
    thetaStep: options.thetaStep ?? 0.5,
    n: options.n ?? 100,
    textYWidth: options.textYWidth ?? 4,
    inversed: options.inversed ?? false,
  };
  switch (spiralType) {
    case 'archimedean':
      return sampleArchimedeanSpiral(setOptions);
    // return ArchimedeanSpiral(setOptions);
    case 'logarithmic':
      return LogarithmicSpiral(setOptions);
    case 'fermat':
      return FermatSpiral(setOptions);
    case 'hyperbolic':
      return HyperbolicSpiral(setOptions);
    case 'lituus':
      return LituusSpiral(setOptions);
    case 'theodorus':
      return SpiralOfTheodorus(setOptions);
    case 'fibonacci':
      return FibonacciSpiral(setOptions);
    default:
      return ArchimedeanSpiral(setOptions);
  }
}

export function transformTextToSpiral(text: string, spiralType: SpiralType, options: SpiralParams): string {
  let textYWidth = options.textYWidth ?? 4;
  if (textYWidth < 1) {
    textYWidth = 1;
  }
  const setOptions = {
    mode: options.mode,
    a: options.a ?? 1,
    b: options.b ?? 0.2,
    theta: options.theta ?? 0.1,
    thetaStep: options.thetaStep ?? 0.5,
    n: text.length,
    textYWidth: textYWidth,
    inversed: options.inversed ?? false,
  };

  let points: Point2d[] = [];
  const processingText: Array<Array<string>> = [];
  let result = '';
  switch (spiralType) {
    case 'archimedean':
      points = sampleArchimedeanSpiral(setOptions);
      break;
    case 'logarithmic':
      points = LogarithmicSpiral(setOptions);
      break;
    case 'fermat':
      points = FermatSpiral(setOptions);
      break;
    case 'hyperbolic':
      points = HyperbolicSpiral(setOptions);
      break;
    case 'lituus':
      points = LituusSpiral(setOptions);
      break;
    case 'theodorus':
      points = SpiralOfTheodorus(setOptions);
      break;
    case 'fibonacci':
      points = FibonacciSpiral(setOptions);
      break;
    default:
      points = ArchimedeanSpiral(setOptions);
  }

  const maxPoint = absMaxPoint(points);
  const maxWidth = Math.round(maxPoint.x) * 2 + 1;
  const maxHeight = Math.round(maxPoint.y) * 2 + 1;
  const centerPoint = { x: Math.round(maxPoint.x), y: Math.round(maxPoint.y) };

  points = points.map((point) => {
    return { x: point.x + centerPoint.x, y: point.y + centerPoint.y };
  });

  for (let i = 0; i < maxHeight; i++) {
    const row = new Array(maxWidth).fill(' ');
    processingText.push(row);
  }

  if (setOptions.inversed) {
    points = points.reverse();
  }

  points.forEach((point, index) => {
    if (!Number.isNaN(point.x) && !Number.isNaN(point.y)) {
      processingText[point.y][point.x] = text.charAt(index);
    }
  });

  const processingText2 = processingText.map((row) => row.join('').trimEnd());

  let minX = Infinity;
  for (let i = 0; i < processingText2.length; i++) {
    if (processingText2[i].trim() === '') {
      processingText2.splice(i, 1);
      i--;
    } else {
      for (let j = 0; j < processingText2[i].length; j++) {
        if (processingText2[i].charAt(j) !== ' ') {
          minX = Math.min(minX, j);
        }
      }
    }
  }

  result = processingText2.map((row) => row.substring(minX)).join('\n');

  return result;
}

export function getPresetOptions(spiralType: SpiralType, mode: 'point' | 'text'): InputOptions {
  const presets = mode === 'point' ? POINT_PRESETS : TEXT_PRESETS;
  // 호출부가 반환값을 직접 변형하므로(+page.svelte의 handleOnChangeRange) 반드시 복사본을 준다.
  return { ...(presets[spiralType] ?? presets.archimedean) };
}

export function getOptionDescription(spiralType: SpiralType): OptionDescription {
  switch (spiralType) {
    case 'archimedean':
      return {
        a: '텍스트 시작 위치',
        b: '텍스트 회전 반경',
        theta: '',
        thetaStep: '텍스트 간격, 읽는 방향(음수: 시계방향, 양수: 반시계방향)',
      };
    case 'logarithmic':
      return { a: '텍스트 시작 반경', b: '나선이 벌어지는 정도', theta: '시작 각도', thetaStep: SPACING_DESCRIPTION };
    case 'fermat':
      return { a: '나선 크기', b: '', theta: '시작 각도', thetaStep: SPACING_DESCRIPTION };
    case 'hyperbolic':
      return { a: '나선 크기, 담을 수 있는 글자 수', b: '', theta: '시작 각도', thetaStep: SPACING_DESCRIPTION };
    case 'lituus':
      return { a: '나선 크기, 담을 수 있는 글자 수', b: '', theta: '시작 각도', thetaStep: SPACING_DESCRIPTION };
    case 'theodorus':
      return { a: '', b: '', theta: '', thetaStep: SPACING_DESCRIPTION };
    case 'fibonacci':
      return { a: '', b: '', theta: '', thetaStep: SPACING_DESCRIPTION };
    default:
      return { a: 'a', b: 'b', theta: '시작 각도', thetaStep: SPACING_DESCRIPTION };
  }
}
