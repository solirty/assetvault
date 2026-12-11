// 3D preview: studio lighting, orbit camera, floor grid and animations.
// Draws only when something changes (camera move, animation, new model).
import * as THREE from 'three';
import {OrbitControls} from 'three/examples/jsm/controls/OrbitControls.js';
import {RoomEnvironment} from 'three/examples/jsm/environments/RoomEnvironment.js';
import {disposeObject, loadModel, statsOf, type ModelStats} from './loaders';

export type Clip = {name: string; duration: number};

export type ModelInfo = ModelStats & {
  clips: Clip[];
  missing: string[];
  files: string[];
  hasMesh: boolean;
};

export type AnimState = {clip: number; isPlaying: boolean; time: number; duration: number};

/** Wspólne ustawienia renderera i światła dla podglądu i miniaturek. */
export function setupStage(renderer: THREE.WebGLRenderer, scene: THREE.Scene) {
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = 1;
  const pmrem = new THREE.PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  scene.environment = pmrem.fromScene(room, 0.04).texture;
  scene.environmentIntensity = 0.9;
  room.dispose();
  pmrem.dispose();
  const key = new THREE.DirectionalLight(0xffffff, 1.4);
  key.position.set(3, 5, 4);
  scene.add(key);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8178, 0.35));
}

/** Kamera z trzech czwartych, tak żeby cały model mieścił się w kadrze. */
export function frameCamera(camera: THREE.PerspectiveCamera, root: THREE.Object3D, target: THREE.Vector3, padding = 1.15) {
  const box = new THREE.Box3().setFromObject(root);
  const sphere = box.isEmpty() ? new THREE.Sphere(new THREE.Vector3(), 1) : box.getBoundingSphere(new THREE.Sphere());
  const radius = Math.max(sphere.radius, 1e-3);
  const fov = THREE.MathUtils.degToRad(camera.fov);
  const fit = Math.min(fov, 2 * Math.atan(Math.tan(fov / 2) * camera.aspect));
  const distance = (radius / Math.sin(fit / 2)) * padding;
  const dir = new THREE.Vector3(0.9, 0.55, 1.15).normalize();
  target.copy(sphere.center);
  camera.position.copy(sphere.center).addScaledVector(dir, distance);
  camera.near = distance / 200;
  camera.far = distance * 200;
  camera.updateProjectionMatrix();
  camera.lookAt(target);
  return {radius, distance};
}

/** Stawia model na podłodze (y = 0) i środkuje go w poziomie. */
export function placeOnFloor(holder: THREE.Object3D, root: THREE.Object3D) {
  holder.position.set(0, 0, 0);
  holder.updateWorldMatrix(true, true);
  const box = new THREE.Box3().setFromObject(root);
  if (box.isEmpty()) return;
  const center = box.getCenter(new THREE.Vector3());
  holder.position.set(-center.x, -box.min.y, -center.z);
  holder.updateWorldMatrix(true, true);
}

type Colors = {gridMajor: string; gridMinor: string};

export class ModelViewer {
  readonly renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(35, 1, 0.01, 1000);
  private controls: OrbitControls;
  private holder = new THREE.Group();
  private model: THREE.Object3D | null = null;
  private helper: THREE.SkeletonHelper | null = null;
  private grid: THREE.GridHelper | null = null;
  private mixer: THREE.AnimationMixer | null = null;
  private clips: THREE.AnimationClip[] = [];
  private action: THREE.AnimationAction | null = null;
  private anim: AnimState = {clip: -1, isPlaying: false, time: 0, duration: 0};
  private radius = 1;
  private dirty = true;
  /** Frames still to draw unconditionally (a dialog may be fading in when the model arrives). */
  private warmup = 0;
  private raf = 0;
  private last = performance.now();
  private loadToken = 0;
  private resize: ResizeObserver;
  private colors: Colors = {gridMajor: '#666', gridMinor: '#333'};
  private showGrid = true;
  private wireframe = false;
  onAnim: (s: AnimState) => void = () => {};

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({canvas, antialias: true, alpha: true, powerPreference: 'high-performance'});
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    setupStage(this.renderer, this.scene);
    this.scene.add(this.holder);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.autoRotateSpeed = 1.5;
    this.controls.addEventListener('change', () => (this.dirty = true));

