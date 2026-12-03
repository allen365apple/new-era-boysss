import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import vm from 'node:vm';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');

// 把 BaseHead 的 inline script 拿出來，用假的 document／localStorage／matchMedia 執行。
async function runHeadScript({ stored = {}, prefersLight = false, reduce = false, bg } = {}) {
	const baseHead = await read('../src/components/BaseHead.astro');
	const code = baseHead.match(/<script is:inline>([\s\S]*?)<\/script>/)?.[1];
	assert.ok(code, 'BaseHead 要有 inline 主題 script');
	// theme-color 的兩個值直接從 BaseHead 的 meta 讀，避免測試和原始碼各寫一份
	const [, dark, light] = baseHead.match(/<meta name="theme-color" content="[^"]+" data-dark="([^"]+)" data-light="([^"]+)" \/>/) ?? [];
	const metas = {
		'meta[name="color-scheme"]': { attrs: { content: 'dark' }, setAttribute(name, value) { this.attrs[name] = value; } },
		'meta[name="theme-color"]': { content: '#07080b', dataset: { dark, light } },
	};
	const documentElement = { dataset: bg ? { bg } : {} };
	const context = {
		document: { documentElement, querySelector: (selector) => metas[selector] ?? null },
		localStorage: { getItem: (key) => stored[key] ?? null },
		matchMedia: (query) => ({
			matches: (query.includes('prefers-color-scheme: light') && prefersLight) || (query.includes('prefers-reduced-motion: reduce') && reduce),
		}),
	};
	vm.runInNewContext(code, context);
	return { dataset: documentElement.dataset, colorScheme: metas['meta[name="color-scheme"]'].attrs.content, themeColor: metas['meta[name="theme-color"]'].content };
}

test('first visit is always dark, even when the system prefers light', async () => {
	const result = await runHeadScript({ prefersLight: true });
	assert.equal(result.dataset.theme, 'dark');
	assert.equal(result.colorScheme, 'dark');
	assert.equal(result.themeColor, '#07080b');
	const baseHead = await read('../src/components/BaseHead.astro');
	assert.doesNotMatch(baseHead, /prefers-color-scheme/);
	assert.match(baseHead, /<meta name="color-scheme" content="dark" \/>/);
});

test('a saved light choice is restored before first paint, with matching metas', async () => {
	const result = await runHeadScript({ stored: { 'site-theme': 'light' }, prefersLight: false });
	assert.equal(result.dataset.theme, 'light');
	assert.equal(result.colorScheme, 'light');
	// 第 4 輪：淺色網址列＝晚霞天空頂端色
	assert.equal(result.themeColor, '#cfc3ea');
	assert.equal((await runHeadScript({ stored: { 'site-theme': 'dark' }, prefersLight: true })).dataset.theme, 'dark');
});

test('head script sets the initial background state from pause and reduced motion', async () => {
	assert.equal((await runHeadScript()).dataset.bg, 'css');
	assert.equal((await runHeadScript()).dataset.motion, 'on');
	assert.equal((await runHeadScript({ stored: { 'site-motion': 'paused' } })).dataset.bg, 'static');
	assert.equal((await runHeadScript({ reduce: true })).dataset.bg, 'static');
	// swup 換頁重跑 head script：WebGPU 還在畫（gpu）時不能被改回 css；暫停仍優先
	assert.equal((await runHeadScript({ bg: 'gpu' })).dataset.bg, 'gpu');
	assert.equal((await runHeadScript({ bg: 'gpu', stored: { 'site-motion': 'paused' } })).dataset.bg, 'static');
});

