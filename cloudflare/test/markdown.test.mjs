import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"

const read = path => readFileSync(new URL(path, import.meta.url), "utf8")
const [worker, python] = [read("../src/ui.ts"), read("../../blasto_node/ui.py")]
const cut = (source, start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)))
const code = source => cut(source, "function markdown(source){", "\n}\n") + "\n}\n"
const markdown = runInNewContext("(" + code(worker) + ")")
const cases = rows => { for (const [source, html] of rows) assert.equal(markdown(source), html, source) }

test("both runtimes ship the same renderer and styles", () => {
  assert.equal(code(worker), code(python))
  const styles = source => source.split("\n").filter(line => line.includes(".blasto-md")).join("\n")
  assert.equal(styles(worker), styles(python))
  // The page template uses backticks and placeholders, so the renderer cannot contain them.
  assert.doesNotMatch(code(worker), /`|\$\{|\[\[\w+\]\]|<\/script/)
  // Theme variables cover light and dark mode. Fixed colors would not.
  assert.doesNotMatch(cut(worker, ".blasto-md{", ".repoPick{"), /#[0-9a-f]{3,8}\b(?=[;}])|rgba?\(/i)
})

test("headings, emphasis, links and line breaks", () => cases([
  ["# One\n## Two ##\n###### Six", "<h3>One</h3><h4>Two</h4><h6>Six</h6>"],
  ["#hashtag", "<p>#hashtag</p>"],
  ["**bold** __bold__ *it* _it_ ~~gone~~", "<p><strong>bold</strong> <strong>bold</strong> <em>it</em> <em>it</em> <del>gone</del></p>"],
  ["***both*** **a *b* c** *a **b***", "<p><strong><em>both</em></strong> <strong>a <em>b</em> c</strong> <em>a <strong>b</strong></em></p>"],
  ["2 * 3 * 4 snake_case_name \\*no\\*", "<p>2 * 3 * 4 snake_case_name *no*</p>"],
  ["Title\nBody\n\nNext", "<p>Title<br>Body</p><p>Next</p>"],
  ["a\n\n---\n\nb", "<p>a</p><hr><p>b</p>"],
  ["[a](https://example.org/x_(y)) [b](/docs) [c](#settings) [d](mailto:a@example.org) [e](docs/a.md)",
    '<p><a href="https://example.org/x_(y)" target="_blank" rel="noopener noreferrer">a</a> <a href="/docs">b</a> ' +
    '<a href="#settings">c</a> <a href="mailto:a@example.org">d</a> <a href="docs/a.md">e</a></p>'],
  ["See https://example.org/a_b.", '<p>See <a href="https://example.org/a_b" target="_blank" rel="noopener noreferrer">https://example.org/a_b</a>.</p>'],
]))

test("lists, quotes and code", () => cases([
  ["- a\n- b\n  - c\n    1. d\n- e", "<ul><li>a</li><li>b<ul><li>c<ol><li>d</li></ol></li></ul></li><li>e</li></ul>"],
  ["1. a\n   - b\n2. **c**", "<ol><li>a<ul><li>b</li></ul></li><li><strong>c</strong></li></ol>"],
  ["3. a\n4. b\n\ntext", '<ol start="3"><li>a</li><li>b</li></ol><p>text</p>'],
  ["- a\n\n- b", "<ul><li><p>a</p></li><li><p>b</p></li></ul>"],
  ["In\n2024. Text", "<p>In<br>2024. Text</p>"],
  ["> a\n> - b\n>> c", "<blockquote><p>a</p><ul><li>b</li></ul><blockquote><p>c</p></blockquote></blockquote>"],
  ["Run `npm test` or ``a`b``", "<p>Run <code>npm test</code> or <code>a`b</code></p>"],
  ["```js\nif (a < b) *x*\n\n# no\n```\nafter", "<pre><code>if (a &#60; b) *x*\n\n# no</code></pre><p>after</p>"],
]))

