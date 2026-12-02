'use strict';
// adb/session 层的纯逻辑单测（不依赖手机）

const assert = require('assert');
const { scrcpySocketName, serverArgs, Adb, newDisplayArg, captureOrientationArg } = require('../src/main/adb');

let pass = 0, fail = 0;
// 异步用例（devicesAsync 那几条）先挂起，末尾统一结算。
// 不这么做的话 async 函数抛的错会变成 unhandled rejection，用例静默「通过」。
const pending = [];
function t(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      pending.push(r.then(
        () => { console.log('  ok   ' + name); pass++; },
        (e) => { console.log('  FAIL ' + name + ' :: ' + (e && e.message)); fail++; },
      ));
      return;
    }
    console.log('  ok   ' + name); pass++;
  } catch (e) {
    console.log('  FAIL ' + name + ' :: ' + (e && e.message)); fail++;
  }
}

console.log('== adb.js ==');

t('scrcpySocketName: scid 格式化', () => {
  assert.strictEqual(scrcpySocketName(-1), 'scrcpy');
  assert.strictEqual(scrcpySocketName(null), 'scrcpy');
  assert.strictEqual(scrcpySocketName(1), 'scrcpy_00000001');
  assert.strictEqual(scrcpySocketName(0xdead), 'scrcpy_0000dead');
  // Java 是 String.format("_%08x", scid)，必须小写 8 位
  assert.strictEqual(scrcpySocketName(0xabc), 'scrcpy_00000abc');
});

t('serverArgs 首个参数是版本号（Java 严格比对）', () => {
  const a = serverArgs({ scid: 1 });
  assert.strictEqual(a[0], '5.0.1');
  assert.ok(a.includes('scid=1'));            // 十六进制小写、无 0x
  assert.ok(a.includes('tunnel_forward=true'));
  assert.ok(a.includes('video=true'));
  assert.ok(a.includes('audio=false'));
  assert.ok(a.includes('control=true'));
  assert.ok(a.includes('send_device_meta=true'));
  assert.ok(a.includes('send_frame_meta=true'));
  assert.ok(a.includes('send_dummy_byte=true'));
  assert.ok(a.includes('send_stream_meta=true'));
});

t('serverArgs new_display 与 keep_active', () => {
  const a = serverArgs({ scid: 7, newDisplay: '720x1560/320', keepActive: true });
  assert.ok(a.includes('new_display=720x1560/320'));
  assert.ok(a.includes('keep_active=true'));
  assert.ok(a.includes('vd_system_decorations=false'));
  assert.ok(a.includes('vd_destroy_content=true'));
  assert.ok(a.includes('display_ime_policy=local'));
  assert.strictEqual(a[1], 'scid=7');
});

t('serverArgs 画质参数', () => {
  const a = serverArgs({ scid: 2, videoBitRate: 8000000, maxFps: 60, maxSize: 2340 });
  assert.ok(a.includes('video_bit_rate=8000000'));
  assert.ok(a.includes('max_fps=60'));
  assert.ok(a.includes('max_size=2340'));
});

t('serverArgs: 默认不开音频，且不带任何 audio_* 参数', () => {
  const a = serverArgs({ scid: 1 });
  assert.ok(a.includes('audio=false'));
  assert.ok(!a.some((s) => s.startsWith('audio_codec=')));
  assert.ok(!a.some((s) => s.startsWith('audio_source=')));
  assert.ok(!a.some((s) => s.startsWith('audio_bit_rate=')));
});

t('serverArgs: 开音频才带 audio_codec / audio_source / audio_bit_rate', () => {
  const a = serverArgs({ scid: 1, audio: true });
  assert.ok(a.includes('audio=true'));
  assert.ok(a.includes('audio_codec=opus'));
  assert.ok(a.includes('audio_source=output'));
  assert.ok(a.includes('audio_bit_rate=128000'));
});

