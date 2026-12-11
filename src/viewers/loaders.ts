// Model loading from Drive through the avfile:// protocol. One function for every format;
// returns the scene object, its animations, the resources that could not be found and the
// URLs of every file the model used (for dragging the model with its textures).
import * as THREE from 'three';
import {GLTFLoader} from 'three/examples/jsm/loaders/GLTFLoader.js';
import {DRACOLoader} from 'three/examples/jsm/loaders/DRACOLoader.js';
import {KTX2Loader} from 'three/examples/jsm/loaders/KTX2Loader.js';
import {FBXLoader} from 'three/examples/jsm/loaders/FBXLoader.js';
import {OBJLoader} from 'three/examples/jsm/loaders/OBJLoader.js';
import {MTLLoader} from 'three/examples/jsm/loaders/MTLLoader.js';
import {STLLoader} from 'three/examples/jsm/loaders/STLLoader.js';
import {PLYLoader} from 'three/examples/jsm/loaders/PLYLoader.js';
import {ColladaLoader} from 'three/examples/jsm/loaders/ColladaLoader.js';
import {ThreeMFLoader} from 'three/examples/jsm/loaders/3MFLoader.js';
import {TGALoader} from 'three/examples/jsm/loaders/TGALoader.js';
import {DDSLoader} from 'three/examples/jsm/loaders/DDSLoader.js';
import {MeshoptDecoder} from 'three/examples/jsm/libs/meshopt_decoder.module.js';

export const MODEL_FORMATS = ['glb', 'gltf', 'fbx', 'obj', 'stl', 'dae', 'ply', '3mf'] as const;

export type Loaded = {
  object: THREE.Object3D;
  animations: THREE.AnimationClip[];
  missing: string[];
  /** Every avfile:// URL the model loaded, the model itself first. */
  files: string[];
};

// Dekodery są wspólne dla podglądu i miniaturek: każdy z nich startuje własne wątki robocze.
let draco: DRACOLoader | null = null;
let ktx2: KTX2Loader | null = null;

function decoders(renderer: THREE.WebGLRenderer) {
  if (!draco) {
    draco = new DRACOLoader();
    draco.setDecoderPath(new URL('decoders/draco/', document.baseURI).href);
  }
  if (!ktx2) {
    ktx2 = new KTX2Loader();
    ktx2.setTranscoderPath(new URL('decoders/basis/', document.baseURI).href);
    ktx2.detectSupport(renderer);
  }
  return {draco, ktx2};
}

/** Neutralny materiał dla formatów bez materiałów (STL, PLY). */
function plainMaterial(geometry: THREE.BufferGeometry) {
  return new THREE.MeshStandardMaterial({
    color: geometry.hasAttribute('color') ? 0xffffff : 0xb9b4ad,
    vertexColors: geometry.hasAttribute('color'),
    roughness: 0.7,
    metalness: 0.05,
    side: THREE.DoubleSide,
  });
}

function geometryObject(geometry: THREE.BufferGeometry, asPoints = false): THREE.Object3D {
  if (asPoints) {
    // chmura punktów (PLY bez ścian): stały rozmiar punktu na ekranie, niezależny od skali modelu
    return new THREE.Points(geometry, new THREE.PointsMaterial({size: 2, sizeAttenuation: false, vertexColors: geometry.hasAttribute('color'), color: geometry.hasAttribute('color') ? 0xffffff : 0xb9b4ad}));
  }
  if (!geometry.hasAttribute('normal')) geometry.computeVertexNormals();
  return new THREE.Mesh(geometry, plainMaterial(geometry));
}

