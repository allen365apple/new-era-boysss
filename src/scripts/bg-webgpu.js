/* WebGPU 背景（漸進增強，移植自 c2b 定稿預覽 2026-12-03；第 4 輪同步預覽）
   - navigator.gpu、requestAdapter()、requestDevice()、WGSL 編譯、管線建立都成功，才插入 canvas 並淡入；
     任何一步失敗就什麼都不插，頁面維持 BackgroundFx 的 CSS 背景。
   - 深色＝洋紅星雲＋星點；淺色＝晚霞雲絮＋光帶＋地平線光暈＋金色微塵。顏色由 CSS 變數 --bg-fx-gpu-* 讀入（主題切換時重讀）。
   - html[data-bg] 背景狀態機（static／css／gpu，任何時刻恰好一種）。CSS 背景在 css 與 gpu 都在跑；看門狗確保 canvas 卡住時 5 秒內退回 CSS。
   - 第 4 輪：手機／觸控也啟用（DPR 上限 1、起始 0.75 倍＋自適應降階：先 30→20fps，再降解析度與 fbm 層數，最低仍過載才退回 CSS）。
   - canvas 放在 body 最前面（swup 只替換 main，canvas 跨頁持續存在，不會重建）。
   - 狀態只寫到 console：[bg] webgpu: enabled | fallback(原因) | degrade／upgrade。?gpu=off 可強制關閉（除錯用，無害）。
     window.__bg 是唯讀的診斷快照（每次讀取都是新的凍結物件）。 */
import {
	ADAPT_COOLDOWN_MS,
	MOTION_CHANGE_EVENT,
	SCROLL_END_SETTLE_MS,
	SCROLL_IDLE_MS,
	THEME_CHANGE_EVENT,
	WATCHDOG_INTERVAL_MS,
	adaptStep,
	backgroundState,
	canvasScale,
	frameIntervalMs,
	isLoopAllowed,
	nextCanvasSize,
	scrollVelocity,
	shouldFreezeOnScroll,
	tiersFor,
	watchdogStep,
	webGpuSkipReason,
} from './background-core.mjs';

/* WGSL：單一全螢幕三角形＋fragment shader，依 u.dark 分兩支（uniform 控制流程）。
   深色 night()：遠景星點＋domain-warped fbm 星雲（洋紅↔電藍）＋近景星點，亮度上限 0.022（灰字對比 ≥4.5:1）。
   淺色 dusk()：橫向雲絮＋地平線光暈（呼吸）＋斜向光帶＋金色微塵，premultiplied alpha 疊在 CSS 晚霞天空上；全部比天空亮。
   形狀、速度與安全上限是 shader 常數（例外清單見客製化指南）；顏色由 pal 傳入。
   Uniform 共 96 bytes：0 res(vec2f) | 8 mouse(vec2f) | 16 time | 20 scroll | 24 dark | 28 octaves | 32 pal: array<vec4f,4> */