t('serverArgs: 音频参数按传入值走（mic / aac / 自定义码率）', () => {
  const a = serverArgs({ scid: 1, audio: true, audioSource: 'mic', audioCodec: 'aac', audioBitRate: 64000 });
  assert.ok(a.includes('audio_codec=aac'));
  assert.ok(a.includes('audio_source=mic'));
  assert.ok(a.includes('audio_bit_rate=64000'));
});

t('devices() 解析与按 model 去重', () => {
  const adb = new Adb({ adbPath: 'x' });
  const fake = [
    { serial: 'adb-A_1', state: 'device', model: 'PPG-AN00', online: true },
    { serial: 'adb-A_2', state: 'device', model: 'PPG-AN00', online: true },  // 同一台（F6）
    { serial: 'emulator-5558', state: 'device', model: 'Android_SDK', online: true },
    { serial: 'adb-B_offline', state: 'offline', model: 'X', online: false },
  ];
  const picked = adb.pickPhone(fake);
  assert.strictEqual(picked.length, 2);
  assert.strictEqual(picked[0].serial, 'adb-A_1');
  assert.strictEqual(picked[1].serial, 'emulator-5558');
});

t('isWireless / isEmulator 判据', () => {
  // 用 devices() 的真实解析（喂文本）
  const samples = [
    'adb-<phone-serial>-fj7pns._adb-tls-connect._tcp device product:PPG-AN00 model:PPG_AN00 device:PPG-AN00 transport_id:3',
    '192.168.1.10:5555 device product:PPG-AN00 model:PPG_AN00 device:PPG-AN00 transport_id:4',
    'emulator-5558 device product:sdk_phone64_x86_64 model:Android_SDK_built_for_x86_64 device:emu64x transport_id:2',
  ].join('\r\nList of devices attached\r\n');
  // 直接复用解析逻辑：临时替换 sync
  const adb = new Adb({ adbPath: 'x' });
  adb.sync = () => 'List of devices attached\n' + samples;
  const list = adb.devices();
  assert.strictEqual(list.length, 3);
  assert.strictEqual(list[0].model, 'PPG AN00');   // model 下划线还原为空格
  assert.strictEqual(list[0].isWireless, true);
  assert.strictEqual(list[1].isWireless, true);    // :5555
  assert.strictEqual(list[2].isEmulator, true);
  assert.strictEqual(list[2].isWireless, false);
});

// 实测踩过的坑：无线调试的 mDNS 名里带空格（同一台机器两条记录时出现
// " (2)"），按空白切列会把 serial 截断、state 读成 mDNS 后缀，这台真机
// 就被当成离线筛掉了（A：exe 明明连着手机却一直开不出窗口）。
t('devices(): serial 里带空格的无线设备要完整解析', () => {
  const adb = new Adb({ adbPath: 'x' });
  adb.sync = () => 'List of devices attached\n'
    + 'adb-<phone-serial>-fj7pns (2)._adb-tls-connect._tcp device '
    + 'product:PPG-AN00 model:PPG_AN00 device:HNPPG transport_id:1\n'
    + 'emulator-5558          device product:sdk_phone64_x86_64 '
    + 'model:Android_SDK_built_for_x86_64 device:emu64x transport_id:2\n\n';
  const list = adb.devices();
  assert.strictEqual(list.length, 2);
  assert.strictEqual(list[0].serial, 'adb-<phone-serial>-fj7pns (2)._adb-tls-connect._tcp');
  assert.strictEqual(list[0].state, 'device');
  assert.strictEqual(list[0].online, true);
  assert.strictEqual(list[0].model, 'PPG AN00');
  assert.strictEqual(list[0].transportId, 1);
  assert.strictEqual(list[1].serial, 'emulator-5558');
  assert.strictEqual(list[1].state, 'device');
});

