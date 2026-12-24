// The Markdown-to-Telegram-HTML rendering: what a model writes is what the reader sees.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blocks, longCode, mdToHtml } from '../lib/markdown.mjs';

const F = '```';
const same = (cases) => { for (const [md, html] of cases) assert.equal(mdToHtml(md), html, md); };

test('headings, emphasis, code, links and bullets become Telegram HTML', () => {
  const html = mdToHtml('## Title\n\n**bold** and *it* and `a<b`\n- one\n* two\nSee [x](https://e.com/?a=1&b=2).');
  assert.equal(html, '<b>Title</b>\n\n<b>bold</b> and <i>it</i> and <code>a&lt;b</code>\n• one\n• two\nSee <a href="https://e.com/?a=1&amp;b=2">x</a>.');
});

test('a fenced block is a pre, escaped, and a table is aligned monospaced text', () => {
  assert.equal(mdToHtml('```js\nif (a < b) {}\n```'), '<pre><code class="language-js">if (a &lt; b) {}</code></pre>');
  assert.equal(mdToHtml('| Name | Price |\n|---|---|\n| **Oil** | $103 |'), '<pre>Name  Price\nOil   $103</pre>');
});

test('unpaired markers and identifiers are left alone; the model cannot inject a tag', () => {
  assert.equal(mdToHtml('a ** b and snake_case and 2*3*4 and `open'), 'a ** b and snake_case and 2*3*4 and `open');
  assert.equal(mdToHtml('<script>x</script> & <b>'), '&lt;script&gt;x&lt;/script&gt; &amp; &lt;b&gt;');
});

test('a quote and a rule', () => {
  assert.equal(mdToHtml('> note\n---\nend'), '<blockquote>note</blockquote>\n———\nend');
  assert.equal(mdToHtml('> one\n> two **b**\n>\n> - three\nafter'), '<blockquote>one\ntwo <b>b</b>\n\n• three</blockquote>\nafter', 'one quote, not four');
});

// Until 2026-12-24 a first line such as "```c#" did not count as the start of a block: its end did, and
// everything after the code arrived as code.
test('code blocks as models write them, and the text behind them stays text', () => {
  const after = '\nEnd <b>b</b>';
  same([
    [`${F}c#\nx\n${F}\nEnd **b**`, `<pre><code class="language-c#">x</code></pre>${after}`],
    [`${F}python title="a.py"\nx\n${F}\nEnd **b**`, `<pre><code class="language-python">x</code></pre>${after}`],
    ['~~~\na_b *x*\n~~~\nEnd **b**', `<pre>a_b *x*</pre>${after}`],
    [`${F}\`markdown\n${F}js\nx\n${F}\n${F}\`\nEnd **b**`, `<pre><code class="language-markdown">${F}js\nx\n${F}</code></pre>${after}`],
    // A README with a block of its own inside three backticks.
    [`${F}md\n# T\n${F}bash\nnpm i\n${F}\nMore\n${F}\nEnd **b**`, `<pre><code class="language-md"># T\n${F}bash\nnpm i\n${F}\nMore</code></pre>${after}`],
    [`${F}js\nx\n${F} And so on\nEnd **b**`, `<pre><code class="language-js">x</code></pre>\nAnd so on${after}`],
    [`1. First\n   ${F}sh\n   npm i\n     y\n   ${F}\n2. Second`, '1. First\n<pre><code class="language-sh">npm i\n  y</code></pre>\n2. Second'],
    [`Run ${F}npm i${F} now`, 'Run <code>npm i</code> now'],
    [`${F}js\nlet y;`, '<pre><code class="language-js">let y;</code></pre>'],
  ]);
  assert.deepEqual(blocks(`a\n${F}js\nb\n${F}\nc\n${F}\nd`).map((b) => [b.text ?? b.code, b.closed]), [['a', undefined], ['b', true], ['c', undefined], ['d', false]]);
});

test('emphasis inside emphasis, and signs that are not emphasis', () => {
  same([
    ['***very*** and **a *b* c** and *a **b** c*', '<b><i>very</i></b> and <b>a <i>b</i> c</b> and <i>a <b>b</b> c</i>'],
    ['x**2 + y**2 = r**2, a * b * c', 'x**2 + y**2 = r**2, a * b * c'],
    ['the __init__ method, __really bold__', 'the __init__ method, <b>really bold</b>'],
    ['имя_файла_тест, _тоже_, 这是**重要**的，*也是*。', 'имя_файла_тест, <i>тоже</i>, 这是<b>重要</b>的，<i>也是</i>。'],
    ['\\*as it is\\* and \\$5\\! and 1\\. and C:\\Users\\me', '*as it is* and $5! and 1. and C:\\Users\\me'],
    ['Use ``a `b` c`` and `**x**`', 'Use <code>a `b` c</code> and <code>**x**</code>'],
    ['one<br>two and `<br>`', 'one\ntwo and <code>&lt;br&gt;</code>'],
    ['- [ ] milk\n- [x] bread', '☐ milk\n☑ bread'],
  ]);
});

