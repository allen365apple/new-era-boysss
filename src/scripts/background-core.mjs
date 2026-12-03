// 背景特效的純函式：不碰 DOM，方便用 node:test 驗證尺寸、捲動凍結、迴圈條件、背景狀態機、降階與滑鼠效果條件。

// Header 與背景之間的自訂事件名稱（掛在 window 上）。
export const THEME_CHANGE_EVENT = 'site:theme-change';
export const MOTION_CHANGE_EVENT = 'site:motion-change';

// 捲動中判定「停止」的等待時間與桌面「快速捲動」門檻。
export const SCROLL_IDLE_MS = 200;
export const SCROLL_END_SETTLE_MS = 150;
export const FAST_SCROLL_PX_PER_S = 1200;
// 高度變化超過這個比例才重設 backing store（手機網址列收合／展開約 5–10%，不算）。
export const RESIZE_HEIGHT_RATIO = 0.25;

/* ── 第 4 輪（2026-12-03）：手機也跑 WebGPU，改用降階等級表 ──
   先降幀率（星雲每秒只移動約 8px，30→20fps 肉眼幾乎看不出，GPU 工作少 1/3），再降解析度與 fbm 層數（會變軟，放後面）。
   s＝解析度倍率（乘在 DPR 上限之後）、o＝fbm 層數、f＝幀率上限。 */
export const BG_TIERS = Object.freeze({
	small: Object.freeze([
		{ s: 0.75, o: 3, f: 30 },
		{ s: 0.75, o: 3, f: 20 },
		{ s: 0.6, o: 3, f: 20 },
		{ s: 0.5, o: 2, f: 20 },
	]),
	desktop: Object.freeze([
		{ s: 0.75, o: 4, f: 30 },
		{ s: 0.75, o: 4, f: 20 },
		{ s: 0.6, o: 3, f: 20 },
		{ s: 0.5, o: 3, f: 20 },
		{ s: 0.4, o: 2, f: 20 },
	]),
});

/** 手機／觸控與桌面各自的等級表。 */
export function tiersFor(small) {
	return small ? BG_TIERS.small : BG_TIERS.desktop;
}

/**
 * canvas 內部解析度倍率：DPR 上限桌面 1.5、手機 1，再乘上目前等級的倍率（CSS 放大回全螢幕）。
 * 390×844 手機起始 1×0.75 → 293×633。
 * @param {{ dpr?: number, small: boolean, tierScale?: number }} options
 */
export function canvasScale({ dpr, small, tierScale = 0.75 }) {
	const ratio = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
	return Math.min(ratio, small ? 1 : 1.5) * tierScale;
}

/**
 * 算出新的 backing store 尺寸；只在寬度改變或高度變化超過 25% 時才回傳新尺寸，否則回傳 null。
 * force 用於第一次設定尺寸。
 */
export function nextCanvasSize({ cssWidth, cssHeight, scale, current, force = false }) {
	const width = Math.max(1, Math.round(cssWidth * scale));
	const height = Math.max(1, Math.round(cssHeight * scale));
	if (width === current.width && height === current.height) return null;
	if (!force && width === current.width && Math.abs(height - current.height) <= current.height * RESIZE_HEIGHT_RATIO) {
		return null;
	}
	return { width, height };
}

/** 兩次 scroll 事件之間的速度（px/s）；間隔太久視為新一次捲動，速度記 0。 */
export function scrollVelocity(deltaY, deltaMs) {
	return deltaMs > 0 && deltaMs < 200 ? (Math.abs(deltaY) / deltaMs) * 1000 : 0;
}

/** 手機／觸控只要在捲動就凍結；桌面超過快速門檻才凍結。 */
export function shouldFreezeOnScroll({ small, velocity }) {
	return small || velocity > FAST_SCROLL_PX_PER_S;
}

/** 迴圈只在：允許動態、未按暫停、分頁可見、canvas 在視窗內、沒有因捲動而凍結 時跑（第 4 輪起深色與淺色晚霞都畫）。 */
export function isLoopAllowed({ reducedMotion, paused, hidden, visible, frozen }) {
	return !reducedMotion && !paused && !hidden && visible && !frozen;
}

/** 每幀最短間隔：依等級的幀率（30fps→31ms、20fps→48ms，留 2ms 對齊 vsync）；桌面慢速捲動中至少 48ms（約 20fps）。 */
export function frameIntervalMs(fps, scrolling) {
	const interval = 1000 / fps - 2;
	return scrolling ? Math.max(interval, 48) : interval;
}

/* ── 第 3 輪（2026-12-03）：背景狀態機、WebGPU 啟用條件、看門狗、滑鼠效果 ── */

// 看門狗：每秒檢查一次；停止捲動超過 500ms 仍凍結就強制解凍；連續 2 次超過 3 秒沒畫面就退回 CSS。
export const WATCHDOG_INTERVAL_MS = 1000;
export const WATCHDOG_UNFREEZE_MS = 500;
export const WATCHDOG_STALL_MS = 3000;
export const WATCHDOG_STALL_CHECKS = 2;

/**
 * html[data-bg] 的值（任何時刻恰好一種）：
 * static＝減少動態或按了暫停；gpu＝CSS 背景照跑＋WebGPU 已淡入（第 4 輪起深色星雲與淺色晚霞都是）；css＝其餘情況。
 */
