// Thumbnails for the file list. Drive's own thumbnail comes first (images, and models whose
// thumbnail someone already stored); otherwise a model is rendered here with one offscreen
// renderer, one file at a time, and the result is stored on Drive so the whole team sees it.
import * as THREE from 'three';
import {api, type DriveItem} from '../api';
import {disposeObject, loadModel} from './loaders';
import {frameCamera, placeOnFloor, setupStage} from './viewer';
import {extOf} from './format';

const SIZE = 256;
/** Models larger than this are not downloaded just for a thumbnail. */
const MAX_BYTES = 40 * 1024 * 1024;

export const MODEL_EXTENSIONS = new Set(['glb', 'gltf', 'fbx', 'obj', 'stl', 'dae', 'ply', '3mf']);

export const isModel = (name: string) => MODEL_EXTENSIONS.has(extOf(name));

/** A model file, with where it lives, for building its avfile:// URL. */
export interface ThumbSource {
  item: DriveItem;
  rootId: string;
  folders: string[];
}

type Job = {source: ThumbSource; resolve: (url: string | null) => void};

const memory = new Map<string, string | null>();
const waiting = new Map<string, Promise<string | null>>();
let queue: Job[] = [];
let busy = false;
let stage: {renderer: THREE.WebGLRenderer; scene: THREE.Scene; camera: THREE.PerspectiveCamera; holder: THREE.Group} | null = null;

const keyOf = (item: DriveItem) => `${item.targetId}:${item.md5 ?? item.modifiedTime ?? ''}`;

function getStage() {
  if (stage) return stage;
  const canvas = document.createElement('canvas');
  canvas.width = SIZE;
  canvas.height = SIZE;
  const renderer = new THREE.WebGLRenderer({canvas, antialias: true, alpha: true, preserveDrawingBuffer: true});
  renderer.setPixelRatio(1);
  renderer.setSize(SIZE, SIZE, false);
  const scene = new THREE.Scene();
  setupStage(renderer, scene);
  const holder = new THREE.Group();
  scene.add(holder);
  stage = {renderer, scene, camera: new THREE.PerspectiveCamera(30, 1, 0.01, 1000), holder};
  return stage;
}

export function cachedThumb(item: DriveItem): string | null | undefined {
  return memory.get(keyOf(item));
}

/** Thumbnail URL, or null when there is none and none can be made. */
export function requestThumb(source: ThumbSource): Promise<string | null> {
  const key = keyOf(source.item);
  if (memory.has(key)) return Promise.resolve(memory.get(key)!);
  const pending = waiting.get(key);
  if (pending) return pending;
  const promise = new Promise<string | null>(resolve => {
    queue.push({source, resolve});
    void pump();
  }).then(url => {
    waiting.delete(key);
    return url;
  });
  waiting.set(key, promise);
  return promise;
}

/** Drops queued work after leaving a folder: rows of the new folder ask again. */
export function cancelThumbs() {
  for (const job of queue) {
    const key = keyOf(job.source.item);
    waiting.delete(key);
    job.resolve(memory.get(key) ?? null);
  }
  queue = [];
}

async function pump() {
  if (busy) return;
  const job = queue.shift();
  if (!job) return;
  busy = true;
  const {item} = job.source;
  const key = keyOf(item);
  let url: string | null = null;
  try {
    url = await api.thumb(item.targetId, key, item.hasThumbnail);
    if (!url && isModel(item.name) && (item.size ?? 0) <= MAX_BYTES) url = await render(job.source);
  } catch (err) {
    console.warn('Miniatura:', item.name, err);
    url = null;
  }
  memory.set(key, url);
  job.resolve(url);
  busy = false;
  queueMicrotask(() => void pump());
}

async function render({item, rootId, folders}: ThumbSource): Promise<string | null> {
  const {renderer, scene, camera, holder} = getStage();
  const url = await api.assetUrl(rootId, folders, item);
  const {object, animations} = await loadModel(url, extOf(item.name), renderer);
  try {
    let hasMesh = false;
    object.traverse(o => {
      if ((o as THREE.Mesh).isMesh || (o as THREE.Points).isPoints) hasMesh = true;
    });
    if (!hasMesh) return null;
    holder.add(object);
    // A character at the first frame of its idle animation looks better than in a T-pose.
    if (animations.length) {
      const mixer = new THREE.AnimationMixer(object);
      const clip = animations.find(c => /idle/i.test(c.name)) ?? animations[0]!;
      mixer.clipAction(clip).play();
      mixer.update(0);
    }
    placeOnFloor(holder, object);
    frameCamera(camera, object, new THREE.Vector3(), 1.02);
    renderer.render(scene, camera);
    const dataUrl = renderer.domElement.toDataURL('image/png');
    // Only people who may edit the file can store a thumbnail on it.
    return await api.putThumb(item.targetId, keyOf(item), dataUrl, item.canEdit);
  } finally {
    holder.remove(object);
    disposeObject(object);
    renderer.renderLists.dispose();
  }
}
