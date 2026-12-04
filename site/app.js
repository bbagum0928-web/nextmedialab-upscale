'use strict';

const ui = Object.fromEntries([...document.querySelectorAll('[id]')].map(el => [el.id, el]));
const settings = name => document.querySelector('input[name="' + name + '"]:checked').value;
const maxInputPixels = 12_000_000;
let source = null;
let result = null;
let working = false;
let saving = false;
let controller;
let runtime;

function status(message, error = false) {
  ui.status.textContent = message;
  ui.status.classList.toggle('error', error);
}

function dimensions(width, height) {
  return width.toLocaleString('ko-KR') + ' × ' + height.toLocaleString('ko-KR') + ' px';
}

function limits() {
  const scale = Number(settings('scale'));
  const width = (source?.image.naturalWidth || 0) * scale;
  const height = (source?.image.naturalHeight || 0) * scale;
  const pixels = width * height;
  const plain = pixels <= 12_000_000 && Math.max(width, height) <= 4096;
  return { scale, width, height, plain, ai: plain && pixels <= 4_000_000 };
}

function refresh() {
  const { ai, plain, width, height } = limits();
  ui.choose.disabled = working;
  ui.options.disabled = working;
  ui.run.disabled = working || !source || !ai;
  ui.plain.disabled = working || !source || !plain;
  ui.png.disabled = working || saving || !result;
  ui.jpg.disabled = working || saving || !result;
  ui.sizeNote.textContent = !source ? '' : '예상 결과 ' + dimensions(width, height) +
    (!plain ? ' · 크기 제한 초과. 2배 또는 더 작은 원본을 선택하세요.' :
      !ai ? ' · AI 크기 제한 초과. 일반 확대가 가능합니다.' : '');
}

function clearResult() {
  if (result) {
    URL.revokeObjectURL(result.url);
    result.canvas.width = result.canvas.height = 0;
    result = null;
  }
  ui.after.removeAttribute('src');
  for (const el of [ui.after, ui.afterLabel, ui.divider, ui.comparison, ui.badge]) el.hidden = true;
  ui.resultSize.textContent = '—';
}

async function select(file) {
  if (!file || working) return;
  if (!/\.(png|jpe?g|webp)$/i.test(file.name) || file.size > 15 * 1024 ** 2) {
    status('15MB 이하의 JPG, PNG 또는 WebP 파일을 선택하세요.', true);
    return;
  }
  const url = URL.createObjectURL(file);
  const image = new Image();
  image.src = url;
  working = true;
  refresh();
  status('이미지를 여는 중입니다.');
  try {
    await image.decode();
    if (!image.naturalWidth || image.naturalWidth * image.naturalHeight > maxInputPixels ||
        Math.max(image.naturalWidth, image.naturalHeight) > 8192) {
      throw new Error('원본이 너무 큽니다. 1,200만 픽셀 이하, 가로·세로 각각 8,192픽셀 이하로 줄여 주세요.');
    }
    clearResult();
    if (source) URL.revokeObjectURL(source.url);
    source = { url, image, name: file.name };
    ui.before.src = url;
    const ratio = image.naturalWidth / image.naturalHeight;
    ui.stage.style.setProperty('--display-width', Math.min(1000, 440 * ratio) + 'px');
    ui.stage.style.aspectRatio = ratio;
    ui.empty.hidden = true;
    ui.stage.hidden = false;
    ui.beforeLabel.hidden = false;
    ui.fileName.textContent = file.name;
    ui.originalSize.textContent = dimensions(image.naturalWidth, image.naturalHeight);
    status('이미지 종류와 배율을 선택한 뒤 확대하세요.');
  } catch (error) {
    URL.revokeObjectURL(url);
    status(error.message?.startsWith('원본이') ? error.message : '이미지를 열 수 없습니다. 다른 파일을 선택하세요.', true);
  } finally {
    working = false;
    refresh();
  }
}

function newCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function encode(canvas, type = 'image/png') {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => blob && blob.type === type ? resolve(blob) :
      reject(new Error('이미지 파일을 만들 수 없습니다.')), type, 0.92);
  });
}