const WGSL = `
struct U {
  res: vec2f,      // 畫布實際像素
  mouse: vec2f,    // 平滑後的滑鼠位置，-0.5..0.5（觸控裝置固定 0）
  time: f32,       // 秒；暫停時不前進
  scroll: f32,     // 捲動距離／視窗高（手機固定 0）
  dark: f32,       // 1 = 深色星空，0 = 淺色晚霞
  octaves: f32,    // fbm 層數（降階時減少）
  pal: array<vec4f, 4>,  // CSS --bg-fx-gpu-a／-b／-glow／-spark（rgb 0..1，a 不用）
};
@group(0) @binding(0) var<uniform> u: U;

@vertex
fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  // 頂點 0,1,2 → (-1,-1) (3,-1) (-1,3)：一個蓋滿畫面的大三角形
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

fn hash21(p: vec2f) -> f32 {
  var q = fract(p * vec2f(123.34, 456.21));
  q += dot(q, q + 45.32);
  return fract(q.x * q.y);
}

fn vnoise(p: vec2f) -> f32 {           // value noise，smoothstep 內插
  let i = floor(p);
  let f = fract(p);
  let w = f * f * (3.0 - 2.0 * f);
  let a = hash21(i);
  let b = hash21(i + vec2f(1.0, 0.0));
  let c = hash21(i + vec2f(0.0, 1.0));
  let e = hash21(i + vec2f(1.0, 1.0));
  return mix(mix(a, b, w.x), mix(c, e, w.x), w.y);
}

fn fbm(p0: vec2f) -> f32 {             // 最多 5 層；實際層數由 uniform 決定（uniform 控制流程）
  let rot = mat2x2f(0.8, 0.6, -0.6, 0.8);
  let n = i32(u.octaves);
  var p = p0;
  var amp = 0.5;
  var sum = 0.0;
  for (var k = 0; k < 5; k++) {
    if (k >= n) { break; }
    sum += amp * vnoise(p);
    p = rot * p * 2.03 + vec2f(1.7, 9.2);
    amp *= 0.5;
  }
  return sum;
}

// 星點／微塵：約一成格子有一顆；tw 是緩慢閃爍（最快約 0.5Hz，遠低於每秒 3 次的閃光門檻）
fn stars(p: vec2f, density: f32, radius: f32, t: f32) -> f32 {
  let g = p * density;
  let id = floor(g);
  let h = hash21(id);
  if (h < 0.9) { return 0.0; }
  let off = vec2f(hash21(id + 3.1), hash21(id + 7.7)) - 0.5;
  let dd = length(fract(g) - 0.5 - off * 0.6);
  let tw = 0.5 + 0.5 * sin(t * (0.8 + h * 2.0) + h * 40.0);    // 第 4 輪：閃爍速度 0.6+1.6h → 0.8+2.0h
  return (1.0 - smoothstep(0.0, radius, dd)) * tw * (h - 0.9) * 10.0;
}

fn lin(c: vec3f) -> vec3f { return pow((c + 0.055) / 1.055, vec3f(2.4)); }   // sRGB → linear（暗部誤差可忽略）

// 把星雲的亮度壓在上限以下，讓上面的灰字對比仍 ≥ 4.5:1
fn limitLum(c: vec3f, maxL: f32) -> vec3f {
  let L = dot(lin(c), vec3f(0.2126, 0.7152, 0.0722));
  if (L <= maxL) { return c; }
  return c * pow(maxL / L, 1.0 / 2.4);
}

fn night(p: vec2f, t: f32, m: vec2f, s: f32) -> vec4f {
  // 三層視差：越近，滑鼠與捲動的位移越大；星點層有緩慢的水平漂移（像鏡頭慢慢平移）
  let pFar  = p + m * 0.010 + vec2f(t * 0.006, s * 0.03);
  let pNeb  = p + m * 0.022 + vec2f(0.0, s * 0.08);
  let pNear = p + m * 0.045 + vec2f(t * 0.013, s * 0.18);
  // 星雲：domain warping，緩慢漂移（第 4 輪：漂移 0.015→0.019、扭曲 0.024/0.019→0.030/0.024，約快 1.25 倍）
  let q = pNeb * 1.5 + vec2f(t * 0.019, -t * 0.010);
  let w = vec2f(fbm(q + vec2f(0.0, t * 0.030)), fbm(q + vec2f(5.2, 1.3) - vec2f(t * 0.024)));
  let n = fbm(q + 2.4 * w);
  let hue = mix(u.pal[1].rgb, u.pal[0].rgb, smoothstep(0.30, 0.70, w.x + 0.15 * sin(t * 0.10)));
  let band = 1.0 - smoothstep(-0.55, 0.95, p.y + s * 0.25);
  let side = 0.78 + 0.22 * smoothstep(0.1, 0.8, abs(p.x));
  let dens = smoothstep(0.26, 0.86, n) * (0.45 + 0.55 * band) * side;
  // 亮度上限 0.022（不變）：最亮的星雲上，muted 灰字 #9a9aa6 仍有 ≥4.5:1
  var col = limitLum(hue * dens * 0.7, 0.022);
  let st = stars(pFar, 110.0, 0.16, t) * 0.6 + stars(pNear, 46.0, 0.12, t * 1.2) * 0.95;
  col += u.pal[3].rgb * st;
  // premultiplied alpha：rgb ≤ a；等同把亮處疊在原本的深色背景上
  let a = clamp(max(col.r, max(col.g, col.b)), 0.0, 1.0);
  return vec4f(min(col, vec3f(a)), a);
}

// premultiplied 的 over 合成：dst 在下、(c, a) 在上
fn over(dst: vec4f, c: vec3f, a: f32) -> vec4f {
  return vec4f(c * a + dst.rgb * (1.0 - a), a + dst.a * (1.0 - a));
}

fn dusk(p: vec2f, uv: vec2f, t: f32, m: vec2f) -> vec4f {
  // 內容欄（畫面水平中央）減弱雲與光暈，避免把內容區洗白
  let center = 1.0 - 0.45 * exp(-(p.x * p.x) / 0.10);
  // 雲絮：橫向拉長的 domain-warped fbm，往右緩慢流動（約 0.02 畫面高／秒）
  let pc = p + m * 0.018;
  let q = vec2f(pc.x * 0.85 - t * 0.022, pc.y * 2.6) * 1.5;
  let w = vec2f(fbm(q + vec2f(0.0, t * 0.035)), fbm(q + vec2f(3.1, 1.7) - vec2f(t * 0.028)));
  let n = fbm(q + 1.9 * w);
  // 兩條雲帶（上方、中下方），位置緩慢呼吸
  let b1 = exp(-pow(uv.y - 0.20 - 0.025 * sin(t * 0.21), 2.0) / 0.018);
  let b2 = exp(-pow(uv.y - 0.66 - 0.03 * sin(t * 0.17 + 1.3), 2.0) / 0.030);
  let cloud = smoothstep(0.30, 0.66, n) * (0.25 + 0.75 * max(b1, b2));
  // 雲色：粉（a）↔ 淡紫（b），越接近地平線越偏暖金（glow）；再帶一點白，讓雲比天空亮（被夕陽照亮，不會變灰）
  let cc = mix(mix(mix(u.pal[1].rgb, u.pal[0].rgb, smoothstep(0.30, 0.70, w.x)), u.pal[2].rgb, smoothstep(0.45, 1.0, uv.y) * 0.6), vec3f(1.0), 0.45);
  // 雲的亮邊：雲緣（密度剛超過門檻的地方）多一點暖金，像被夕陽照到
  let rim = smoothstep(0.36, 0.47, n) * (1.0 - smoothstep(0.47, 0.64, n));
  var acc = vec4f(0.0);
  // 地平線光暈：畫面底部偏右，緩慢呼吸（週期約 12 秒）
  let gx = uv.x - 0.72;
  let glow = exp(-(gx * gx) / 0.20 - pow(uv.y - 1.08, 2.0) / 0.10) * (0.75 + 0.25 * sin(t * 0.52));
  acc = over(acc, u.pal[2].rgb, clamp(glow * 0.5 * center, 0.0, 0.5));
  // 光帶：從地平線光源往上散開的淡淡斜光，角度方向緩慢擺動
  let ang = atan2(uv.y - 1.15, uv.x - 0.72);
  let ray = pow(0.5 + 0.5 * sin(ang * 11.0 + 0.6 * sin(t * 0.13) + 2.0 * w.y), 5.0);
  let rayFade = smoothstep(0.15, 0.95, uv.y) * (0.65 + 0.35 * sin(t * 0.31 + 0.7));
  acc = over(acc, mix(u.pal[2].rgb, vec3f(1.0), 0.4), clamp(ray * rayFade * 0.10 * center, 0.0, 0.10));
  // 雲：上限 α .65（雲比天空亮，只會讓深色字的對比變高）
  acc = over(acc, mix(cc, u.pal[2].rgb, rim * 0.7), clamp(cloud * 0.85 * center, 0.0, 0.65));
  // 金色微塵：亮於底色（白金／粉白），核心約 1–2 個畫布像素，不加大暈（避免糊成斑）
  let pf = p + m * 0.012 + vec2f(t * 0.006, -t * 0.002);
  let pn = p + m * 0.040 + vec2f(t * 0.012, -t * 0.004);
  let sp = clamp(stars(pf, 95.0, 0.17, t * 1.3) * 0.9 + stars(pn, 40.0, 0.13, t * 1.5), 0.0, 1.0);
  acc = over(acc, u.pal[3].rgb, sp * 0.95);
  return acc;
}

@fragment
fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f {
  let p = (fc.xy - 0.5 * u.res) / u.res.y;   // 以畫面高為單位、中心為原點（y 向下）
  if (u.dark > 0.5) { return night(p, u.time, u.mouse, u.scroll); }
  return dusk(p, fc.xy / u.res, u.time, u.mouse);
}`;

