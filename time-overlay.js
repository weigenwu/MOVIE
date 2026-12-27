// Copy the original burned-in timestamp from the same decoded frame.
// Do not infer experiment time from playback seconds or OCR the label.
const MATTE_BLACK = 8, MATTE_RANGE = 96;

// Mutate only a temporary timestamp patch, never the scientific source frame.
// Tint existing glyph pixels and optionally remove their dark box; never read text.
export function applyTimeMatte(imageData, { color = 'white', transparent = true } = {}) {
  if (!imageData?.data || imageData.data.length % 4) throw new Error('时间图像无效');
  if (!['white','red'].includes(color)) throw new Error('时间颜色无效');
  if (!transparent && color !== 'red') return imageData;
  const data = imageData.data;
  for (let p = 0; p < data.length; p += 4) {
    const luminance = (77 * data[p] + 150 * data[p+1] + 29 * data[p+2]) / 256;
    const alpha = Math.floor(Math.min(255, Math.max(0, (luminance - MATTE_BLACK) * 255 / MATTE_RANGE)));
    data[p] = transparent ? 255 : alpha;
    data[p+1] = data[p+2] = color === 'red' ? 0 : 255;
    data[p+3] = transparent ? alpha : 255;
  }
  return imageData;
}

export function timeRegionError(region, meta) {
  if (!region) return '尚未定位右上角时间，请换一帧后点“重新识别”；无时间的视频可取消勾选。';
  const {x,y,w,h} = region;
  if (![x,y,w,h].every(Number.isInteger) || x < 0 || y < 0 || w < 2 || h < 2 ||
      (meta && (x+w > meta.width || y+h > meta.height))) return '时间区域无效，请重新识别。';
  // A large scene rectangle must never silently become a timestamp overlay.
  // The detector must supply a compact strip; source pixels remain visible in preview.
  if (w < 3*h || (meta && h > meta.height/4)) return '定位结果不是时间条，请重新识别。';
  return '';
}

export function originalTimeVisible(crop, region) {
  return Boolean(crop && region && [crop.x,crop.y,crop.w,crop.h,region.x,region.y,region.w,region.h].every(Number.isInteger) &&
    crop.w > 0 && crop.h > 0 && region.w > 0 && region.h > 0 && region.x >= crop.x && region.y >= crop.y &&
    region.x + region.w <= crop.x + crop.w && region.y + region.h <= crop.y + crop.h);
}

export function timeOverlayLayout(crop, region, position = 'top-right', widthPercent = 40) {
  if (!Number.isFinite(widthPercent) || widthPercent < 15 || widthPercent > 90) throw new Error('时间宽度应为画面宽度的 15%–90%');
  if (!crop || ![crop.w,crop.h].every(n => Number.isInteger(n) && n > 0) || !['top-left','top-right'].includes(position)) throw new Error('时间位置或裁剪尺寸无效');
  const error = timeRegionError(region); if (error) throw new Error(error);
  // A burned-in label cannot be removed cleanly from the scene. If it survives
  // the crop, copy in place for either requested corner and keep its native size.
  if (originalTimeVisible(crop, region)) {
    return { x:region.x-crop.x, y:region.y-crop.y, w:region.w, h:region.h };
  }
  const margin = Math.min(8, Math.floor(Math.min(crop.w, crop.h) * .02));
  const availableWidth = crop.w - 2 * margin, availableHeight = crop.h - 2 * margin;
  const scale = Math.min(crop.w * widthPercent / 100 / region.w, availableWidth / region.w, availableHeight / region.h);
  const w = Math.max(1, Math.min(availableWidth, Math.round(region.w * scale)));
  const h = Math.max(1, Math.min(availableHeight, Math.round(region.h * scale)));
  return { x: position === 'top-left' ? margin : crop.w - margin - w, y: margin, w, h };
}

// Keep calibration in source pixels. Only the final composite is enlarged.
// Limit the extra work on small crops, and never shrink a larger source.
export function enhancementPlan({ w, h }) {
  const factor = Math.max(1, Math.min(4, Math.floor(1600 / Math.max(w, h))));
  return { factor, amount: Math.min(w, h) >= 6 ? 0.45 : 0 };
}

