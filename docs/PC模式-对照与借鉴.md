# 平板 PC 模式 ⇄ 手机工作台：相似处与可借鉴点

调研日期 2026-11-26。调研对象：三星 DeX（Classic / New）、华为电脑模式（HarmonyOS 5.1–7.0）、
小米工作台模式、联想 HorizonOS、Google 原生 desktop windowing（Android 15 QPR1 / 16 / 17）、
iPad Stage Manager；系统层证据取自 AOSP 源码（`android14-release` / `android16-release`）与
`source.android.com` 官方文档，实测机为 Honor PPG-AN00（Android 17）与 AOSP Android 14 模拟器。

---

## 0. 一句话结论

**是同一件事的两种实现。** 平板 PC 模式是「让系统自己在第二块屏上长出桌面」，手机工作台是
「我们自己在一堆虚拟屏外面套一个桌面」。**架构上我们比他们更自由**（不必改系统、不必重启 App、
不必让厂商给 launcher 开权限），但**交互上他们已经替我们踩完了所有雷**——尤其是「窗口状态怎么记」
和「键盘该绑哪些键」这两件，全行业的失败点高度重合，照抄能省一大截试错。

另外有三件事**不能抄**，抄了就是白干（第 4 节，有 AOSP 源码级证据）。

---

## 1. 结构性同构：六点是一样的

| # | 平板 PC 模式 | 手机工作台 |
|---|---|---|
| 1 | 给 App 一块**非默认屏**（外接 / 虚拟），不是把主屏放大 | 每 App 一块 `VirtualDisplay`，主屏不动 |
| 2 | **双形态共存**：手机/平板照常用，桌面屏独立跑 | 手机留在手里，App 开在电脑上 |
| 3 | 都要解决「App 是按单任务全屏设计的」→ 三档降级 | 同，且更极端（虚拟屏连 launcher 都没有） |
| 4 | **壳归属**问题：谁画标题栏/任务栏/最近任务 | 我们已定：PC 端自绘（`createWindowFor` `app.js:1039`） |
| 5 | 鼠标语义 ⇄ 触摸语义的翻译层 | `edgeBack` `app.js:1737`、wheel 取反、`KEYMAP` `app.js:1841` |
| 6 | 「进入桌面模式」是一个显式动作 | 「点一个 App = 开一个窗」，粒度更细的同一种动作 |

第 4 点最关键：**华为/三星/AOSP 的桌面壳一律是系统自绘的**，App 无权接管（标题栏、关闭/最大化、
任务栏都画在 App 之上，App 只能靠 insets 避让）。我们在 PC 端自绘，等于把他们的 SystemUI 换成了
我们自己的渲染进程——同一个位置，同一类问题。

---

## 2. 值得借鉴的八条（按价值排序）

### 2.1 「桌面形态 vs 触控形态」是按窗口记的一个状态 ★最该抄

Android 16 的结构性设计（AOSP desktop-windowing 文档）：

> 触控优先 = 全屏启动 + 临时任务栏；桌面优先 = 自由窗口启动 + 常驻任务栏 +
> **按窗口自己保存的模式恢复**。

对应到我们：**每个窗口要独立记住它自己的形态**（平铺 / 铺满 / 1:1 / 换档比例 / 最小化），
重开这个 App 时回到上次那个形态。

现状是缺的。`store.js:67` 的注释画了 `{x,y,w,h,hidden,fullscreen}`，但
`rememberGeometry()`（`app.js:1566`）**只写 x/y/w/h 四个数**，`hidden` / `fullscreen` / 缩放档位
一个都没落盘；`winGeometry()`（`app.js:904`）也只读这四个。所以：

- 隐藏了窗口再重启 exe → 窗口全回来，不是上次的隐藏状态；
- 用 `cycleWinSize` 换到 50% 再关掉重开 → 大小回到了记忆值，但「用户是按 50% 那档在用」这件事丢了。

这是**全行业最大的用户抱怨第一名**（见 2.2），也是我们自己能低成本补齐的。

### 2.2 窗口记忆要有「环境指纹」，否则记忆值会反过来坑人

全行业抱怨高度一致：**DeX 根本不记忆窗口尺寸位置**、Android 原生的窗口恢复「mostly broken」、
iPadOS 26 移除 Slide Over 被骂。**键位语义漂移**同理——三星 One UI 8 把 `Alt+Tab` 从「切任务」改成
「弹快速切换托盘」，`Win+Tab` 才进最近应用，这是 DeX 用户抱怨最集中的一处。

