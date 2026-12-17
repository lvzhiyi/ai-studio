/** 独立的同源手机页。模板只接收服务端随机 nonce，项目文本全部用 textContent 呈现。 */
export function phonePage(nonce: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>手机录制 · 口播工坊</title>
<style nonce="${nonce}">
*{box-sizing:border-box}[hidden]{display:none!important}
:root{color-scheme:dark;font:16px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;background:#0e131a;color:#f3f7fc}
body{max-width:680px;margin:0 auto;padding:env(safe-area-inset-top) 18px 0;overflow-wrap:anywhere}
header,nav,.actions{display:flex;align-items:center;justify-content:space-between;gap:12px}
header{margin-top:20px;color:#75e3de;font-weight:600}
#clock{font-size:14px;font-variant-numeric:tabular-nums}
h1{font-size:20px;margin:14px 0 22px}h2{font-size:26px;line-height:1.3;margin:14px 0}
p{margin:10px 0}small,nav,p,summary{color:#b6c3d4;font-size:14px}
button,.pick{border:1px solid #39485a;background:#1b2633;color:inherit;font:inherit;cursor:pointer;text-align:center;padding:10px 16px;border-radius:12px;min-height:44px}
button:disabled,fieldset:disabled .pick{opacity:.45;cursor:default}
fieldset{border:0;margin:0;padding:0;min-width:0}.pick{position:relative;flex:1;font-weight:600}
.pick:focus-within{outline:2px solid white}.primary{color:#072726;background:#71e1d9;border-color:transparent}
input{position:absolute;inset:0;width:100%;height:100%;opacity:0;cursor:pointer}
#words{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 14px}
#words span{color:#91ebe4;border-radius:8px;background:#153337;padding:5px 10px;font-size:19px;font-weight:600}
#preview{margin:12px 0}img,video{display:block;max-height:38vh;width:100%;object-fit:contain;background:#080b0e;border-radius:12px}
details{margin-top:14px;padding:14px;background:#19222d;border-radius:12px}
summary{cursor:pointer}#text{color:#f3f7fc;font-size:21px;white-space:pre-wrap;line-height:1.7;margin-bottom:0}
footer{position:sticky;bottom:0;background:#0e131a;border-top:1px solid #263342;margin-top:22px;padding:12px 0 max(14px,env(safe-area-inset-bottom))}
#message{font-size:16px;color:#88e7df}progress{width:100%;accent-color:#71e1d9}small{display:block;margin-top:8px}
</style>
</head>
<body>
<header><span>口播工坊 · 手机录制</span><span id="clock"></span></header>
<h1 id="title">正在连接电脑…</h1>
<main id="content" hidden>
<nav id="nav" aria-label="段落"><button id="prev">上一段</button><span id="number"></span><button id="next">下一段</button></nav>
<h2 id="label"></h2>
<div id="words"></div>
<div id="preview"></div>
<details id="detail"><summary>查看完整讲稿</summary><p id="text"></p></details>
<p id="guide"></p>
<p>进入系统相机后，请看电脑上的提示和画面。若未唤起前置相机，可手动切换，或录完后从相册选择。</p>
</main>
<footer>
<p id="message" role="status" aria-live="polite"></p>
<progress id="progress" max="100" value="0" hidden></progress>
<fieldset id="controls" hidden>
<div class="actions">
<label class="pick primary">打开相机<input type="file" id="camera" accept="video/*" capture="user"></label>
<label class="pick">从相册选择<input type="file" id="album" accept="video/*"></label>
</div>
<small>确认录制或选好视频即自动回传，仅可提交一次。支持带声 MP4、MOV 和 WebM，最长 10 分钟，最大 256 MB。</small>
</fieldset>
<small>请与电脑连接同一 Wi-Fi。局域网传输未加密，仅在可信网络使用，请勿转发二维码。</small>
</footer>
<script nonce="${nonce}">
(() => {
  const el = id => document.getElementById(id);
  const token = location.hash.slice(1);
  history.replaceState(null, '', '/');
  const headers = { Authorization: 'Bearer ' + token };
  let info, index = 0, objectURL, previewRequest, deadline, timer, finished = false;
  const expired = '连接已关闭或过期，请回到电脑重新扫码。';
  function resetPreview() {
    if (previewRequest) previewRequest.abort();
    if (objectURL) URL.revokeObjectURL(objectURL);
    el('preview').textContent = '';
  }
  function end(message) {
    finished = true;
    clearInterval(timer);
    resetPreview();
    el('content').hidden = el('controls').hidden = el('progress').hidden = true;
    el('clock').textContent = '';
    el('title').textContent = '手机录制';
    el('message').textContent = message;
  }
  function countdown() {
    const seconds = Math.ceil((deadline - Date.now()) / 1000);
    if (seconds <= 0) return end(expired);
    el('clock').textContent = '剩余 ' + Math.floor(seconds/60) + ':' + String(seconds%60).padStart(2,'0');
  }
  async function show(i) {
    resetPreview();
    index = i;
    const card = info.cards[i];
    el('nav').hidden = info.cards.length === 1;
    el('prev').disabled = i === 0;
    el('next').disabled = i === info.cards.length - 1;
    el('number').textContent = (i+1) + ' / ' + info.cards.length;
    el('label').textContent = card.label;
    el('words').textContent = '';
    card.keywords.forEach(word => {
      const span = document.createElement('span');
      span.textContent = word;
      el('words').appendChild(span);
    });
    el('detail').open = !card.keywords.length;
    el('text').textContent = card.narration;
    if (!card.media) return;
    const ctrl = previewRequest = new AbortController();
    const preview = el('preview');
    const unavailable = () => {
      if (!ctrl.signal.aborted) preview.textContent = '手机暂时无法预览，请在电脑上查看画面。';
    };
    preview.textContent = '正在获取参考画面…';
    try {
      const response = await fetch('/media/' + i, { headers, signal: ctrl.signal });
      if (!response.ok) return unavailable();
      const blob = await response.blob();
      if (ctrl.signal.aborted) return;
      const media = document.createElement(card.media === 'video' ? 'video' : 'img');
      if (card.media === 'video') {
        media.controls = media.playsInline = true;
        media.preload = 'metadata';
      } else media.alt = card.label;
      media.onerror = unavailable;
      media.src = objectURL = URL.createObjectURL(blob);
      preview.textContent = '';
      preview.appendChild(media);
    } catch { unavailable(); }
  }
  function upload(event) {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file || finished || el('controls').disabled) return;
    if (Date.now() >= deadline) return end(expired);
    const type = ({mp4:'video/mp4',m4v:'video/mp4',mov:'video/quicktime',webm:'video/webm'})[file.name.split('.').pop().toLowerCase()] || file.type;
    const message = el('message');
    if (!['video/mp4','video/quicktime','video/webm'].includes(type)) {
      message.textContent = '请选择 MP4、MOV 或 WebM 视频。'; return;
    }
    if (!file.size || file.size > info.limit) {
      message.textContent = '视频为空或超过 256 MB，请剪短后重新选择。'; return;
    }
    resetPreview();
    el('controls').disabled = true;
    const progress = el('progress');
    progress.value = 0;
    progress.hidden = false;
    message.textContent = '正在回传，请保持页面打开。';
    const xhr = new XMLHttpRequest();
    xhr.upload.onprogress = e => { if (e.lengthComputable) progress.value = Math.round(e.loaded * 100 / e.total); };
    xhr.upload.onload = () => { message.textContent = '已发送，电脑正在导入视频…'; };
    xhr.onerror = xhr.ontimeout = () => end('未收到确认，请先在电脑端检查录制状态。');
    xhr.onload = () => {
      if (xhr.status === 202) return end('电脑已收到视频，请回到电脑查看处理结果。');
      if ([411,413,415].includes(xhr.status)) {
        progress.hidden = true;
        el('controls').disabled = false;
        message.textContent = '请重新选择 256 MB 以内的 MP4、MOV 或 WebM 视频。';
      } else end((xhr.response && xhr.response.message) || expired);
    };
    xhr.open('POST','/upload');
    xhr.responseType = 'json';
    xhr.setRequestHeader('Authorization',headers.Authorization);
    xhr.setRequestHeader('Content-Type',type);
    xhr.send(file);
  }
  async function connect() {
    if (!token) return end(expired);
    try {
      const response = await fetch('/cards', { headers });
      if (!response.ok) return end(expired);
      info = await response.json();
      deadline = Date.now() + info.remainingMs;
      el('title').textContent = info.title;
      el('guide').textContent = info.cards.length > 1 ? '这次请把 ' + info.cards.length + ' 段连成一条视频录完，翻页只切换提示。' : '这次只录上面这一段。';
      el('prev').onclick = () => show(index - 1);
      el('next').onclick = () => show(index + 1);
      el('camera').onchange = el('album').onchange = upload;
      el('content').hidden = el('controls').hidden = false;
      timer = setInterval(countdown,1000);
      countdown();
      if (!finished) await show(0);
    } catch { end('未能连接电脑，请确认同一 Wi-Fi 后重新扫码。'); }
  }
  connect();
})();
</script></body></html>`;
}
