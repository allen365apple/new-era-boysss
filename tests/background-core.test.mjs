import test from 'node:test';
import assert from 'node:assert/strict';
import {
	ADAPT_BAD_FRAMES,
	ADAPT_GOOD_FRAMES,
	BG_TIERS,
	adaptStep,
	backgroundState,
	canvasScale,
	frameIntervalMs,
	isLoopAllowed,
	nextCanvasSize,
	parallaxOffset,
	pointerEffectsAllowed,
	scrollVelocity,
	shouldFreezeOnScroll,
	tiersFor,
	watchdogStep,
	webGpuSkipReason,
} from '../src/scripts/background-core.mjs';

test('canvas scale caps DPR (phone 1, desktop 1.5) and starts at 0.75 of it', () => {
	// 第 4 輪：手機起始 DPR 上限 1 × 0.75
	assert.equal(canvasScale({ dpr: 3, small: true }), 0.75);
	assert.equal(canvasScale({ dpr: 3, small: true, tierScale: 0.5 }), 0.5);
	assert.equal(canvasScale({ dpr: 2, small: false }), 1.125);
	assert.equal(canvasScale({ dpr: 1, small: false }), 0.75);
	assert.equal(canvasScale({ dpr: undefined, small: false }), 0.75);
	// 390×844 手機 → 293×633（預覽第 4 輪實測值）
	const scale = canvasScale({ dpr: 3, small: true });
	assert.deepEqual(nextCanvasSize({ cssWidth: 390, cssHeight: 844, scale, current: { width: 300, height: 150 }, force: true }), { width: 293, height: 633 });
});

test('address-bar height changes do not reset the canvas, width or big height changes do', () => {
	const current = { width: 195, height: 422 };
	// 網址列收合：844 → 900（約 +7%），不重設
	assert.equal(nextCanvasSize({ cssWidth: 390, cssHeight: 900, scale: 0.5, current }), null);
	// 轉橫向：寬度改變，重設
	assert.deepEqual(nextCanvasSize({ cssWidth: 844, cssHeight: 390, scale: 0.5, current }), { width: 422, height: 195 });
	// 同寬但高度變化超過 25%，重設
	assert.deepEqual(nextCanvasSize({ cssWidth: 390, cssHeight: 1200, scale: 0.5, current }), { width: 195, height: 600 });
	// 完全相同，即使 force 也不重設
	assert.equal(nextCanvasSize({ cssWidth: 390, cssHeight: 844, scale: 0.5, current, force: true }), null);
});

test('degrade tiers lower the frame rate first, then resolution and fbm octaves', () => {
	assert.deepEqual(tiersFor(true), BG_TIERS.small);
	assert.deepEqual(tiersFor(false), BG_TIERS.desktop);
	for (const tiers of [BG_TIERS.small, BG_TIERS.desktop]) {
		assert.equal(tiers[0].s, 0.75);
		assert.equal(tiers[0].f, 30);
		// T1 只降幀率（30→20），解析度與層數不變
		assert.deepEqual(tiers[1], { ...tiers[0], f: 20 });
		for (let i = 1; i < tiers.length; i += 1) {
			assert.ok(tiers[i].s <= tiers[i - 1].s && tiers[i].o <= tiers[i - 1].o && tiers[i].f <= tiers[i - 1].f);
		}
	}
	// 手機：0.75→0.6→0.5＋少一層 fbm
	assert.deepEqual(BG_TIERS.small.map((t) => [t.s, t.o, t.f]), [[0.75, 3, 30], [0.75, 3, 20], [0.6, 3, 20], [0.5, 2, 20]]);
});