export function backgroundState({ reducedMotion, paused, gpuShown }) {
	if (reducedMotion || paused) return 'static';
	return gpuShown ? 'gpu' : 'css';
}

/**
 * 要不要嘗試 WebGPU：回傳 null 表示可以；否則回傳寫進 console 的原因。
 * 第 4 輪取消「手機／觸控只用 CSS」：手機也初始化（低解析度＋自適應降階），沒有 navigator.gpu（多數 iOS）才退回。
 */
export function webGpuSkipReason({ gpuParam, hasGpu }) {
	if (gpuParam === 'off') return 'fallback(?gpu=off)';
	if (!hasGpu) return 'fallback(no navigator.gpu)';
	return null;
}

/**
 * 看門狗每次檢查要做的事：unfreeze＝停止捲動 >500ms 仍凍結；restart＝應該在跑卻沒有 rAF；
 * fallback＝連續卡住、退回 CSS；stall＝累計的卡住次數（交給下一次檢查）。
 */
export function watchdogStep({ frozen, sinceScrollMs, running, hasRaf, sinceDrawMs, stall }) {
	const unfreeze = frozen && sinceScrollMs > WATCHDOG_UNFREEZE_MS;
	if (!running) return { unfreeze, restart: false, fallback: false, stall: 0 };
	const nextStall = sinceDrawMs > WATCHDOG_STALL_MS ? stall + 1 : 0;
	return { unfreeze, restart: !hasRaf, fallback: nextStall >= WATCHDOG_STALL_CHECKS, stall: nextStall };
}

/** 滑鼠光暈與星空滑鼠視差：只在滑鼠裝置、允許動態、未按暫停時。 */
export function pointerEffectsAllowed({ finePointer, reducedMotion, paused }) {
	return finePointer && !reducedMotion && !paused;
}

/** 星空滑鼠視差位移（px）：滑鼠在畫面中心為 0，往反方向移動，最多 depth／2。 */
export function parallaxOffset({ x, y, width, height, depth }) {
	const nx = width > 0 ? x / width - 0.5 : 0;
	const ny = height > 0 ? y / height - 0.5 : 0;
	const round = (value) => Math.round(value * 100) / 100 || 0;
	return { x: round(-nx * depth), y: round(-ny * depth) };
}

/* ── 第 4 輪：自適應降階 ──
   每次 draw 後評估一次（捲動中、剛恢復的第一幀不評估，由呼叫端略過）。
   慢幀＝GPU 時間代理（submit 到 onSubmittedWorkDone）> 預算，或兩次 draw 間隔 > 預算 1.6 倍。
   代理值含 IPC 回報延遲，所以用 1 倍預算，避免快的手機被誤降。
   漏桶：慢幀 +1、正常 −1（不低於 0），累積到 20 降一級；變動後冷卻 4 秒。
   連續 400 幀都很寬裕（GPU < 預算一半）才升一級；升級後 20 秒內又被打回 → 天花板鎖在較低那級（不來回抖動）。
   最低等級仍連續 3 輪超過預算 2 倍 → 退回 CSS。 */
export const ADAPT_BAD_FRAMES = 20;
export const ADAPT_GOOD_FRAMES = 400;
export const ADAPT_COOLDOWN_MS = 4000;
export const ADAPT_CEILING_WINDOW_MS = 20000;
export const ADAPT_WORST_ROUNDS = 3;

/**
 * 回傳下一個降階狀態與動作：none／degrade／upgrade／hold（最低等級仍慢，先冷卻）／fallback。
 * 不改動傳入的物件；呼叫端依 action 套用 tier（重設尺寸、寫 log）。
 */
export function adaptStep({ tier, tierCount, ceil, bad, good, worst, gpuMs, gapMs, fps, now, coolUntil, upgradedAt }) {
	const next = { action: 'none', tier, ceil, bad, good, worst, coolUntil, upgradedAt };
	if (now < coolUntil) return next;
	const budget = 1000 / fps;
	const slow = gpuMs > budget || gapMs > budget * 1.6;
	next.bad = slow ? bad + 1 : Math.max(0, bad - 1);
	next.good = !slow && gpuMs < budget * 0.5 ? good + 1 : 0;
	if (next.bad >= ADAPT_BAD_FRAMES) {
		if (tier < tierCount - 1) {
			// 剛升級就被打回：之後不再升到這級
			if (now - upgradedAt < ADAPT_CEILING_WINDOW_MS) next.ceil = tier + 1;
			return { ...next, action: 'degrade', tier: tier + 1, bad: 0, good: 0, coolUntil: now + ADAPT_COOLDOWN_MS };
		}
		next.bad = 0;
		next.coolUntil = now + ADAPT_COOLDOWN_MS;
		next.worst = gpuMs > budget * 2 ? worst + 1 : 0;
		next.action = next.worst >= ADAPT_WORST_ROUNDS ? 'fallback' : 'hold';
		return next;
	}
	if (next.good >= ADAPT_GOOD_FRAMES && tier > ceil) {
		return { ...next, action: 'upgrade', tier: tier - 1, bad: 0, good: 0, coolUntil: now + ADAPT_COOLDOWN_MS, upgradedAt: now };
	}
	return next;
}