t('devices(): unauthorized / offline 仍按 state 关键词正确定位', () => {
  const adb = new Adb({ adbPath: 'x' });
  adb.sync = () => 'List of devices attached\n'
    + 'adb-X_1 :=_adb-tls-connect._tcp unauthorized usb:1-1 transport_id:9\n'
    + '192.168.1.10:5555   offline transport_id:10\n';
  const list = adb.devices();
  assert.strictEqual(list[0].state, 'unauthorized');
  assert.strictEqual(list[0].online, false);
  assert.strictEqual(list[0].serial, 'adb-X_1 :=_adb-tls-connect._tcp');
  assert.strictEqual(list[1].state, 'offline');
  assert.strictEqual(list[1].online, false);
});

// 每 3 秒的自动重连不能走同步版（execFileSync 会把整个主进程按住）。
// 异步版必须与同步版解析结果逐字段一致，否则轮询和 IPC 会看到两份不同的世界。
t('devicesAsync(): 与 devices() 解析结果完全一致，且是异步非阻塞的', async () => {
  const text = 'List of devices attached\n'
    + 'adb-<phone-serial>-fj7pns (2)._adb-tls-connect._tcp device '
    + 'product:PPG-AN00 model:PPG_AN00 device:HNPPG transport_id:1\n'
    + '192.168.1.10:5555 device product:PPG-AN00 model:PPG_AN00 device:PPG-AN00 transport_id:4\n'
    + 'emulator-5558 device product:sdk_phone64_x86_64 '
    + 'model:Android_SDK_built_for_x86_64 device:emu64x transport_id:2\n'
    + 'adb-X_1 :=_adb-tls-connect._tcp unauthorized usb:1-1 transport_id:9\n'
    + '192.168.1.10:5555   offline transport_id:10\n';
  const a = new Adb({ adbPath: 'x' });
  a.sync = () => text;
  const a2 = new Adb({ adbPath: 'x' });
  a2.exec = async () => text;

  const s = a.devices();
  const p = a2.devicesAsync();
  assert.ok(p && typeof p.then === 'function', 'devicesAsync 必须返回 Promise');
  const as = await p;
  assert.strictEqual(as.length, s.length);
  assert.deepStrictEqual(as, s);
  // 再钉一遍最容易读错的三个：带空格的 mDNS 名、离线设备的 online、模拟器判据
  assert.strictEqual(as[0].serial, 'adb-<phone-serial>-fj7pns (2)._adb-tls-connect._tcp');
  assert.strictEqual(as[4].online, false);
  assert.strictEqual(as[2].isEmulator, true);
  // 异步版不许碰同步通道（碰了就等于没修）
  assert.strictEqual(a2.sync, Adb.prototype.sync);
});

t('devicesAsync(): adb 失败时抛错，由调用方兜住', async () => {
  const adb = new Adb({ adbPath: 'x' });
  adb.exec = async () => { throw new Error('adb: no such device'); };
  let threw = false;
  try { await adb.devicesAsync(); } catch (_) { threw = true; }
  assert.strictEqual(threw, true);
});

// ---- 虚拟屏几何（手势区污染的根源，必须钉死） ----
//
// 实测：虚拟屏尺寸 ≠ 物理屏（1264x2800）时，SystemUI 把 displayId=0 的
// GestureNavBottom.touchableRegion 按虚拟屏尺寸重算并写死，关窗后不恢复，
// 用户表现为「返回手势、上滑回桌面全失效」。所以 follow 模式必须产出一个
// 不指定宽高的 new_display 值。

t('newDisplayArg: follow 不指定宽高（不污染手势区）', () => {
  assert.strictEqual(newDisplayArg({ mode: 'follow' }), '');
  assert.strictEqual(newDisplayArg({ mode: 'follow', dpi: 0 }), '');
  // 只带 dpi 也是合法的 follow 形态（服务端仍取主屏宽高）
  assert.strictEqual(newDisplayArg({ mode: 'follow', dpi: 560 }), '/560');
});