test('adaptive degrade: 20 slow frames to step down, 4s cooldown, 400 easy frames to step up', () => {
	const base = { tier: 0, tierCount: 4, ceil: 0, bad: 0, good: 0, worst: 0, gpuMs: 10, gapMs: 33, fps: 30, now: 10000, coolUntil: 0, upgradedAt: -1e9 };
	const slow = { ...base, gpuMs: 40 };
	assert.equal(adaptStep({ ...slow, bad: ADAPT_BAD_FRAMES - 2 }).action, 'none');
	const down = adaptStep({ ...slow, bad: ADAPT_BAD_FRAMES - 1 });
	assert.deepEqual([down.action, down.tier, down.bad, down.coolUntil], ['degrade', 1, 0, 14000]);
	// 間隔超過預算 1.6 倍也算慢幀；正常幀讓計數 −1（漏桶）
	assert.equal(adaptStep({ ...base, gapMs: 60 }).bad, 1);
	assert.equal(adaptStep({ ...base, bad: 5 }).bad, 4);
	// 冷卻中完全不評估
	assert.deepEqual(adaptStep({ ...slow, bad: 50, coolUntil: 12000 }), { action: 'none', tier: 0, ceil: 0, bad: 50, good: 0, worst: 0, coolUntil: 12000, upgradedAt: -1e9 });
	// 連續 400 個寬裕幀（GPU < 預算一半）才升一級
	const relaxed = { ...base, tier: 2, fps: 20, gpuMs: 10, gapMs: 50 };
	assert.equal(adaptStep({ ...relaxed, good: ADAPT_GOOD_FRAMES - 2 }).action, 'none');
	const up = adaptStep({ ...relaxed, good: ADAPT_GOOD_FRAMES - 1 });
	assert.deepEqual([up.action, up.tier, up.upgradedAt, up.coolUntil], ['upgrade', 1, 10000, 14000]);
	// 不夠寬裕（≥ 預算一半）就歸零
	assert.equal(adaptStep({ ...relaxed, gpuMs: 30, good: 100 }).good, 0);
});

test('adaptive degrade pins a ceiling after a bounce and falls back only after 3 overloaded rounds at the lowest tier', () => {
	const base = { tier: 1, tierCount: 4, ceil: 0, bad: ADAPT_BAD_FRAMES - 1, good: 0, worst: 0, gpuMs: 40, gapMs: 33, fps: 30, now: 15000, coolUntil: 0, upgradedAt: 5000 };
	// 升級後 20 秒內又被打回：天花板鎖在較低那級
	const bounced = adaptStep(base);
	assert.deepEqual([bounced.action, bounced.tier, bounced.ceil], ['degrade', 2, 2]);
	// 超過 20 秒才被打回：不鎖
	assert.equal(adaptStep({ ...base, upgradedAt: -1e9 }).ceil, 0);
	// 被鎖住的等級不再升
	assert.equal(adaptStep({ ...base, tier: 2, ceil: 2, bad: 0, gpuMs: 5, gapMs: 50, fps: 20, good: ADAPT_GOOD_FRAMES }).action, 'none');
	// 最低等級仍超過 2 倍預算：先 hold（冷卻），第 3 輪才退回 CSS；不到 2 倍就歸零
	const lowest = { ...base, tier: 3, fps: 20, gpuMs: 120, upgradedAt: -1e9 };
	assert.deepEqual([adaptStep(lowest).action, adaptStep(lowest).worst, adaptStep(lowest).coolUntil], ['hold', 1, 19000]);
	assert.equal(adaptStep({ ...lowest, worst: 2 }).action, 'fallback');
	assert.equal(adaptStep({ ...lowest, gpuMs: 60, worst: 2 }).worst, 0);
});

test('scrolling freezes the background on phones and on fast desktop scrolls', () => {
	assert.equal(scrollVelocity(120, 100), 1200);
	assert.equal(scrollVelocity(-60, 100), 600);
	assert.equal(scrollVelocity(500, 0), 0);
	assert.equal(scrollVelocity(500, 400), 0);
	assert.equal(shouldFreezeOnScroll({ small: true, velocity: 0 }), true);
	assert.equal(shouldFreezeOnScroll({ small: false, velocity: 600 }), false);
	assert.equal(shouldFreezeOnScroll({ small: false, velocity: 2000 }), true);
	// 30fps→約 31ms、20fps→48ms；桌面慢速捲動中至少 48ms
	assert.equal(frameIntervalMs(30, false), 1000 / 30 - 2);
	assert.equal(frameIntervalMs(20, false), 48);
	assert.equal(frameIntervalMs(30, true), 48);
});

