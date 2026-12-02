'use strict';
// 渲染进程 ↔ 主进程桥。
// contextIsolation 打开，渲染进程拿不到 ipcRenderer / fs / child_process，只能走这里的白名单。
//
// 规格 §6.8：跨进程调用一律走白名单；新增频道必须同时加进 INVOKE_CHANNELS。

const { contextBridge, ipcRenderer, webUtils } = require('electron');

// 主进程 handle 过的频道。多一个不行、少一个不行。
const INVOKE_CHANNELS = new Set([
  // 连接
  'adb:state',
  'adb:connect',
  'adb:disconnect',
  'adb:reconnect',
  'adb:usb-to-wifi',
  'adb:wifi-to-usb',
  'adb:pair',
  // App 清单
  'apps:scan',
  // 会话
  'session:create',
  'session:list',
  'session:stop',
  'session:stopAll',
  'session:input',
  // 电源
  'power:display',
    'power:status',
  'power:screen-state',
  'power:wakefulness',
  'device:wake',
  'device:battery',
  'device:top-activity',
  'device:gesture-check',
  'device:gesture-repair',
  // 文件桥
  'files:list',
  'files:download',
  'files:upload',
  'files:uploadLocal',
  'files:stageDrag',
  'files:zip',
  'files:zipSave',
  'files:mkdir',
  'files:remove',
  'files:saveAs',
  // 手机侧工作目录（可改，值存在手机 SharedPreferences 里）
  'files:root',
  'files:set-root',
  // 本地工作目录（文件抽屉下半栏）。local:* 全部只允许在用户选的那个目录之内，
  // 主进程里对每条都做了越界校验 —— 渲染进程传 ../ 也读不到别的盘。
  'local:pick-dir',
  'local:status',
  'local:list',
  'local:download',
  'local:upload',
  'local:remove',
  'local:reveal',
  // 文件桥保活（手机上的服务会被系统冻结，需要探活和点醒）
  'bridge:status',
  'bridge:probe',
  // 手机端 App 的安装/重装
  'app:install-state',
  'app:install-phone',
  // 设置
  'store:get',
  'store:patch',
  'store:reset',
  'store:window-get',
  'store:window-set',
  // 目录 / 日志
  'app:open-logs',
  'app:open-data',
  'app:quit',
  'app:autolaunch',
  'app:shortcut',
  'app:pick-wallpaper',
  'app:wallpaper-url',
  // 剪贴板
  'clipboard:push-to-phone',
  'clipboard:read-local',
  // 界面密度（设置页提示「平板布局会自动用多少 dpi」）
  'layout:density-preview',
  // 待办（用户 m29668/m29713/m29738）：数据只存电脑，手机侧只同步一份只读 Markdown
  'tasks:list',
  'tasks:add',
  'tasks:update',
  'tasks:remove',
  'tasks:toggle',
  'tasks:push',
  'tasks:markdown',
]);

// 主进程推给渲染进程的事件。回调按频道各自注册，互不干扰。
const EVENT_CHANNELS = ['wb:frame', 'wb:session', 'wb:state', 'wb:scan-progress', 'wb:resize',
  'wb:audio-config', 'wb:audio-packet', 'wb:audio-end', 'wb:clipboard', 'wb:clipboard-ack',
  'wb:drag-error', 'wb:orientation-rejected'];

async function invoke(channel, arg) {
  if (!INVOKE_CHANNELS.has(channel)) {
    return { ok: false, error: '未授权的调用：' + channel, code: 'forbidden' };
  }
  try {
    return await ipcRenderer.invoke(channel, arg);
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

contextBridge.exposeInMainWorld('wb', {
  invoke,
  // 拖进来的 File 对象只有经 webUtils 才能拿到真实路径（Electron 22+ 移除了
  // File.path）；主进程据此自己读盘上传，不必把几百 MB 的 base64 走一次 IPC。
  pathForFile(file) {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch (_) {
      return '';
    }
  },
  // 事件订阅，返回取消函数
  on(channel, cb) {
    if (!EVENT_CHANNELS.includes(channel)) return () => {};
    const handler = (_e, payload) => {
      try {
        cb(payload);
      } catch (err) {
        console.error('[preload] listener error on ' + channel, err);
      }
    };
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.off(channel, handler);
  },
  platform: process.platform,
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  },
  // 从手机抽屉把文件拖到资源管理器：dragstart 里同步告诉主进程去起原生拖拽。
  // 只能用 send —— startDrag 会阻塞到用户松手，invoke 会一直挂着。
  startDrag(remotePath) {
    try {
      ipcRenderer.send('drag:start', String(remotePath || ''));
    } catch (err) {
      console.error('[preload] startDrag failed', err);
    }
  },
});

// 兼容投屏画布（decode.html 用的旧名字），保持两个入口都能跑
contextBridge.exposeInMainWorld('wbBridge', {
  onFrame: (cb) => ipcRenderer.on('wb:frame', (_e, arr) => cb(arr)),
  onSession: (cb) => ipcRenderer.on('wb:session', (_e, s) => cb(s)),
  onState: (cb) => ipcRenderer.on('wb:state', (_e, s) => cb(s)),
  report: (payload) => ipcRenderer.send('wb:canvas-report', payload),
  grab: () => ipcRenderer.invoke('wb:grab'),
  sessionInfo: () => ipcRenderer.invoke('wb:session-info'),
});