/* CSS 變數 → uniform 調色盤（深色值＝星雲洋紅／電藍／未用／星點；淺色＝雲粉／雲紫／地平線暖金／微塵白金） */
const PALETTE_VARS = ['--bg-fx-gpu-a', '--bg-fx-gpu-b', '--bg-fx-gpu-glow', '--bg-fx-gpu-spark'];

const root = document.documentElement;
const reducedMotionQuery = matchMedia('(prefers-reduced-motion: reduce)');
// 手機／觸控：DPR 上限 1、少一層 fbm、一捲動就凍結、不做捲動視差（第 4 輪起一樣跑 WebGPU）
const smallScreen = matchMedia('(max-width: 640px), (pointer: coarse)').matches;
const finePointer = matchMedia('(hover: hover) and (pointer: fine)').matches;
const TIERS = tiersFor(smallScreen);

let state = null;
let retried = false;
let ended = false;
let generation = 0;
let lastScrollAt = -1e9;
let lastScrollY = 0;
let lastMessage = '';

const log = (message) => {
	lastMessage = message;
	console.info(`[bg] webgpu: ${message}`);
};
const isDark = () => root.dataset.theme !== 'light';
const tierOf = (s) => TIERS[s.tier];

// 背景狀態機：只在值改變時寫入，CSS 依 html[data-bg] 暫停／播放背景。
function setBg() {
	const next = backgroundState({
		reducedMotion: reducedMotionQuery.matches,
		paused: root.dataset.motion === 'paused',
		gpuShown: Boolean(state?.shown),
	});
	if (root.dataset.bg !== next) root.dataset.bg = next;
}

