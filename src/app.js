import { unzipSync, strFromU8 } from 'fflate';
import { Output, Mp4OutputFormat, BufferTarget, CanvasSource, AudioBufferSource, getFirstEncodableVideoCodec, getFirstEncodableAudioCodec } from 'mediabunny';
import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';

const $ = id => document.getElementById(id);
const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
canvas.width = 720; canvas.height = 1280;
let iframe, cfg, audio, waiting;
const MIME = {png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp',svg:'image/svg+xml',mp3:'audio/mpeg',m4a:'audio/mp4',wav:'audio/wav',woff2:'font/woff2',ttf:'font/ttf',json:'application/json',glb:'model/gltf-binary'};

// Jalan DI DALAM iframe terisolasi
function bridge() {
  const send = (m, x) => parent.postMessage(m, '*', x);
  window.asset = p => window.ASSETS[p];
  addEventListener('error', e => send({ error: e.message || 'ada file yang gagal dimuat' }));
  addEventListener('unhandledrejection', e => send({ error: String(e.reason) }));
  addEventListener('load', async () => {
    try {
      await window.ready; await document.fonts.ready;
      if (typeof window.renderFrame !== 'function') throw new Error('renderFrame(t) tidak ditemukan');
      send({ ready: true });
    } catch (e) { send({ error: e.message }); }
  });
  addEventListener('message', async e => {
    if (e.source !== parent) return;
    try {
      const r = window.renderFrame(e.data.t);
      if (r && r.then) await r;
      const bmp = await createImageBitmap(document.getElementById('c'));
      send({ bmp }, [bmp]);
    } catch (err) { send({ error: err.message }); }
  });
}

addEventListener('message', e => {
  if (!iframe || e.source !== iframe.contentWindow || !waiting) return;
  const w = waiting; waiting = null; clearTimeout(w.timer);
  e.data.error ? w.reject(new Error(e.data.error)) : w.resolve(e.data);
});

function wait(send) {
  return new Promise((resolve, reject) => {
    waiting = { resolve, reject, timer: setTimeout(() => { waiting = null; reject(new Error('Animasi tidak merespons')); }, 90000) };
    send?.();
  });
}

// Subtitle dari config.json, digambar oleh web di atas animasi
function subtitle(t) {
  const s = cfg.subtitles?.find(s => t >= s.start - 0.001 && t < s.end - 0.001);
  if (!s) return;
  const { width: w, height: h } = canvas;
  const size = Math.min(w, h * 0.5625) * 0.087, x = w / 2, y = h * 0.71;
  ctx.save();
  ctx.font = `700 ${size}px SubFont, system-ui, sans-serif`;
  ctx.textAlign = 'center'; ctx.lineJoin = 'round';
  ctx.lineWidth = size * 0.125; ctx.strokeStyle = ctx.fillStyle = '#000';
  ctx.strokeText(s.text, x + 3, y + 3, w * 0.94); ctx.fillText(s.text, x + 3, y + 3, w * 0.94);
  ctx.strokeText(s.text, x, y, w * 0.94);
  ctx.fillStyle = '#fff'; ctx.fillText(s.text, x, y, w * 0.94);
  ctx.restore();
}

async function draw(t) {
  const { bmp } = await wait(() => iframe.contentWindow.postMessage({ t }, '*'));
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  subtitle(t);
}

function toDataURL(bytes, type) {
  return new Promise(res => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(new Blob([bytes], { type })); });
}

