'use strict';
// store.js 的配置读写单测（用临时目录，不碰真实配置）
//
// 真事故：PowerShell 的 `Set-Content -Encoding UTF8` 会给文件加 BOM（EF BB BF），
// JSON.parse 见到 BOM 直接抛 → load() 当成「没有配置」→ 下一次 save() 用默认值
// 把用户原来的窗口位置、记住的手机、主题壁纸全抹掉。这不是理论风险，是实测丢过。

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/main/store.js');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log('  ok   ' + name); pass++; }
  catch (e) { console.log('  FAIL ' + name + ' :: ' + (e && e.message)); fail++; }
}

console.log('== store.js ==');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wb-store-'));
}

t('首次运行：没有配置文件也能拿到默认值', () => {
  const dir = tmpDir();
  const s = new Store(dir);
  assert.strictEqual(s.get('theme'), 'dark', 'v10：默认深色（用户 m30506「黑色好看一点」）');
  assert.strictEqual(s.get('wallpaper'), 'gradient');
  assert.deepStrictEqual(s.get('phones'), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

t('v1 老配置（写死 theme=dark）迁移到当前版本：主题仍是深色', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    version: 1, theme: 'dark', lastPhoneIp: '192.168.1.10',
    windows: { 'com.zhihu.android': { x: 10, y: 20, w: 300, h: 400 } },
  }), 'utf8');
  const s = new Store(dir);
  assert.strictEqual(s.get('theme'), 'dark', 'v2 曾改成浅色，v10 又改回深色');
  assert.strictEqual(s.get('version'), 19, 'v1 要一路迁到当前版本');
  assert.strictEqual(s.get('lastPhoneIp'), '192.168.1.10', '迁移不能动别的字段');
  assert.strictEqual(s.get('windows')['com.zhihu.android'], undefined,
    'v17：位置记忆不再参与摆放，迁移会把旧坐标清掉');
  assert.ok(Array.isArray(s.get('pinned')) && s.get('pinned').length > 0, 'v3 要给一份默认常用');
  assert.strictEqual(s.get('showNavBar'), true, 'v4：底部导航栏改默认开（唯一的稳定返回入口）');
  // v5：文件抽屉双栏要的两个目录。localDir 留空是有意的 —— 不能替用户瞎猜
  // 一个目录（下载落到他自己都不知道的地方比让他选一次更糟）。
  assert.strictEqual(s.get('localDir'), '', 'v5：本地目录留空等用户选');
  assert.strictEqual(s.get('phoneDir'), '/storage/emulated/0/Download', 'v5：手机目录默认 Download');
  // v6：老用户升级上来不该被凭空塞一个桌面图标 —— 只有全新配置才是 pending。
  // 这条用例是从磁盘读出 config.json 的（raw 非空），所以应当是 off。
  assert.strictEqual(s.get('shortcutState'), 'off', 'v6：升级上来的配置不自动建桌面图标');
  // v7：虚拟屏默认带上状态栏和导航条（用户 m29343「桌面端和手机布局不一样」，
  // 缺的就是这两条 —— App 竖向多占约 100px）。升级上来的老配置也要一并打开，
  // 否则所有人继续觉得两边排版对不上。
  assert.strictEqual(s.get('showSystemBars'), true, 'v7：虚拟屏默认画系统栏');
  // v8：主页多了「月历 + 待办」，提醒默认开（待办不提醒等于没写）。
  assert.strictEqual(s.get('taskRemind'), true, 'v8：默认每天提醒一次');
  assert.strictEqual(s.get('taskRemindTime'), '09:00', 'v8：默认早上九点');
  // v9：日历与待办可以「收起」整块让给投屏窗口，默认不收起。
  assert.strictEqual(s.get('homeCollapsed'), false, 'v9：默认不收起日历');
  assert.strictEqual(s.get('theme'), 'dark', 'v10：升级上来的也一并换成深色');
  fs.rmSync(dir, { recursive: true, force: true });
});

t('v7：用户自己关掉系统栏，不再被迁移扳回来', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    version: 7, theme: 'dark', showSystemBars: false,
  }), 'utf8');
  const s = new Store(dir);
  assert.strictEqual(s.get('showSystemBars'), false, '已经到 v7 的配置不该被迁移覆盖');
  fs.rmSync(dir, { recursive: true, force: true });
});