// Approximate FFmpeg's 5x5 unsharp kernel in the preview. The same luma
// adjustment goes to R, G and B. Never modify the input frame or the labels.
export function sharpenPreview(image, amount) {
  const { width: w, height: h, data } = image;
  if (!amount || w < 5 || h < 5) return image;
  const rows = new Float32Array(w * h);
  const line = new Float32Array(w);
  for (let y = 0; y < h; y++) {
    const start = y * w;
    for (let x = 0; x < w; x++) {
      const i = (start + x) * 4;
      line[x] = (77 * data[i] + 150 * data[i+1] + 29 * data[i+2]) / 256;
    }
    for (let x = 0; x < w; x++) {
      rows[start + x] = (line[Math.max(0,x-2)] + 4 * line[Math.max(0,x-1)] + 6 * line[x]
        + 4 * line[Math.min(w-1,x+1)] + line[Math.min(w-1,x+2)]) / 16;
    }
  }
  for (let y = 0; y < h; y++) {
    const a = Math.max(0,y-2)*w, b = Math.max(0,y-1)*w, c = y*w;
    const d = Math.min(h-1,y+1)*w, e = Math.min(h-1,y+2)*w;
    for (let x = 0; x < w; x++) {
      const i = (c + x) * 4;
      const blur = (rows[a+x] + 4*rows[b+x] + 6*rows[c+x] + 4*rows[d+x] + rows[e+x]) / 16;
      const delta = Math.round(amount * ((77*data[i] + 150*data[i+1] + 29*data[i+2]) / 256 - blur));
      data[i] += delta; data[i+1] += delta; data[i+2] += delta;
    }
  }
  return image;
}

export function videoFilterArgs(crop, timestamp, scaleBar = null, enhance = false, presentationRate = 0) {
  const { factor, amount } = enhance ? enhancementPlan(crop) : { factor: 1, amount: 0 };
  const sharpen = amount ? `,format=yuv444p,unsharp=5:5:${amount}:3:3:0` : '';
  const args = compose(crop, timestamp, scaleBar, sharpen);
  function append(filter, output) {
    if (args[0] === '-filter_complex') {
      args[1] += `;${args[3]}${filter}${output}`;
      args[3] = output;
    } else args[3] += `,${filter}`;
  }
  if (factor > 1) append(`scale=${crop.w * factor}:${crop.h * factor}:flags=lanczos,setsar=1`, '[enhanced]');
  // Repeat the finished frame, never interpolate movement or change the
  // timestamp relative to its source. Convert to 4:2:0 before duplication.
  if (presentationRate) {
    if (!Number.isInteger(presentationRate) || presentationRate < 1 || presentationRate > 30) throw new Error('播放帧率无效');
    // Overlay can report EOF at the last frame's PTS. Supply a following
    // timestamp so fps emits its full interval. The output -t bounds the clip.
    append(`format=yuv420p,tpad=stop_mode=clone:stop=2,fps=${presentationRate}:start_time=0:round=near`, '[ppt]');
  }
  return args;
}

function compose(crop, timestamp, scaleBar, sharpen) {
  const cropFilter = c => `crop=${c.w}:${c.h}:${c.x}:${c.y}:exact=1`;
  const scene = cropFilter(crop) + sharpen;
  if (scaleBar) {
    const graph = timestamp?.enabled ? compose(crop,timestamp,null,sharpen)[1] : `[0:v:0]${scene},setsar=1[withtime]`;
    return ['-filter_complex', graph + `;[1:v:0]format=rgba[bar];[withtime][bar]overlay=${scaleBar.x}:${scaleBar.y}:format=rgb:eof_action=repeat:repeatlast=1[withscale]`, '-map','[withscale]'];
  }
  if (!timestamp?.enabled) return ['-map', '0:v:0', '-vf', `${scene},setsar=1`];
  const r = timestamp.region;
  const error = timeRegionError(r, timestamp.meta);
  if (error) throw new Error(error);
  const p = timeOverlayLayout(crop, r, timestamp.position, timestamp.widthPercent);
  const resize = p.w === r.w && p.h === r.h ? '' : `,scale=${p.w}:${p.h}:flags=lanczos`;
  // An already visible burned-in label is part of the scene. Keep it intact;
  // removing its black box would require inventing the hidden source pixels.
  const transparent = timestamp.transparent === true, color = timestamp.color ?? 'white';
  if (!['white','red'].includes(color)) throw new Error('时间颜色无效');
  const recolor = (transparent || color === 'red') && !originalTimeVisible(crop, r);
  const alpha = `floor(clip(((77*r(X,Y)+150*g(X,Y)+29*b(X,Y))/256-${MATTE_BLACK})*255/${MATTE_RANGE},0,255))`;
  const matte = recolor ? `,format=rgba,geq=r=${transparent?255:`'${alpha}'`}:g=${color==='red'?0:255}:b=${color==='red'?0:255}:a=${transparent?`'${alpha}'`:255}:interpolation=nearest` : '';
  // One input + split keeps both branches frame-aligned, including trimmed clips.
  // RGB overlay avoids chroma subsampling before lossless FFV1 output.
  const graph = `[0:v:0]split=2[scene][clock];[scene]${scene},format=rgb24[base];` +
    `[clock]${cropFilter(r)}${matte}${resize},format=${recolor?'rgba':'rgb24'}[stamp];` +
    `[base][stamp]overlay=${p.x}:${p.y}:format=rgb:shortest=1,setsar=1[withtime]`;
  return ['-filter_complex', graph, '-map', '[withtime]'];
}