async function loadZip(file) {
    if (file.size > 50e6) throw new Error('Zip maksimal 50 MB');
    let total = 0;
    const files = unzipSync(new Uint8Array(await file.arrayBuffer()), {
      filter: f => { total += f.originalSize; if (total > 150e6) throw new Error('Isi zip terlalu besar'); return !f.name.startsWith('__MACOSX') && !f.name.endsWith('/'); }
    });
    const htmlPath = Object.keys(files).filter(n => n.endsWith('index.html')).sort((a, b) => a.length - b.length)[0];
    if (!htmlPath) throw new Error('index.html tidak ada di zip');
    const root = htmlPath.slice(0, -'index.html'.length);
    if (!files[root + 'config.json']) throw new Error('config.json tidak ada di zip');
    cfg = JSON.parse(strFromU8(files[root + 'config.json']));
    const ok = (v, min, max) => Number.isFinite(v) && v >= min && v <= max;
    if (!ok(cfg.width, 16, 1920) || !ok(cfg.height, 16, 1920) || cfg.width % 2 || cfg.height % 2 || !ok(cfg.fps, 1, 60) || !ok(cfg.duration, 0.1, 180))
      throw new Error('config.json: ukuran maks 1920 (genap), fps maks 60, durasi maks 180 detik');

    const assets = {};
    for (const [name, bytes] of Object.entries(files)) {
      const p = name.slice(root.length);
      if (name.startsWith(root) && p.startsWith('assets/') && p !== cfg.audio) assets[p] = await toDataURL(bytes, MIME[p.split('.').pop().toLowerCase()] || 'application/octet-stream');
    }
    audio = null;
    if (cfg.audio) {
      if (!files[root + cfg.audio]) throw new Error('File audio tidak ada: ' + cfg.audio);
      const ac = new OfflineAudioContext(2, 1, 48000);
      const full = await ac.decodeAudioData(files[root + cfg.audio].slice().buffer);
      const len = Math.min(full.length, Math.round(cfg.duration * full.sampleRate));
      audio = new AudioBuffer({ length: len, numberOfChannels: full.numberOfChannels, sampleRate: full.sampleRate });
      for (let c = 0; c < full.numberOfChannels; c++) audio.copyToChannel(full.getChannelData(c).subarray(0, len), c);
    }

    if (cfg.subtitles && !(Array.isArray(cfg.subtitles) && cfg.subtitles.every(s => ok(s.start, 0, 180) && ok(s.end, 0, 181) && typeof s.text === 'string')))
      throw new Error('config.json: format subtitles salah');
    document.fonts.forEach(f => f.family === 'SubFont' && document.fonts.delete(f));
    const font = Object.keys(files).find(n => n.startsWith(root + 'assets/') && /\.(ttf|woff2)$/i.test(n));
    if (font) document.fonts.add(await new FontFace('SubFont', files[font].slice().buffer, { weight: '700' }).load());
    canvas.width = cfg.width; canvas.height = cfg.height;
    const inject = `<script>window.ASSETS=${JSON.stringify(assets).replace(/</g, '\\u003c')};(${bridge})()<\/script>`;
    let html = strFromU8(files[htmlPath]);
    html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, m => m + inject) : inject + html;
    iframe = document.createElement('iframe');
    iframe.sandbox = 'allow-scripts';   // tanpa allow-same-origin
    iframe.srcdoc = html;
    const ready = wait();
    document.body.append(iframe);
    await ready;
    await draw(0);
}

let screen = 'home', playing = false, busy = false, pos = 0, current = Promise.resolve();
let res = 720, fps = 30, name = 'animasi', actx, snd;
const q = (sel, root = $(screen)) => root.querySelector(sel);
const buttons = (root = document) => [...root.querySelectorAll('button')];
const label = b => b.getAttribute('aria-label') || b.textContent.trim();
const mmss = t => String(t / 60 | 0).padStart(2, '0') + ':' + String(t % 60 | 0).padStart(2, '0');
function say(t) { $('toast').textContent = t; $('toast').hidden = !t; clearTimeout(say.t); if (t && !busy) say.t = setTimeout(() => say(''), 3500); }
const tick = () => document.querySelectorAll('.time').forEach(e => e.textContent = `${mmss(pos)} / ${mmss(cfg.duration)}`);

async function pause() { playing = false; snd?.stop(); snd = null; await current; }
function play() {
  if (!cfg || busy || playing) return;
  playing = true;
  if (audio) {
    actx ||= new AudioContext(); actx.resume();
    snd = actx.createBufferSource(); snd.buffer = audio; snd.connect(actx.destination); snd.start(0, Math.min(pos, audio.duration));
  }
  const t0 = performance.now() - pos * 1000;
  current = (async () => {
    while (playing) {
      pos = (performance.now() - t0) / 1000;
      if (pos >= cfg.duration) { pos = 0; playing = false; snd?.stop(); $('seek').value = 0; tick(); break; }
      await draw(pos); $('seek').value = pos / cfg.duration; tick();
      await new Promise(requestAnimationFrame);
    }
  })().catch(e => { playing = false; say('Gagal: ' + e.message); });
}

function show(id) {
  screen = id;
  document.querySelectorAll('.screen').forEach(s => s.hidden = s.id !== id);
  if (id !== 'home') q('.preview').append(canvas);
}

async function open(file) {
  await pause(); iframe?.remove(); cfg = null; busy = true; say('Membaca zip...');
  try {
    await loadZip(file);
    name = file.name.replace(/\.zip$/i, ''); pos = 0; tick(); $('seek').value = 0;
    document.querySelectorAll('.screen strong').forEach(e => e.textContent = name);
    show('editor'); busy = false; say(''); play();
  } catch (e) { busy = false; cfg = null; say('Gagal: ' + e.message); }
}