test('the motion toggle only persists after a click and shows a magenta outline while paused', async () => {
	const header = await read('../src/components/Header.astro');
	assert.match(header, /if \(persist\) \{\s*try \{ localStorage\.setItem\(MOTION_KEY/);
	assert.match(header, /applyMotion\(document\.documentElement\.dataset\.motion === 'paused'\);/);
	assert.match(header, /:root\[data-motion='paused'\]\) \.motion-button \{[\s\S]*?box-shadow: inset 0 0 0 1\.5px/);
	assert.match(header, /meta\[name="color-scheme"\]/);
});

test('home reveal keeps content visible without JS, support or motion', async () => {
	const [styles, homepage, motion] = await Promise.all([
		read('../src/styles/global.css'),
		read('../src/pages/index.astro'),
		read('../src/scripts/motion-fx.js'),
	]);
	// 只有在允許動態時才會隱藏：scroll-driven（純 CSS）或 JS 加上的 .reveal-pending
	const block = styles.slice(styles.indexOf('首頁區塊淡入'), styles.indexOf('@keyframes reveal-in'));
	assert.match(block, /@media \(prefers-reduced-motion: no-preference\)/);
	assert.match(block, /@supports \(\(animation-timeline: view\(\)\) and \(animation-range: entry\)\)/);
	assert.match(block, /\.reveal-pending \{\s*opacity: 0;/);
	// [data-reveal] 本身沒有任何預設隱藏規則
	assert.doesNotMatch(styles, /^\s*\[data-reveal\]\s*\{[^}]*opacity:\s*0/m);
	assert.doesNotMatch(homepage, /data-reveal[^>]*style=/);
	// 首屏 hero 不淡入（LCP）
	assert.doesNotMatch(homepage, /class="cosmic-hero"[^>]*data-reveal/);
	assert.ok((homepage.match(/ data-reveal>/g) ?? []).length >= 4);
	// JS 退路只藏首屏以下的元素，並在 swup 換頁後重新掃描、以 data-reveal-ready 防重複
	assert.match(motion, /getBoundingClientRect\(\)\.top < innerHeight/);
	assert.match(motion, /astro:page-load/);
	assert.match(motion, /revealReady/);
});


test('scroll-driven animations use longhands so the CSS minifier cannot merge them into an invalid shorthand', async () => {
	// lightningcss 會把「animation 簡寫＋animation-timeline」合併成 `animation: … view()`，Chrome 不接受、整條失效。
	// 掃 src/ 底下所有 .astro／.css：凡有 animation-timeline 的規則，一律 longhand（name／duration:auto／timing-function／fill-mode／timeline）。
	const files = (await readdir(new URL('../src/', import.meta.url), { recursive: true })).filter((file) => /\.(astro|css)$/.test(file));
	let total = 0;
	for (const file of files) {
		const source = await read(`../src/${file}`);
		const blocks = source.match(/\{[^{}]*animation-timeline:[^{}]*\}/g) ?? [];
		total += blocks.length;
		for (const block of blocks) {
			assert.doesNotMatch(block, /(^|[\s;{])animation:/, `${file} 的 scroll-driven 規則不能用 animation 簡寫`);
			for (const longhand of ['animation-name:', 'animation-duration: auto', 'animation-timing-function:', 'animation-fill-mode:']) {
				assert.ok(block.includes(longhand), `${file} 的 scroll-driven 規則缺 ${longhand}`);
			}
		}
	}
	// 至少有：閱讀進度條、星空捲動視差、首頁淡入
	assert.ok(total >= 3, `只找到 ${total} 個 scroll-driven 規則`);
});

test('background effects follow the round-3 rules (updated for round 4)', async () => {
	const [background, motion, webgpu] = await Promise.all([
		read('../src/components/BackgroundFx.astro'),
		read('../src/scripts/motion-fx.js'),
		read('../src/scripts/bg-webgpu.js'),
	]);
	// 不再互斥：WebGPU 疊加時 CSS 背景照跑
	assert.doesNotMatch(background, /gpu-show\)\s*\.(meteor|aurora-blob|sky-near)/);
	assert.match(background, /:root:is\(\[data-bg='static'\], \[data-motion='paused'\]\)/);
	// 光暈只在滑鼠裝置＋允許動態時顯示
	assert.match(background, /@media \(hover: hover\) and \(pointer: fine\) and \(prefers-reduced-motion: no-preference\) \{\s*:global\(:root\.has-glow:not\(\[data-motion='paused'\]\)\) \.cursor-glow/);
	assert.match(motion, /pointerEffectsAllowed\(/);
	assert.match(motion, /MOTION_CHANGE_EVENT/);
	// 狀態機監聽在所有提前 return 之前；看門狗；第 4 輪起手機不再 skip
	assert.ok(webgpu.indexOf('bindBackgroundState();') < webgpu.indexOf('if (skipReason)'));
	assert.match(webgpu, /webGpuSkipReason\(\{\s*gpuParam[^}]*hasGpu[^}]*\}\)/);
	assert.doesNotMatch(webgpu, /skip\(手機/);
	assert.match(webgpu, /function watch\(s\)/);
	assert.match(webgpu, /s\.shown = true;/);
	assert.match(background, /__newEraBackgroundStarted/);
});

test('round 4: dusk light background, phone WebGPU guards and palette from CSS variables', async () => {
	const [background, webgpu, styles] = await Promise.all([
		read('../src/components/BackgroundFx.astro'),
		read('../src/scripts/bg-webgpu.js'),
		read('../src/styles/global.css'),
	]);
	// 淺色晚霞：固定天空＋地平線光暈、流星不畫、星空不再整層隱藏
	assert.match(background, /:global\(:root\[data-theme='light'\] body::before\) \{[^}]*background: var\(--bg-fx-sky\)/);
	assert.match(background, /:root\[data-theme='light'\]\) \.meteor \{\s*display: none !important;/);
	assert.doesNotMatch(background, /:root\[data-theme='light'\]\) \.sky \{\s*display: none;/);
	// 晚霞的動畫只寫在 no-preference 裡；暫停時地平線光暈也停
	const motionBlock = background.slice(background.indexOf('雲帶漂移 34'), background.indexOf('@keyframes dusk-a'));
	assert.match(motionBlock, /dusk-a 34s/);
	assert.ok(background.lastIndexOf('@media (prefers-reduced-motion: no-preference)', background.indexOf('雲帶漂移 34')) > 0);
	assert.match(background, /\[data-motion='paused'\]\) body::after\) \{\s*animation-play-state: paused;/);
	// 暫停規則要在所有 animation 規則之後（同特異度的晚霞 animation 簡寫寫在後面會把 play-state 重設成 running）
	const styleBlock = background.slice(background.indexOf('<style>'), background.indexOf('</style>'));
	const pauseAt = styleBlock.indexOf('animation-play-state: paused;');
	assert.ok(pauseAt > 0);
	assert.doesNotMatch(styleBlock.slice(pauseAt), /(^|[\s;{])animation(-name)?:\s*(?!none)[\w-]+ /);
	// 手機 WebGPU 在畫時只藏密星磚（降低，不是關掉）
	assert.match(background, /@media \(max-width: 640px\), \(pointer: coarse\) \{[\s\S]*?:global\(:root\[data-bg='gpu'\]\) \.sky-far \{\s*display: none;/);
	// 調色盤由 CSS 變數讀入，主題切換時重讀；深淺兩組都有
	for (const name of ['--bg-fx-gpu-a', '--bg-fx-gpu-b', '--bg-fx-gpu-glow', '--bg-fx-gpu-spark']) {
		assert.equal(styles.split(`${name}:`).length - 1, 2, `${name} 深淺各一`);
		assert.ok(webgpu.includes(`'${name}'`), name);
	}
	assert.match(webgpu, /THEME_CHANGE_EVENT, \(\) => \{\s*readPalette\(s\.uniforms\);/);
	// 手機也初始化：DPR 上限與降階表、唯讀診斷、看門狗與 device lost 都還在
	assert.match(webgpu, /tiersFor\(smallScreen\)/);
	assert.match(webgpu, /Object\.defineProperty\(window, '__bg', \{ configurable: false, enumerable: false, get: diagnostics \}\)/);
	assert.match(webgpu, /device\.lost\.then/);
	assert.match(webgpu, /fallback\('watchdog:/);
	assert.doesNotMatch(webgpu, /\?debug|has\('debug'\)/);
});

// WCAG 相對亮度與對比
const luminance = (hex) => {
	const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
		.map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
	const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (hi + 0.05) / (lo + 0.05);
};

test('light (dusk) text colors stay WCAG AA against the darkest sky stop', async () => {
	const styles = await read('../src/styles/global.css');
	const light = styles.slice(styles.indexOf(":root[data-theme='light'] {"), styles.indexOf('\n}', styles.indexOf(":root[data-theme='light'] {")));
	const value = (name) => light.match(new RegExp(`${name}: (#[0-9a-f]{6});`))?.[1];
	const sky = light.match(/--bg-fx-sky: linear-gradient\(([^;]+)\);/)?.[1].match(/#[0-9a-f]{6}/g) ?? [];
	assert.ok(sky.length >= 5, '晚霞天空色標');
	// 雲帶、光暈、微塵、WebGPU 晚霞都比天空亮，最暗的底就是天空最暗的色標
	const darkest = sky.reduce((a, b) => (luminance(a) < luminance(b) ? a : b));
	assert.equal(darkest, '#cfc3ea');
	for (const name of ['--text-primary', '--text-secondary', '--text-muted', '--accent-text', '--topic-chip-text']) {
		assert.ok(contrast(value(name), darkest) >= 4.5, `${name} ${value(name)} 對 ${darkest} = ${contrast(value(name), darkest).toFixed(2)}`);
	}
	// 區塊標題（大字）≥ 3:1
	for (const name of ['--heading-secondary', '--heading-tertiary']) {
		assert.ok(contrast(value(name), darkest) >= 3, name);
	}
	// 深色值不變
	assert.match(styles, /:root \{[\s\S]*?--text-muted: #9a9aa6;[\s\S]*?--accent-text: #ff75bd;/);
});