test("pipe tables", () => cases([
  ["| A | B | C |\n|:--|:-:|--:|\n| 1 | `x\\|y` | **z** |\n| short |\n\nend",
    '<div class="blasto-md-table"><table><thead><tr><th>A</th><th class="center">B</th><th class="right">C</th></tr></thead>' +
    '<tbody><tr><td>1</td><td class="center"><code>x|y</code></td><td class="right"><strong>z</strong></td></tr>' +
    '<tr><td>short</td><td class="center"></td><td class="right"></td></tr></tbody></table></div><p>end</p>'],
  ["a | b\n--- | ---", '<div class="blasto-md-table"><table><thead><tr><th>a</th><th>b</th></tr></thead></table></div>'],
  ["| a | b |\n|---|", "<p>| a | b |<br>|---|</p>"],
]))

test("partial and unusual input degrades to text", () => {
  cases([["", ""], ["**open", "<p>**open</p>"], ["`open", "<p>`open</p>"], ["[a](https://exa", "<p>[a](" +
    '<a href="https://exa" target="_blank" rel="noopener noreferrer">https://exa</a></p>'], ["```\n**raw", "<pre><code>**raw</code></pre>"],
    ["| a |", "<p>| a |</p>"], ["-", "<ul><li></li></ul>"], ["a\r\nb\0", "<p>a<br>b\uFFFD</p>"]])
  assert.equal(markdown(undefined), "")
  const started = performance.now()
  for (const part of ["*", "*a ", "**a ", "_a ", "[", "[a](", "` `` ", ">", "- ", "~~a", "|", "|-", "# ", "\\", "("])
    markdown(part.repeat(4000 / part.length))
  assert.ok(performance.now() - started < 5000)
})

test("untrusted answers cannot add markup, attributes or unsafe links", () => {
  const attacks = ["<script>alert(1)</script>", "<img src=x onerror=alert(1)>", "**<svg/onload=alert(1)>**", "`<b>`", "```\n</code></pre><script>\n```",
    "```\"><script>\nx\n```", "# <iframe src=//evil.example>", "- <a href=javascript:alert(1)>x</a>", "| <b> |\n|---|\n| <i onclick=x> |",
    "[x](javascript:alert(1))", "[x](JaVaScRiPt:alert(1))", "[x](java\nscript:alert(1))", "[x](\x01javascript:alert(1))", "[x](javascript&#58;alert(1))",
    "[x](vbscript:x)", "[x](data:text/html,<script>alert(1)</script>)", "[x](file:///etc/passwd)", "[x](//evil.example)", "[x](/\\evil.example)",
    "<javascript:alert(1)>", "![x](javascript:alert(1))", '[x](https://e.example/"onmouseover="alert(1))', "[x](https://e.example/'onclick='a)",
    '["onclick="x](https://e.example "t\\"onclick=x")', "[[a](https://a.example)](javascript:x)", "https://e.example/\"onclick=x", "&lt;script&gt;"]
  const tags = /<(?:\/?(?:h[3-6]|p|strong|em|del|code|pre|ul|li|blockquote|table|thead|tbody|tr|th|td|a|div)|br|hr|a href="[^"<>]*"(?: target="_blank" rel="noopener noreferrer")?|div class="blasto-md-table")>/g
  for (const source of attacks) {
    const html = markdown(source)
    assert.doesNotMatch(html.replace(tags, ""), /[<>"']/, source)
    for (const [, href] of html.matchAll(/href="([^"]*)"/g)) assert.match(href, /^https:\/\/[ae]\.example/, source)
  }
  assert.equal(markdown("&lt;b&gt;"), "<p>&#38;lt;b&#38;gt;</p>")
})

test("only assistant replies render Markdown", () => {
  for (const source of [worker, python]) {
    const rows = []
    const add = (parent, tag, text) => { const item = { tag, textContent: text }; rows.push(item); return item }
    runInNewContext(code(source) + cut(source, "  function renderChat(){", "  onAction($('helpOpen')") + "\nrenderChat()", {
      add, log: { replaceChildren() {} }, history: [{ role: "user", content: "**hi** <b>" }, { role: "assistant", content: "**hi** <b>" }],
    })
    assert.deepEqual(rows.map(row => [row.tag, row.className, row.textContent, row.innerHTML]), [
      ["article", "question", "", undefined], ["p", undefined, "**hi** <b>", undefined],
      ["article", undefined, "", undefined], ["div", "blasto-md", "", "<p><strong>hi</strong> &#60;b&#62;</p>"]])
  }
})