    this.resize = new ResizeObserver(() => this.fit());
    this.resize.observe(canvas.parentElement ?? canvas);
    this.fit();
    this.loop();
  }

  private fit() {
    const el = this.renderer.domElement;
    const w = el.clientWidth || 1;
    const h = el.clientHeight || 1;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.dirty = true;
  }

  private loop = () => {
    this.raf = requestAnimationFrame(this.loop);
    const now = performance.now();
    const dt = Math.min(0.1, (now - this.last) / 1000);
    this.last = now;
    if (this.controls.update(dt)) this.dirty = true;
    if (this.mixer && this.anim.isPlaying && this.action) {
      this.mixer.update(dt);
      this.anim = {...this.anim, time: this.action.time};
      this.onAnim(this.anim);
      this.dirty = true;
    }
    if (this.warmup > 0) {
      this.warmup--;
      this.dirty = true;
    }
    if (!this.dirty) return;
    this.dirty = false;
    this.renderer.render(this.scene, this.camera);
  };

  setColors(colors: Colors) {
    this.colors = colors;
    this.rebuildGrid();
  }

  setGrid(on: boolean) {
    this.showGrid = on;
    if (this.grid) this.grid.visible = on;
    this.dirty = true;
  }

  setWireframe(on: boolean) {
    this.wireframe = on;
    this.applyWireframe();
    this.dirty = true;
  }

  setAutoRotate(on: boolean) {
    this.controls.autoRotate = on;
    this.dirty = true;
  }

  /** Obrót kamery wokół modelu, w stopniach (strzałki ← →). */
  orbit(degrees: number) {
    const offset = this.camera.position.clone().sub(this.controls.target);
    offset.applyAxisAngle(new THREE.Vector3(0, 1, 0), THREE.MathUtils.degToRad(degrees));
    this.camera.position.copy(this.controls.target).add(offset);
    this.camera.lookAt(this.controls.target);
    this.dirty = true;
  }

  frame() {
    if (!this.model) return;
    const {radius, distance} = frameCamera(this.camera, this.model, this.controls.target);
    this.radius = radius;
    this.controls.minDistance = radius * 0.05;
    this.controls.maxDistance = distance * 20;
    this.controls.update();
    this.dirty = true;
  }

  async show(url: string, ext: string): Promise<ModelInfo | null> {
    const token = ++this.loadToken;
    const loaded = await loadModel(url, ext, this.renderer);
    if (token !== this.loadToken) {
      // w międzyczasie zaznaczono inny plik
      disposeObject(loaded.object);
      return null;
    }
    this.clear();
    const {object, animations, missing, files} = loaded;
    this.model = object;
    this.holder.add(object);
    placeOnFloor(this.holder, object);

    const stats = statsOf(object);
    const hasMesh = stats.meshes > 0;
    if (!hasMesh && stats.bones > 0) {
      // sam szkielet (np. FBX tylko z animacją): pokazujemy kości
      this.helper = new THREE.SkeletonHelper(object);
      this.scene.add(this.helper);
    }

    this.clips = animations;
    if (animations.length) {
      this.mixer = new THREE.AnimationMixer(object);
      this.playClip(Math.max(0, animations.findIndex(c => /idle/i.test(c.name))), false);
    } else {
      this.anim = {clip: -1, isPlaying: false, time: 0, duration: 0};
      this.onAnim(this.anim);
    }

    this.applyWireframe();
    this.frame();
    this.rebuildGrid();
    this.warmup = 30;
    return {...stats, clips: animations.map(c => ({name: c.name, duration: c.duration})), missing, files, hasMesh};
  }

  clear() {
    if (this.model) {
      this.holder.remove(this.model);
      disposeObject(this.model);
      this.model = null;
    }
    if (this.helper) {
      this.scene.remove(this.helper);
      this.helper.dispose();
      this.helper = null;
    }
    this.mixer?.stopAllAction();
    this.mixer = null;
    this.action = null;
    this.clips = [];
    this.dirty = true;
  }

  /** Anuluje wczytywanie w toku (np. gdy zaznaczono folder zamiast modelu). */
  cancel() {
    this.loadToken++;
  }

  playClip(index: number, play = true) {
    if (!this.mixer || !this.clips[index]) return;
    this.mixer.stopAllAction();
    this.action = this.mixer.clipAction(this.clips[index]);
    this.action.setLoop(THREE.LoopRepeat, Infinity);
    this.action.reset().play();
    this.mixer.update(0);
    this.anim = {clip: index, isPlaying: play, time: 0, duration: this.clips[index].duration};
    this.onAnim(this.anim);
    this.dirty = true;
  }

  setPlaying(on: boolean) {
    if (!this.action) return;
    this.anim = {...this.anim, isPlaying: on};
    this.onAnim(this.anim);
  }

  seek(time: number) {
    if (!this.action || !this.mixer) return;
    this.action.time = Math.max(0, Math.min(time, this.anim.duration));
    this.mixer.update(0);
    this.anim = {...this.anim, time: this.action.time};
    this.onAnim(this.anim);
    this.dirty = true;
  }

  private applyWireframe() {
    this.model?.traverse(o => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) if (m && 'wireframe' in m) (m as THREE.MeshStandardMaterial).wireframe = this.wireframe;
    });
  }

  /** Siatka podłogi dopasowana do wielkości modelu: zawsze około 10 kratek pod nim. */
  private rebuildGrid() {
    if (this.grid) {
      this.scene.remove(this.grid);
      this.grid.geometry.dispose();
      (this.grid.material as THREE.Material).dispose();
    }
    const span = Math.max(this.radius * 4, 1e-3);
    const step = Math.pow(10, Math.floor(Math.log10(span / 10)));
    const size = Math.ceil(span / step) * step;
    this.grid = new THREE.GridHelper(size, Math.round(size / step), new THREE.Color(this.colors.gridMajor), new THREE.Color(this.colors.gridMinor));
    const mat = this.grid.material as THREE.LineBasicMaterial;
    mat.transparent = true;
    mat.opacity = 0.8;
    mat.depthWrite = false;
    this.grid.visible = this.showGrid;
    this.scene.add(this.grid);
    this.dirty = true;
  }

  dispose() {
    cancelAnimationFrame(this.raf);
    this.resize.disconnect();
    this.clear();
    this.controls.dispose();
    this.renderer.dispose();
  }
}