t('v6：全新配置（没有 config.json）才自动建桌面图标', () => {
  const dir = tmpDir();
  const s = new Store(dir);
  assert.strictEqual(s.get('shortcutState'), 'pending', '第一次运行要在桌面放个图标');
  assert.strictEqual(s.get('version'), 19);
  assert.strictEqual(s.get('showSystemBars'), true, 'v7：默认画系统栏');
  assert.strictEqual(s.get('taskRemind'), true, 'v8：默认开提醒');
  assert.strictEqual(s.get('homeCollapsed'), false, 'v9：默认不收起日历');
  fs.rmSync(dir, { recursive: true, force: true });
});

t('v8：用户自己关掉提醒、改过时间，不再被迁移扳回来', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    version: 8, theme: 'dark', taskRemind: false, taskRemindTime: '21:30',
  }), 'utf8');
  const s = new Store(dir);
  assert.strictEqual(s.get('taskRemind'), false, '已经到 v8 的配置不该被迁移覆盖');
  assert.strictEqual(s.get('taskRemindTime'), '21:30');
  fs.rmSync(dir, { recursive: true, force: true });
});

t('v9：用户自己收起过日历，重启后不该又弹回来', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    version: 9, theme: 'dark', homeCollapsed: true,
  }), 'utf8');
  const s = new Store(dir);
  assert.strictEqual(s.get('homeCollapsed'), true, '用户收起过就记着，别每次启动弹回来');
  fs.rmSync(dir, { recursive: true, force: true });
});

t('v10：用户自己切回浅色，不再被迁移扳回深色', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    version: 14, theme: 'light', homeCollapsed: false,
  }), 'utf8');
  const s = new Store(dir);
  assert.strictEqual(s.get('theme'), 'light', '迁移只跑一次，用户的选择不能被扳回来');
  fs.rmSync(dir, { recursive: true, force: true });
});

t('v3：pinned 是数组且可以去重后保存', () => {
  const dir = tmpDir();
  const s = new Store(dir);
  assert.deepStrictEqual(s.get('pinned').length > 0, true);
  s.patch({ pinned: ['com.tencent.mm'] });
  s.save();
  const s2 = new Store(dir);
  assert.deepStrictEqual(s2.get('pinned'), ['com.tencent.mm']);
  fs.rmSync(dir, { recursive: true, force: true });
});

t('已经是 v2 的配置：用户自己选的深色不被迁移扳回去', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    version: 2, theme: 'dark', showNavBar: false,
  }), 'utf8');
  const s = new Store(dir);
  assert.strictEqual(s.get('theme'), 'dark');
  // v4 迁移只针对版本号 < 4 的配置，v2 也在其中：navBar 会被打开一次。
  assert.strictEqual(s.get('showNavBar'), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

t('已经是 v4 的配置：用户自己关掉导航栏不被迁移扳回来', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    version: 4, theme: 'light', showNavBar: false,
  }), 'utf8');
  const s = new Store(dir);
  assert.strictEqual(s.get('showNavBar'), false, '迁移只跑一次，不能再扳回来');
  assert.strictEqual(s.get('theme'), 'dark', 'v10 之前的老配置会被换成深色');
  fs.rmSync(dir, { recursive: true, force: true });
});

t('正常的配置文件：读得回来', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    version: 14, theme: 'light', lastPhoneIp: '192.168.1.10',
    phones: [{ model: 'PPG-AN00', serial: 'adb-AVAY', ip: '192.168.1.10' }],
  }), 'utf8');
  const s = new Store(dir);
  assert.strictEqual(s.get('theme'), 'light', '已经是当前版本的配置原样读回来');
  assert.strictEqual(s.get('lastPhoneIp'), '192.168.1.10');
  assert.strictEqual(s.get('phones').length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

t('带 BOM 的配置文件：必须能读（否则会丢光用户配置）', () => {
  const dir = tmpDir();
  const body = JSON.stringify({
    version: 14, theme: 'light', lastPhoneIp: '192.168.1.10',
    phones: [{ model: 'PPG-AN00', serial: 'adb-AVAY', ip: '192.168.1.10' }],
    windowBounds: { x: 480, y: 54, width: 1600, height: 1096 },
  }, null, 2);
  // 手工写 BOM + 内容
  fs.writeFileSync(path.join(dir, 'config.json'),
    Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(body, 'utf8')]));
  const s = new Store(dir);
  assert.strictEqual(s.get('theme'), 'light', 'BOM 不该让配置失效（也不该触发迁移改主题）');
  assert.strictEqual(s.get('lastPhoneIp'), '192.168.1.10');
  assert.strictEqual(s.get('phones').length, 1, '记住的手机不能丢');
  assert.strictEqual(s.get('windowBounds').width, 1600, '窗口位置不能丢');
  fs.rmSync(dir, { recursive: true, force: true });
});