我们已经踩过这个坑一次并且修对了：`winGeometry()` 里旧版本留下的 350×775 记忆值会挡住新默认值，
所以加了「记忆值 < 新默认 72% 就作废」（`app.js:921` `memTooSmall`），以及「记忆值必须夹回舞台
可视范围，否则来回喂成 7000px 舞台」（`app.js:939-940`）。

**教训固化下来**：任何记忆值都要带一个「在什么环境下产生的」判据（舞台尺寸、屏幕 DPI、
画质档、虚拟屏模式 follow/custom），环境变了就降级而不是硬套。

### 2.3 键盘表直接照抄三家交集（这不需要发明）

三家官方键位取交集后，落到我们 PC 端该绑的：

| 键 | 动作 | 依据 | 我方落点 |
|---|---|---|---|
| `Alt+Tab` | 在已开的窗口间轮换 | DeX / 华为 / AOSP 都有 | 新增，见下 |
| `Win` / `Meta` | 打开应用抽屉 | DeX `Win`=应用抽屉 | 打开 `#app-library` |
| `Win+←/→` | 贴左/贴右半屏 | DeX `Windows+←/→` | 复用 `toggleFillStage`（`app.js:1270`）做半屏变体 |
| `Win+↑` | 最大化 | DeX / 华为 `鸿蒙键+↑` | 已有：双击标题栏 `toggleFillStage` |
| `Win+↓` / `Win+M` | 最小化 | DeX `Win+方向键` / 华为 `鸿蒙键+M` | 已有 `toggleMinimize` `app.js:1248` |
| `Ctrl+W` / `Alt+F4` | 关闭当前窗口 | 华为 `Alt+F4` / iPad `⌘W` | 已有 `closeWindow` `app.js:1581` |
| `Win+D` | 全部最小化 / 还原 | DeX `Win+D`=Home | 已有 `hideAllWindows` `app.js:1421` / `restoreAllWindows` `app.js:1444` |
| `Ctrl+Tab` | 在窗口内切 App？（不做） | —— | 一窗一 App，无意义 |

现状：**一个都没有。** 键盘监听只有两处——`makeKeyboard()` 里的 `keydown`（`app.js:1854`，
只管窗口内注入）和 `app.js:3219` 的全局 `keydown`（只处理 `Escape` 关抽屉/设置/应用库）。
`Alt+Tab` 现在会被浏览器/Electron 拦掉或直接漏给系统。

**重要：`Alt+Tab` 的语义不要自创。** 它必须是「在已开的窗口之间轮换」，不能改成弹任务栏之类的
新东西——DeX 就是这么被骂的。

### 2.4 任务栏模型：我们已经有一个，但没当成任务栏用

两种范式：桌面派用**独立全屏最近任务视图**（DeX `Win+Tab`、AOSP taskbar），移动派把最近任务
**收进任务栏/启动菜单**（华为收进左下启动菜单，**没有**独立全屏最近任务层）。

我们的左栏 `#appbar`（`index.html` 里 `#app-grid` + `#btn-apps-all`）＋ `#hidden-dock`
（`app.js:1421/1444` 的隐藏窗小图标）**合起来已经是一个任务栏雏形**：钉选的 App + 运行中的 App +
隐藏的窗口。缺的是「按 `Win+Tab` 或 `Alt+Tab` 时把它当切换器用」这一层键盘可达性。

不建议学 DeX 的 4 工作区 × 5 App——只有三星和 iPad 有，Android 原生、华为、小米都没有，
且与我们「一窗一 App、窗口独立虚拟屏」的模型冲突。

### 2.5 三档 App 兼容降级：我们一档都没做

DeX 把 App 硬分三档，第三档直接拒绝启动：
`android.hardware.touchscreen required=true` 或 `uses-configuration reqTouchScreen=finger`
的 App **在桌面模式里根本起不来**（不是 letterbox，是拒绝）。

我们目前是「点了就开，开不出来就黑屏等」。`apps.js` 里 grep 不到
`touchscreen` / `resizeableActivity` / `category` 任何一个——**完全没做兼容预判**。

低成本版本：开窗前用 `dumpsys package <pkg>` 或 `cmd package resolve-activity` 拿到
`resizeableActivity` 与所需 feature，把「大概率开不出窗的 App」在应用库里标灰 + 一行说明，
而不是让用户等 5 秒黑屏。中成本版本：真失败了自动回退成「手机主屏镜像一块区域」。

### 2.6 剪贴板双向 + 拖放传文件（DeX for PC 的两个杀手级细节）

DeX for PC 支持：剪贴板共享、**从 DeX 窗口直接拖到 PC 桌面即完成文件复制**、手机通知镜像到 PC。

