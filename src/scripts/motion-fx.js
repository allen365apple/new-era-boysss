/* 滑鼠跟隨光暈、CSS 星空滑鼠視差、首頁區塊淡入（第 3 輪，移植自 c2b 定稿預覽 2026-12-03）
   - 光暈與視差只在 (hover:hover) and (pointer:fine)、允許動態、未按暫停時啟用；只寫 transform，不動 layout。
     元素（.cursor-glow、.sky-layer）都在 swup 容器外，換頁不重建，所以只綁一次。
   - 淡入：支援 view() 時完全交給 CSS（global.css 的 [data-reveal]）；不支援時用 IntersectionObserver，
     而且只把「首屏以下」的區塊暫時藏起來。沒有 JS、減少動態、按了暫停時內容一律直接可見。
     swup 換頁後由 astro:page-load 重新掃描，每個元素以 data-reveal-ready 防重複。 */
import { MOTION_CHANGE_EVENT, parallaxOffset, pointerEffectsAllowed } from './background-core.mjs';

const root = document.documentElement;
const reducedMotionQuery = matchMedia('(prefers-reduced-motion: reduce)');
const finePointerQuery = matchMedia('(hover: hover) and (pointer: fine)');
const isPaused = () => root.dataset.motion === 'paused';

function pointerAllowed() {
	return pointerEffectsAllowed({
		finePointer: finePointerQuery.matches,
		reducedMotion: reducedMotionQuery.matches,
		paused: isPaused(),
	});
}

function resetLayers(layers) {
	layers.forEach((layer) => {
		layer.style.transform = '';
	});
}

function paintPointer(glow, layers, x, y) {
	if (glow) glow.style.transform = `translate3d(${x}px, ${y}px, 0)`;
	layers.forEach((layer) => {
		const offset = parallaxOffset({ x, y, width: innerWidth, height: innerHeight, depth: Number(layer.dataset.depth) || 0 });
		layer.style.transform = `translate3d(${offset.x}px, ${offset.y}px, 0)`;
	});
}

/** 只呼叫一次（BackgroundFx 以 window 旗標保護）。 */
export function startPointerEffects() {
	const glow = document.querySelector('[data-cursor-glow]');
	const layers = [...document.querySelectorAll('.sky-layer[data-depth]')];
	let enabled = false;
	let queued = false;
	let pointerX = 0;
	let pointerY = 0;

	const sync = () => {
		enabled = pointerAllowed();
		root.classList.toggle('has-glow', enabled);
		if (!enabled) resetLayers(layers);
	};
	addEventListener('pointermove', (event) => {
		if (!enabled || event.pointerType !== 'mouse') return;
		pointerX = event.clientX;
		pointerY = event.clientY;
		if (queued) return;
		queued = true;
		requestAnimationFrame(() => {
			queued = false;
			if (enabled) paintPointer(glow, layers, pointerX, pointerY);
		});
	}, { passive: true });
	addEventListener(MOTION_CHANGE_EVENT, sync);
	reducedMotionQuery.addEventListener('change', sync);
	finePointerQuery.addEventListener('change', sync);
	sync();
}

function supportsViewTimeline() {
	return typeof CSS !== 'undefined' && CSS.supports('(animation-timeline: view()) and (animation-range: entry)');
}

let revealObserver = null;

function revealAll() {
	document.querySelectorAll('[data-reveal].reveal-pending').forEach((element) => element.classList.remove('reveal-pending'));
}

// IntersectionObserver 退路：首屏內的區塊不藏（避免閃一下），首屏以下才先藏、進入視窗再淡入。
function scanReveal() {
	if (supportsViewTimeline() || reducedMotionQuery.matches || !('IntersectionObserver' in window)) return;
	root.classList.add('reveal-io');
	revealObserver ??= new IntersectionObserver((entries) => {
		entries.forEach((entry) => {
			if (!entry.isIntersecting) return;
			entry.target.classList.remove('reveal-pending');
			revealObserver?.unobserve(entry.target);
		});
	}, { threshold: 0.08, rootMargin: '0px 0px -40px 0px' });
	document.querySelectorAll('[data-reveal]').forEach((element) => {
		if (element.dataset.revealReady === 'true') return;
		element.dataset.revealReady = 'true';
		if (isPaused() || element.getBoundingClientRect().top < innerHeight) return;
		element.classList.add('reveal-pending');
		revealObserver.observe(element);
	});
}

/** 只呼叫一次；swup 換頁（astro:page-load）後重新掃描新頁面的 [data-reveal]。 */
export function startReveal() {
	scanReveal();
	document.addEventListener('astro:page-load', scanReveal);
	// swup 換掉 main 前放掉舊頁面的元素；新頁面由 astro:page-load 重新 observe
	document.addEventListener('astro:before-swap', () => revealObserver?.disconnect());
	// 按下暫停或系統改成減少動態：還沒淡入的區塊立刻顯示
	addEventListener(MOTION_CHANGE_EVENT, () => {
		if (isPaused()) revealAll();
	});
	reducedMotionQuery.addEventListener('change', revealAll);
}