t('newDisplayArg: custom 写死宽高与 dpi', () => {
  assert.strictEqual(
    newDisplayArg({ mode: 'custom', width: 720, height: 1560, dpi: 320 }),
    '720x1560/320',
  );
  // 无 dpi 时按 scrcpy 的 <w>x<h> 形态
  assert.strictEqual(newDisplayArg({ mode: 'custom', width: 720, height: 1560 }), '720x1560');
  // 宽高非法时退回 follow，避免发出 new_display=0x0
  assert.strictEqual(newDisplayArg({ mode: 'custom', width: 0, height: 1560 }), '');
});

t('newDisplayArg: landscape 时宽高互换', () => {
  assert.strictEqual(
    newDisplayArg({ mode: 'custom', width: 720, height: 1560, dpi: 320, orientation: 'landscape' }),
    '1560x720/320',
  );
  // 已经比宽更宽就不再换
  assert.strictEqual(
    newDisplayArg({ mode: 'custom', width: 2000, height: 1000, dpi: 320, orientation: 'landscape' }),
    '2000x1000/320',
  );
});

t('captureOrientationArg: 恒为 0，横屏也不旋转采集', () => {
  // 横屏靠「虚拟屏本身建成横的」（custom 物理屏宽高互换），采集方向恒 0。
  // 2026-11-27 真机定论：follow + capture 90 输出尺寸对但画面侧躺（内容整体转了 90°），
  // custom 横屏 + capture 0 才是 App 真按横屏排版。两张画布 PNG 肉眼比对过。
  assert.strictEqual(captureOrientationArg('portrait'), '0');
  assert.strictEqual(captureOrientationArg(undefined), '0');
  assert.strictEqual(captureOrientationArg('landscape'), '0');
});

t('serverArgs: 只在有值时才带 angle / capture_orientation / flex_display', () => {
  const bare = serverArgs({ scid: 1 });
  assert.ok(!bare.some((a) => a.startsWith('angle=')));
  assert.ok(!bare.some((a) => a.startsWith('capture_orientation=')));
  assert.ok(!bare.some((a) => a.startsWith('flex_display=')));

  const full = serverArgs({
    scid: 1, angle: 90, captureOrientation: '90', flexDisplay: true, screenOffTimeout: 60000,
  });
  assert.ok(full.includes('angle=90'));
  assert.ok(full.includes('capture_orientation=90'));
  assert.ok(full.includes('flex_display=true'));
  assert.ok(full.includes('screen_off_timeout=60000'));
});

t('serverArgs: new_display 为空串时不发这个参数', () => {
  const a = serverArgs({ scid: 1, newDisplay: '' });
  assert.ok(!a.some((s) => s.startsWith('new_display=')), 'follow 模式下不该出现 new_display=');
  const b = serverArgs({ scid: 1, newDisplay: '/560' });
  assert.ok(b.includes('new_display=/560'));
});

// 2026-11-28 用户 m25023 第 2 条：「你在后台运行修改的时候为什么我的手机界面
// 也会变动？」—— scrcpy 服务端 power_on 默认 true，会在每次 new_display 建
// session 前把物理屏点亮。我们做虚拟屏投屏，物理屏亮不亮与出帧无关（熄屏时虚拟
// 屏照常出帧），所以默认必须发 power_on=false。
t('serverArgs: 默认 power_on=false（建会话不许顺手点亮手机屏幕）', () => {
  const a = serverArgs({ scid: 1 });
  assert.ok(a.includes('power_on=false'), '默认必须禁止自动点亮：' + a.join(' '));
  assert.ok(!a.includes('power_on=true'));
});
t('serverArgs: 显式要 powerOn 时才发 true', () => {
  const a = serverArgs({ scid: 1, powerOn: true });
  assert.ok(a.includes('power_on=true'));
});

// 等所有异步用例结算完再报数（见文件头 pending 的注释）
Promise.all(pending).then(() => {
  console.log('----------------------------------------');
  console.log('pass=' + pass + ' fail=' + fail);
  // 不要用 process.exit()：Windows 上还有正在关闭的 libuv 句柄时强退会撞
  // `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)` 变成 exit 1，把全绿报成失败。
  process.exitCode = fail ? 1 : 0;
});