我们的底子已经在了但没接：

- `control.js:150 getClipboard(copyKey)` 与 `:154 setClipboard(sequence, text, paste)` **已实现**，
  主进程 IPC 没接（`index.js:1202` 的 `session:input` 分支里没有 `getClipboard` 这一项）。
  → 接上之后，「在手机 App 里复制，到 PC 里粘贴」就通了。
- 文件抽屉已有完整 HTTP 文件桥（14 项 API 回归全过），但**没有拖拽**：既不能从 PC 拖文件进
  窗口/抽屉，也不能从窗口把文件拖到资源管理器。DeX 的「拖出去就是复制」体验完全可以照做——
  我们比它更简单，文件桥本来就按路径操作。

### 2.7 「进入方式永远有多条冗余路径」

共性第 6 条：手势 + 系统开关/控制中心 + 键盘快捷键，三条路都要有。DeX 进桌面三法（拖到 DeX 区 /
最近任务选桌面空间 / 点「+」新建），华为三法（四指横滑 / 控制中心 / `Ctrl+鸿蒙键+End`）。

我们现在打开 App **只有一条路**：在左栏/应用库里点。可以低成本补：
`Win` 键开应用库并聚焦搜索框（`#al-search` 已有）、以及「上一条打开过的 App」的快捷键。

### 2.8 「分辨率由显示屏决定，不由模式决定」——我们已经做对了，别再改回去

DeX 明确要求用外接屏自己的显示设置，Android 17 干脆做成 per-display，iPad 亦然。

这正是 `newDisplayArg()`（`adb.js:374`）默认 `mode='follow'`（只传 dpi、宽高由服务端取主屏尺寸）
的理论依据，也是「虚拟屏尺寸 ≠ 物理屏会写坏 `GestureNavBottom.touchableRegion`」那条实测的
上位解释。**这条别动**，`custom` 模式继续当高级选项。

---

## 3. 我们已经领先于他们的地方（别自我怀疑）

### 3.1 切形态不重建 App

共性第 7 条：**切模式必然重建 App，只有白名单例外**——华为默认全部重建，白名单只有 6 个
（浏览器、图库、备忘录、天生会画、音乐、视频、阅读）；三星官方也写「启动或结束 DeX 时 App 可能
被结束」。这是全行业默认接受的代价。

我们天生不吃这个代价：每个 App 一块独立虚拟屏，加/减窗口不影响任何其他 App 的进程与栈。
**这是架构级的优势，现在没被产品语言用起来。**

### 3.2 关窗即销毁、退出不留痕

规格 §6.4 要求 exe 退出时不得留下任何被修改的手机设置，`session.js:625-629` 用
`cmd display disable-display <id>` 清虚拟屏残影。DeX/华为切换时一堆配置项变动
（density / resolution / orientation / screenLayout / screenSize / smallestScreenSize / uiMode /
colorMode 八项）靠 `configChanges` 硬扛——我们没有这套负担。

---

## 4. 不能抄的四条（有源码级证据，抄了就是白干）

### 4.1 不要让系统在虚拟屏上长出任务栏 / launcher / 导航栏 —— 不可能

AOSP 官方明文（system-decorations 页）：

> *the launcher appears only on virtual displays owned by the system. The launcher doesn't display
> content on non-system virtual displays.*
>
> *In Android 10 the status bar isn't supported on secondary displays.*
>
> *The Overviews or Recents system window isn't supported on secondary screens.*

再加上：`DisplayContent.forceDesktopMode()`（`DisplayContent.java:4216-4218`）要求 `!isPrivate()`；
`DisplayWindowSettings.java:210-219` 非默认屏 `shouldShowSystemDecors` 默认 **false**；
`DisplayContent.supportsSystemDecorations()`（`:5671-5679`）三道闸全过才行。

scrcpy 造的虚拟屏 owner 是 `com.android.shell`(uid 2000)，**永远不是 system**。
实测虚拟屏上零窗口、`mCurrentFocus=null`。

→ 所以 `vd_system_decorations` 那个开关（`adb.js:350` / `session.js:115` **默认 false**）
打开也不会有 launcher/任务栏。`probe-vd-decorations.js` 这个探针要跑就跑，但**别指望它是解法**。
壳只能自己画——这与我们的架构选择完全一致。

### 4.2 不要把 Android 16/17 原生 desktop windowing 用在我们的虚拟屏上