t('带 BOM 的配置读进来后 save 一次，BOM 必须消失且内容保留', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'config.json');
  const body = JSON.stringify({ version: 14, theme: 'light', lastPhoneIp: '1.2.3.4' });
  fs.writeFileSync(file,
    Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(body, 'utf8')]));
  const s = new Store(dir);
  s.set('wallpaper', 'aurora');
  s.save();
  const bytes = fs.readFileSync(file);
  assert.notStrictEqual(bytes[0], 0xEF, 'save 之后不能再有 BOM');
  const again = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(again.theme, 'light');
  assert.strictEqual(again.lastPhoneIp, '1.2.3.4');
  assert.strictEqual(again.wallpaper, 'aurora');
  fs.rmSync(dir, { recursive: true, force: true });
});

t('真坏掉的 JSON：留 .bad 备份，不静默抹掉', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, '{ this is not json', 'utf8');
  const s = new Store(dir);
  assert.strictEqual(s.get('theme'), 'dark', '坏文件回落到默认值（v10 起是深色）');
  assert.ok(fs.existsSync(file + '.bad'), '原文件要留一份 .bad');
  assert.strictEqual(fs.readFileSync(file + '.bad', 'utf8'), '{ this is not json');
  fs.rmSync(dir, { recursive: true, force: true });
});

t('patch：只改给定的键，其余保留', () => {
  const dir = tmpDir();
  const s = new Store(dir);
  s.patch({ theme: 'light', lastPhoneIp: '192.168.1.10' });
  assert.strictEqual(s.get('theme'), 'light', '用户切回浅色要生效');
  assert.strictEqual(s.get('quality'), 'balanced', '没碰的键保持默认');
  fs.rmSync(dir, { recursive: true, force: true });
});

t('rememberPhone：同一 serial 只留一条，最多 5 台', () => {
  const dir = tmpDir();
  const s = new Store(dir);
  for (let i = 0; i < 7; i++) {
    s.rememberPhone({ model: 'M' + i, serial: 's' + i, ip: '10.0.0.' + i });
  }
  let list = s.get('phones');
  assert.strictEqual(list.length, 5, '最多留 5 台');
  assert.strictEqual(list[0].serial, 's6', '最新的一台排最前');
  s.rememberPhone({ model: 'M6', serial: 's6', ip: '10.0.0.99' });
  list = s.get('phones');
  assert.strictEqual(list.length, 5, '重复 serial 不该新增');
  assert.strictEqual(list[0].ip, '10.0.0.99', '重复的会更新 ip');
  assert.strictEqual(s.get('lastPhoneIp'), '10.0.0.99');
  fs.rmSync(dir, { recursive: true, force: true });
});

t('rememberPhone：ip 为空时不动 lastPhoneIp', () => {
  const dir = tmpDir();
  const s = new Store(dir);
  s.patch({ lastPhoneIp: '192.168.1.10' });
  s.rememberPhone({ model: 'PPG-AN00', serial: 'adb-AVAY', ip: '' });
  assert.strictEqual(s.get('lastPhoneIp'), '192.168.1.10');
  fs.rmSync(dir, { recursive: true, force: true });
});