test('render loop stops for reduced motion, pause, hidden tabs, off-screen canvas and scroll freeze (both themes draw)', () => {
	const running = { reducedMotion: false, paused: false, hidden: false, visible: true, frozen: false };
	assert.equal(isLoopAllowed(running), true);
	for (const [key, value] of [['reducedMotion', true], ['paused', true], ['hidden', true], ['visible', false], ['frozen', true]]) {
		assert.equal(isLoopAllowed({ ...running, [key]: value }), false, key);
	}
});

test('background state machine is always exactly one of static, css or gpu', () => {
	const base = { reducedMotion: false, paused: false, gpuShown: false };
	assert.equal(backgroundState(base), 'css');
	// 第 4 輪：深色星雲與淺色晚霞都由 WebGPU 畫，canvas 淡入就是 gpu
	assert.equal(backgroundState({ ...base, gpuShown: true }), 'gpu');
	// 暫停或減少動態優先於任何情況
	assert.equal(backgroundState({ ...base, gpuShown: true, paused: true }), 'static');
	assert.equal(backgroundState({ ...base, reducedMotion: true }), 'static');
	for (const reducedMotion of [false, true]) {
		for (const paused of [false, true]) {
			for (const gpuShown of [false, true]) {
				assert.ok(['static', 'css', 'gpu'].includes(backgroundState({ reducedMotion, paused, gpuShown })));
			}
		}
	}
});

test('phones also try WebGPU; only ?gpu=off or a missing navigator.gpu falls back to CSS', () => {
	assert.equal(webGpuSkipReason({ gpuParam: null, hasGpu: true }), null);
	assert.equal(webGpuSkipReason({ gpuParam: 'off', hasGpu: true }), 'fallback(?gpu=off)');
	assert.equal(webGpuSkipReason({ gpuParam: null, hasGpu: false }), 'fallback(no navigator.gpu)');
});

test('watchdog unfreezes after 500ms idle, restarts a dead loop and falls back after repeated stalls', () => {
	const running = { frozen: false, sinceScrollMs: 5000, running: true, hasRaf: true, sinceDrawMs: 40, stall: 0 };
	assert.deepEqual(watchdogStep(running), { unfreeze: false, restart: false, fallback: false, stall: 0 });
	// 捲動停止 >500ms 仍凍結：解凍（凍結時迴圈本來就不算 running）
	assert.equal(watchdogStep({ ...running, frozen: true, running: false, sinceScrollMs: 600 }).unfreeze, true);
	assert.equal(watchdogStep({ ...running, frozen: true, running: false, sinceScrollMs: 300 }).unfreeze, false);
	// 應該在跑卻沒有 rAF：重啟
	assert.equal(watchdogStep({ ...running, hasRaf: false }).restart, true);
	// 超過 3 秒沒畫：第一次只記錄，第二次退回 CSS
	const first = watchdogStep({ ...running, sinceDrawMs: 3500 });
	assert.deepEqual([first.fallback, first.stall], [false, 1]);
	assert.equal(watchdogStep({ ...running, sinceDrawMs: 3500, stall: first.stall }).fallback, true);
	// 不該跑時（暫停、分頁隱藏）不累計
	assert.equal(watchdogStep({ ...running, running: false, sinceDrawMs: 99999, stall: 1 }).stall, 0);
});

test('cursor glow and star parallax only run for a fine pointer with motion allowed', () => {
	assert.equal(pointerEffectsAllowed({ finePointer: true, reducedMotion: false, paused: false }), true);
	assert.equal(pointerEffectsAllowed({ finePointer: false, reducedMotion: false, paused: false }), false);
	assert.equal(pointerEffectsAllowed({ finePointer: true, reducedMotion: true, paused: false }), false);
	assert.equal(pointerEffectsAllowed({ finePointer: true, reducedMotion: false, paused: true }), false);
	assert.deepEqual(parallaxOffset({ x: 640, y: 400, width: 1280, height: 800, depth: 22 }), { x: 0, y: 0 });
	assert.deepEqual(parallaxOffset({ x: 1280, y: 0, width: 1280, height: 800, depth: 22 }), { x: -11, y: 11 });
	assert.deepEqual(parallaxOffset({ x: 10, y: 10, width: 0, height: 0, depth: 22 }), { x: 0, y: 0 });
});