function loadScript(path) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    const timer = setTimeout(() => fail(), 25000);
    function fail() {
      clearTimeout(timer);
      script.remove();
      reject(new Error('AI 실행 파일을 불러오지 못했습니다.'));
    }
    script.src = path;
    script.onload = () => { clearTimeout(timer); resolve(); };
    script.onerror = fail;
    document.head.append(script);
  });
}

function loadRuntime() {
  runtime ??= (async () => {
    if (!window.tf) await loadScript('./vendor/tf.min.js');
    if (!window.Upscaler) await loadScript('./vendor/upscaler.min.js');
    try {
      if (!await tf.setBackend('webgl')) await tf.setBackend('cpu');
    } catch {
      await tf.setBackend('cpu');
    }
    await tf.ready();
  })().catch(error => { runtime = null; throw error; });
  return runtime;
}

async function infer(canvas, scale, mode, signal) {
  await loadRuntime();
  signal.throwIfAborted();
  const model = {
    path: new URL('./models/x' + scale + '/model.json', location.href).href,
    scale, modelType: 'layers', inputRange: [0, 255], outputRange: [0, 255]
  };
  const engine = new Upscaler({ model });
  let tensor;
  let pixels;
  let aiCanvas;
  const { width, height } = canvas;
  try {
    await engine.getModel();
    signal.throwIfAborted();
    const slow = tf.getBackend() === 'cpu';
    ui.progress.value = 0;
    status(slow ? '기기에서 AI 확대 중입니다. 시간이 걸릴 수 있어요.' : '기기에서 AI 확대 중입니다.');
    tensor = await engine.upscale(source.image, {
      output: 'tensor', patchSize: 48, padding: 12, awaitNextFrame: true, signal,
      progress: fraction => {
        ui.progress.value = Math.round(fraction * 100);
        ui.progress.setAttribute('aria-valuetext', ui.progress.value + '%');
        ui.status.textContent = 'AI 확대 중 · ' + ui.progress.value + '%';
      }
    });
    signal.throwIfAborted();
    if (tensor.shape[0] !== height || tensor.shape[1] !== width) throw new Error('AI 결과 크기 불일치');
    aiCanvas = newCanvas(width, height);
    pixels = tf.tidy(() => tensor.clipByValue(0, 255).round().toInt());
    await tf.browser.toPixels(pixels, aiCanvas);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(aiCanvas, 0, 0);
    ctx.imageSmoothingQuality = 'high';
    // Restore source alpha, which the RGB model cannot predict.
    ctx.globalCompositeOperation = 'destination-in';
    ctx.drawImage(source.image, 0, 0, width, height);
    ctx.globalCompositeOperation = 'source-atop';
    if (mode === 'art') {
      ctx.globalAlpha = 0.65;
      ctx.drawImage(source.image, 0, 0, width, height);
      ctx.globalAlpha = 1;
    }
    ctx.globalCompositeOperation = 'source-over';
  } finally {
    tensor?.dispose();
    pixels?.dispose();
    if (aiCanvas) aiCanvas.width = aiCanvas.height = 0;
    await engine.dispose().catch(() => {});
  }
}

