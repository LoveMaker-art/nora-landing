import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

function readFaqItems() {
  const html = readFileSync('index.html', 'utf8');
  const sectionMatch = html.match(/<section[^>]*id="nr-faq"[^>]*>([\s\S]*?)<\/section>/);
  assert.ok(sectionMatch, 'Expected #nr-faq section in index.html');
  const items = [...sectionMatch[1].matchAll(/<details>([\s\S]*?)<\/details>/g)].map((m) => m[1]);
  return {html, items};
}

test('FAQ #3 removes stale API Key setup copy and explains pre-configured platform model', () => {
  const {items} = readFaqItems();
  assert.equal(items.length, 4, 'Expected 4 FAQ items in #nr-faq');
  const faq3 = items[2];

  assert.match(faq3, /^<summary>安装完成后，下一步做什么？<\/summary>/);
  assert.ok(
    !faq3.includes('分别为诺拉和酒馆配置模型与 API Key'),
    'FAQ #3 must remove outdated model/API Key setup requirement',
  );
  assert.ok(
    faq3.includes(
      '<p>返回本页点击「打开并添加诺拉」，按应用内提示即可直接开聊——诺拉与酒馆均已默认接好平台模型（消耗 CSP），无需先配 Key；玩顺手后也可随时在对话中让诺拉帮你换上自备 API Key。</p>',
    ),
    'FAQ #3 must state that Nora and Tavern come pre-configured with platform models (zero Key required)',
  );
  assert.ok(
    faq3.includes('<p>上手之后，可以浏览<a href="skills/">诺拉技能库 ↗</a>，为人格与玩法安装扩展技能。</p>'),
    'FAQ #3 must preserve the skill library guidance paragraph',
  );
  assert.ok(
    faq3.includes('<a href="#start">前往添加入口 ↗</a>'),
    'FAQ #3 must preserve the #start anchor link',
  );
});

test('FAQ #4 updates summary and adds overseas cloud cache & acceleration guidance in exact order', () => {
  const {items} = readFaqItems();
  assert.equal(items.length, 4, 'Expected 4 FAQ items in #nr-faq');
  const faq4 = items[3];

  assert.match(faq4, /^<summary>下载、添加失败，或首次打开酒馆较慢怎么办？<\/summary>/);

  const fallbackAnchor = '<a href="#start">查看备用入口 ↗</a>';
  const overseasParagraph =
    '<p>酒馆运行在海外云端，首次打开需加载并缓存界面组件，完成后后续打开即可秒进；若首次等待较久，建议开启海外网络加速后刷新重试。</p>';
  const qqMarker = '904830926';

  const anchorIdx = faq4.indexOf(fallbackAnchor);
  const overseasIdx = faq4.indexOf(overseasParagraph);
  const qqIdx = faq4.indexOf(qqMarker);

  assert.ok(anchorIdx !== -1, 'FAQ #4 must preserve the fallback entry link');
  assert.ok(overseasIdx !== -1, 'FAQ #4 must include overseas cloud caching and acceleration guidance');
  assert.ok(qqIdx !== -1, 'FAQ #4 must preserve the QQ feedback group paragraph');
  assert.ok(
    anchorIdx < overseasIdx && overseasIdx < qqIdx,
    'Overseas guidance paragraph must appear after fallback entry link and before QQ group paragraph',
  );
});

test('index.html contains zero restricted network/proxy terms', () => {
  const html = readFileSync('index.html', 'utf8');
  assert.doesNotMatch(
    html,
    /全局(?:模式)?|梯子|VPN|翻墙|科学上网/i,
    'index.html must not contain restricted sensitive words',
  );
});
