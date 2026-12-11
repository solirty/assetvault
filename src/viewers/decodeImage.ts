// TGA and DDS are game texture formats Chromium cannot show in <img>. They are decoded with
// three.js loaders and turned into a PNG data URL.
import * as THREE from 'three';
import {TGALoader} from 'three/examples/jsm/loaders/TGALoader.js';
import {DDSLoader} from 'three/examples/jsm/loaders/DDSLoader.js';

/** The browser shows these formats in <img> by itself. */
export const BROWSER_IMAGES = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg', 'avif', 'ico']);
/** These need decoding first. */
export const TEXTURE_IMAGES = new Set(['tga', 'dds']);

const MAX_SIDE = 8192;

export interface Decoded {
  src: string;
  width: number;
  height: number;
}

async function decodeTga(url: string): Promise<Decoded> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(await res.text());
  const tex = new TGALoader().parse(await res.arrayBuffer());
  const {width, height} = tex;
  if (!width || !height || !tex.data) throw new Error('Plik TGA jest uszkodzony.');
  // The loader writes rows top to bottom whatever the file's origin is.
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  const pixels = new ImageData(Uint8ClampedArray.from(tex.data as ArrayLike<number>), width, height);
  ctx.putImageData(pixels, 0, 0);
  return {src: canvas.toDataURL('image/png'), width, height};
}

async function decodeDds(url: string): Promise<Decoded> {
  const texture = await new DDSLoader().loadAsync(url);
  const {width, height} = texture.image as {width: number; height: number};
  if (!width || !height) throw new Error('Plik DDS jest uszkodzony albo to tekstura sześcienna (cubemap).');
  const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
  const w = Math.round(width * scale);
  const h = Math.round(height * scale);
  const canvas = document.createElement('canvas');
  const renderer = new THREE.WebGLRenderer({canvas, alpha: true, preserveDrawingBuffer: true, premultipliedAlpha: false});
  try {
    renderer.setPixelRatio(1);
    renderer.setSize(w, h, false);
    renderer.setClearColor(0x000000, 0);
    texture.colorSpace = THREE.SRGBColorSpace;
    const scene = new THREE.Scene();
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial({map: texture, transparent: true, side: THREE.DoubleSide}));
    // Compressed textures are uploaded without flipping, so the first (top) row lands at the bottom.
    mesh.scale.y = -1;
    scene.add(mesh);
    renderer.render(scene, new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1));
    const src = canvas.toDataURL('image/png');
    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
    return {src, width, height};
  } finally {
    texture.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
  }
}

export function decodeTexture(url: string, ext: string): Promise<Decoded> {
  if (ext === 'tga') return decodeTga(url);
  if (ext === 'dds') return decodeDds(url);
  throw new Error(`Format .${ext} nie jest obsługiwany.`);
}
