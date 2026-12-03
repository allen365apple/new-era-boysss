import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');

test('Fuwari interaction primitives and license notice stay connected', async () => {
	const [config, header, styles, notices] = await Promise.all([
		read('../astro.config.mjs'),
		read('../src/components/Header.astro'),
		read('../src/styles/global.css'),
		read('../THIRD_PARTY_NOTICES.md'),
	]);

	assert.match(config, /@swup\/astro/);
	assert.match(config, /containers:\s*\['main'\]/);
	assert.match(header, /card-base/);
	assert.match(header, /astro:page-load/);
	// 2026-12-03 c2b 設計取代原本「導覽列不 sticky」：改為 sticky，捲動後才切毛玻璃，並有不支援時的退路。
	assert.match(header, /header\s*\{[\s\S]*?position:\s*sticky/);
	assert.match(header, /scroll-state\(stuck: top\)/);
	assert.match(header, /header\.is-stuck nav/);
	assert.match(styles, /\.expand-animation::before/);
	assert.match(styles, /transform:\s*scale\(0\.85\)/);
	assert.match(notices, /Fuwari/);
	assert.match(notices, /MIT License/);
});

test('homepage keeps the approved octagon copy and section order', async () => {
	const homepage = await read('../src/pages/index.astro');
	const recentPosition = homepage.indexOf('最近的節目文章');
	const topicsPosition = homepage.indexOf('從哪個問題開始？');

	assert.match(homepage, /clip-path:\s*polygon\(30% 0, 70% 0, 100% 30%/);
	assert.match(homepage, /台灣第一個由直男視角出發的/);
	assert.match(homepage, /關於性別的煩惱與矛盾，我們在這裡聊/);
	assert.ok(recentPosition > -1 && topicsPosition > recentPosition);
});

test('article sidebar keeps category, tags and episode below the table of contents', async () => {
	const layout = await read('../src/layouts/BlogPost.astro');
	const tocPosition = layout.indexOf('class="toc"');
	const taxonomyPosition = layout.indexOf('class="taxonomy"');
	assert.ok(tocPosition > -1 && taxonomyPosition > tocPosition);
	assert.match(layout, />CATEGORY</);
	assert.match(layout, />TAGS</);
	assert.match(layout, />EPISODE</);
	assert.match(layout, /taxonomy-tag expand-animation scale-animation/);
	assert.match(layout, /\.taxonomy-tag::before\s*\{[\s\S]*?z-index:\s*0/);
	assert.match(layout, /\.taxonomy-tag:hover\s*\{[\s\S]*?translateY\(-2px\)/);
	assert.doesNotMatch(layout, /class="meta-top"/);
});

test('homepage grid cards keep episode artwork square and uncropped', async () => {
	const card = await read('../src/components/ArticleCard.astro');
	assert.match(card, /\.post-card\.grid \.thumb\s*\{[\s\S]*?aspect-ratio:\s*1 \/ 1/);
	assert.match(card, /\.post-card\.grid \.thumb img\s*\{[\s\S]*?object-fit:\s*contain/);
});

test('public pages use page backgrounds without rendering the standalone banner', async () => {
	const [styles, background, layout, homepage, blog, topics, topicPage, about] = await Promise.all([
		read('../src/styles/global.css'),
		read('../src/components/BackgroundFx.astro'),
		read('../src/layouts/BlogPost.astro'),
		read('../src/pages/index.astro'),
		read('../src/pages/blog/index.astro'),
		read('../src/pages/topics/index.astro'),
		read('../src/pages/topics/[topic].astro'),
		read('../src/pages/about.astro'),
	]);
	assert.match(styles, /--page-background-size:/);
	assert.match(styles, /--page-background-attachment:\s*scroll/);
	assert.match(styles, /--top-starfield-background:/);
	// 2026-12-03 第 3 輪：遠景星空從 body::before／::after 搬到 BackgroundFx 的實體層（才能做滑鼠視差與漂移），
	// 仍只停留在頁面上方 920px，並保留閃爍。
	assert.match(background, /\.sky\s*\{[\s\S]*?height:\s*920px/);
	assert.match(background, /var\(--top-starfield-background\)/);
	assert.match(background, /@keyframes sky-twinkle/);
	for (const page of [layout, homepage, blog, topics, topicPage, about]) {
		assert.doesNotMatch(page, /SiteBanner/);
	}
});

test('collection and about pages keep their content inside the mobile viewport', async () => {
	const [blog, topics, topicPage, about] = await Promise.all([
		read('../src/pages/blog/index.astro'),
		read('../src/pages/topics/index.astro'),
		read('../src/pages/topics/[topic].astro'),
		read('../src/pages/about.astro'),
	]);
	for (const page of [blog, topics, topicPage, about]) {
		assert.match(page, /main\s*\{[\s\S]*?width:\s*min\([^,]+, calc\(100% - 2\.5rem\)\)/);
	}
});

test('footer retains the subtle CMS entry point', async () => {
	const footer = await read('../src/components/Footer.astro');
	assert.match(footer, /href="\/admin\/"/);
	assert.match(footer, /內容管理後臺/);
	// 後台連結的開啟方式不能變：新分頁、完整重新載入（不走 swup）。
	assert.match(footer, /href="\/admin\/" target="_blank" rel="noopener noreferrer" data-astro-reload/);
	for (const label of ['常見問題', '議題索引', '關於節目']) assert.match(footer, new RegExp(label));
	// GitHub 2bc376b：後臺入口顯示「內容後臺」，另有「上架工作站」，開啟方式與後臺相同。
	assert.match(footer, />內容後臺</);
	assert.match(footer, /href="\/studio\/" target="_blank" rel="noopener noreferrer" data-astro-reload>上架工作站</);
});

test('background effects and scroll aids stay outside the swup container', async () => {
	const [header, background, aids, layout] = await Promise.all([
		read('../src/components/Header.astro'),
		read('../src/components/BackgroundFx.astro'),
		read('../src/components/ScrollAids.astro'),
		read('../src/layouts/BlogPost.astro'),
	]);
	assert.ok(header.indexOf('<BackgroundFx />') < header.indexOf('<header'));
	assert.ok(header.indexOf('<ScrollAids />') < header.indexOf('<header'));
	assert.doesNotMatch(layout, /reading-progress|data-to-top/);
	assert.match(background, /__newEraBackgroundStarted/);
	assert.match(background, /pointer-events:\s*none/);
	assert.match(aids, /@supports \(animation-timeline: scroll\(\)\)/);
	assert.match(aids, /scroll-state\(scrollable: top\)/);
	assert.match(aids, /data-no-swup/);
});

test('article closing listen grid uses frontmatter links with Spotify as the only primary button', async () => {
	const layout = await read('../src/layouts/BlogPost.astro');
	assert.match(layout, /episodeButton\('Spotify', effectiveListenLinks\.spotify, \{ primary: true \}\)/);
	assert.equal((layout.match(/primary: true/g) ?? []).length, 1);
	assert.match(layout, /class="closing-grid tap-grid"/);
	assert.match(layout, /BreadcrumbList/);
	assert.match(layout, /PodcastEpisode/);
});

test('theme switcher only offers dark and light modes with dark as the default', async () => {
	const [header, baseHead] = await Promise.all([
		read('../src/components/Header.astro'),
		read('../src/components/BaseHead.astro'),
	]);
	assert.match(header, /data-theme-toggle/);
	assert.match(header, /const next = readPreference\(\) === 'dark' \? 'light' : 'dark'/);
	assert.doesNotMatch(header, /data-theme-choice|THEME_ORDER|同系統預設|prefers-color-scheme/);
	assert.match(baseHead, /let preference = 'dark'/);
	assert.match(baseHead, /stored === 'light' \|\| stored === 'dark'/);
	assert.doesNotMatch(baseHead, /stored === 'system'/);
	assert.doesNotMatch(baseHead, /const theme = preference === 'system'/);
});