WM 判据三条：① freeform 支持 ② **系统装饰开启** ③ 默认屏或 content mode switch 开启。
第 2 条直接卡死（见 4.1）。另外 `DesktopExperienceFlags.ENABLE_PROJECTED_DISPLAY_DESKTOP_MODE`
（投影/虚拟屏跑桌面模式的专用 flag）**出厂默认 false**，且
`DesktopModeHelper.canEnterDesktopMode()` 还要 `R.bool.config_isDesktopModeSupported` 且
`R.bool.config_canInternalDisplayHostDesktops`（模拟器上实测 `settings put` 写入成功、
`get` 返回 1、`dumpsys window` 里零 DesktopMode/taskbar 窗口）。

开源复刻圈的结论一致（MagicDesk / android-desk / Android-Dex 全部自绘壳）：
**没有一个项目能让 AOSP 自己的 SystemUI 在应用拥有的虚拟屏上长出任务栏。**

### 4.3 不要改走 UHID 键鼠

`--keyboard=uhid` 的 `UhidManager.mustUseInputPort()` 要求 `SDK_INT >= 35` 且
`displayUniqueId != null` 才会调 `addUniqueIdAssociationByPort()` 把输入设备钉到某块屏。
**Android 15 以下，UHID 就是全局非定向输入，会跑到主屏最上层窗口。**
我们的注入路（`control.js:103 injectKeycode` 14 字节 + 带 displayId 的 `injectTouch`）已经跑通，
没有理由换。

### 4.4 绝对不要往虚拟屏注入 HOME

`adb shell input -d <vd> keyevent 3` 在 AOSP **Android 14** 上会直接打死 system_server：

```
*** FATAL EXCEPTION IN SYSTEM PROCESS: android.ui
java.lang.NullPointerException: ... reduceOnAllTaskDisplayAreas(...) on a null object reference
    at com.android.server.wm.RootWindowContainer.startHomeOnDisplay(RootWindowContainer.java:1409)
```

根因：A14 的 `RootWindowContainer.java:1400-1413` 用 `getDisplayContent(displayId)` **没有 null 检查**，
A16 改成 `getDisplayContentOrCreate(displayId)` 才修好。崩完只有 `adb reboot` 能恢复。

我们已经绕开了（`session.js:523 home()` 走 `am start --display N -n <launcher>/<Activity>`）。
**BUT —— 这里有个真实风险**：

```js
// session.js:526
const comp = 'com.hihonor.android.launcher/com.android.launcher3.SecondaryDisplayLauncher';
```

**硬编码了荣耀的组件名。** 换一个品牌（小米/OPPO/vivo/三星）这个组件根本不存在，
「回桌面」按钮就废了。AOSP 的做法是 `RootWindowContainer.resolveSecondaryHomeActivity()`
（`:1515-1560`）——在**当前默认 home 包**里找带 `SECONDARY_HOME` category 的 activity
（要求 launchMode 不能是 singleInstance/singleTask）。

→ **该做的通用化**（P0）：
1. `cmd package query-activities -a android.intent.action.MAIN -c android.intent.category.SECONDARY_HOME`
   拿候选（命令语法待真机验证）；
2. 拿不到就退到「当前默认 home 包 + 该包内 SECONDARY_HOME activity」；
3. 再拿不到就退到 `am start -a android.intent.action.MAIN -c android.intent.category.HOME --display N`；
4. 三条都失败才隐藏这个按钮。

---

## 5. 建议的动作清单

**P0（低成本、命中真实痛点）**
1. 窗口记忆补 `hidden` / `fullscreen` / 缩放档位 / 最小化（`store.js:67` 注释里已有字段名，
   `rememberGeometry` `app.js:1566` 只差几行）+ 加环境指纹判据（照 `memTooSmall` 那条思路）。
2. `session.js:526` 的 SecondaryDisplayLauncher 通用化（第 4.4 节四步回退）。
3. 键盘：`Alt+Tab` 窗口轮换、`Ctrl+W` 关窗、`Win` 开应用库。语义严格照三家交集，不自创。

**P1（体验补齐）**
4. 接 `control.js:150 getClipboard` → PC 端「从手机会话粘贴」；`setClipboard` 已实现，双向补齐。
5. 三档 App 兼容预判：开窗前查 `resizeableActivity` / 所需 feature，开不出来的标灰 + 说明。
6. 文件抽屉支持拖入上传 / 从窗口拖出到资源管理器（文件桥已有路径语义，只差 UI 层）。

**P2（可选）**
7. `Win+←/→` 半屏贴边（`toggleFillStage` 加一个 `half` 变体）。
8. `probe-vd-decorations.js` 跑一次真机**存档结论**（预期：无变化），把 4.1 从「文档结论」变成
   「本机实测」，写进 `docs/当前状态.md`，省得以后有人再想去开系统装饰。