async function enlarge(kind) {
  if (!source || working) return;
  const { ai, plain, width, height, scale } = limits();
  if (!(kind === 'ai' ? ai : plain)) return;
  clearResult();
  const mode = settings('mode');
  working = true;
  controller = new AbortController();
  const { signal } = controller;
  ui.cancel.hidden = kind !== 'ai';
  ui.cancel.disabled = false;
  ui.progressBox.hidden = kind !== 'ai';
  ui.progress.removeAttribute('value');
  ui.progress.removeAttribute('aria-valuetext');
  status(kind === 'ai' ? 'AI 모델을 불러오는 중입니다.' : '일반 확대 중입니다.');
  refresh();
  let canvas;
  try {
    canvas = newCanvas(width, height);
    if (kind === 'ai') {
      if (location.protocol === 'file:') throw new Error('file protocol');
      await infer(canvas, scale, mode, signal);
    } else {
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(source.image, 0, 0, width, height);
    }
    const blob = await encode(canvas);
    signal.throwIfAborted();
    const url = URL.createObjectURL(blob);
    result = { canvas, blob, url, scale, kind };
    ui.after.src = url;
    ui.split.value = 50;
    ui.stage.style.setProperty('--split', '50%');
    for (const el of [ui.after, ui.afterLabel, ui.divider, ui.comparison, ui.badge]) el.hidden = false;
    ui.badge.textContent = kind === 'ai' ? 'AI 확대 · ' + (mode === 'art' ? '일러스트' : '사진') : '일반 확대 · AI 미사용';
    ui.badge.classList.toggle('plain', kind === 'plain');
    ui.resultSize.textContent = dimensions(width, height);
    status(kind === 'ai' ? 'AI 확대가 완료되었습니다.' : '일반 확대가 완료되었습니다.');
  } catch (error) {
    if (canvas) canvas.width = canvas.height = 0;
    if (signal.aborted) status('작업을 취소했습니다.');
    else {
      console.error(error);
      status(kind === 'plain' ? '일반 확대에 실패했습니다. 더 작은 원본을 선택하세요.' :
        location.protocol === 'file:' ? 'AI 확대를 사용하려면 압축 파일의 실행 안내에 따라 웹 주소를 열어 주세요.' :
          'AI 확대에 실패했습니다. 잠시 후 다시 시도하거나 2배, 더 작은 원본, 일반 확대를 선택하세요.', true);
    }
  } finally {
    working = false;
    controller = null;
    ui.cancel.hidden = true;
    ui.progressBox.hidden = true;
    refresh();
  }
}

async function save(format) {
  if (!result || working || saving) return;
  saving = true;
  refresh();
  const current = result;
  const name = source.name.replace(/\.[^.]+$/, '') + '-' + current.kind + '-' + current.scale + 'x.' + format;
  let jpgCanvas;
  try {
    let blob = current.blob;
    if (format === 'jpg') {
      jpgCanvas = newCanvas(current.canvas.width, current.canvas.height);
      const ctx = jpgCanvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, jpgCanvas.width, jpgCanvas.height);
      ctx.drawImage(current.canvas, 0, 0);
      blob = await encode(jpgCanvas, 'image/jpeg');
    }
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  } catch {
    status('저장에 실패했습니다. 다시 시도해 주세요.', true);
  } finally {
    if (jpgCanvas) jpgCanvas.width = jpgCanvas.height = 0;
    saving = false;
    refresh();
  }
}

ui.choose.onclick = () => ui.file.click();
ui.file.onchange = () => { void select(ui.file.files[0]); ui.file.value = ''; };
ui.drop.ondragover = event => { event.preventDefault(); if (!working) ui.drop.classList.add('drag'); };
ui.drop.ondragleave = () => ui.drop.classList.remove('drag');
ui.drop.ondrop = event => {
  event.preventDefault();
  ui.drop.classList.remove('drag');
  void select(event.dataTransfer.files[0]);
};
ui.options.onchange = () => {
  clearResult();
  ui.modeNote.textContent = settings('mode') === 'photo' ?
    '사진은 AI가 살린 세부 표현을 그대로 적용합니다.' :
    '일러스트는 확대 원본을 섞어 기존 색과 선을 더 많이 남깁니다.';
  if (source) status('설정을 적용하려면 다시 확대하세요.');
  refresh();
};
ui.run.onclick = () => enlarge('ai');
ui.plain.onclick = () => enlarge('plain');
ui.cancel.onclick = () => {
  controller?.abort();
  ui.cancel.disabled = true;
  status('진행 중인 처리를 정리하고 있습니다.');
};
ui.split.oninput = () => ui.stage.style.setProperty('--split', ui.split.value + '%');
ui.png.onclick = () => save('png');
ui.jpg.onclick = () => save('jpg');
