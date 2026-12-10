import * as THREE from "three";

export interface PondScene {
  dispose: () => void;
}

interface PondSceneOptions {
  /** Called once, on the user's first touch/click. */
  onFirstInteract?: () => void;
}

const WATER_SIZE = 130;
const WATER_HALF = WATER_SIZE / 2;

// Heightfield wave simulation. The field is stepped on the CPU each frame
// and sampled into the water geometry's vertex heights. Because it is a real
// wave field, ripples are unlimited, travel as far as the damping allows,
// and genuinely superpose with each other (crests add, opposing troughs
// cancel).
const GRID = 200;
const CELL_SIZE = WATER_SIZE / GRID;
// Curvature term; stability requires < 0.5. Wave front speed is ~sqrt(C2)
// cells per step.
const SIM_C2 = 0.11;
const SIM_DAMPING = 0.9955;
const SIM_STEP = 1 / 60;
const MAX_SIM_STEPS = 4;

const CLICK_DEPTH = -0.42;
const DRAG_DEPTH = -0.09;
const DRIP_DEPTH = -0.2;
const DRAG_INJECT_SPACING = 1.1;
const INJECT_RADIUS = 1.0;
const IDLE_DRIP_INTERVAL = 0.35;

const WATER_VERTEX_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uAmbientScale;

  varying float vHeight;
  varying vec3 vWorldPos;

  float ambientHeight(vec2 p, float t) {
    float h = 0.0;
    h += sin(p.x * 0.32 + t * 0.85) * 0.12;
    h += sin(p.x * 0.8 - t * 0.7) * 0.07;
    h += sin(p.y * 1.1 + t * 0.62) * 0.05;
    h += sin((p.x + p.y) * 0.6 - t * 1.3) * 0.045;
    h += sin((p.x - p.y) * 1.7 + t * 1.8) * 0.028;
    h += sin(p.x * 2.3 - p.y * 1.3 - t * 2.2) * 0.018;
    return h * uAmbientScale;
  }

  void main() {
    vec3 pos = position;
    vec2 p = pos.xz;
    float t = uTime;

    // position.y already carries the simulated ripple displacement (applied
    // on the CPU); the shader layers ambient idle motion on top.
    float h = ambientHeight(p, t) + position.y;

    pos.y += ambientHeight(p, t);
    vHeight = h;

    vec4 world = modelMatrix * vec4(pos, 1.0);
    vWorldPos = world.xyz;
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`;

const WATER_FRAGMENT_SHADER = /* glsl */ `
  varying float vHeight;
  varying vec3 vWorldPos;

  void main() {
    // Flat shading: one normal per fragment derived from screen-space
    // derivatives, so each low-poly facet shades as a single flat face.
    vec3 fdx = dFdx(vWorldPos);
    vec3 fdy = dFdy(vWorldPos);
    vec3 normal = normalize(cross(fdx, fdy));
    if (normal.y < 0.0) {
      normal = -normal;
    }

    vec3 viewDir = normalize(cameraPosition - vWorldPos);
    vec3 sunDir = normalize(vec3(-0.45, 0.75, -0.55));

    float diff = max(dot(normal, sunDir), 0.0);
    float heightMix = smoothstep(-0.45, 0.95, vHeight);

    vec3 deep = vec3(0.05, 0.42, 0.48);
    vec3 crest = vec3(0.32, 0.78, 0.70);
    vec3 col = mix(deep, crest, heightMix);
    col *= 0.62 + 0.65 * diff;

    // Sky reflection at grazing angles.
    float fres = pow(1.0 - max(dot(normal, viewDir), 0.0), 3.0);
    col = mix(col, vec3(0.62, 0.82, 0.84), fres * 0.35);

    // Warm sun glint on the facets.
    vec3 reflectDir = reflect(-sunDir, normal);
    float spec = pow(max(dot(reflectDir, viewDir), 0.0), 180.0);
    col += vec3(1.0, 0.85, 0.55) * spec * 0.5;

    // Fade into the horizon so the plane melts into the sky.
    float dist = distance(cameraPosition, vWorldPos);
    float fogFactor = smoothstep(28.0, 105.0, dist);
    col = mix(col, vec3(0.83, 0.91, 0.85), fogFactor);

    gl_FragColor = vec4(col, 1.0);
  }
`;

const SKY_VERTEX_SHADER = /* glsl */ `
  varying vec3 vPos;

  void main() {
    vPos = position;
    vec4 world = modelMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`;

const SKY_FRAGMENT_SHADER = /* glsl */ `
  varying vec3 vPos;

  void main() {
    float h = normalize(vPos).y;

    vec3 horizon = vec3(0.83, 0.91, 0.85);
    vec3 top = vec3(0.30, 0.62, 0.82);
    vec3 warm = vec3(0.96, 0.88, 0.66);

    vec3 col = mix(horizon, top, smoothstep(0.0, 0.5, h));
    // Soft warm glow low on the horizon.
    col = mix(col, warm, exp(-abs(h) * 7.0) * 0.35);

    gl_FragColor = vec4(col, 1.0);
  }
`;

/**
 * 2D wave equation on a grid: h_next = 2h - h_prev + c^2 * laplacian(h),
 * with damping. Injecting a depression into `current` acts as a poke: the
 * field rebounds and a ring propagates outward, superposing with any other
 * waves it meets.
 */
class HeightFieldWave {
  private current: Float32Array;
  private previous: Float32Array;
  private next: Float32Array;
  private active = false;

  constructor() {
    const cells = GRID * GRID;
    this.current = new Float32Array(cells);
    this.previous = new Float32Array(cells);
    this.next = new Float32Array(cells);
  }

  /** False once all waves have died down, so idle frames can skip the sim. */
  get hasActivity(): boolean {
    return this.active;
  }

  /** Dent the surface at a world-space point, like a fingertip. */
  inject(worldX: number, worldZ: number, depth: number): void {
    this.active = true;
    const gridX = ((worldX + WATER_HALF) / WATER_SIZE) * GRID;
    const gridZ = ((worldZ + WATER_HALF) / WATER_SIZE) * GRID;
    const sigma = INJECT_RADIUS / CELL_SIZE;
    const sigma2 = sigma * sigma;

    const minX = Math.max(1, Math.floor(gridX - sigma * 2.5));
    const maxX = Math.min(GRID - 2, Math.ceil(gridX + sigma * 2.5));
    const minZ = Math.max(1, Math.floor(gridZ - sigma * 2.5));
    const maxZ = Math.min(GRID - 2, Math.ceil(gridZ + sigma * 2.5));

    for (let z = minZ; z <= maxZ; z++) {
      const dz = z - gridZ;
      const row = z * GRID;
      for (let x = minX; x <= maxX; x++) {
        const dx = x - gridX;
        // Zero-mean splash kernel (dip with a surrounding crest), so pokes
        // do not leave a permanent depression that slowly fills in.
        const u = (dx * dx + dz * dz) / (2 * sigma2);
        const kernel = (1 - u) * Math.exp(-u);
        this.current[row + x] += depth * kernel;
      }
    }
  }

  /** Advance the wave field by one fixed timestep. */
  step(): void {
    const { current, previous, next } = this;
    let peak = 0;

    for (let z = 1; z < GRID - 1; z++) {
      const row = z * GRID;
      for (let x = 1; x < GRID - 1; x++) {
        const i = row + x;
        const center = current[i];
        const laplacian =
          current[i - 1] +
          current[i + 1] +
          current[i - GRID] +
          current[i + GRID] -
          4 * center;
        const value =
          (2 * center - previous[i] + SIM_C2 * laplacian) * SIM_DAMPING;
        next[i] = value;
        const magnitude = Math.abs(value);
        if (magnitude > peak) {
          peak = magnitude;
        }
      }
    }

    // Absorbing border: hold the outer ring at rest so waves leaving the
    // simulated area do not reflect back in.
    for (let x = 0; x < GRID; x++) {
      next[x] = 0;
      next[(GRID - 1) * GRID + x] = 0;
    }
    for (let z = 0; z < GRID; z++) {
      next[z * GRID] = 0;
      next[z * GRID + (GRID - 1)] = 0;
    }

    this.active = peak > 0.0005;

    this.previous = current;
    this.current = next;
    this.next = previous;
  }

  /** Bilinear height lookup at a world-space point. */
  sampleHeight(worldX: number, worldZ: number): number {
    const gridX = ((worldX + WATER_HALF) / WATER_SIZE) * GRID - 0.5;
    const gridZ = ((worldZ + WATER_HALF) / WATER_SIZE) * GRID - 0.5;

    const x0 = Math.max(0, Math.min(GRID - 1, Math.floor(gridX)));
    const z0 = Math.max(0, Math.min(GRID - 1, Math.floor(gridZ)));
    const x1 = Math.min(GRID - 1, x0 + 1);
    const z1 = Math.min(GRID - 1, z0 + 1);
    const fx = Math.max(0, Math.min(1, gridX - x0));
    const fz = Math.max(0, Math.min(1, gridZ - z0));

    const h00 = this.current[z0 * GRID + x0];
    const h10 = this.current[z0 * GRID + x1];
    const h01 = this.current[z1 * GRID + x0];
    const h11 = this.current[z1 * GRID + x1];

    const top = h00 + (h10 - h00) * fx;
    const bottom = h01 + (h11 - h01) * fx;
    return top + (bottom - top) * fz;
  }
}

export function createPondScene(
  canvas: HTMLCanvasElement,
  options: PondSceneOptions = {},
): PondScene {
  const { onFirstInteract } = options;
  const reducedMotion = window.matchMedia(
    "(prefers-reduced-motion: reduce)",
  ).matches;

  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    powerPreference: "high-performance",
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));

  const scene = new THREE.Scene();

  const camera = new THREE.PerspectiveCamera(52, 1, 0.1, 600);
  const cameraBasePos = new THREE.Vector3(0, 15, 19);
  const cameraLookTarget = new THREE.Vector3(0, 0, -2);
  camera.position.copy(cameraBasePos);
  camera.lookAt(cameraLookTarget);

  // Sky dome.
  const skyGeometry = new THREE.SphereGeometry(300, 24, 16);
  const skyMaterial = new THREE.ShaderMaterial({
    vertexShader: SKY_VERTEX_SHADER,
    fragmentShader: SKY_FRAGMENT_SHADER,
    side: THREE.BackSide,
    depthWrite: false,
  });
  const sky = new THREE.Mesh(skyGeometry, skyMaterial);
  sky.frustumCulled = false;
  sky.renderOrder = -1;
  scene.add(sky);

  // Water plane.
  const waves = new HeightFieldWave();

  const waterUniforms: Record<string, THREE.IUniform> = {
    uTime: { value: 0 },
    uAmbientScale: { value: reducedMotion ? 0.35 : 1 },
  };

  const waterMaterial = new THREE.ShaderMaterial({
    vertexShader: WATER_VERTEX_SHADER,
    fragmentShader: WATER_FRAGMENT_SHADER,
    uniforms: waterUniforms,
  });

  const smallScreen =
    Math.min(window.innerWidth, window.innerHeight) < 640;
  const segments = smallScreen ? 150 : 180;
  const waterGeometry = new THREE.PlaneGeometry(130, 130, segments, segments);
  waterGeometry.rotateX(-Math.PI / 2);

  const water = new THREE.Mesh(waterGeometry, waterMaterial);
  water.frustumCulled = false;
  scene.add(water);

  // Cache each vertex's flat XZ position so the wave field can be sampled
  // into the geometry's Y values every frame.
  const positionAttribute = waterGeometry.attributes
    .position as THREE.BufferAttribute;
  const positionArray = positionAttribute.array as Float32Array;
  const vertexCount = positionArray.length / 3;
  const baseX = new Float32Array(vertexCount);
  const baseZ = new Float32Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) {
    baseX[i] = positionArray[i * 3];
    baseZ[i] = positionArray[i * 3 + 2];
  }

  function syncWaterGeometry(): void {
    for (let i = 0; i < vertexCount; i++) {
      positionArray[i * 3 + 1] = waves.sampleHeight(baseX[i], baseZ[i]);
    }
    positionAttribute.needsUpdate = true;
  }

  // --- Pointer interaction ---------------------------------------------

  const raycaster = new THREE.Raycaster();
  const waterPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const hitPoint = new THREE.Vector3();

  function pointerToWater(event: PointerEvent): THREE.Vector3 | null {
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) {
      return null;
    }
    const ndc = new THREE.Vector2(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1,
    );
    raycaster.setFromCamera(ndc, camera);
    return raycaster.ray.intersectPlane(waterPlane, hitPoint)
      ? hitPoint
      : null;
  }

  let currentTime = 0;
  let activePointerId: number | null = null;
  let pointerTarget: THREE.Vector3 | null = null;
  let lastInjectedPoint: THREE.Vector3 | null = null;
  let lastInjectTime = -Infinity;
  let hasInteracted = false;

  function handlePointerDown(event: PointerEvent): void {
    if (activePointerId !== null) {
      return;
    }
    const point = pointerToWater(event);
    if (!point) {
      return;
    }

    activePointerId = event.pointerId;
    try {
      canvas.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is best-effort; dragging still works without it.
    }

    pointerTarget = point.clone();
    lastInjectedPoint = point.clone();
    lastInjectTime = currentTime;

    // A click/tap is one deep dent; the field rebounds into a strong ring.
    waves.inject(point.x, point.z, CLICK_DEPTH);

    if (!hasInteracted) {
      hasInteracted = true;
      onFirstInteract?.();
    }
  }

  function handlePointerMove(event: PointerEvent): void {
    if (activePointerId !== event.pointerId) {
      return;
    }
    const point = pointerToWater(event);
    if (point) {
      if (pointerTarget) {
        pointerTarget.copy(point);
      } else {
        pointerTarget = point.clone();
      }
    }
  }

  function handlePointerEnd(event: PointerEvent): void {
    if (activePointerId !== event.pointerId) {
      return;
    }
    activePointerId = null;
    pointerTarget = null;
    lastInjectedPoint = null;
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch {
      // Already released.
    }
  }

  function handleContextMenu(event: Event): void {
    event.preventDefault();
  }

  canvas.addEventListener("pointerdown", handlePointerDown);
  canvas.addEventListener("pointermove", handlePointerMove);
  canvas.addEventListener("pointerup", handlePointerEnd);
  canvas.addEventListener("pointercancel", handlePointerEnd);
  canvas.addEventListener("contextmenu", handleContextMenu);

  /**
   * Inject dents into the field along the finger's path. Injections are
   * distance/time gated so a slow or stationary pointer does not stack
   * dents in one spot; between injections the existing waves live on and
   * interact with everything else already in the field.
   */
  const injectPoint = new THREE.Vector3();

  function applyPointerInfluence(): void {
    if (activePointerId === null || !pointerTarget) {
      return;
    }
    if (!lastInjectedPoint) {
      lastInjectedPoint = pointerTarget.clone();
      lastInjectTime = currentTime;
      return;
    }

    const distance = lastInjectedPoint.distanceTo(pointerTarget);
    if (distance >= DRAG_INJECT_SPACING) {
      const steps = Math.min(
        Math.ceil(distance / DRAG_INJECT_SPACING),
        16,
      );
      for (let i = 1; i <= steps; i++) {
        injectPoint.lerpVectors(lastInjectedPoint, pointerTarget, i / steps);
        waves.inject(injectPoint.x, injectPoint.z, DRAG_DEPTH);
      }
      lastInjectedPoint.copy(pointerTarget);
      lastInjectTime = currentTime;
    } else if (currentTime - lastInjectTime >= IDLE_DRIP_INTERVAL) {
      waves.inject(pointerTarget.x, pointerTarget.z, DRIP_DEPTH);
      lastInjectTime = currentTime;
    }
  }

  // --- Sizing ----------------------------------------------------------

  function resize(): void {
    const width = canvas.clientWidth || window.innerWidth;
    const height = canvas.clientHeight || window.innerHeight;
    if (width === 0 || height === 0) {
      return;
    }
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
  }

  resize();

  const resizeObserver =
    typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(resize)
      : null;
  resizeObserver?.observe(canvas);
  window.addEventListener("resize", resize);

  // --- Animation loop ----------------------------------------------------

  const startTime = performance.now();
  let lastFrameTime = startTime;
  let accumulator = 0;
  let animationFrame = 0;

  function animate(): void {
    animationFrame = requestAnimationFrame(animate);

    const now = performance.now();
    currentTime = (now - startTime) / 1000;
    waterUniforms.uTime.value = currentTime;

    applyPointerInfluence();

    // Fixed-timestep wave simulation so ripple speed does not depend on
    // display refresh rate.
    let delta = (now - lastFrameTime) / 1000;
    lastFrameTime = now;
    if (delta > 0.1) {
      delta = 0.1;
    }
    accumulator += delta;
    let steps = 0;
    if (waves.hasActivity) {
      while (accumulator >= SIM_STEP && steps < MAX_SIM_STEPS) {
        waves.step();
        accumulator -= SIM_STEP;
        steps++;
      }
    }
    if (steps === MAX_SIM_STEPS || !waves.hasActivity) {
      accumulator = 0;
    }
    if (steps > 0) {
      syncWaterGeometry();
    }

    if (!reducedMotion) {
      camera.position.x = Math.sin(currentTime * 0.13) * 0.6;
      camera.position.y =
        cameraBasePos.y + Math.sin(currentTime * 0.09 + 1.3) * 0.25;
      camera.position.z = cameraBasePos.z;
      camera.lookAt(cameraLookTarget);
    }

    renderer.render(scene, camera);
  }

  animate();

  // --- Cleanup -----------------------------------------------------------

  function dispose(): void {
    cancelAnimationFrame(animationFrame);

    canvas.removeEventListener("pointerdown", handlePointerDown);
    canvas.removeEventListener("pointermove", handlePointerMove);
    canvas.removeEventListener("pointerup", handlePointerEnd);
    canvas.removeEventListener("pointercancel", handlePointerEnd);
    canvas.removeEventListener("contextmenu", handleContextMenu);

    resizeObserver?.disconnect();
    window.removeEventListener("resize", resize);

    waterGeometry.dispose();
    waterMaterial.dispose();
    skyGeometry.dispose();
    skyMaterial.dispose();
    renderer.dispose();
  }

  return { dispose };
}
