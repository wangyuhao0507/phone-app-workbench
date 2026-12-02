// WebCodecs 探针：验证 Electron 里能不能解 H.264（D1 自研客户端路线的前置假设）
// 用法：node_modules\.bin\electron.cmd test\probe-webcodecs.js
// 退出码：0 = H.264 可解；2 = 不可解（D1 路线必须改）

const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

const PAGE = `<!doctype html><meta charset="utf-8"><body><script>
window.__probe = (async () => {
  const out = { secure: window.isSecureContext, hasVD: typeof VideoDecoder !== 'undefined', hasVE: typeof VideoEncoder !== 'undefined', decoders: {}, encoders: {} };
  if (!out.hasVD) return out;
  const dec = ['avc1.42E01E', 'avc1.640028', 'avc1.4D401F', 'hev1.1.6.L93.B0', 'vp8', 'vp09.00.10.08', 'av01.0.04M.08'];
  for (const c of dec) {
    try { const r = await VideoDecoder.isConfigSupported({ codec: c }); out.decoders[c] = !!r.supported; }
    catch (e) { out.decoders[c] = 'ERR:' + (e && e.name || e); }
  }
  if (out.hasVE) {
    for (const c of ['avc1.42E01E', 'vp8', 'vp09.00.10.08']) {
      try { const r = await VideoEncoder.isConfigSupported({ codec: c, width: 1280, height: 720, bitrate: 2000000, framerate: 30 }); out.encoders[c] = !!r.supported; }
      catch (e) { out.encoders[c] = 'ERR:' + (e && e.name || e); }
    }
  }
  try {
    let err = null;
    const vd = new VideoDecoder({ output: () => {}, error: (e) => { err = String(e); } });
    vd.configure({ codec: 'avc1.42E01E', optimizeForLatency: true });
    out.configureOk = true;
    out.decoderState = vd.state;
    vd.close();
    out.decodeError = err;
  } catch (e) { out.configureOk = false; out.configureErr = String(e); }
  return out;
})();
</script></body>`;

const tmpHtml = path.join(os.tmpdir(), 'wb-probe-webcodecs.html');
fs.writeFileSync(tmpHtml, PAGE, 'utf8');

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 640, height: 480 });
  await win.loadFile(tmpHtml);
  let result;
  try {
    result = await win.webContents.executeJavaScript('window.__probe', true);
  } catch (e) {
    result = { fatal: String(e) };
  }
  console.log('ELECTRON=' + process.versions.electron + ' CHROME=' + process.versions.chrome);
  console.log('LOCATION=' + win.webContents.getURL());
  console.log('PROBE=' + JSON.stringify(result, null, 2));
  const ok = result && result.decoders && result.decoders['avc1.42E01E'] === true && result.configureOk === true;
  console.log(ok ? 'VERDICT_H264_OK' : 'VERDICT_H264_FAIL');
  app.exit(ok ? 0 : 2);
});

setTimeout(() => { console.error('probe timeout'); app.exit(3); }, 60000);