/** File name from any reference: C:\\Users\\artist\\wood.png, https://cdn/x/wood.png?v=2, file:///… */
function fileName(ref: string): string {
  let name = ref.split('?')[0]!.split(/[\\/]/).pop() ?? '';
  try {
    name = decodeURIComponent(name);
  } catch {
    /* keep it as it is */
  }
  return name.replace(/[:*?"<>|]/g, '') || 'plik';
}

/**
 * Loading manager for one model. Relative references resolve against the model's avfile://
 * URL, so they map to Drive folders by name. Anything else (a path on the author's computer, a
 * web address) becomes a bare file name next to the model, which the main process then looks
 * for by name inside the project. A model never fetches anything from the internet.
 */
function managerFor(url: string, missing: Set<string>, files: Set<string>) {
  const manager = new THREE.LoadingManager();
  const dir = url.slice(0, url.split('?')[0]!.lastIndexOf('/') + 1);
  // avfile://r1/ — everything below it is a Drive folder path.
  const root = url.slice(0, url.indexOf('/', url.indexOf('://') + 3) + 1);
  manager.setURLModifier(u => {
    if (/^(data|blob):/i.test(u)) return u;
    if (u.startsWith(root)) {
      // three.js joins a model's folder with Windows paths it finds inside: avfile://r1/Modele/C:\…
      const rest = u.slice(dir.length);
      if (u.startsWith(dir) && (/^[a-zA-Z]:[\\/]/.test(rest) || rest.includes('\\'))) return dir + encodeURIComponent(fileName(rest));
      return u;
    }
    return dir + encodeURIComponent(fileName(u));
  });
  manager.onError = u => {
    missing.add(fileName(u));
  };
  manager.addHandler(/\.tga$/i, new TGALoader(manager));
  manager.addHandler(/\.dds$/i, new DDSLoader(manager));

  // Resources in flight: OBJ and FBX return the model before their textures arrive, and a
  // thumbnail taken at that moment would be black.
  let active = 0;
  let waiters: (() => void)[] = [];
  const start = manager.itemStart.bind(manager);
  const end = manager.itemEnd.bind(manager);
  const error = manager.itemError.bind(manager);
  manager.itemStart = u => {
    active++;
    start(u);
  };
  const failed = new Set<string>();
  manager.itemError = u => {
    failed.add(u);
    files.delete(u);
    error(u);
  };
  manager.itemEnd = u => {
    // Loaders report URLs after the modifier ran.
    if (u.startsWith(root) && !failed.has(u)) files.add(u);
    end(u);
    active = Math.max(0, active - 1);
    if (!active) {
      waiters.forEach(w => w());
      waiters = [];
    }
  };
  const settled = (timeout = 30000) =>
    new Promise<void>(resolve => {
      if (!active) return resolve();
      waiters.push(resolve);
      setTimeout(resolve, timeout);
    });
  return {manager, settled};
}

export async function loadModel(url: string, ext: string, renderer: THREE.WebGLRenderer): Promise<Loaded> {
  const missing = new Set<string>();
  const files = new Set<string>([url]);
  const {manager, settled} = managerFor(url, missing, files);
  const dirUrl = url.slice(0, url.split('?')[0]!.lastIndexOf('/') + 1);

  let object: THREE.Object3D;
  let animations: THREE.AnimationClip[] = [];

  switch (ext) {
    case 'glb':
    case 'gltf': {
      const {draco, ktx2} = decoders(renderer);
      const loader = new GLTFLoader(manager).setDRACOLoader(draco).setKTX2Loader(ktx2).setMeshoptDecoder(MeshoptDecoder);
      const gltf = await loader.loadAsync(url);
      object = gltf.scene;
      animations = gltf.animations;
      break;
    }
    case 'fbx': {
      const group = await new FBXLoader(manager).loadAsync(url);
      object = group;
      animations = group.animations;
      break;
    }
    case 'obj': {
      const text = (await new THREE.FileLoader(manager).loadAsync(url)) as string;
      const loader = new OBJLoader(manager);
      const mtlName = /^mtllib\s+(.+?)\s*$/m.exec(text)?.[1];
      if (mtlName) {
        try {
          const mtl = new MTLLoader(manager);
          mtl.setResourcePath(dirUrl);
          const materials = await mtl.loadAsync(dirUrl + mtlName);
          materials.preload();
          loader.setMaterials(materials);
        } catch {
          missing.add(mtlName);
        }
      }
      object = loader.parse(text);
      break;
    }
    case 'stl': {
      const geometry = await new STLLoader(manager).loadAsync(url);
      // wiele eksporterów zapisuje w STL zerowe normalne; liczymy je od nowa z trójkątów
      geometry.deleteAttribute('normal');
      object = geometryObject(geometry);
      // STL zwykle jest w układzie Z do góry
      object.rotation.x = -Math.PI / 2;
      break;
    }
    case 'ply': {
      const geometry = await new PLYLoader(manager).loadAsync(url);
      object = geometryObject(geometry, !geometry.index);
      break;
    }
    case 'dae': {
      const collada = await new ColladaLoader(manager).loadAsync(url);
      if (!collada) throw new Error('Plik COLLADA jest pusty albo uszkodzony.');
      object = collada.scene;
      animations = collada.scene.animations ?? [];
      break;
    }
    case '3mf': {
      object = await new ThreeMFLoader(manager).loadAsync(url);
      break;
    }
    default:
      throw new Error(`Format .${ext} nie jest obsługiwany.`);
  }

  await settled();

  // An OBJ without MTL gets a grey material, and textures that failed to load are detached:
  // otherwise the material renders black instead of in its own colour.
  object.traverse(o => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    if (!mesh.material) mesh.material = plainMaterial(mesh.geometry);
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      const slots = m as unknown as Record<string, unknown>;
      for (const [key, value] of Object.entries(slots)) {
        if (!(value instanceof THREE.Texture) || !isBroken(value)) continue;
        slots[key] = null;
        value.dispose();
        m.needsUpdate = true;
      }
    }
  });

  // wieloznaczne nazwy z pliku (Take 001, mixamo.com) zamieniamy na czytelne
  animations.forEach((clip, i) => {
    if (!clip.name || /^(take\s*0*1|mixamo\.com|animation|default|anim)$/i.test(clip.name)) clip.name = animations.length > 1 ? `Animacja ${i + 1}` : 'Animacja';
  });

  return {object, animations, missing: [...missing], files: [...files]};
}