---

## 6. 执行情况（2026-11-26 当天全部落地）

| 项 | 状态 | 提交 | 落地要点 |
|---|---|---|---|
| P0-1 窗口记忆形态 | ✅ | `3440bc1` | `rememberGeometry` 写 `fullscreen`/`sc`/`minimized` + `os` 环境指纹；`usableMemory` 判环境差 >15% 就作废、`fullscreen`/`sc` 直接放行；铺满时量不到尺寸就沿用旧值，**绝不写 0** |
| P0-2 回桌面通用化 | ✅ | `3440bc1` | 新建 `secondary-home.js`（7 个纯函数、15 条单测），四步回退链 + 进程内缓存；①缓存 ②`query-activities -c SECONDARY_HOME` ③默认 home ④`MAIN/HOME` intent |
| P0-3 桌面快捷键 | ✅ | `3d709cb` | `Alt+Tab`(反向 `Alt+Shift+Tab`) / `Ctrl+W` / `Win+D` / `Win+←→↑↓` / `Win+A`；keydown 走捕获阶段，避免被当 TAB 发给手机 |
| P1-4 剪贴板双向 | ✅ | `23d583b` | 新建 `device-message.js`（21 条单测）；手机→电脑自动写系统剪贴板，电脑→手机走标题栏按钮；5 秒回声抑制 |
| P1-5 兼容性预判 | ✅ | `325d397` | `IconDump` dex 加第五列标记（X 无入口 / S 锁方向 / N 不可缩放 / F 强制缩放），`resolveMode` 是 @hide 字段走反射；无入口的置灰 + 拦住 |
| P1-6 文件拖拽 | ✅ | `9eacc92` | 拖入上传（`webUtils.getPathForFile`）、拖出到资源管理器（`startDrag` + `pointerenter` 预取，因为 startDrag 会阻塞到松手） |
| P2-7 半屏贴边 | ✅ | `3d709cb` | `snapHalf`，铺满的窗口先还原再半屏（否则 `fillSaved` 会把半屏盖回去） |
| P2-8 真机存档 | ⏳ | — | 手机离线，`probe-vd-decorations.js` 要等真机回线再跑 |

**四条「不能抄」全部避开了**：没开系统装饰当解法（4.1）、没用原生 desktop windowing（4.2）、
没改 UHID（4.3）、没往虚拟屏注入 HOME（4.4，走 `am start`）。

**执行下来最值钱的一条**：2.1「按窗口记形态」确实是全行业第一抱怨点，实现时又踩到两个坑——
铺满时存的是当时舞台尺寸（横竖屏切一次就被尺寸闸判成糊窗，`fullscreen` 必须直接放行）、
`display:none` 量出 0×0（最小化必须沿用旧值）。这两个坑不照抄它的结构根本想不到。

**尚未吃到的一条**：3.1「切形态不重建 App」是我们架构级的优势，产品里还没用起来 ——
现在切横竖屏就是逐个关窗重开（`switchOrientation`），其实同一个 App 的虚拟屏可以留着，
只改窗口的显示比例。这是下一步可以做的体验升级。

---

## 附：本调研的证据分级

- **A 级（源码/官方文档已核）**：AOSP 各条源码行号、`source.android.com` 的 launcher/状态栏/Recents
  不支持二级屏、scrcpy `NewDisplayCapture.java:213-235` 的 flag 组合、UHID 的 SDK≥35 门槛、
  HOME 打死 system_server 的完整堆栈与 A14/A16 源码差异、三家官方快捷键表、华为官方切换方式页。
- **B 级（实测）**：虚拟屏零窗口 / `mCurrentFocus=null`、`am start --display N` 不影响 display 0、
  BACK(4) 与 APP_SWITCH(187) 在有 recents 的设备上有效、`wm set-display-windowing-mode` A14 无 A16 有。
- **C 级（未核实，别当事实引）**：DeX for PC 的 RTP/RTSP 细节（只确认走 Miracast + HW 编码 30fps / PC 软解）；
  `FLAG_ACTIVITY_NEW_TASK|MULTIPLE_TASK` 是否「官方推荐多实例组合」；XDA 有线 DeX 帖的具体命令；
  小米 `device_config` 的 `lse_desktop_experience/*` 是否真为私有命名空间；
  `cmd package query-activities -c SECONDARY_HOME` 的 shell 语法。
- **D 级（查无此类，中文二手文章常引）**：`DesktopDisplayAreaOrganizer`、`DesktopWindowStateManager`、
  `DesktopModeController`、`ShellDesktopMode` —— AOSP 主干全部 404。
