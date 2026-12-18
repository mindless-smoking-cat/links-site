async function loadWasmModule(name, options) {
  const version = new URL(import.meta.url).search;
  const { default: createModule } = await import(`./${name}.js${version}`);
  return createModule({
    ...options,
    locateFile: file => new URL(file + version, import.meta.url).href
  });
}

async function decodeImageToCanvas(url) {
  const image = new Image();
  image.decoding = 'async';
  image.src = url;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(image, 0, 0);
  return canvas;
}

function uploadCanvasRgba(module, canvas, setter) {
  const { width, height } = canvas;
  if (!width || !height) throw new Error('Image has zero dimensions.');
  const { data } = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, width, height);
  const ptr = module._qtie_rgba_buffer(data.byteLength);
  if (!ptr) throw new Error('Could not allocate image transfer buffer.');
  module.HEAPU8.set(data, ptr);
  if (!setter(width, height)) {
    throw new Error(module.ccall('qtie_last_error', 'string', [], []) || 'Could not upload artwork.');
  }
}

export async function loadVisualizer(canvas) {
  const presetResp = await fetch(new URL('./assets/preset.json', import.meta.url), { cache: 'no-cache' });
  if (!presetResp.ok) throw new Error('Could not load the visualizer preset.');
  const presetText = await presetResp.text();
  const preset = JSON.parse(presetText);
  const assets = preset.webAssets || {};

  const [module, initialBg, initialEmblem] = await Promise.all([
    loadWasmModule('qtie', { canvas }),
    assets.background ? decodeImageToCanvas(new URL('./assets/' + assets.background, import.meta.url).href) : null,
    assets.emblem ? decodeImageToCanvas(new URL('./assets/' + assets.emblem, import.meta.url).href) : null
  ]);

  const initSize = () => {
    const scale = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round((canvas.clientWidth || 960) * scale));
    const h = Math.max(1, Math.round((canvas.clientHeight || 540) * scale));
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    return [w, h];
  };

  const [initW, initH] = initSize();
  if (!module.ccall('qtie_init', 'number', ['string', 'number', 'number'], ['#scene', initW, initH])) {
    throw new Error(module.ccall('qtie_last_error', 'string', [], []) || 'WebGL 2 visualizer failed to initialize.');
  }
  if (!module.ccall('qtie_load_preset', 'number', ['string'], [presetText])) {
    throw new Error(module.ccall('qtie_last_error', 'string', [], []) || 'Could not apply visualizer preset.');
  }

  let bgCustom = false;
  let emblemCustom = false;
  const applyInitialArtwork = (forceAll = true) => {
    if (forceAll || bgCustom) {
      if (initialBg) uploadCanvasRgba(module, initialBg, (w, h) => module._qtie_set_bg_rgba(w, h));
      else module._qtie_clear_bg();
      bgCustom = false;
    }
    if (forceAll || emblemCustom) {
      if (initialEmblem) uploadCanvasRgba(module, initialEmblem, (w, h) => module._qtie_set_emblem_rgba(w, h));
      else module._qtie_reset_emblem();
      emblemCustom = false;
    }
  };
  applyInitialArtwork(true);

  let available = true;
  canvas.addEventListener('webglcontextlost', event => {
    event.preventDefault();
    available = false;
    module._qtie_context_lost();
  });
  canvas.addEventListener('webglcontextrestored', () => {
    const [w, h] = initSize();
    available = Boolean(module.ccall('qtie_context_restored', 'number', ['string', 'number', 'number'], ['#scene', w, h]));
  });

  const draw = {
    emblemDiameterVmin() {
      return module._qtie_emblem_radius_ndc() * 100;
    },
    circleArtwork() {
      if (!available) throw new Error('The visualizer is restoring its graphics. Try again.');
      const ptr = module._qtie_emblem_pixels();
      const width = module._qtie_emblem_width();
      const height = module._qtie_emblem_height();
      if (!ptr || !width || !height) throw new Error('No emblem artwork is loaded.');
      const pixels = new Uint8ClampedArray(module.HEAPU8.subarray(ptr, ptr + width * height * 4));
      return new ImageData(pixels, width, height);
    },
    async setArtwork(slot, imageCanvas) {
      if (!available) throw new Error('The visualizer is restoring its graphics. Try again.');
      if (slot === 0) {
        if (!imageCanvas) module._qtie_clear_bg();
        else uploadCanvasRgba(module, imageCanvas, (w, h) => module._qtie_set_bg_rgba(w, h));
        bgCustom = true;
      } else {
        if (!imageCanvas) module._qtie_reset_emblem();
        else uploadCanvasRgba(module, imageCanvas, (w, h) => module._qtie_set_emblem_rgba(w, h));
        emblemCustom = true;
      }
    },
    async resetToPreset() {
      if (!available) throw new Error('The visualizer is restoring its graphics. Try again.');
      module._qtie_reset_to_preset();
      applyInitialArtwork(false);
    },
    frame(dt, currentSec, durationSec, hasDuration, playing) {
      if (!available) return;
      const cw = canvas.clientWidth, ch = canvas.clientHeight;
      if (!cw || !ch) return;
      const scale = Math.min(window.devicePixelRatio || 1, 2);
      const width = Math.round(cw * scale);
      const height = Math.round(ch * scale);
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      module._qtie_frame(width, height, dt, currentSec, durationSec, hasDuration ? 1 : 0, playing ? 1 : 0);
    }
  };

  return { module, draw, circle: true };
}