function isBroken(tex: THREE.Texture): boolean {
  const img = tex.image as {width?: number; naturalWidth?: number; data?: unknown} | null | undefined;
  if (!img) return true;
  // TGA i DDS: tekstura z danymi, które nigdy nie przyszły
  if ((tex as THREE.DataTexture).isDataTexture && !img.data) return true;
  if ((tex as THREE.CompressedTexture).isCompressedTexture && !(tex as THREE.CompressedTexture).mipmaps?.length) return true;
  if (typeof HTMLImageElement !== 'undefined' && img instanceof HTMLImageElement) return !img.complete || img.naturalWidth === 0;
  return img.width === 0;
}

/** Zwalnia geometrię, materiały i tekstury modelu z pamięci karty graficznej. */
export function disposeObject(root: THREE.Object3D) {
  root.traverse(o => {
    const mesh = o as THREE.Mesh;
    mesh.geometry?.dispose();
    const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
    for (const m of mats) {
      for (const value of Object.values(m)) if (value instanceof THREE.Texture) value.dispose();
      m.dispose();
    }
  });
}

export type ModelStats = {
  meshes: number;
  vertices: number;
  triangles: number;
  materials: number;
  textures: number;
  bones: number;
  size: THREE.Vector3;
};

export function statsOf(root: THREE.Object3D): ModelStats {
  let meshes = 0;
  let vertices = 0;
  let triangles = 0;
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();
  const bones = new Set<THREE.Bone>();
  root.updateWorldMatrix(true, true);
  root.traverse(o => {
    const mesh = o as THREE.Mesh;
    if ((o as THREE.Bone).isBone) bones.add(o as THREE.Bone);
    if (!mesh.isMesh && !(o as THREE.Points).isPoints) return;
    meshes++;
    const pos = mesh.geometry.getAttribute('position');
    const count = pos?.count ?? 0;
    vertices += count;
    if (mesh.isMesh) triangles += mesh.geometry.index ? mesh.geometry.index.count / 3 : count / 3;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      if (!m) continue;
      materials.add(m);
      for (const value of Object.values(m)) if (value instanceof THREE.Texture) textures.add(value);
    }
  });
  const box = new THREE.Box3().setFromObject(root);
  const size = box.isEmpty() ? new THREE.Vector3() : box.getSize(new THREE.Vector3());
  return {meshes, vertices, triangles: Math.round(triangles), materials: materials.size, textures: textures.size, bones: bones.size, size};
}