function loopAllowed(s) {
	return isLoopAllowed({
		reducedMotion: reducedMotionQuery.matches,
		paused: root.dataset.motion === 'paused',
		hidden: document.hidden,
		visible: s.visible,
		frozen: s.frozen,
	});
}

// 把 CSS 顏色字串轉成 0..1 的 rgb；看不懂的格式回傳 null。
function parseRgb(value) {
	let match = /rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/.exec(value);
	if (match) return [match[1] / 255, match[2] / 255, match[3] / 255];
	match = /color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/.exec(value);
	if (match) return [Number(match[1]), Number(match[2]), Number(match[3])];
	match = /^#([0-9a-f]{6})$/i.exec(value);
	if (!match) return null;
	const n = parseInt(match[1], 16);
	return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

// 讀目前主題的 --bg-fx-gpu-* 寫進 uniform（offset 8 起，每色 4 個 float）。
// 不是 #rrggbb／rgb() 的寫法（例如色名、#rgb）用暫時的隱藏探針元素算 computed color。
function readPalette(uniforms) {
	const styles = getComputedStyle(root);
	let probe = null;
	PALETTE_VARS.forEach((name, index) => {
		const value = styles.getPropertyValue(name).trim();
		let color = parseRgb(value);
		if (!color && value) {
			probe ??= root.appendChild(Object.assign(document.createElement('i'), { hidden: true }));
			probe.style.color = value;
			color = parseRgb(getComputedStyle(probe).color);
		}
		uniforms.set([...(color || [1, 1, 1]), 1], 8 + index * 4);
	});
	probe?.remove();
}

// 淡出後再移除 canvas，避免 device lost／錯誤時畫面「啪」一下換成 CSS 背景。
function teardown(fade) {
	if (!state) return;
	const s = state;
	state = null;
	s.dead = true;
	cancelAnimationFrame(s.raf);
	clearTimeout(s.resizeTimer);
	clearTimeout(s.idleTimer);
	clearTimeout(s.watchdogTimer);
	s.resizeObserver?.disconnect();
	s.intersectionObserver?.disconnect();
	s.cleanups.forEach((cleanup) => cleanup());
	root.classList.remove('gpu-show');
	setBg();
	const remove = () => {
		s.canvas.remove();
		if (!state) root.classList.remove('gpu-on');
	};
	if (fade && !reducedMotionQuery.matches) setTimeout(remove, 1300);
	else remove();
	try { s.device.destroy(); } catch {}
}

// 退回是終點：同一次瀏覽不再重建，訊息也只寫一次。
function fallback(reason) {
	teardown(true);
	if (ended) return;
	ended = true;
	log(`fallback(${reason})`);
}

function whenIdle(callback) {
	if ('requestIdleCallback' in window) requestIdleCallback(callback, { timeout: 1500 });
	else setTimeout(callback, 200);
}

// device lost 後的重建：等捲動停止 ≥1 秒、瀏覽器閒置時才做。
function whenCalm(callback) {
	const check = () => {
		if (performance.now() - lastScrollAt < 1000) setTimeout(check, 400);
		else whenIdle(callback);
	};
	check();
}

async function createPipeline(device, format) {
	device.pushErrorScope('validation');
	const module = device.createShaderModule({ code: WGSL });
	const info = await module.getCompilationInfo();
	const errors = info.messages.filter((message) => message.type === 'error');
	if (errors.length) throw new Error(`WGSL 編譯錯誤：${errors.map((m) => `${m.lineNum}:${m.message}`).join(' / ')}`);
	const pipeline = await device.createRenderPipelineAsync({
		layout: 'auto',
		vertex: { module, entryPoint: 'vs' },
		fragment: { module, entryPoint: 'fs', targets: [{ format }] },
		primitive: { topology: 'triangle-list' },
	});
	const uniformBuffer = device.createBuffer({ size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
	const bindGroup = device.createBindGroup({
		layout: pipeline.getBindGroupLayout(0),
		entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
	});
	const validationError = await device.popErrorScope();
	if (validationError) throw new Error(`validation：${validationError.message}`);
	return { pipeline, uniformBuffer, bindGroup };
}

async function createGpu(currentGeneration) {
	const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'low-power' });
	if (!adapter) throw new Error('requestAdapter() 回傳 null');
	const device = await adapter.requestDevice();
	if (currentGeneration !== generation) {
		device.destroy();
		return null;
	}
	const format = navigator.gpu.getPreferredCanvasFormat();
	const canvas = document.createElement('canvas');
	canvas.className = 'bg-gpu';
	canvas.setAttribute('aria-hidden', 'true');
	const context = canvas.getContext('webgpu');
	try {
		if (!context) throw new Error('getContext("webgpu") 失敗');
		context.configure({ device, format, alphaMode: 'premultiplied' });
		return { device, format, canvas, context, ...(await createPipeline(device, format)) };
	} catch (error) {
		device.destroy();
		throw error;
	}
}

function createState(gpu) {
	return {
		...gpu,
		raf: 0,
		resizeTimer: 0,
		idleTimer: 0,
		watchdogTimer: 0,
		shown: false,
		drawAt: 0,
		stall: 0,
		cleanups: [],
		dead: false,
		simTime: 8,
		lastFrame: 0,
		lastDraw: 0,
		mouseX: 0,
		mouseY: 0,
		targetX: 0,
		targetY: 0,
		scroll: 0,
		visible: true,
		scrolling: false,
		frozen: false,
		pendingSize: null,
		viewportWidth: 0,
		viewportHeight: 0,
		uniforms: new Float32Array(24),
		// 自適應降階（adaptStep）的狀態與診斷數字
		tier: 0,
		ceil: 0,
		bad: 0,
		good: 0,
		worst: 0,
		coolUntil: 0,
		upgradedAt: -1e9,
		gpuMs: 0,
		intervalMs: 0,
		gpuBusy: false,
		skipInterval: true,
		draws: 0,
		degrades: 0,
		upgrades: 0,
	};
}

// GPU 工作時間代理：submit 到 onSubmittedWorkDone 的時間（同時只量一筆，不堆積 promise），EMA 0.8／0.2。
function sampleGpuTime(s) {
	if (s.gpuBusy) return;
	s.gpuBusy = true;
	const startedAt = s.drawAt;
	s.device.queue.onSubmittedWorkDone().then(() => {
		s.gpuBusy = false;
		const ms = performance.now() - startedAt;
		s.gpuMs = s.gpuMs ? s.gpuMs * 0.8 + ms * 0.2 : ms;
	}, () => {
		s.gpuBusy = false;
	});
}

function draw(s) {
	if (s.dead) return;
	const u = s.uniforms;
	u[0] = s.canvas.width;
	u[1] = s.canvas.height;
	u[2] = s.mouseX;
	u[3] = s.mouseY;
	u[4] = s.simTime;
	u[5] = s.scroll;
	u[6] = isDark() ? 1 : 0;
	u[7] = tierOf(s).o;
	s.device.queue.writeBuffer(s.uniformBuffer, 0, u);
	const encoder = s.device.createCommandEncoder();
	const pass = encoder.beginRenderPass({
		colorAttachments: [{
			view: s.context.getCurrentTexture().createView(),
			clearValue: { r: 0, g: 0, b: 0, a: 0 },
			loadOp: 'clear',
			storeOp: 'store',
		}],
	});
	pass.setPipeline(s.pipeline);
	pass.setBindGroup(0, s.bindGroup);
	pass.draw(3);
	pass.end();
	s.device.queue.submit([encoder.finish()]);
	s.drawAt = performance.now();
	s.draws += 1;
	sampleGpuTime(s);
}

// CSS 是 100lvh（網址列收合／展開不變）；backing store 只在寬度改變或高度變化 >25% 時重設（換等級時 force）。
function resizeCanvas(s, cssWidth, cssHeight, force = false) {
	s.viewportWidth = cssWidth;
	s.viewportHeight = cssHeight;
	const scale = canvasScale({ dpr: devicePixelRatio, small: smallScreen, tierScale: tierOf(s).s });
	const size = nextCanvasSize({ cssWidth, cssHeight, scale, current: s.canvas, force });
	if (!size) return false;
	s.canvas.width = size.width;
	s.canvas.height = size.height;
	return true;
}

function applyPendingSize(s) {
	if (!s.pendingSize || s.dead || s.scrolling) return;
	const [width, height] = s.pendingSize;
	s.pendingSize = null;
	// 重設會清空畫布：立刻補畫一幀，避免閃一下。
	if (resizeCanvas(s, width, height)) draw(s);
}

// 換等級：重設解析度並補畫一幀；每次升降在 console 留一行。
function setTier(s, next, reason) {
	const from = s.tier;
	s.tier = next;
	s.gpuMs = 0;
	s.intervalMs = 0;
	s.skipInterval = true;
	const width = s.viewportWidth || s.canvas.clientWidth || innerWidth;
	const height = s.viewportHeight || s.canvas.clientHeight || innerHeight;
	if (resizeCanvas(s, width, height, true)) draw(s);
	const tier = tierOf(s);
	const kind = next > from ? 'degrade' : 'upgrade';
	log(`${kind} T${from}→T${next}（${s.canvas.width}×${s.canvas.height}、octaves ${tier.o}、${tier.f}fps；${reason}）`);
}

// 每次 draw 後評估是否降階／升級（捲動中、剛恢復的第一幀不評估）。
function measure(s, now, gap) {
	if (s.skipInterval || s.scrolling) {
		s.skipInterval = false;
		return;
	}
	s.intervalMs = s.intervalMs ? s.intervalMs * 0.8 + gap * 0.2 : gap;
	const fps = tierOf(s).f;
	const step = adaptStep({
		tier: s.tier, tierCount: TIERS.length, ceil: s.ceil, bad: s.bad, good: s.good, worst: s.worst,
		gpuMs: s.gpuMs, gapMs: gap, fps, now, coolUntil: s.coolUntil, upgradedAt: s.upgradedAt,
	});
	const reason = `GPU≈${s.gpuMs.toFixed(1)}ms、間隔≈${s.intervalMs.toFixed(1)}ms、預算 ${(1000 / fps).toFixed(0)}ms`;
	const { ceil, bad, good, worst, coolUntil, upgradedAt } = step;
	Object.assign(s, { ceil, bad, good, worst, coolUntil, upgradedAt });
	if (step.action === 'degrade') {
		s.degrades += 1;
		setTier(s, step.tier, reason);
	} else if (step.action === 'upgrade') {
		s.upgrades += 1;
		setTier(s, step.tier, reason);
	} else if (step.action === 'fallback') {
		fallback(`perf: 最低等級仍超出預算（${reason}）`);
	}
}

function frame(s, now) {
	s.raf = 0;
	if (s.dead || !loopAllowed(s)) return;
	s.raf = requestAnimationFrame((time) => frame(s, time));
	const delta = s.lastFrame ? Math.min(now - s.lastFrame, 50) : 16;
	s.lastFrame = now;
	// 自己的時鐘：暫停後恢復不會跳格
	s.simTime += delta / 1000;
	if (now - s.lastDraw < frameIntervalMs(tierOf(s).f, s.scrolling)) return;
	const gap = s.lastDraw ? now - s.lastDraw : 0;
	s.lastDraw = now;
	s.mouseX += (s.targetX - s.mouseX) * 0.06;
	s.mouseY += (s.targetY - s.mouseY) * 0.06;
	// 捲動視差只在桌面；手機固定 0，凍結後恢復時不會「追趕」滑動。
	if (!smallScreen) s.scroll += (scrollY / (s.viewportHeight || innerHeight) - s.scroll) * 0.12;
	draw(s);
	if (gap) measure(s, now, gap);
	else s.skipInterval = true;
}

function startLoop(s) {
	s.lastFrame = 0;
	s.lastDraw = 0;
	s.raf = requestAnimationFrame((time) => frame(s, time));
}

// 依目前狀態決定：跑迴圈／停在目前幀。第 4 輪起深色星雲與淺色晚霞都畫。
function sync(s) {
	if (s.dead) return;
	root.classList.add('gpu-show');
	// shown 在第一幀做完後才設；之前的 sync（IO 回呼）維持 css
	setBg();
	if (loopAllowed(s)) {
		if (!s.raf) startLoop(s);
		return;
	}
	cancelAnimationFrame(s.raf);
	s.raf = 0;
	if (s.frozen) return;
	// 停住時補畫一張目前幀（暫停、切換主題時畫面不會空白）；減少動態時滑鼠與捲動歸零，只畫這一張靜態幀。
	if (reducedMotionQuery.matches) {
		s.mouseX = 0;
		s.mouseY = 0;
		s.scroll = 0;
	}
	draw(s);
}

function unfreeze(s) {
	s.idleTimer = 0;
	s.scrolling = false;
	const wasFrozen = s.frozen;
	s.frozen = false;
	s.skipInterval = true;
	applyPendingSize(s);
	if (wasFrozen) sync(s);
}

// 看門狗（每秒一次）：計時器失效時解凍、迴圈斷掉時重啟、一直畫不出來就退回 CSS 背景。
function watch(s) {
	if (s.dead) return;
	s.watchdogTimer = setTimeout(() => watch(s), WATCHDOG_INTERVAL_MS);
	const now = performance.now();
	const step = watchdogStep({
		frozen: s.frozen,
		sinceScrollMs: now - lastScrollAt,
		running: loopAllowed(s),
		hasRaf: Boolean(s.raf),
		sinceDrawMs: now - s.drawAt,
		stall: s.stall,
	});
	s.stall = step.stall;
	if (step.unfreeze) {
		clearTimeout(s.idleTimer);
		unfreeze(s);
	}
	if (step.fallback) {
		fallback('watchdog: 應該在跑但超過 3 秒沒有畫面');
		return;
	}
	if (step.restart && !s.raf && loopAllowed(s)) startLoop(s);
}

function handleScroll(s, velocity) {
	if (s.dead) return;
	s.scrolling = true;
	if (!s.frozen && shouldFreezeOnScroll({ small: smallScreen, velocity })) {
		s.frozen = true;
		cancelAnimationFrame(s.raf);
		s.raf = 0;
	}
	clearTimeout(s.idleTimer);
	s.idleTimer = setTimeout(() => unfreeze(s), SCROLL_IDLE_MS);
}

function handleScrollEnd(s) {
	if (s.dead || !s.scrolling) return;
	clearTimeout(s.idleTimer);
	s.idleTimer = setTimeout(() => unfreeze(s), SCROLL_END_SETTLE_MS);
}

function listen(s, target, type, handler, options) {
	target.addEventListener(type, handler, options);
	s.cleanups.push(() => target.removeEventListener(type, handler, options));
}

function bindState(s) {
	const update = () => sync(s);
	// 主題切換：先重讀 CSS 調色盤（深色星雲↔晚霞），再同步
	listen(s, window, THEME_CHANGE_EVENT, () => {
		readPalette(s.uniforms);
		sync(s);
	});
	listen(s, window, MOTION_CHANGE_EVENT, update);
	listen(s, document, 'visibilitychange', update);
	listen(s, reducedMotionQuery, 'change', update);
	if (finePointer) {
		listen(s, window, 'pointermove', (event) => {
			s.targetX = event.clientX / innerWidth - 0.5;
			s.targetY = event.clientY / innerHeight - 0.5;
		}, { passive: true });
	}
	s.intersectionObserver = new IntersectionObserver((entries) => {
		s.visible = entries[entries.length - 1].isIntersecting;
		sync(s);
	});
	// ResizeObserver＋250ms debounce；捲動中延後到停止後才套用。
	s.resizeObserver = new ResizeObserver((entries) => {
		const box = entries[entries.length - 1].contentBoxSize?.[0];
		if (!box) return;
		s.pendingSize = [box.inlineSize, box.blockSize];
		clearTimeout(s.resizeTimer);
		s.resizeTimer = setTimeout(() => applyPendingSize(s), 250);
	});
}

function watchDevice(s) {
	s.device.addEventListener('uncapturederror', (event) => {
		if (state === s) fallback(`uncapturederror: ${event.error?.message}`);
	});
	// device lost：淡出，等捲動停止且閒置時才重建一次；第二次就留在 CSS 背景。
	s.device.lost.then((info) => {
		if (s.dead) return;
		const reason = `device lost: ${info.reason || ''} ${info.message || ''}`;
		if (retried) {
			fallback(reason);
			return;
		}
		retried = true;
		teardown(true);
		log(`retry after ${reason}（等捲動停止、閒置時重建）`);
		whenCalm(start);
	});
}

function enabledMessage(s) {
	const tier = tierOf(s);
	const notes = [smallScreen && '手機／觸控', reducedMotionQuery.matches && 'reduced-motion 靜態幀'].filter(Boolean);
	return `enabled (${s.format}, ${s.canvas.width}×${s.canvas.height}, T0 octaves ${tier.o} ${tier.f}fps${notes.map((note) => `, ${note}`).join('')})`;
}

async function init(currentGeneration) {
	const gpu = await createGpu(currentGeneration);
	if (!gpu) return;
	const s = createState(gpu);
	state = s;
	readPalette(s.uniforms);
	watchDevice(s);
	bindState(s);
	root.classList.add('gpu-on');
	document.body.prepend(s.canvas);
	resizeCanvas(s, s.canvas.clientWidth || innerWidth, s.canvas.clientHeight || innerHeight, true);
	s.intersectionObserver.observe(s.canvas);
	s.resizeObserver.observe(s.canvas);
	// 先畫第一幀、等 GPU 做完，再由 sync() 加上 gpu-show 淡入。
	draw(s);
	await s.device.queue.onSubmittedWorkDone();
	if (s.dead) return;
	// 第一幀 GPU 已做完：data-bg 才進到 gpu；剛啟動的幾秒（編譯、首幀）不拿來判斷降階
	s.shown = true;
	s.coolUntil = performance.now() + ADAPT_COOLDOWN_MS;
	sync(s);
	watch(s);
	log(enabledMessage(s));
}

function start() {
	if (ended) return;
	generation += 1;
	const currentGeneration = generation;
	init(currentGeneration).catch((error) => {
		if (currentGeneration === generation) fallback(error?.message || String(error));
	});
}

// passive 捲動偵測：背景在捲動時絕不比文字內容優先。
function watchScroll() {
	lastScrollY = scrollY;
	addEventListener('scroll', () => {
		const now = performance.now();
		const velocity = scrollVelocity(scrollY - lastScrollY, now - lastScrollAt);
		lastScrollAt = now;
		lastScrollY = scrollY;
		if (state) handleScroll(state, velocity);
	}, { passive: true });
	addEventListener('scrollend', () => {
		if (state) handleScrollEnd(state);
	});
}

// 唯讀診斷快照：在 console 輸入 __bg 看目前等級、解析度、幀率、GPU 時間代理。沒有副作用。
function diagnostics() {
	const s = state;
	const tier = s ? tierOf(s) : null;
	const round = (value) => (s ? Math.round(value * 10) / 10 : null);
	return Object.freeze({
		state: root.dataset.bg || null,
		small: smallScreen,
		msg: lastMessage,
		active: Boolean(s),
		tier: s ? s.tier : null,
		tiers: TIERS.length,
		scale: tier?.s ?? null,
		octaves: tier?.o ?? null,
		fps: tier?.f ?? null,
		canvas: s ? [s.canvas.width, s.canvas.height] : null,
		draws: s?.draws ?? 0,
		degrades: s?.degrades ?? 0,
		upgrades: s?.upgrades ?? 0,
		gpuMs: round(s?.gpuMs),
		intervalMs: round(s?.intervalMs),
		ceil: s ? s.ceil : null,
		frozen: s ? s.frozen : null,
		running: Boolean(s?.raf),
	});
}

// 狀態機的監聽放在所有提前 return 之前：沒有 WebGPU 也要跟著暫停鈕／主題／減少動態切換。
function bindBackgroundState() {
	addEventListener(MOTION_CHANGE_EVENT, setBg);
	addEventListener(THEME_CHANGE_EVENT, setBg);
	reducedMotionQuery.addEventListener('change', setBg);
	setBg();
	if (!('__bg' in window)) Object.defineProperty(window, '__bg', { configurable: false, enumerable: false, get: diagnostics });
}

/** 只呼叫一次；等 load 之後、瀏覽器閒置時才初始化（LCP 不受影響）。 */
export function startBackground() {
	bindBackgroundState();
	const skipReason = webGpuSkipReason({
		gpuParam: new URLSearchParams(location.search).get('gpu'),
		hasGpu: Boolean(navigator.gpu),
	});
	if (skipReason) {
		log(skipReason);
		return;
	}
	watchScroll();
	if (document.readyState === 'complete') whenIdle(start);
	else addEventListener('load', () => whenIdle(start), { once: true });
}