t('v14：整套删掉「清晰度优先」，老配置里的字段也抹掉', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    version: 13, theme: 'dark', crispDisplay: true, resizeDisplay: false,
    vdSizeMode: 'follow', vdWidth: 1264, vdHeight: 2800, vdDpi: 560,
  }), 'utf8');
  const s = new Store(dir);
  // 用户 m32820「算了 不要清晰度有限这个选项了 这明显就是有bug吧…bug太多了」
  assert.strictEqual(s.get('crispDisplay'), undefined, '字段要真的删掉，不能留个 false');
  assert.ok(!Object.prototype.hasOwnProperty.call(s.all(), 'crispDisplay'), '连 key 都不该在');
  assert.strictEqual(s.get('version'), 19);
  // 其余字段不受影响
  assert.strictEqual(s.get('vdSizeMode'), 'follow');
  assert.strictEqual(s.get('vdDpi'), 560);
  // 再读一次不会被迁移链重新写回来
  s.save();
  const s2 = new Store(dir);
  assert.strictEqual(s2.get('crispDisplay'), undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

t('v16：退回自由布局，「窗口固定布局」字段整套抹掉', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    version: 15, theme: 'dark', fixedWindows: true,
    windows: { 'com.zhihu.android': { x: 99, y: 0, w: 476, h: 1127 } },
  }), 'utf8');
  const s = new Store(dir);
  // 用户 m33294「退回吧 不固定窗口 我发现不对」：不是关掉开关，是功能不存在了
  assert.strictEqual(s.get('fixedWindows'), undefined, '字段要真的删掉，不能留个 false');
  assert.ok(!Object.prototype.hasOwnProperty.call(s.all(), 'fixedWindows'), '连 key 都不该在');
  assert.strictEqual(s.get('version'), 19);
  // v17 起位置记忆不再参与摆放，迁移会把它清掉（见下一条用例）
  assert.deepStrictEqual(s.get('windows'), {});
  // 再读一次不会被迁移链重新写回来
  s.save();
  const s2 = new Store(dir);
  assert.strictEqual(s2.get('fixedWindows'), undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

t('v17：窗口改成 1/3 页三列摆放，位置记忆停用并清空', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    version: 16, theme: 'dark',
    keepWindowPosition: true,
    windows: {
      'com.zhihu.android': { x: 278, y: 28, w: 472, h: 1086 },
      'com.tencent.mm': { x: 536, y: 72, w: 472, h: 1094 },
    },
  }), 'utf8');
  const s = new Store(dir);
  // 用户 m33542「投屏窗口打开的时候默认按照 1/3 页面铺满 从左到右依次排列」：
  // 记忆位置会让第一个窗口停在 x=278 这种旧坐标上，必须退场。
  assert.deepStrictEqual(s.get('windows'), {}, '旧坐标要清掉');
  assert.strictEqual(s.get('keepWindowPosition'), false, '也该停止再记');
  assert.strictEqual(s.get('version'), 19);
  // 其余字段不受影响（主题、待办收起状态等）
  assert.strictEqual(s.get('theme'), 'dark');
  fs.rmSync(dir, { recursive: true, force: true });
});

t('v18：连上手机后默认 10 秒自动熄屏（老配置也一并打开）', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    version: 17, theme: 'light', autoScreenOff: false,
  }), 'utf8');
  const s = new Store(dir);
  // 用户 m35330 第 4 条：「在设置中加个 连接上工作台 默认 10 秒息屏」。
  assert.strictEqual(s.get('autoOffSec'), 10, '默认 10 秒');
  assert.strictEqual(s.get('version'), 19);
  // 用户自己后来选「关闭」（0）不能被迁移扳回 10
  s.patch({ autoOffSec: 0 });
  const s2 = new Store(dir);
  assert.strictEqual(s2.get('autoOffSec'), 0, '关闭状态要保住');
  fs.rmSync(dir, { recursive: true, force: true });
});

t('v18：用户选 0 秒关闭，不会被 v18 迁移再次打开', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    version: 19, autoOffSec: 0,
  }), 'utf8');
  const s = new Store(dir);
  assert.strictEqual(s.get('autoOffSec'), 0);
  assert.strictEqual(s.get('version'), 19);
  fs.rmSync(dir, { recursive: true, force: true });
});

t('v19：记住的手机列表里把模拟器清掉，模拟器 IP 也不再当 lastPhoneIp', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    version: 18,
    lastPhoneIp: '10.0.2.15',
    phones: [
      { serial: 'emulator-5558', model: 'Android SDK built for x86 64', ip: '10.0.2.15' },
      { serial: 'adb-<phone-serial>-fj7pns (2)._adb-tls-connect._tcp', model: 'PPG-AN00', ip: '192.168.1.10' },
    ],
  }), 'utf8');
  const s = new Store(dir);
  const phones = s.get('phones') || [];
  // 2026-12-02 实测：模拟器混进 phones 后，真机一掉线就被顶替成「已连接」。
  assert.strictEqual(phones.length, 1, '模拟器那条要清掉');
  assert.ok(String(phones[0].serial).includes('fj7pns'), '真机记录要留着');
  assert.strictEqual(s.get('lastPhoneIp'), '', '模拟器 IP 不能留在 lastPhoneIp');
  assert.strictEqual(s.get('version'), 19);
  fs.rmSync(dir, { recursive: true, force: true });
});

t('v19：lastPhoneIp 是真机 IP 时不动它', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    version: 18,
    lastPhoneIp: '192.168.1.10',
    phones: [{ serial: 'emulator-5558', ip: '10.0.2.15' }],
  }), 'utf8');
  const s = new Store(dir);
  assert.strictEqual(s.get('lastPhoneIp'), '192.168.1.10');
  assert.deepStrictEqual(s.get('phones'), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

console.log('----------------------------------------');
console.log(`pass=${pass} fail=${fail}`);
process.exitCode = fail ? 1 : 0;