test('links: nothing in an address is formatted, and it cannot end its own tag', () => {
  same([
    ['[x](https://e.com/a_(b)_c) and [y [1]](https://e.com/_a_ "Title")', '<a href="https://e.com/a_(b)_c">x</a> and <a href="https://e.com/_a_">y [1]</a>'],
    ['**[x](https://e.com/__a__b)** and [**y**](https://e.com)', '<b><a href="https://e.com/__a__b">x</a></b> and <a href="https://e.com"><b>y</b></a>'],
    ['https://e.com/foo_bar_baz and *https://e.com/__a__*', 'https://e.com/foo_bar_baz and <i>https://e.com/__a__</i>'],
  ]);
  assert.ok(!mdToHtml('[x](https://e.com/"onclick=1)').includes('<a'));
  assert.ok(!mdToHtml('[x](javascript:alert(1))').includes('<a'));
});

// Telegram refuses the whole message for one crossed pair, and all of it arrives without its formatting.
test('a line whose tags would cross is sent as it was written, the others keep theirs', () => {
  assert.equal(mdToHtml('**[x**](https://e.com) & more\n**fine**'), '**[x**](https://e.com) &amp; more\n<b>fine</b>');
  const signs = ['*', '**', '_', '__', '~~', '`', '``', '[', '](https://e.com/_x_)', ' ', 'a', '\\', '***', '<br>', '(', ')', '|', '"'];
  let seed = 7;
  const next = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  for (let i = 0; i < 4000; i++) {
    const md = Array.from({ length: 2 + next(12) }, () => signs[next(signs.length)]).join('');
    const open = [];
    for (const [, end, name] of mdToHtml(md).matchAll(/<(\/?)([a-z]+)[^>]*>/g)) {
      if (!end) open.push(name); else assert.equal(open.pop(), name, JSON.stringify(md));
    }
    assert.deepEqual(open, [], JSON.stringify(md));
  }
});

test('a table that does not fit on a phone becomes a list', () => {
  same([
    ['| Phone | Battery | Camera and what is around it |\n|---|:-:|---|\n| **P9** | 4700 mAh | good, [see](https://e.com/x_y) |\n| i17 | | `48 MP` |',
      '<b>P9</b>\n• Battery: 4700 mAh\n• Camera and what is around it: good, <a href="https://e.com/x_y">see</a>\n\n<b>i17</b>\n• Camera and what is around it: <code>48 MP</code>'],
    ['| Country | What people there eat for breakfast |\n|---|---|\n| France | Bread, *sometimes* a croissant |',
      '<i>Country — What people there eat for breakfast</i>\n• <b>France</b>: Bread, <i>sometimes</i> a croissant'],
    // Written from right to left it would not line up.
    ['| الاسم | السعر |\n|---|---|\n| نفط | ١٠٣ |', '<i>الاسم — السعر</i>\n• <b>نفط</b>: ١٠٣'],
    ['Name | Price\n--- | ---\nOil | 103\n\nafter', '<pre>Name  Price\nOil   103</pre>\n\nafter'],
    ['| 名称 | 价格 |\n|---|---|\n| x | a \\| b<br>c |', '<pre>名称  价格\nx     a | b c</pre>'],
    ['|x| + |y|', '|x| + |y|'],
  ]);
});

test('long code goes out as files: named, never twice the same name, and never half of one', () => {
  const page = '<p>x</p>\n'.repeat(400).trimEnd();
  const md = `Here:\n\n${F}html\n${page}\n${F}\n${F}js\nlet a;\n${F}\n${F}html\n${page}\n${F}\n${F}python title="src/my_app.py"\n${page}\n${F}\n${F}zig\n${page}\n${F}\nDone.`;
  const r = longCode(md);
  assert.deepEqual(r.files.map((f) => [f.name, f.code]), [['page.html', page], ['page-2.html', page], ['my_app.py', page], ['code.txt', page]]);
  assert.equal(mdToHtml(r.md), 'Here:\n\n📄 <b>page.html</b>\n<pre><code class="language-js">let a;</code></pre>\n📄 <b>page-2.html</b>\n📄 <b>my_app.py</b>\n📄 <b>code.txt</b>\nDone.');
  assert.deepEqual(longCode(`${F}html\n${page}`), { md: `${F}html\n${page}`, files: [] }, 'the answer stopped inside it');
  assert.deepEqual(longCode('No code.'), { md: 'No code.', files: [] });
});