async function save(blob) {
  const file = name.replace(/[^\w-]+/g, '_') + '.mp4';
  if (!Capacitor.isNativePlatform()) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = file; a.click(); return;
  }
  const opt = { path: file, directory: Directory.Cache };
  const step = 3 * 1024 * 1024;
  for (let i = 0; i < blob.size; i += step) {
    const data = (await toDataURL(blob.slice(i, i + step), 'video/mp4')).split(',')[1];
    await Filesystem[i ? 'appendFile' : 'writeFile']({ ...opt, data });
  }
  const { uri } = await Filesystem.getUri(opt);
  await Share.share({ files: [uri] }).catch(() => {});
}

async function render() {
  if (!cfg || busy) return;
  if (!('VideoEncoder' in window)) return say('Perbarui Android System WebView untuk merender video.');
  await pause(); busy = true;
  const k = res / Math.min(cfg.width, cfg.height), even = v => Math.round(v * k / 2) * 2;
  const width = even(cfg.width), height = even(cfg.height);
  let output, lock;
  try {
    lock = await navigator.wakeLock?.request('screen').catch(() => null);
    canvas.width = width; canvas.height = height;
    const bitrate = Math.max(2e6, Math.round(width * height * fps * 0.18));
    const codec = await getFirstEncodableVideoCodec(['avc', 'vp9', 'av1'], { width, height, bitrate });
    if (!codec) throw new Error('Perangkat tidak kuat di resolusi ini, coba 720p');
    output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
    const video = new CanvasSource(canvas, { codec, bitrate });
    output.addVideoTrack(video, { frameRate: fps });
    let sound, note = '';
    if (audio) {
      const ac = await getFirstEncodableAudioCodec(['aac', 'opus'], { numberOfChannels: audio.numberOfChannels, sampleRate: audio.sampleRate, bitrate: 128e3 });
      if (ac) { sound = new AudioBufferSource({ codec: ac, bitrate: 128e3 }); output.addAudioTrack(sound); if (ac !== 'aac') note = ' Audio Opus, mungkin bisu di sebagian pemutar.'; }
      else note = ' Audio dilewati: tidak didukung.';
    }
    await output.start();
    if (sound) { await sound.add(audio); sound.close(); }
    const n = Math.round(cfg.duration * fps);
    for (let i = 0; i < n; i++) {
      await draw(i / fps);
      await video.add(i / fps, 1 / fps);
      say(`Merender ${Math.round((i + 1) / n * 100)}%`);
    }
    await output.finalize();
    await save(new Blob([output.target.buffer], { type: 'video/mp4' }));
    busy = false; say('Selesai.' + note);
  } catch (e) {
    await output?.cancel().catch(() => {});
    busy = false; say('Gagal: ' + e.message);
  } finally {
    lock?.release(); canvas.width = cfg.width; canvas.height = cfg.height; await draw(pos).catch(() => {});
  }
}

function pick(prefix, value) {
  buttons($('export')).filter(b => label(b).includes(prefix)).forEach(b => b.style.outline = label(b).startsWith(value + prefix) ? '2px solid #F76B15' : 'none');
}

document.addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b || busy) return;
  const t = label(b);
  if (t === 'Buka proyek') $('file').click();
  else if (t === 'Beranda') show('home');
  else if (t === 'Tutup' || t === 'Tutup panel' || t === 'Terapkan') { pause(); show(screen === 'export' ? 'editor' : 'home'); }
  else if (t === 'Putar') playing ? pause() : play();
  else if (t === 'Ekspor') { pause(); show('export'); }
  else if (/^\d+p/.test(t)) { res = parseInt(t); pick('p', res); }
  else if (/^\d+ fps/.test(t)) { fps = parseInt(t); pick(' fps', fps); }
  else if (t === 'Ekspor video') render();
  else say('Fitur ini belum tersedia.');
});
// Data contoh dari desain disembunyikan; timeline contoh diganti penggeser waktu
buttons($('home')).filter(b => / · /.test(label(b))).forEach(b => b.hidden = true);
const line = $('editor').querySelector('.time').parentElement.nextElementSibling;
line.innerHTML = '<input id="seek" type="range" min="0" max="1" step="0.001" value="0" aria-label="Posisi video">';
$('file').onchange = () => { const f = $('file').files[0]; $('file').value = ''; if (f) open(f); };
$('seek').oninput = async () => { if (!cfg || busy) return; await pause(); pos = $('seek').value * cfg.duration; tick(); draw(pos).catch(() => {}); };
pick('p', res); pick(' fps', fps);
const fit = () => document.documentElement.style.setProperty('--z', Math.min(innerWidth / 390, innerHeight / 844));
addEventListener('resize', fit); fit(); show('home');
