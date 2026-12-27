import { openRawAVI } from './raw-avi.js';
import { folderSetting, writeToFolder } from './save-location.js';
import { timeOverlayLayout, videoFilterArgs, timeRegionError, originalTimeVisible, applyTimeMatte, enhancementPlan, sharpenPreview } from './time-overlay.js';
import { detectTimeRegion } from './auto-time-region.js';
import { scaleBarLayout, drawScaleBar, calibrationFromReference, suggestedScaleLength } from './scale-bar.js';
import { detectScaleReference } from './auto-scale-region.js';
import { PROJECT_KEY, identifyFile, identityKey, editSignature, projectEntry, validateEntry, readProject, writeProject, restoreEntry } from './project.js';
import { processingFrame, failureMessage, itemState } from './workflow.js';
const $ = id => document.getElementById(id);
const video = $('video'), canvas = $('crop-canvas'), ctx = canvas.getContext('2d');
const files = [];
let active = null, engine = null, mounted = null, wasmURL = null, busy = false, cancelled = false, fetchAbort = null;
let dragging = null, clipOffset = 0, processingDuration = 0, previewPlaying = false;
let previewEpoch = 0, previewTimer = null;
let panMode = false, spacePan = false, moveMode = false, calibrationMode = false;
let logLines = [], resultURL = null;
let outputFolder = null, outputPermission = 'prompt', locationReady = false, locationBusy = false, savingFile = false, lastExport = null;
let folderRemembered = true;
let compositionCallback = null;
let resultMode = false, operation = null, progressTimer = null, retryAction = null;
const plans = new Map();
let planTimer = null, restoringPlan = false, planStorageFailed = false;
const canChooseFolder = typeof window.showDirectoryPicker === 'function' && window.isSecureContext;
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
const even = n => Math.floor(n / 2) * 2;
const humanSize = n => n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GiB` : `${(n / 1024 ** 2).toFixed(1)} MB`;
function time(n) { n = Math.max(0, n || 0); return `${Math.floor(n / 60).toString().padStart(2, '0')}:${(n % 60).toFixed(3).padStart(6, '0')}`; }
function status(text, error = false) { $('message').textContent = text; $('message').classList.toggle('error', error); }
function progress(text, percent) { $('progress-text').textContent = text; if (percent == null) $('progress').removeAttribute('value'); else $('progress').value = clamp(percent, 0, 100); }
function setPhase(phase) { if (operation) { operation.phase = phase; updateProgressDetail(); } }
function updateProgressDetail() {
  if (!operation) return;
  const elapsed = Math.floor((performance.now()-operation.started)/1000);
  const frames = operation.frames == null ? (operation.phase==='encode' && elapsed>20 ? ' · 等待编码器返回进度' : '') : ` · 已编码 ${operation.frames} 帧${operation.totalFrames ? ` / 预计 ${operation.totalFrames} 帧` : ''}`;
  $('progress-detail').textContent = `已用时 ${Math.floor(elapsed/60)}分${elapsed%60}秒${frames}`;
}
function setWorkflow(item, state) {
  if (!item) return;
  item.workflow = {...item.workflow,state,restored:false};
  if (['saved','downloaded'].includes(state)) item.workflow.completedSignature = editSignature(item);
  updateFileBadge(item); rememberEdits(item);
}
function updateFileBadge(item) {
  const el = document.getElementById(`state-${item.id}`), state = itemState(item);
  if (el) { el.textContent=state.label; el.dataset.state=state.state; }
}
function captureExportSettings() {
  if (active?.meta) active.exportSettings={format:$('format').value,quality:$('quality').value,audio:$('audio').checked,ppt:$('ppt').checked};
}
function rememberEdits(item=active) {
  if (restoringPlan || !item?.identity || !item.meta || !item.exportSettings) return;
  const signature=editSignature(item);
  if (item.planSignature===signature && item.planState===item.workflow?.state) return;
  if (item.planSignature && item.planSignature!==signature) {
    item.workflow={state:'ready',restored:false}; updateFileBadge(item);
  }
  try {
    const entry=validateEntry(projectEntry(item));
    plans.set(identityKey(item.identity),entry);
    item.planSignature=signature; item.planState=item.workflow?.state;
    clearTimeout(planTimer); planTimer=setTimeout(flushPlan,500);
    $('save-plan').disabled=busy;
  } catch { $('plan-status').textContent='设置尚未完整，保留上次方案。'; }
}
function flushPlan() {
  clearTimeout(planTimer); planTimer=null;
  if (!plans.size) return;
  try { localStorage.setItem(PROJECT_KEY,writeProject([...plans.values()])); planStorageFailed=false; $('plan-status').textContent='剪辑设置已自动保存'; }
  catch { planStorageFailed=true; $('plan-status').textContent='自动保存不可用，请点击保存方案'; }
}
function loadDraft() {
  try {
    const text=localStorage.getItem(PROJECT_KEY);
    if(text) { for(const entry of readProject(text))plans.set(identityKey(entry.identity),entry); }
    if(plans.size)$('plan-status').textContent=`已找到 ${plans.size} 个剪辑设置，请重新选择原视频`;
    $('save-plan').disabled=!plans.size;
  } catch { planStorageFailed=true; $('plan-status').textContent='无法读取自动保存，可载入方案文件'; }
}
async function restorePlanFor(item) {
  if (!item.identity) item.identity=await identifyFile(item.file);
  if (item.planChecked) return;
  item.planChecked=true;
  const entry=plans.get(identityKey(item.identity));
  if (entry && restoreEntry(item,entry)) {
    item.planSignature=editSignature(item); item.planState=item.workflow.state;
    $('plan-status').textContent='已恢复此视频的剪辑设置';
  }
}
function markExport(state) {
  const item=files.find(item=>item.id===lastExport?.itemId);
  if (!item || editSignature(item)!==lastExport.signature) return;
  setWorkflow(item,state);
}
function showTaskError(error, phase, retry) {
  const info=failureMessage(error,phase); status(info.message,true);
  $('error-detail').textContent=info.detail; $('error-actions').hidden=false;
  retryAction=retry; $('retry-task').hidden=!retry;
  $('retry-task').textContent=phase==='save'?'重试保存':operation?.kind==='export'?'重试导出':'重试读取';
}
$('retry-task').onclick=()=>{ if(!busy&&retryAction)retryAction(); };
$('save-plan').onclick=()=>{
  if(busy)return;
  captureExportSettings(); rememberEdits(); flushPlan();
  try {
    const blob=new Blob([writeProject([...plans.values()])],{type:'application/json'}),url=URL.createObjectURL(blob),link=document.createElement('a');
    link.href=url;link.download='FrameCut.framecut.json';link.click();setTimeout(()=>URL.revokeObjectURL(url),60000);
    $('plan-status').textContent='方案已发起下载；不含原视频';
  } catch(error){ status(error.message,true); }
};
$('load-plan').onclick=()=>{if(!busy)$('plan-input').click();};
$('plan-input').onchange=async e=>{
  const file=e.target.files[0];e.target.value='';if(!file||busy)return;
  try {
    if(file.size>5*1024*1024)throw new Error('方案文件超过 5 MB');
    const entries=readProject(await file.text());
    if(busy)return;
    stopPlayback(); restoringPlan=true;
    for(const entry of entries)plans.set(identityKey(entry.identity),entry);
    let matched=0;
    for(const item of files){
      if(!item.meta||!item.identity){item.planChecked=false;continue;}
      const entry=entries.find(e=>identityKey(e.identity)===identityKey(item.identity));
      if(entry&&restoreEntry(item,entry)){item.planSignature=editSignature(item);item.planState=item.workflow.state;matched++;}
    }
    flushPlan();
    if(active?.meta)await selectFile(active);else renderFiles();
    restoringPlan=false;
    $('plan-status').textContent=`已载入 ${entries.length} 个设置，匹配 ${matched} 个；其余请重新选择原视频`;
    $('save-plan').disabled=!plans.size;
  } catch(error){restoringPlan=false;status(error.message,true);}
};
window.addEventListener('pagehide',()=>{captureExportSettings();rememberEdits();flushPlan();});
function controls() {
  const locked = busy || locationBusy || !locationReady;
  $('choose-output').disabled = locked || !canChooseFolder;
  $('grant-output').disabled = locked;
  $('clear-output').disabled = locked;
  $('save-again').disabled = locked;
  $('export').disabled = locked || !!annotationError();
  $('export-next').disabled = $('export').disabled;
  $('load-plan').disabled = busy; $('save-plan').disabled=busy||!plans.size;
  $('retry-task').disabled=busy;
  $('cancel').disabled = savingFile;
  $('edit-controls').disabled = busy || !active?.meta;
  $('view-controls').disabled = busy || !active?.meta;
  for (const id of ['play','previous','next','seek','start-range','end-range']) $(id).disabled = busy || !active?.meta;
  document.querySelectorAll('.import-trigger,.folder-trigger,.file-item').forEach(el => el.disabled = busy);
  const index = files.indexOf(active);
  $('queue-nav').hidden = !files.length;
  $('queue-position').textContent = index < 0 ? `共 ${files.length} 个` : `${index + 1} / ${files.length}`;
  $('previous-file').disabled = busy || index <= 0;
  $('next-file').disabled = busy || index < 0 || index >= files.length - 1;
  $('progress-area').hidden = !busy;
  document.body.classList.toggle('busy', busy);
}
async function task(label, fn, options={}) {
  if (busy) return false;
  operation={kind:options.kind||'read',phase:options.phase||'read',started:performance.now(),frames:null,totalFrames:null};
  busy = true; cancelled = false; fetchAbort = new AbortController(); stopPlayback(); controls(); progress(label);
  $('error-actions').hidden=true;retryAction=null;updateProgressDetail();progressTimer=setInterval(updateProgressDetail,1000);
  try { await fn(); return true; }
  catch (err) {
    if (cancelled) { status('已取消'); if(options.kind==='export')setWorkflow(options.item,'ready'); }
    else { console.error(err); showTaskError(err,operation.phase,options.retry); if(options.item)setWorkflow(options.item,'failed'); }
    if (engine && !cancelled) { engine.terminate(); engine = null; mounted = null; }
    return false;
  } finally { clearInterval(progressTimer);progressTimer=null;operation=null;busy = false; processingDuration = 0; fetchAbort = null; controls(); }
}
function checkCancelled() { if (cancelled) throw new Error('操作已取消'); }
$('cancel').onclick = () => { if(savingFile)return; cancelled = true; fetchAbort?.abort(); engine?.terminate(); engine = null; mounted = null; };
async function getEngine() {
  if (engine?.loaded) return engine;
  const previousPhase=operation?.phase;setPhase('engine');
  progress('加载处理引擎（31 MB）…');
  if (!wasmURL) {
    const parts = await Promise.all([1,2].map(async n => {
      const r = await fetch(new URL(`./vendor/core-${n}.bin`, import.meta.url), { signal: fetchAbort?.signal });
      if (!r.ok) throw new Error('处理引擎下载失败，请检查网络');
      return r.arrayBuffer();
    }));
    checkCancelled(); wasmURL = URL.createObjectURL(new Blob(parts, { type: 'application/wasm' }));
  }
  checkCancelled();
  engine = new window.FFmpegWASM.FFmpeg();
  engine.on('log', ({ message }) => { logLines.push(message); if (logLines.length > 60) logLines.shift(); const frame=processingFrame(message);if(operation?.kind==='export'&&operation.phase==='encode'&&frame!==null){operation.frames=Math.max(operation.frames||0,frame);updateProgressDetail();} });
  engine.on('progress', ({ time: us }) => {
    if (processingDuration > 0) { const percent = clamp(us / 1e6 / processingDuration * 100, 0, 99); $('progress').value = percent; }
  });
  await engine.load({ coreURL: new URL('./vendor/ffmpeg-core.js', import.meta.url).href, wasmURL });
  await engine.createDir('/input');
  setPhase(previousPhase||'read');
  return engine;
}
async function mount(item) {
  const ff = await getEngine(); checkCancelled();
  if (mounted !== item.id) {
    if (mounted) await ff.unmount('/input');
    const ok = await ff.mount('WORKERFS', { blobs: [{ name: `source.${item.ext}`, data: item.file }] }, '/input');
    if (!ok) throw new Error('浏览器不支持按需读取大文件');
    mounted = item.id;
  }
  return `/input/source.${item.ext}`;
}
async function exec(args) {
  logLines = [];
  const code = await engine.exec(args);
  checkCancelled();
  if (code !== 0) throw new Error(logLines.filter(s => /error|invalid|not found|failed|memory/i.test(s)).slice(-2).join(' / ') || '视频处理未完成，可能是编码不受支持或内存不足');
}
async function removeTemp(path) { try { await engine?.deleteFile(path); } catch {} }
async function probe(item) {
  const path = await mount(item);
  await removeTemp('/probe.json');
  const ret = await engine.ffprobe(['-v','error','-show_format','-show_streams','-of','json',path,'-o','/probe.json']);
  // core 0.12.10 may leave ret at -1 after ffprobe returns normally;
  // a fresh, complete JSON result and valid video stream are the success gate.
  if (ret > 0) throw new Error('无法读取该视频，请检查文件是否完整');
  const data = JSON.parse(await engine.readFile('/probe.json', 'utf8')); await removeTemp('/probe.json');
  const stream = data.streams?.find(s => s.codec_type === 'video');
  if (!stream) throw new Error('文件中没有可识别的视频画面');
  const [a,b] = (stream.avg_frame_rate || stream.r_frame_rate || '25/1').split('/').map(Number);
  const fps = a / b || 25;
  const duration = Number(stream.duration || data.format.duration || Number(stream.nb_frames) / fps);
  let width = stream.width, height = stream.height;
  const rotation = Number(stream.side_data_list?.find(s => s.rotation != null)?.rotation || stream.tags?.rotate || 0);
  if (Math.abs(rotation) % 180 === 90) [width,height] = [height,width];
  if (!(duration > 0 && Number.isFinite(duration) && width >= 2 && height >= 2)) throw new Error('视频时长或尺寸无效');
  item.meta = { width, height, duration, fps, audio: data.streams.some(s => s.codec_type === 'audio'), codec: stream.codec_name };
  item.crop = { x:0, y:0, w:even(width), h:even(height) }; item.start = 0; item.end = duration; item.current = 0; item.aspect = 'free';
  item.timeOverlay = { enabled:true, position:'top-right', widthPercent:40, color:'red' }; item.timeRegion = null; item.autoTimeState = 'idle';
  item.transparentAnnotations = true;
  item.scaleBar = { enabled:true, autoLength:true, length:50, unit:'µm', unitsPerPixel:null, referenceLength:50, referenceUnit:'µm', position:'bottom-right' };
  item.scaleReference = null; item.autoScaleState = 'idle';
  // Reopening a named FrameCut export for enhancement should not stamp it
  // a second time or assume its calibrated bar is the original 50 µm rule.
  item.preannotated = /_crop_\d+x\d+_\d+\.\d{3}-\d+\.\d{3}_time_scale(?:_enhanced)?(?:\s*\(\d+\))?\.(avi|mp4)$/i.test(item.file.name);
  if (item.preannotated) item.timeOverlay.enabled = item.scaleBar.enabled = false;
}
function renderFiles() {
  $('file-count').textContent = files.length;
  $('file-list').replaceChildren(...files.map(item => {
    const button = document.createElement('button'); button.className = `file-item${item === active ? ' active' : ''}`; button.title = item.path;
    button.setAttribute('aria-current', item === active ? 'true' : 'false');
    const icon = document.createElement('span'); icon.className = 'file-icon'; icon.textContent = item.ext.toUpperCase();
    const detail = document.createElement('span'); detail.className = 'file-detail';
    const name = document.createElement('span'); name.className = 'file-name'; name.textContent = item.file.name;
    const meta = document.createElement('span'); meta.className = 'file-meta'; meta.textContent = humanSize(item.file.size) + (item.meta ? ` · ${time(item.meta.duration)}` : '');
    detail.append(name);
    if (item.path !== item.file.name) { const folder = document.createElement('span'); folder.className = 'file-path'; folder.textContent = item.path.slice(0, item.path.lastIndexOf('/')); detail.append(folder); }
    const badge=document.createElement('span'), state=itemState(item);badge.id=`state-${item.id}`;badge.className='file-state';badge.textContent=state.label;badge.dataset.state=state.state;
    detail.append(meta,badge); button.append(icon,detail); button.onclick = () => selectFile(item); return button;
  })); controls();
  $('file-list').querySelector('.active')?.scrollIntoView({ block:'nearest', inline:'nearest' });
}
async function importFiles(list, { folder = false } = {}) {
  if (busy) return;
  const incoming = Array.from(list);
  if (!incoming.length) return;
  const accepted = [], rejected = [];
  let ignored = 0, duplicates = 0;
  const relativePath = file => file.webkitRelativePath || file.name;
  if (folder) incoming.sort((a,b) => relativePath(a).localeCompare(relativePath(b), 'zh-CN', { numeric:true }));
  const keyOf = file => JSON.stringify([relativePath(file),file.size,file.lastModified]);
  const known = new Set(files.map(item => keyOf(item.file)));
  for (const file of incoming) {
    const ext = file.name.split('.').pop().toLowerCase();
    if (!['avi','mp4'].includes(ext)) { ignored++; continue; }
    if (file.size >= 2 ** 31) { rejected.push(`${relativePath(file)}：超过单文件 2 GiB 上限`); continue; }
    if (!file.size) { rejected.push(`${relativePath(file)}：文件为空`); continue; }
    const key = keyOf(file);
    if (known.has(key)) { duplicates++; continue; }
    known.add(key);
    const item = { id:crypto.randomUUID(), file, ext, path:relativePath(file) }; files.push(item); accepted.push(item);
  }
  const summary = [`新增 ${accepted.length} 个视频`];
  if (ignored) summary.push(`忽略 ${ignored} 个非 AVI / MP4 文件`);
  if (duplicates) summary.push(`${duplicates} 个视频已在列表中`);
  if (rejected.length) summary.push(`跳过 ${rejected.length} 个视频：${rejected.slice(0,3).join('；')}${rejected.length > 3 ? '…' : ''}`);
  $('import-summary').textContent = summary.join(' · '); $('import-summary').hidden = false;
  renderFiles();
  if (accepted.length) await selectFile(accepted[0]);
  else if (!files.length) status('没有可用的 AVI / MP4 视频，请检查所选文件或文件夹。', true);
}
document.querySelectorAll('.import-trigger').forEach(el => el.onclick = () => $('file-input').click());
$('file-input').onchange = async e => { await importFiles(e.target.files); e.target.value = ''; };
$('import-folder').onclick = () => {
  if (!('webkitdirectory' in $('folder-input'))) { status('此浏览器不支持选择文件夹，请使用“导入视频”多选文件。', true); return; }
  $('folder-input').click();
};
$('folder-input').onchange = async e => { await importFiles(e.target.files, { folder:true }); e.target.value = ''; };
for (const [id,step] of [['previous-file',-1],['next-file',1]]) $(id).onclick = () => {
  const item = files[files.indexOf(active) + step]; if (!busy && item) selectFile(item);
};
document.addEventListener('dragover', e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); $('drop-zone').classList.add('dragover'); } });
document.addEventListener('dragleave', e => { if (!e.relatedTarget) $('drop-zone').classList.remove('dragover'); });
document.addEventListener('drop', e => { e.preventDefault(); $('drop-zone').classList.remove('dragover'); if (e.dataTransfer.files.length) importFiles(e.dataTransfer.files); });
async function nativeVideo(url, timeout = 12000) {
  video.pause();
  return new Promise(resolve => {
    const finish = value => { clearTimeout(timer); video.removeEventListener('loadeddata',loaded); video.removeEventListener('error',error); resolve(value); };
    const loaded = () => finish(true), error = () => finish(false);
    const timer = setTimeout(() => finish(false), timeout);
    video.addEventListener('loadeddata', loaded); video.addEventListener('error', error); video.src = url; video.load();
  });
}
async function selectFile(item) {
  if (busy) return;
  if (!restoringPlan) {captureExportSettings();rememberEdits();}
  await task('正在读取视频…', async () => {
    if (active?.raw && active !== item) { URL.revokeObjectURL(active.frameURL); active.frameURL = null; active.frameIndex = null; }
    video.pause(); active = item; dragging = null; spacePan = false; panMode = false; moveMode = false; calibrationMode = false; updatePanMode();
    $('result').hidden = true; $('result-preview').width=1; $('result-preview').height=1; $('media-stage').hidden = true; canvas.hidden = true; $('crop-badge').hidden = true; $('empty-state').hidden = true; renderFiles();
    $('viewer').classList.remove('result-mode');$('result-stage').hidden=true;
    $('active-name').textContent = item.file.name;
    $('active-name').title = item.path;
    $('source-info').textContent = '正在读取视频…';
    if (!item.meta) await probe(item);
    $('viewer').style.setProperty('--video-ratio', item.meta.width / item.meta.height);
    item.view ||= { zoom:1, x:0, y:0 };
    if (item.ext === 'avi' && item.raw === undefined) item.raw = await openRawAVI(item.file, item.meta);
    checkCancelled();
    $('source-info').textContent = `${item.meta.width} × ${item.meta.height} · ${Number(item.meta.fps.toFixed(3))} fps`;
    item.exportSettings ||= { format:'mp4', quality:'18', audio:item.meta.audio };
    try {await restorePlanFor(item);} catch { $('plan-status').textContent='无法核对原视频，暂未恢复方案'; }
    item.workflow ||= {state:'ready'};
    checkCancelled();
    $('aspect').value = item.aspect; $('audio').checked = item.exportSettings.audio;
    $('ppt').checked = item.exportSettings.ppt !== false;
    $('format').value = item.exportSettings.format; $('quality').value = item.exportSettings.quality; $('format').onchange();
    $('audio').disabled = !item.meta.audio;
    $('media-stage').hidden = false; canvas.hidden = false; $('crop-badge').hidden = false; sync(); resize();
    if (item.ext === 'mp4' && item.native !== false) {
      item.nativeURL ||= URL.createObjectURL(item.file);
      video.hidden=false;$('frame').hidden=true;
      item.native = await nativeVideo(item.nativeURL); checkCancelled();
    }
    if (item.native) { clipOffset = 0; showVideo(); await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));checkCancelled(); }
    else {
      item.native = false;
      try { await frameAt(item.current); }
      catch (error) { if (!item.raw) throw error; item.raw = null; await frameAt(item.current); }
    }
    status('');
    // Inspect the loaded frame before a seek can temporarily make it unavailable.
    if (item.timeOverlay.enabled && !item.timeRegion) await detectOriginalTime(item);
    if (item.scaleBar.enabled && !item.scaleBar.unitsPerPixel) await detectOriginalScale(item);
    if (item.native && video.currentTime !== item.current) video.currentTime = item.current;
    setViewMode(resultMode);rememberEdits();renderFiles();
  },{item,phase:'read',retry:()=>selectFile(item)});
}
function showVideo() { video.hidden = false; $('frame').hidden = true; $('preview-label').textContent = active.native ? '' : '片段预览'; drawTimePreview(); }
async function frameAt(seconds) {
  if (active.raw) { await rawFrameAt(active, seconds, previewEpoch); return; }
  const path = await mount(active);
  progress('正在读取当前帧…');
  const t = clamp(seconds, 0, Math.max(0,active.meta.duration - 1 / active.meta.fps));
  // The bundled MJPEG encoder fails on the supplied overlay AVI with a buffer
  // reallocation/out-of-bounds error. PNG avoids that path; exports use the source.
  await exec(['-ss',t.toFixed(6),'-i',path,'-frames:v','1','-vf',"scale='min(1024,iw)':-2,setsar=1",'-threads','1','/frame.png']);
  const bytes = await engine.readFile('/frame.png'); await removeTemp('/frame.png');
  if (!bytes.length) throw new Error('该时间点没有可读取的画面');
  if (active.frameURL) URL.revokeObjectURL(active.frameURL);
  active.frameURL = URL.createObjectURL(new Blob([bytes], { type:'image/png' }));
  $('frame').src = active.frameURL; await $('frame').decode();
  video.hidden = true; $('frame').hidden = false; $('preview-label').textContent = '逐帧预览';
  drawTimePreview();
}
function stopPlayback() {
  previewEpoch++; clearTimeout(previewTimer); previewTimer = null;
  previewPlaying = false; video.pause(); $('play').textContent = '▶';
}
$('edit-controls').addEventListener('focusin', stopPlayback);
canvas.addEventListener('focus', stopPlayback);
async function rawFrameAt(item, seconds, epoch) {
  const index = clamp(Math.floor(seconds * item.meta.fps + 1e-6), 0, item.raw.frames - 1);
  if (item.frameIndex !== index || !item.frameURL) {
    const url = URL.createObjectURL(item.raw.frame(index)), image = new Image(); image.src = url;
    try { await image.decode(); } catch (error) { URL.revokeObjectURL(url); throw error; }
    if (epoch !== previewEpoch || item !== active) { URL.revokeObjectURL(url); return; }
    const previousURL = item.frameURL;
    item.frameURL = url; item.frameIndex = index; $('frame').src = url;
    if (previousURL) URL.revokeObjectURL(previousURL);
  } else $('frame').src = item.frameURL;
  video.hidden = true; $('frame').hidden = false; $('frame').dataset.index = index;
  $('preview-label').textContent = '';
  drawTimePreview();
}
function playRaw() {
  const item = active, epoch = ++previewEpoch, start = item.current, started = performance.now();
  previewPlaying = true; $('play').textContent = 'Ⅱ';
  // Keep only the displayed frame and one pending read. Slow disks may skip
  // preview frames to keep time; source frames remain untouched for export.
  const tick = async () => {
    if (epoch !== previewEpoch || active !== item) return;
    const target = Math.min(item.end, start + (performance.now() - started) / 1000);
    try { await rawFrameAt(item, Math.min(target, item.end - 1e-6), epoch); }
    catch { if (epoch === previewEpoch) { stopPlayback(); status('当前画面读取失败，请重新定位或切换视频后重试。', true); } return; }
    if (epoch !== previewEpoch || active !== item) return;
    item.current = target; sync();
    if (target >= item.end) { stopPlayback(); return; }
    const nextFrame = (Math.floor(target * item.meta.fps + 1e-6) + 1) / item.meta.fps;
    previewTimer = setTimeout(tick, Math.max(0, (nextFrame - start) * 1000 - (performance.now() - started)));
  };
  tick();
}
function sync() {
  if (!active?.meta) return;
  const { meta, crop, start, end, current } = active;
  for (const key of ['x','y','w','h']) $('crop-' + key).value = crop[key];
  const square = active.aspect === '1';
  $('square-size').hidden = !square;
  $('crop-w').parentElement.hidden = $('crop-h').parentElement.hidden = square;
  $('crop-side').value = crop.w;
  $('crop-side').max = even(Math.min(meta.width, meta.height));
  $('start').value = Number(start.toFixed(3)); $('end').value = Number(end.toFixed(3));
  for (const id of ['seek','start-range','end-range','start','end']) $(id).max = meta.duration;
  $('seek').value = current; $('start-range').value = start; $('end-range').value = end;
  $('selected-track').style.left = `${start / meta.duration * 100}%`; $('selected-track').style.right = `${(1 - end / meta.duration) * 100}%`;
  $('clock').innerHTML = `${time(current)} <span>/ ${time(meta.duration)}</span>`;
  $('selection-duration').textContent = `保留 ${(end-start).toFixed(3)} 秒`;
  updateOutputSize(); $('output-duration').textContent = `${(end-start).toFixed(3)} 秒`;
  $('crop-badge').textContent = calibrationMode ? '沿原标尺两端拖线 · Esc 取消' : `${crop.w} × ${crop.h}`;
  syncTimeOverlay(); drawCrop();rememberEdits();
  if(resultMode)resize();
}
function updateScaleLength() {
  const s = active?.scaleBar;
  if (s?.autoLength && (s.unit === 'px' || s.unitsPerPixel > 0)) s.length = suggestedScaleLength(active.crop,s);
}
function enhancementEnabled() {
  return $('format').value === 'mp4' && $('quality').value === 'enhance';
}
// Repeat each low-rate frame for its own presentation interval. Pick an
// integer multiple for integer-rate microscopy clips (4 fps -> 24, 1 -> 30).
function presentationRate() {
  const fps = active?.meta?.fps;
  if ($('format').value !== 'mp4' || !(fps > 0 && fps <= 12)) return 0;
  if (!Number.isInteger(fps) || 30 % fps === 0) return 30;
  return 24 % fps === 0 ? 24 : fps * Math.floor(30 / fps);
}
function updateOutputSize() {
  const crop = active?.crop;
  const rate = presentationRate();
  $('ppt-label').hidden = !rate;
  $('ppt-rate').textContent = rate ? `PPT 兼容 · ${rate} fps` : '';
  const plan = crop && enhancementEnabled() ? enhancementPlan(crop) : null;
  const factor = plan?.factor || 1;
  $('output-size').textContent = crop ? `${crop.w * factor} × ${crop.h * factor}` : '—';
  $('quality-note').hidden = !plan;
  if (plan) {
    const effects = [plan.amount && '轻度锐化', factor > 1 && `${factor}× 等比放大`].filter(Boolean);
    $('quality-note').textContent = [...effects, '仅供展示'].join(' · ');
  }
}
function annotationError() {
  if (!active?.meta) return '';
  updateScaleLength();
  if (active.timeOverlay.enabled) { const error = timeRegionError(active.timeRegion,active.meta); if (error) return error; }
  if (active.scaleBar.enabled && active.scaleBar.autoLength && active.scaleBar.length === null && (active.scaleBar.unit === 'px' || active.scaleBar.unitsPerPixel > 0)) return '当前选区放不下整数标尺，请扩大选区或更换单位。';
  try {
    const s = scaleBarLayout(active.crop, active.scaleBar);
    if (s && active.timeOverlay.enabled && active.timeRegion) {
      const t = timeOverlayLayout(active.crop,active.timeRegion,active.timeOverlay.position,active.timeOverlay.widthPercent);
      if (s.x < t.x+t.w && s.x+s.width > t.x && s.y < t.y+t.h && s.y+s.height > t.y) return '时间与标尺重叠，请更换标尺位置。';
    }
  } catch (error) { return error.message; }
  return '';
}
function annotationSummary() {
  if (!active?.meta) return '';
  if (active.preannotated && !active.timeOverlay.enabled && !active.scaleBar.enabled) {
    return active.crop.w === even(active.meta.width) && active.crop.h === even(active.meta.height)
      ? '沿用成片中的时间和标尺' : '请检查选区内是否保留了原时间和标尺';
  }
  return `原时间：${active.timeOverlay.enabled ? active.timeRegion ? '自动保留' : '待定位' : '关闭'} · 标尺：${active.scaleBar.enabled ? `${active.scaleBar.length} ${active.scaleBar.unit}` : '关闭'}`;
}
function syncTimeOverlay() {
  updateScaleLength();
  const t = active.timeOverlay;
  $('transparent-annotations').checked = active.transparentAnnotations;
  $('keep-time').checked = t.enabled;
  $('time-options').hidden = !t.enabled;
  $('time-position').value = t.position;
  const embedded = originalTimeVisible(active.crop,active.timeRegion);
  $('time-position').disabled = embedded;
  for (const id of ['time-size','time-size-value']) { $(id).value = t.widthPercent ?? 40; $(id).disabled = embedded; }
  $('time-size-reset').disabled = embedded;
  $('time-size-note').textContent = embedded ? '原时间已在选区内，原样保留；裁掉后可调整样式。' : '占裁剪画面宽度';
  $('detect-time').textContent = '重新识别';
  $('time-hint').textContent = active.timeRegion ? active.autoTimeState === 'missing' ? '未能重新定位，沿用上次时间条。' : '已自动保留右上角原时间。' : active.autoTimeState === 'missing' ? '未找到时间条，请换一帧后重新识别。' : '读取画面后自动保留右上角时间。';
  $('time-source-preview').hidden = !t.enabled || !!timeRegionError(active.timeRegion,active.meta);
  const s = active.scaleBar;
  $('keep-scale').checked = s.enabled; $('scale-options').hidden = !s.enabled;
  $('scale-auto-length').checked = s.autoLength;
  for (const [id,key] of [['scale-length','length'],['scale-unit','unit'],['scale-calibration','unitsPerPixel'],['scale-reference','referenceLength'],['scale-position','position']]) $(id).value = s[key] ?? '';
  $('scale-calibration-label').textContent = `每像素 / ${s.unit}`;
  $('scale-reference-label').textContent = `原标尺长度 / ${s.unit}`;
  $('scale-calibration-row').hidden = $('scale-measurement').hidden = $('scale-reference-controls').hidden = s.unit === 'px';
  $('detect-scale').hidden = s.unit === 'px';
  $('scale-reference-note').textContent = s.unit === 'px' ? '按像素显示' : !(s.unitsPerPixel>0) ? '待标定' : active.autoScaleState==='manual' ? '手动标定' : '已按原标尺标定';
  $('scale-source-preview').hidden = s.unit==='px' || !active.scaleReference?.w;
  $('measure-scale').textContent = calibrationMode ? '取消测量' : '测量原标尺';
  $('measure-scale').setAttribute('aria-pressed', String(calibrationMode));
  let scaleError = '';
  try { scaleBarLayout(active.crop,s); } catch (error) { scaleError = error.message; }
  $('scale-hint').textContent = calibrationMode ? '从原标尺横线的一端拖到另一端。' : scaleError ? (s.unitsPerPixel == null && s.unit !== 'px' ? '未识别到原标尺，请重新识别或手动测量。' : scaleError) : `${s.autoLength ? '已自动匹配，可直接修改长度。' : '手动长度；勾选自动匹配可恢复。'}${active.autoScaleState === 'missing' ? ' 本次识别未成功，沿用已有标定。' : ''}`;
  $('time-preview').hidden = !t.enabled && !s.enabled;
  $('annotation-preview').hidden = $('time-preview').hidden;
  $('annotation-status').textContent = annotationSummary();
  $('annotation-error').textContent = annotationError();
  $('export').disabled = busy || locationBusy || !locationReady || !!annotationError();
  $('export-next').disabled=$('export').disabled;
  drawTimePreview();
}
function scalePatch() {
  const layout = scaleBarLayout(active.crop,active.scaleBar);
  if (!layout) return null;
  const patch = document.createElement('canvas'); patch.width = layout.width; patch.height = layout.height;
  drawScaleBar(patch.getContext('2d'),layout,{transparent:active.transparentAnnotations});
  return {canvas:patch,layout};
}
function drawTimePreview() {
  if (!active?.meta) return;
  const source = video.hidden ? $('frame') : video;
  const expected = source===video ? (active.native ? active.nativeURL : active.proxy?.url) : active.frameURL;
  if (!expected || (source===video ? source.currentSrc||source.src : source.src)!==expected) return;
  const sw = source === video ? video.videoWidth : source.naturalWidth;
  const sh = source === video ? video.videoHeight : source.naturalHeight;
  if (!sw || !sh || (source === video && (video.readyState < 2 || video.seeking))) return;
  const c=active.crop,r=active.timeRegion,sx=sw/active.meta.width,sy=sh/active.meta.height;
  let stamp=null,timeLayout=null,patch=null;
  if (active.timeOverlay.enabled && !timeRegionError(r,active.meta)) {
    const strip=$('time-source-preview'), stripScale=Math.min(2,440/r.w,88/r.h);
    strip.width=Math.max(1,Math.round(r.w*stripScale));strip.height=Math.max(1,Math.round(r.h*stripScale));
    strip.getContext('2d').drawImage(source,r.x*sx,r.y*sy,r.w*sx,r.h*sy,0,0,strip.width,strip.height);
    if (!originalTimeVisible(c,r)) {
      timeLayout=timeOverlayLayout(c,r,active.timeOverlay.position,active.timeOverlay.widthPercent);
      stamp=document.createElement('canvas');stamp.width=Math.max(1,Math.round(r.w*sx));stamp.height=Math.max(1,Math.round(r.h*sy));
      const paint=stamp.getContext('2d',{willReadFrequently:true});
      paint.drawImage(source,r.x*sx,r.y*sy,r.w*sx,r.h*sy,0,0,stamp.width,stamp.height);
      if(active.transparentAnnotations || active.timeOverlay.color==='red')paint.putImageData(applyTimeMatte(paint.getImageData(0,0,stamp.width,stamp.height),{color:active.timeOverlay.color,transparent:active.transparentAnnotations}),0,0);
    }
  }
  const ref=active.scaleReference;
  if(active.scaleBar.enabled && ref?.w && active.scaleBar.unit!=='px'){
    const strip=$('scale-source-preview'),scale=Math.min(2,440/ref.w,88/ref.h);
    strip.width=Math.max(1,Math.round(ref.w*scale));strip.height=Math.max(1,Math.round(ref.h*scale));
    strip.getContext('2d').drawImage(source,ref.x*sx,ref.y*sy,ref.w*sx,ref.h*sy,0,0,strip.width,strip.height);
  }
  try { patch=scalePatch(); } catch { /* Invalid calibration is shown beside Export. */ }
  // Both views compose the same frame and source-pixel geometry as the export.
  const targets=[[$('time-preview'),440,240]];
  if(resultMode)targets.push([$('result-preview'),2048,2048]);
  const plan=enhancementEnabled() ? enhancementPlan(c) : null;
  let scene=null;
  if(plan?.amount && (resultMode || !$('time-preview').hidden)){
    // Bound preview work for large inputs. Actual encoding reads the original.
    const fit=Math.min(1,sx,sy,960/c.w,960/c.h);
    scene=document.createElement('canvas');
    scene.width=Math.max(1,Math.round(c.w*fit));scene.height=Math.max(1,Math.round(c.h*fit));
    const paint=scene.getContext('2d',{willReadFrequently:true});
    paint.drawImage(source,c.x*sx,c.y*sy,c.w*sx,c.h*sy,0,0,scene.width,scene.height);
    paint.putImageData(sharpenPreview(paint.getImageData(0,0,scene.width,scene.height),plan.amount),0,0);
  }
  for(const [preview,maxW,maxH] of targets){
    const scale=Math.min(plan?.factor || 1,maxW/c.w,maxH/c.h);
    const width=Math.max(1,Math.round(c.w*scale)),height=Math.max(1,Math.round(c.h*scale));
    if(preview.width!==width)preview.width=width;if(preview.height!==height)preview.height=height;
    const pc=preview.getContext('2d');pc.clearRect(0,0,width,height);pc.imageSmoothingEnabled=true;pc.imageSmoothingQuality='high';
    if(scene)pc.drawImage(scene,0,0,width,height);
    else pc.drawImage(source,c.x*sx,c.y*sy,c.w*sx,c.h*sy,0,0,width,height);
    if(stamp){const p=timeLayout;pc.drawImage(stamp,p.x/c.w*width,p.y/c.h*height,p.w/c.w*width,p.h/c.h*height);}
    if(patch){const p=patch.layout;pc.drawImage(patch.canvas,p.x/c.w*width,p.y/c.h*height,p.width/c.w*width,p.height/c.h*height);}
  }
}
async function detectOriginalTime(item, force = false) {
  if (!item?.meta || item !== active || !item.timeOverlay.enabled || (item.timeRegion && !force)) return false;
  const source = video.hidden ? $('frame') : video;
  const expectedURL = source === video ? (item.native ? item.nativeURL : item.proxy?.url) : item.frameURL;
  const ownsSource = () => active === item && expectedURL && (source === video ? source.currentSrc || source.src : source.src) === expectedURL;
  try {
    if (!ownsSource()) return false;
    if (source !== video) await source.decode();
    if (!ownsSource() || (source === video && source.readyState < 2)) return false;
    const sw = source === video ? source.videoWidth : source.naturalWidth, sh = source === video ? source.videoHeight : source.naturalHeight;
    if (!sw || !sh) return false;
    const sample = document.createElement('canvas'), ratio = Math.min(1,1600/sw);
    sample.width = Math.max(1,Math.round(sw*ratio)); sample.height = Math.max(1,Math.round(sh*ratio));
    const paint = sample.getContext('2d',{willReadFrequently:true}); paint.drawImage(source,0,0,sample.width,sample.height);
    const region = detectTimeRegion(paint.getImageData(0,0,sample.width,sample.height),item.meta);
    sample.width = sample.height = 0;
    if (!ownsSource()) return false;
    if (!region || timeRegionError(region,item.meta)) { item.autoTimeState = 'missing'; sync(); return false; }
    item.timeRegion = region; item.autoTimeState = 'found'; sync(); return true;
  } catch { if (active === item) { item.autoTimeState = 'missing'; sync(); } return false; }
}
async function detectOriginalScale(item, force = false) {
  if (!item?.meta || item !== active || !item.scaleBar.enabled || item.scaleBar.unit === 'px' || (item.scaleBar.unitsPerPixel > 0 && !force)) return false;
  const source = video.hidden ? $('frame') : video;
  const expectedURL = source === video ? (item.native ? item.nativeURL : item.proxy?.url) : item.frameURL;
  const ownsSource = () => active === item && expectedURL && (source === video ? source.currentSrc || source.src : source.src) === expectedURL;
  const unit = item.scaleBar.unit, referenceLength = item.scaleBar.referenceLength;
  try {
    if (!ownsSource()) return false;
    if (source !== video) await source.decode();
    if (!ownsSource() || item.scaleBar.unit !== unit || item.scaleBar.referenceLength !== referenceLength || (source === video && source.readyState < 2)) return false;
    const sw = source === video ? source.videoWidth : source.naturalWidth, sh = source === video ? source.videoHeight : source.naturalHeight;
    if (!sw || !sh) return false;
    const sample = document.createElement('canvas'), ratio = Math.min(1,2400/sw);
    sample.width = Math.max(1,Math.round(sw*ratio)); sample.height = Math.max(1,Math.round(sh*ratio));
    const paint = sample.getContext('2d',{willReadFrequently:true}); paint.drawImage(source,0,0,sample.width,sample.height);
    const ref = detectScaleReference(paint.getImageData(0,0,sample.width,sample.height),item.meta);
    sample.width = sample.height = 0;
    if (!ownsSource()) return false;
    if (!ref || ![ref.x,ref.y,ref.w,ref.h,ref.pixelLength].every(Number.isFinite) || ref.pixelLength < 2 || ref.pixelLength > ref.w || ref.x < 0 || ref.y < 0 || ref.w <= 0 || ref.h <= 0 || ref.x+ref.w > item.meta.width || ref.y+ref.h > item.meta.height) { item.autoScaleState = 'missing'; sync(); return false; }
    item.scaleBar.unitsPerPixel = calibrationFromReference(ref.pixelLength,referenceLength);
    item.scaleReference = ref; item.autoScaleState = 'found'; sync(); return true;
  } catch { if (active === item) { item.autoScaleState = 'missing'; sync(); } return false; }
}
$('keep-time').onchange = async () => { active.timeOverlay.enabled = $('keep-time').checked; sync(); if(active.timeOverlay.enabled&&!active.timeRegion)await task('正在定位原时间…',()=>detectOriginalTime(active)); };
$('detect-time').onclick = () => task('正在定位原时间…',()=>detectOriginalTime(active,true));
$('time-position').onchange = () => { active.timeOverlay.position = $('time-position').value; sync(); };
function setTimeSize(value) {
  if (!active?.meta || busy || originalTimeVisible(active.crop,active.timeRegion)) { sync(); return; }
  const percent = value === '' ? NaN : Number(value);
  if (Number.isFinite(percent) && percent >= 15 && percent <= 90) active.timeOverlay.widthPercent = Math.round(percent);
  sync();
}
$('time-size').oninput = () => setTimeSize($('time-size').value);
$('time-size-value').onchange = () => setTimeSize($('time-size-value').value);
$('time-size-reset').onclick = () => setTimeSize(40);
$('transparent-annotations').onchange = () => { active.transparentAnnotations = $('transparent-annotations').checked; sync(); };
$('frame').addEventListener('load', drawTimePreview);
video.addEventListener('loadeddata', drawTimePreview);
video.addEventListener('seeked', drawTimePreview);
$('keep-scale').onchange = async () => { active.scaleBar.enabled = $('keep-scale').checked; calibrationMode = false; sync(); if(active.scaleBar.enabled && !active.scaleBar.unitsPerPixel && active.scaleBar.unit !== 'px') await task('正在识别原标尺…',()=>detectOriginalScale(active)); };
$('scale-auto-length').onchange = () => { active.scaleBar.autoLength = $('scale-auto-length').checked; sync(); };
$('detect-scale').onclick = () => task('正在识别原标尺…',()=>detectOriginalScale(active,true));
$('scale-length').onchange = () => {
  const value = Number($('scale-length').value);
  if (Number.isSafeInteger(value) && value > 0) { active.scaleBar.length = value; active.scaleBar.autoLength = false; }
  else status('标尺长度请填写正整数。',true);
  sync();
};
$('scale-calibration').onchange = () => {
  const value=$('scale-calibration').value===''?null:Number($('scale-calibration').value);
  if(value!==null&&!(Number.isFinite(value)&&value>0)){status('每像素标定值须大于零。',true);sync();return;}
  active.scaleBar.unitsPerPixel=value;
  active.scaleReference = null; active.autoScaleState = 'manual'; sync();
};
$('scale-reference').onchange = () => {
  const value = Number($('scale-reference').value);
  if (Number.isFinite(value) && value > 0) {
    active.scaleBar.referenceLength = value;
    if (active.scaleReference) active.scaleBar.unitsPerPixel = calibrationFromReference(active.scaleReference.pixelLength,value);
  } else status('请输入原标尺的实际长度。',true);
  sync();
};
$('scale-unit').onchange = () => {
  const s = active.scaleBar, next = $('scale-unit').value, toMicrometres = {'µm':1,nm:.001,mm:1000};
  if (s.unit !== 'px' && next !== 'px') {
    const ratio = toMicrometres[s.unit] / toMicrometres[next];
    for (const key of ['length','unitsPerPixel','referenceLength']) if (s[key] != null) s[key] *= ratio;
  } else {
    // A px detour must not turn a 50 µm reference into 50 mm on return.
    if (s.unit === 'px' && next !== 'px') s.referenceLength *= toMicrometres[s.referenceUnit ?? 'µm'] / toMicrometres[next];
    if (s.unit !== 'px') s.referenceUnit = s.unit;
    s.unitsPerPixel = null; active.scaleReference = null; active.autoScaleState = 'idle';
  }
  if (next !== 'px') s.referenceUnit = next;
  s.unit = next; calibrationMode = false; sync();
};
$('scale-position').onchange = () => { active.scaleBar.position = $('scale-position').value; sync(); };
$('measure-scale').onclick = () => {
  if (!(active.scaleBar.referenceLength > 0)) { status('请填写原标尺标注的实际长度。',true); return; }
  stopPlayback(); dragging = null; calibrationMode = !calibrationMode; moveMode = false; panMode = false;
  if (calibrationMode) { setViewMode(false); calibrationMode=true; active.view = {zoom:1,x:0,y:0}; resize(); }
  updatePanMode(); sync();
};
function cancelSelection() {
  if (dragging?.mode === 'new') active[dragging.key] = dragging.previous;
  dragging = null;
}
function expandWorkspace(expanded) {
  document.querySelector('.workspace').classList.toggle('expanded', expanded);
  $('expand-workspace').setAttribute('aria-expanded', String(expanded));
  $('expand-workspace').textContent = expanded ? '收起' : '展开';
  dragging = null;
  requestAnimationFrame(resize);
}
$('expand-workspace').onclick = () => expandWorkspace($('expand-workspace').getAttribute('aria-expanded') !== 'true');
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && (dragging || moveMode || panMode || calibrationMode) && !document.querySelector('dialog[open]')) {
    cancelSelection(); calibrationMode = false; moveMode = false; panMode = false; updatePanMode(); sync(); return;
  }
  if (e.key === 'Escape' && $('expand-workspace').getAttribute('aria-expanded') === 'true' && !document.querySelector('dialog[open]')) {
    expandWorkspace(false); $('expand-workspace').focus();
  }
});
function currentView() {
  if(!active)return null;
  return resultMode ? (active.resultView ||= {zoom:1,x:0,y:0}) : active.view;
}
function setViewMode(result) {
  resultMode=!!result;dragging=null;calibrationMode=false;moveMode=false;panMode=false;spacePan=false;
  $('viewer').classList.toggle('result-mode',resultMode);
  $('view-original').setAttribute('aria-pressed',String(!resultMode));$('view-result').setAttribute('aria-pressed',String(resultMode));
  $('result-stage').hidden=!resultMode||!active?.meta;
  $('move-mode').hidden=$('pan-mode').hidden=resultMode;
  updatePanMode();resize();drawTimePreview();
}
$('view-original').onclick=()=>setViewMode(false);$('view-result').onclick=()=>setViewMode(true);
function resize() {
  if (!active?.view) return;
  const area=$('viewer'),ratio=resultMode?active.crop.w/active.crop.h:active.meta.width/active.meta.height,view=currentView();
  area.style.setProperty('--video-ratio',ratio);
  const w=Math.max(1,Math.min(area.clientWidth-16,(area.clientHeight-16)*ratio)),h=w/ratio;
  if(view.fitWidth){view.x*=w/view.fitWidth;view.y*=w/view.fitWidth;}view.fitWidth=w;
  const maxX=Math.max(0,(w*view.zoom-area.clientWidth)/2+8),maxY=Math.max(0,(h*view.zoom-area.clientHeight)/2+8);
  view.x=clamp(view.x,-maxX,maxX);view.y=clamp(view.y,-maxY,maxY);
  const stage=$(resultMode?'result-stage':'media-stage');
  stage.style.width=`${w}px`;stage.style.height=`${h}px`;stage.style.transform=`translate(${view.x}px, ${view.y}px) scale(${view.zoom})`;
  const cw=Math.round(area.clientWidth*devicePixelRatio),ch=Math.round(area.clientHeight*devicePixelRatio);
  if(canvas.width!==cw)canvas.width=cw;if(canvas.height!==ch)canvas.height=ch;
  $('zoom').value=view.zoom;$('zoom-value').textContent=`${Number(view.zoom.toFixed(2))}×`;
  $('zoom-out').disabled=view.zoom<=1;$('zoom-in').disabled=view.zoom>=8;
  drawCrop();
}
new ResizeObserver(resize).observe($('viewer'));
function zoomTo(value, clientX, clientY) {
  if (busy || !active?.view) return;
  const rect = $('viewer').getBoundingClientRect(), view = currentView(), next = clamp(value, 1, 8);
  const x = clientX == null ? 0 : clientX - (rect.left + rect.width / 2), y = clientY == null ? 0 : clientY - (rect.top + rect.height / 2);
  view.x = x - (x - view.x) * next / view.zoom; view.y = y - (y - view.y) * next / view.zoom;
  view.zoom = next; dragging = null; resize();
}
function updatePanMode() {
  canvas.style.cursor = !moveMode && !panMode && !spacePan ? 'crosshair' : '';
  $('move-mode').setAttribute('aria-pressed', String(moveMode));
  $('pan-mode').setAttribute('aria-pressed', String(panMode));
  canvas.classList.toggle('pan-ready', panMode || spacePan);
  canvas.classList.toggle('panning', dragging?.mode === 'pan');
}
$('move-mode').onclick = () => { stopPlayback(); dragging = null; calibrationMode = false; moveMode = !moveMode; if (moveMode) panMode = false; updatePanMode(); sync(); };
$('zoom').oninput = () => zoomTo(Number($('zoom').value));
$('zoom-in').onclick = () => zoomTo(currentView().zoom * 1.25);
$('zoom-out').onclick = () => zoomTo(currentView().zoom / 1.25);
$('zoom-reset').onclick = () => { active[resultMode?'resultView':'view'] = { zoom:1, x:0, y:0 }; dragging = null; resize(); };
$('pan-mode').onclick = () => { panMode = !panMode; if (panMode) moveMode = false; updatePanMode(); };
$('viewer').addEventListener('wheel', e => {
  if (busy || !active?.view || e.ctrlKey || e.metaKey) return;
  e.preventDefault(); zoomTo(currentView().zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15), e.clientX, e.clientY);
}, { passive:false });
document.addEventListener('keydown', e => {
  if (e.code !== 'Space' || !active?.view || busy || e.target.closest('input,textarea,select,button,a,[contenteditable]')) return;
  e.preventDefault(); spacePan = true; updatePanMode();
});
document.addEventListener('keyup', e => { if (e.code === 'Space') { spacePan = false; updatePanMode(); } });
window.addEventListener('blur', () => { spacePan = false; cancelSelection(); updatePanMode(); sync(); });
const resultStage=$('result-stage');
resultStage.onpointerdown=e=>{if(busy||!resultMode||!active?.meta||!e.isPrimary||![0,1].includes(e.button))return;const view=currentView();dragging={mode:'result-pan',x:view.x,y:view.y,startX:e.clientX,startY:e.clientY};resultStage.setPointerCapture(e.pointerId);resultStage.style.cursor='grabbing';e.preventDefault();};
resultStage.onpointermove=e=>{if(busy||dragging?.mode!=='result-pan')return;const view=currentView();view.x=dragging.x+e.clientX-dragging.startX;view.y=dragging.y+e.clientY-dragging.startY;resize();};
resultStage.onpointerup=resultStage.onpointercancel=resultStage.onlostpointercapture=()=>{dragging=null;resultStage.style.cursor='grab';};
function drawCrop() {
  if (!active?.meta || canvas.hidden || resultMode) return;
  const c = active.crop, m = active.meta, box = $('media-stage').getBoundingClientRect(), overlay = canvas.getBoundingClientRect(), unit=devicePixelRatio;
  if (calibrationMode) {
    ctx.clearRect(0,0,canvas.width,canvas.height);
    if (dragging?.mode === 'calibration' && dragging.end) {
      const project = p => [(box.left-overlay.left+p.x/m.width*box.width)*unit,(box.top-overlay.top+p.y/m.height*box.height)*unit];
      const a=project(dragging.start),b=project(dragging.end);
      ctx.strokeStyle='#73e5b1';ctx.lineWidth=2*unit;ctx.beginPath();ctx.moveTo(...a);ctx.lineTo(...b);ctx.stroke();
      ctx.fillStyle='#73e5b1'; for (const p of [a,b]) ctx.fillRect(p[0]-4*unit,p[1]-4*unit,8*unit,8*unit);
    }
    return;
  }
  if (!c) { ctx.clearRect(0,0,canvas.width,canvas.height); return; }
  const sx = box.width / m.width * unit, sy = box.height / m.height * unit, ox = (box.left - overlay.left) * unit, oy = (box.top - overlay.top) * unit;
  const x = ox+c.x*sx, y = oy+c.y*sy, w = c.w*sx, h = c.h*sy;
  ctx.clearRect(0,0,canvas.width,canvas.height); ctx.fillStyle='#0009'; ctx.fillRect(0,0,canvas.width,canvas.height); ctx.clearRect(x,y,w,h);
  ctx.strokeStyle='#bca5ff'; ctx.lineWidth=1.5*unit; ctx.strokeRect(x,y,w,h);
  ctx.strokeStyle='#ffffff36'; ctx.lineWidth=unit*.6;
  for(let i=1;i<=2;i++){ctx.beginPath();ctx.moveTo(x+w*i/3,y);ctx.lineTo(x+w*i/3,y+h);ctx.moveTo(x,y+h*i/3);ctx.lineTo(x+w,y+h*i/3);ctx.stroke();}
  ctx.fillStyle='#ede4ff'; for(const [i,[px,py]] of handles(c).entries()){const size=(i%2?8:10)*unit;ctx.fillRect(ox+px*sx-size/2,oy+py*sy-size/2,size,size);}
}
function handles(c){return [[c.x,c.y],[c.x+c.w/2,c.y],[c.x+c.w,c.y],[c.x+c.w,c.y+c.h/2],[c.x+c.w,c.y+c.h],[c.x+c.w/2,c.y+c.h],[c.x,c.y+c.h],[c.x,c.y+c.h/2]];}
function cropHandleAt(c, meta, rect, clientX, clientY) {
  // Test the whole visible handle, including the part outside the video edge.
  // CSS-pixel targets stay equally easy to grab at every zoom level.
  let hit = -1, nearest = Infinity;
  handles(c).forEach(([x,y], i) => {
    const dx = clientX - (rect.left + x / meta.width * rect.width);
    const dy = clientY - (rect.top + y / meta.height * rect.height);
    const distance = dx * dx + dy * dy;
    if (Math.abs(dx) <= 14 && Math.abs(dy) <= 14 && distance < nearest) {
      hit = i; nearest = distance;
    }
  });
  return hit;
}
function normalizedCrop(c) {
  const m=active.meta;
  const w=clamp(even(c.w),2,even(m.width)), h=clamp(even(c.h),2,even(m.height));
  return {x:clamp(even(c.x),0,even(m.width-w)),y:clamp(even(c.y),0,even(m.height-h)),w,h};
}
function aspectRatio(){return active.aspect==='original'?active.meta.width/active.meta.height:active.aspect==='free'?0:Number(active.aspect);}
function position(e){const rect=$('media-stage').getBoundingClientRect();return {x:clamp((e.clientX-rect.left)/rect.width*active.meta.width,0,active.meta.width),y:clamp((e.clientY-rect.top)/rect.height*active.meta.height,0,active.meta.height)};}
canvas.onpointerdown=e=>{
  if(busy||!active?.meta||!e.isPrimary||![0,1].includes(e.button))return; stopPlayback();
  if(panMode||spacePan||e.button===1){dragging={mode:'pan',startX:e.clientX,startY:e.clientY,x:active.view.x,y:active.view.y};canvas.setPointerCapture(e.pointerId);e.preventDefault();updatePanMode();return;}
  const rect=$('media-stage').getBoundingClientRect();
  if(calibrationMode){if(e.clientX<rect.left||e.clientX>rect.right||e.clientY<rect.top||e.clientY>rect.bottom)return;dragging={mode:'calibration',start:position(e),end:null};canvas.setPointerCapture(e.pointerId);e.preventDefault();return;}
  const key='crop',p=position(e),c=active.crop;
  const handle=active[key]?cropHandleAt(c,active.meta,rect,e.clientX,e.clientY):-1;
  if(handle<0&&(e.clientX<rect.left||e.clientX>rect.right||e.clientY<rect.top||e.clientY>rect.bottom))return;
  const inside=p.x>=c.x&&p.x<=c.x+c.w&&p.y>=c.y&&p.y<=c.y+c.h;
  dragging={key,previous:active[key]?{...active[key]}:null,start:p,crop:{...c},handle,mode:handle>=0?'resize':moveMode&&inside?'move':'new'};canvas.setPointerCapture(e.pointerId);e.preventDefault();
};
canvas.onpointermove=e=>{
  if(busy||!active?.meta)return;
  if(!dragging){
    if(calibrationMode&&!panMode&&!spacePan){canvas.style.cursor='crosshair';return;}
    if(panMode||spacePan){canvas.style.cursor='';return;}
    const rect=$('media-stage').getBoundingClientRect(),c=active.crop;
    if(!c){canvas.style.cursor='crosshair';return;}
    const handle=cropHandleAt(c,active.meta,rect,e.clientX,e.clientY),p=position(e);
    const inside=e.clientX>=rect.left&&e.clientX<=rect.right&&e.clientY>=rect.top&&e.clientY<=rect.bottom&&p.x>=c.x&&p.x<=c.x+c.w&&p.y>=c.y&&p.y<=c.y+c.h;
    canvas.style.cursor=handle>=0?['nwse-resize','ns-resize','nesw-resize','ew-resize','nwse-resize','ns-resize','nesw-resize','ew-resize'][handle]:moveMode&&inside?'move':'crosshair';
    return;
  }
  if(dragging.mode==='pan'){active.view.x=dragging.x+e.clientX-dragging.startX;active.view.y=dragging.y+e.clientY-dragging.startY;resize();return;}
  if(dragging.mode==='calibration'){dragging.end=position(e);drawCrop();return;}
  const p=position(e),d=dragging,c=d.crop,m=active.meta;
  if(d.mode==='move'){active[d.key]=normalizedCrop({...c,x:c.x+p.x-d.start.x,y:c.y+p.y-d.start.y});sync();return;}
  let left=c.x,right=c.x+c.w,top=c.y,bottom=c.y+c.h;
  if(d.mode==='new'){
    const rect=$('media-stage').getBoundingClientRect();
    // A click or tiny jitter must not replace the existing crop.
    if(Math.abs(p.x-d.start.x)*rect.width/m.width<4||Math.abs(p.y-d.start.y)*rect.height/m.height<4)return;
    d.changed=true;left=d.start.x;right=p.x;top=d.start.y;bottom=p.y;
  }
  else{if([0,6,7].includes(d.handle))left=p.x;if([2,3,4].includes(d.handle))right=p.x;if([0,1,2].includes(d.handle))top=p.y;if([4,5,6].includes(d.handle))bottom=p.y;}
  let x=Math.min(left,right),y=Math.min(top,bottom),w=Math.abs(right-left),h=Math.abs(bottom-top);const ratio=d.key==='crop'?aspectRatio():0;
  if(ratio){if(w/h>ratio)w=h*ratio;else h=w/ratio;if(d.mode==='resize'){if([0,6,7].includes(d.handle))x=c.x+c.w-w;if([0,1,2].includes(d.handle))y=c.y+c.h-h;}else{if(p.x<d.start.x)x=d.start.x-w;if(p.y<d.start.y)y=d.start.y-h;}}
  d.changed=true;active[d.key]=normalizedCrop({x,y,w:Math.min(w,m.width-x),h:Math.min(h,m.height-y)});sync();
};
canvas.onpointerup=()=>{
  if(dragging?.mode==='calibration'&&dragging.end){
    const distance=Math.hypot(dragging.end.x-dragging.start.x,dragging.end.y-dragging.start.y);
    if(distance>=2){try{active.scaleBar.unitsPerPixel=calibrationFromReference(distance,active.scaleBar.referenceLength);active.scaleReference={pixelLength:distance};active.autoScaleState='manual';calibrationMode=false;status('标尺已标定');}catch(error){status(error.message,true);}}
  }
  dragging=null;updatePanMode();sync();
};
canvas.onpointercancel=canvas.onlostpointercapture=()=>{cancelSelection();updatePanMode();sync();};
canvas.onpointerleave=()=>{if(!dragging)updatePanMode();};
canvas.onkeydown=e=>{if(!active?.meta||busy||calibrationMode)return;const c=active.crop;if(!c)return;const delta=e.shiftKey?10:2;const changes={ArrowLeft:[-delta,0],ArrowRight:[delta,0],ArrowUp:[0,-delta],ArrowDown:[0,delta]};if(changes[e.key]){e.preventDefault();const [x,y]=changes[e.key];active.crop=normalizedCrop({...c,x:c.x+x,y:c.y+y});sync();}};
for(const key of ['x','y','w','h'])$('crop-'+key).onchange=()=>{
  const value=Number($('crop-'+key).value);if(!Number.isFinite(value)){sync();return;}
  const c={...active.crop,[key]:value},ratio=aspectRatio();if(ratio&&key==='w')c.h=c.w/ratio;if(ratio&&key==='h')c.w=c.h*ratio;active.crop=normalizedCrop(c);sync();
};
$('crop-side').onchange=()=>{
  const value=Number($('crop-side').value);if(!Number.isFinite(value)){sync();return;}
  const side=clamp(even(value),2,even(Math.min(active.meta.width,active.meta.height)));
  active.crop=normalizedCrop({...active.crop,w:side,h:side});sync();
};
$('aspect').onchange=()=>{active.aspect=$('aspect').value;const ratio=aspectRatio();if(ratio){let w=active.crop.w,h=w/ratio;if(h>active.meta.height){h=active.meta.height;w=h*ratio;}active.crop=normalizedCrop({...active.crop,w,h});}sync();};
$('reset-crop').onclick=()=>{active.aspect='free';$('aspect').value='free';active.crop={x:0,y:0,w:even(active.meta.width),h:even(active.meta.height)};calibrationMode=false;moveMode=false;panMode=false;updatePanMode();sync();};
function setTime(which,value){
  if(!Number.isFinite(value)){sync();return;}const gap=Math.min(1/active.meta.fps,active.meta.duration);
  if(which==='start')active.start=clamp(value,0,active.end-gap);else active.end=clamp(value,active.start+gap,active.meta.duration);stopPlayback();sync();
}
for(const key of ['start','end']){$(key).onchange=()=>setTime(key,Number($(key).value));$(key+'-range').oninput=()=>setTime(key,Number($(key+'-range').value));}
$('reset-time').onclick=()=>{stopPlayback();active.start=0;active.end=active.meta.duration;sync();};
$('set-start').onclick=()=>setTime('start',active.current);$('set-end').onclick=()=>setTime('end',active.current);
async function seek(seconds){
  if(busy||!active?.meta)return;stopPlayback();active.current=clamp(seconds,0,Math.max(0,active.meta.duration-1/active.meta.fps));sync();
  if(active.native){clipOffset=0;showVideo();video.currentTime=active.current;}
  else if(active.proxy && active.current>=active.proxy.start && active.current<active.proxy.end){if(video.src!==active.proxy.url)await nativeVideo(active.proxy.url);clipOffset=active.proxy.start;showVideo();video.currentTime=active.current-clipOffset;}
  else await task('读取视频帧…',()=>frameAt(active.current));
}
$('seek').oninput=()=>{if(active){stopPlayback();active.current=Number($('seek').value);sync();if(active.native)video.currentTime=active.current;}};
$('seek').onchange=()=>seek(Number($('seek').value));$('previous').onclick=()=>seek(active.current-1/active.meta.fps);$('next').onclick=()=>seek(active.current+1/active.meta.fps);
$('play').onclick=async()=>{
  if(previewPlaying || (!video.paused&&!video.hidden)){stopPlayback();return;}if(!active?.meta)return;
  if(active.raw){
    if(active.current<active.start||active.current>=active.end-1/active.meta.fps)active.current=active.start;
    playRaw();return;
  }
  if(!active.native && !(active.proxy&&active.proxy.start<=active.start&&active.proxy.end>=active.end)){
    const ok=await task('正在生成选定片段的播放预览…',async()=>{
      const path=await mount(active);processingDuration=active.end-active.start;progress('生成播放预览…',0);
      await exec(['-ss',String(active.start),'-i',path,'-t',String(processingDuration),'-map','0:v:0','-map','0:a:0?','-c:a','aac','-vf',`scale='min(720,iw)':-2,setsar=1,fps=${Math.min(15,active.meta.fps)}`,'-c:v','libx264','-preset','ultrafast','-crf','28','-pix_fmt','yuv420p','-threads','1','-movflags','+faststart','/preview.mp4']);
      const data=await engine.readFile('/preview.mp4');await removeTemp('/preview.mp4');if(active.proxy)URL.revokeObjectURL(active.proxy.url);
      active.proxy={start:active.start,end:active.end,url:URL.createObjectURL(new Blob([data],{type:'video/mp4'}))};
      if(!await nativeVideo(active.proxy.url))throw new Error('播放预览无法打开');status('');
    });if(!ok)return;
  }
  if(!active.native&&video.src!==active.proxy.url)await nativeVideo(active.proxy.url);
  clipOffset=active.native?0:active.proxy.start;showVideo();
  if(active.current<active.start||active.current>=active.end-1/active.meta.fps)active.current=active.start;
  video.currentTime=active.current-clipOffset;previewPlaying=true;video.play().catch(e=>status('请再次点击播放：'+e.message,true));
};
video.ontimeupdate=()=>{if(!active?.meta||video.hidden||busy||!previewPlaying)return;active.current=clamp(video.currentTime+clipOffset,0,active.meta.duration);if(active.current>=active.end){video.pause();active.current=active.end;}sync();};
function animateComposition(){if(video.paused||video.hidden||!previewPlaying)return;drawTimePreview();if(compositionCallback!==null)return;const tick=()=>{compositionCallback=null;animateComposition();};compositionCallback=video.requestVideoFrameCallback?video.requestVideoFrameCallback(tick):requestAnimationFrame(tick);}
video.onplay=()=>{if(!video.hidden){$('play').textContent='Ⅱ';animateComposition();}};video.onpause=video.onended=()=>{if(active?.raw&&video.hidden)return;$('play').textContent='▶';previewPlaying=false;};
$('format').onchange=()=>{
  const lossless=$('format').value==='avi';
  $('quality-label').hidden=lossless;
  $('export-note').textContent=lossless?'无损文件较大，建议用 VLC 播放。':'';
  captureExportSettings();updateOutputSize();rememberEdits();
  if(!busy)drawTimePreview();
};
$('quality').onchange=()=>{
  captureExportSettings();updateOutputSize();rememberEdits();
  if(active?.meta && enhancementEnabled() && !resultMode)setViewMode(true);
  else drawTimePreview();
};
$('ppt').onchange=$('audio').onchange=()=>{captureExportSettings();rememberEdits();};
function outputLocation(note) {
  $('output-folder').textContent = outputFolder ? `${folderRemembered ? '已记住' : '本次保存'}：${outputFolder.name}${outputPermission === 'granted' ? ' · 自动保存' : ' · 待允许访问'}` : '浏览器下载';
  $('choose-output').textContent = outputFolder ? '更换文件夹' : '选择文件夹';
  $('grant-output').hidden = !outputFolder || outputPermission === 'granted';
  $('clear-output').hidden = !outputFolder;
  $('save-again').hidden = !lastExport || !outputFolder || lastExport.saved;
  $('folder-note').textContent = note || (outputFolder && !folderRemembered ? '仅本次记住，重开后重选。' : canChooseFolder ? '自动记住文件夹；同名文件编号。' : '文件夹保存需使用 Chrome / Edge。');
  controls();
}
async function restoreOutputLocation() {
  let note;
  try {
    if (canChooseFolder) {
      const remembered = await folderSetting('get');
      outputFolder = remembered?.kind === 'directory' && typeof remembered.queryPermission === 'function' ? remembered : null;
      if (outputFolder) outputPermission = await outputFolder.queryPermission({ mode:'readwrite' });
    }
  } catch { note = '未能恢复上次保存位置，请重新选择文件夹。'; }
  finally { locationReady = true; outputLocation(note); }
}
$('choose-output').onclick = async () => {
  if (busy || locationBusy || !locationReady || !canChooseFolder) return;
  locationBusy = true; stopPlayback(); controls();
  try {
    const folder = await window.showDirectoryPicker({ id:'framecut-output', mode:'readwrite' });
    outputFolder = folder; outputPermission = await folder.queryPermission({ mode:'readwrite' });
    if (lastExport) lastExport.saved = false;
    try { await folderSetting('set', folder); folderRemembered = true; }
    catch { folderRemembered = false; }
    outputLocation();
  } catch (error) { if (error.name !== 'AbortError') status('无法选择保存文件夹，请在电脑上的 Chrome / Edge 打开网页后重试。', true); }
  finally { locationBusy = false; controls(); }
};
async function ensureOutputAccess() {
  if (!outputFolder) return true;
  try {
    outputPermission = await outputFolder.queryPermission({ mode:'readwrite' });
    if (outputPermission !== 'granted') outputPermission = await outputFolder.requestPermission({ mode:'readwrite' });
  } catch { outputPermission = 'prompt'; }
  outputLocation();
  if (outputPermission !== 'granted') status('请允许保存到已记住的文件夹；也可更换文件夹或恢复普通下载。', true);
  return outputPermission === 'granted';
}
$('grant-output').onclick = async () => {
  if (busy || locationBusy) return;
  locationBusy = true; controls();
  try { if (await ensureOutputAccess()) status('已允许保存'); }
  finally { locationBusy = false; controls(); }
};
$('clear-output').onclick = async () => {
  if (busy || locationBusy) return;
  locationBusy = true; controls();
  try { await folderSetting('set', null); outputFolder = null; outputPermission = 'prompt'; outputLocation(); }
  catch { status('未能清除保存位置，请稍后重试。', true); }
  finally { locationBusy = false; controls(); }
};
async function saveCompletedExport() {
  savingFile = true; controls(); setPhase('save');progress('正在保存到所选文件夹…');
  try {
    const savedName = await writeToFolder(outputFolder, lastExport.name, lastExport.blob);
    lastExport.saved = true;markExport('saved');
    $('result-title').textContent = '已保存到文件夹';
    $('result-info').textContent = `${outputFolder.name} / ${savedName} · ${humanSize(lastExport.blob.size)}`;
    $('result-note').textContent = lastExport.annotations + ' · 同名文件自动编号。';
    $('download').textContent = '另存一份';
    status(`已保存到「${outputFolder.name}」：${savedName}`);
    return true;
  } catch (error) {
    // Keep the encoded Blob even if createWritable, write, or close fails.
    lastExport.saved = false;markExport('unsaved');
    $('result-title').textContent = '已生成，尚未保存';
    $('result-note').textContent = '请重试保存或普通下载。';
    $('download').textContent = '普通下载';
    try { outputPermission = await outputFolder.queryPermission({ mode:'readwrite' }); } catch { outputPermission = 'prompt'; }
    showTaskError(error,'save',()=>$('save-again').click());
    return false;
  } finally { savingFile = false; outputLocation(); }
}
async function advanceAfterExport(item, requested) {
  if(!requested || active!==item)return;
  if(lastExport?.itemId===item.id)lastExport.advance=false;
  const next=files[files.indexOf(item)+1];if(next)await selectFile(next);
}
$('save-again').onclick = async () => {
  if (busy || locationBusy || !lastExport || !outputFolder) return;
  const result=lastExport,item=files.find(f=>f.id===result.itemId);let saved=false;
  await task('正在准备保存…', async () => { if (await ensureOutputAccess()) { checkCancelled(); saved=await saveCompletedExport(); } },{phase:'save',retry:()=>$('save-again').click()});
  if(saved)await advanceAfterExport(item,result.advance);
};
$('download').onclick=()=>{
  if(!lastExport)return;
  if(!lastExport.saved){markExport('downloaded');$('result-title').textContent='已发起下载';$('result-note').textContent=lastExport.annotations+' · 请在浏览器下载列表中确认完成。';}
  if(!busy)advanceAfterExport(files.find(f=>f.id===lastExport.itemId),lastExport.advance);
};
restoreOutputLocation();loadDraft();
async function exportVideo(advance=false){
  if(!active?.meta||busy||locationBusy||!locationReady)return;
  const invalid = annotationError(); if (invalid) { status(invalid,true); return; }
  captureExportSettings();rememberEdits();
  const item=active;let completed=false;
  await task('正在准备导出…',async()=>{
    // Ask while the export click still supplies user activation, before encoding.
    if (!await ensureOutputAccess()) return;
    checkCancelled();setWorkflow(item,'exporting');
    const path=await mount(active),format=$('format').value,c={...active.crop},duration=active.end-active.start;
    if(!(duration>0&&c.w>=2&&c.h>=2&&c.x+c.w<=active.meta.width&&c.y+c.h<=active.meta.height))throw new Error('裁剪参数无效');
    const patch=scalePatch(), enhance=enhancementEnabled();
    const rate=$('ppt').checked ? presentationRate() : 0;
    const annotations=annotationSummary() + (enhance ? ' · 自动增强（展示用）' : '') + (rate ? ` · PPT 兼容 ${rate} fps` : '');
    const out=`/output.${format}`,name=`${active.file.name.replace(/\.[^.]+$/,'')}_crop_${c.w}x${c.h}_${active.start.toFixed(3)}-${active.end.toFixed(3)}${active.timeOverlay.enabled?'_time':''}${patch?'_scale':''}${enhance?'_enhanced':''}.${format}`;
    processingDuration=duration;if(operation)operation.totalFrames=Math.ceil(duration*(rate || active.meta.fps));
    setPhase('prepare');progress('正在准备编码…');
    const args=['-stats','-stats_period','0.5','-ss',active.start.toFixed(6),'-i',path];
    if(patch){
      const png=await new Promise(resolve=>patch.canvas.toBlob(resolve,'image/png'));
      if(!png)throw new Error('标尺图片生成失败');
      await engine.writeFile('/scale.png',new Uint8Array(await png.arrayBuffer()));
      args.push('-i','/scale.png');
    }
    args.push('-t',duration.toFixed(6));
    args.push(...videoFilterArgs(c, {...active.timeOverlay, region:active.timeRegion, meta:active.meta, transparent:active.transparentAnnotations},patch?.layout,enhance,rate));
    if($('audio').checked&&active.meta.audio)args.push('-map','0:a:0?');else args.push('-an');
    if(format==='mp4'){
      args.push('-c:v','libx264','-preset',enhance||rate?'veryfast':'fast','-crf',enhance?'12':$('quality').value,'-pix_fmt','yuv420p','-c:a','aac','-b:a','192k','-movflags','+faststart');
      // Avoid multi-second reorder delays on Windows without retiming audio.
      if(rate)args.push('-bf','0','-g',String(rate),'-sc_threshold','0');
    } else args.push('-c:v','ffv1','-level','3','-c:a','pcm_s16le');
    args.push('-threads','1',out);
    try{
      setPhase('encode');progress('正在编码视频…',0);await exec(args);setPhase('package');progress('正在整理导出文件…');const data=await engine.readFile(out);if(!data.length)throw new Error('导出文件为空');
      const blob=new Blob([data],{type:format==='mp4'?'video/mp4':'video/x-msvideo'});
      lastExport={blob,name,saved:false,annotations,itemId:item.id,signature:editSignature(item),advance:advance===true};markExport('unsaved');
      if(resultURL)URL.revokeObjectURL(resultURL);resultURL=URL.createObjectURL(blob);
      $('download').href=resultURL;$('download').download=name;$('result-info').textContent=`${name} · ${humanSize(data.length)}`;$('result').hidden=false;
      $('result-title').textContent='导出完成';$('download').textContent='下载视频';$('result-note').textContent=annotations;outputLocation();
      if(outputFolder)completed=await saveCompletedExport();
      else{status('');$('download').click();completed=true;}
    }finally{await removeTemp(out);await removeTemp('/scale.png');}
  },{kind:'export',phase:'prepare',item,retry:()=>{if(active===item)exportVideo(advance===true);}});
  if(completed)await advanceAfterExport(item,advance===true);
}
$('export').onclick=()=>exportVideo();
$('export-next').onclick=()=>exportVideo(true);
// The same controls stay mounted across tabs so edits, focus and export state survive layout changes.
function setupWorkspace() {
  const tabs = [...document.querySelectorAll('.inspector-tabs [role="tab"]')];
  if (!tabs.length) return;
  const panels = document.querySelector('.panels');
  const workspace = document.querySelector('.workspace');
  const editor = document.querySelector('.editor');
  const shortWindow = matchMedia('(max-height: 520px)');
  const output = $('panel-output');
  const outputTab = $('tab-output');

  function selectTab(next) {
    for (const tab of tabs) {
      const selected = tab === next;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      const panel = $(tab.getAttribute('aria-controls'));
      panel.hidden = !selected && (panel !== output || shortWindow.matches);
    }
    panels.scrollTop = 0;
  }
  // Only short windows need a separate tab for export options. Keep the same inputs.
  function fitSettings() {
    const compact = shortWindow.matches;
    const selected = tabs.find(tab => tab.getAttribute('aria-selected') === 'true');
    outputTab.hidden = !compact;
    if (compact) {
      panels.append(output);
      output.setAttribute('role','tabpanel');
      output.setAttribute('aria-labelledby',outputTab.id);
    } else {
      document.querySelector('.export-section').prepend(output);
      output.removeAttribute('role');
      output.removeAttribute('aria-labelledby');
    }
    selectTab(selected.hidden ? tabs[0] : selected);
  }
  shortWindow.addEventListener('change', fitSettings);
  fitSettings();
  tabs.forEach(tab => {
    tab.onclick = () => selectTab(tab);
    tab.onkeydown = event => {
      const visible = tabs.filter(t => !t.hidden);
      const i = visible.indexOf(tab);
      const index = {ArrowRight:i+1, ArrowLeft:i-1, Home:0, End:visible.length-1}[event.key];
      if (index == null) return;
      event.preventDefault();
      const next = visible[(index + visible.length) % visible.length];
      selectTab(next);
      next.focus();
    };
  });

  const drawers = ['library','settings'];
  function drawer(name = '') {
    for (const id of drawers) {
      workspace.classList.toggle('show-' + id, id === name);
      $(id + '-toggle').setAttribute('aria-expanded', String(id === name));
      $(id).inert = !!name && id !== name;
    }
    $('settings-toggle').textContent = name === 'settings' ? '返回视频' : '设置与导出';
    $('library-toggle').textContent = name === 'library' ? '收起' : '素材';
    editor.inert = !!name;
    $('close-drawer').hidden = !name;
    if (name === 'library') $('file-list').querySelector('.active')?.scrollIntoView({block:'nearest'});
  }
  for (const id of drawers) {
    const button = $(id + '-toggle');
    button.onclick = () => drawer(button.getAttribute('aria-expanded') === 'true' ? '' : id);
  }
  $('close-drawer').onclick = () => drawer();
  for (const id of ['file-input','folder-input','plan-input']) {
    $(id).addEventListener('change', () => drawer());
  }
  $('file-list').addEventListener('click', e => { if (e.target.closest('.file-item')) drawer(); });
  for (const id of ['export','export-next','measure-scale']) $(id).addEventListener('click', () => drawer());
  $('dismiss-result').onclick = () => { $('result').hidden = true; };
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || $('close-drawer').hidden || document.querySelector('dialog[open]')) return;
    const button = drawers.find(id => workspace.classList.contains('show-' + id));
    drawer();
    if (button) $(button + '-toggle').focus();
    event.stopPropagation();
  }, true);
  for (const breakpoint of ['(max-width: 1080px)', '(max-width: 760px)']) {
    matchMedia(breakpoint).addEventListener('change', () => drawer());
  }
}
setupWorkspace();
$('help-button').onclick=()=>$('help').showModal();$('close-help').onclick=()=>$('help').close();
window.addEventListener('beforeunload',e=>{if(busy){e.preventDefault();e.returnValue='';}});
// Optional structured access uses the same validated state as the visible controls.
if(document.modelContext?.registerTool){
  const lifetime=new AbortController();window.addEventListener('pagehide',()=>lifetime.abort(),{once:true});
  for(const tool of [{name:'read_video_edit',description:'Read the selected local video crop and time range. No video contents are sent.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{readOnlyHint:true,untrustedContentHint:true},execute:()=>active?.meta?{name:active.file.name,...active.meta,crop:{...active.crop},start:active.start,end:active.end}: {selected:false}},
    {name:'configure_video_edit',description:'Set the current video crop and time range without exporting.',inputSchema:{type:'object',properties:{x:{type:'integer'},y:{type:'integer'},width:{type:'integer'},height:{type:'integer'},start:{type:'number'},end:{type:'number'}},required:['x','y','width','height','start','end'],additionalProperties:false},annotations:{readOnlyHint:false,untrustedContentHint:false},execute:p=>{if(!active?.meta||busy)throw new Error('No editable video');const {x,y,width:w,height:h,start,end}=p;if(![x,y,w,h].every(Number.isInteger)||![start,end].every(Number.isFinite)||x<0||y<0||w<2||h<2||x+w>active.meta.width||y+h>active.meta.height||start<0||end>active.meta.duration||end-start<1/active.meta.fps||[x,y,w,h].some(n=>n%2))throw new Error('Invalid crop or time range');active.crop={x,y,w,h};active.start=start;active.end=end;active.aspect='free';$('aspect').value='free';sync();return{crop:active.crop,start,end};}}]){
    try{Promise.resolve(document.modelContext.registerTool(tool,{signal:lifetime.signal})).catch(console.warn);}catch(e){console.warn(e);}
  }
}
