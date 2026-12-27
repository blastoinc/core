import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"

const read = path => readFileSync(new URL(path, import.meta.url), "utf8")
const [worker, python] = [read("../src/ui.ts"), read("../../blasto_node/ui.py")]
const kit = JSON.parse(read("../../blasto_node/blasto_ui.json"))
const cut = (source, start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)))
const kitModule = { exports: {} }
runInNewContext(kit.js, { module: kitModule, window: {} })
const { renderMarkdown } = kitModule.exports
const markdown = source => {
  const html = renderMarkdown(source)
  assert.ok(html.startsWith('<div class="blasto-md">') && html.endsWith("</div>"), source)
  return html.slice(23, -6)
}
const cases = rows => { for (const [source, html] of rows) assert.equal(markdown(source), html, source) }

test("both runtimes render Markdown with the shared kit and keep no copy of their own", () => {
  assert.match(kit.css, /\.blasto-md \{/)
  for (const source of [worker, python]) {
    assert.equal(source.split("BlastoUI.renderMarkdown(").length, 2)
    assert.doesNotMatch(source, /function markdown\(|\.blasto-md[^{}\n]*\{[^}]*(?:color|border|padding|line-height)/)
    // Dashboard rules that would otherwise beat the kit inside an answer.
    assert.match(source, /#helpPanel p:not\(\.blasto-md p\)\{white-space:pre-wrap/)
    assert.match(source, /^strong:not\(\.blasto-md strong\)\{/m)
    // A single line break in an answer stays visible.
    assert.match(source, /\.blasto-md :is\(p,li\)\{white-space:pre-line\}/)
  }
})

test("answers keep headings, emphasis, lists, code, tables and links", () => cases([
  ["# One\n\n**bold** *it* ~~gone~~ snake_case_name", "<h1>One</h1><p><strong>bold</strong> <em>it</em> <del>gone</del> snake_case_name</p>"],
  ["1. a\n   - b\n2. **c**", "<ol><li>a<ul><li>b</li></ul></li><li><strong>c</strong></li></ol>"],
  ["```js\nif (a < b) *x*\n```\nafter", '<pre tabindex="0"><code class="language-js">if (a &lt; b) *x*\n</code></pre><p>after</p>'],
  ["| A | B |\n|:-:|--:|\n| 1 | `x\\|y` |", '<div class="blasto-md-table" tabindex="0"><table><thead><tr><th class="blasto-md-center">A</th>' +
    '<th class="blasto-md-right">B</th></tr></thead><tbody><tr><td class="blasto-md-center">1</td><td class="blasto-md-right"><code>x|y</code></td></tr></tbody></table></div>'],
  ["[a](https://example.org/x_(y)) [b](/docs) [d](mailto:a@example.org)",
    '<p><a href="https://example.org/x_(y)" target="_blank" rel="noopener noreferrer">a</a> <a href="/docs">b</a> <a href="mailto:a@example.org">d</a></p>'],
  ["See https://example.org/a_b.", '<p>See <a href="https://example.org/a_b" target="_blank" rel="noopener noreferrer">https://example.org/a_b</a>.</p>'],
  ["![x](https://example.org/i.png)", '<p><a href="https://example.org/i.png" target="_blank" rel="noopener noreferrer">x</a></p>'],
]))

test("partial and unusual input degrades to text", () => {
  cases([["", ""], ["**open", "<p>**open</p>"], ["`open", "<p>`open</p>"], ["[a](https://exa", "<p>[a](https://exa</p>"], ["| a |", "<p>| a |</p>"]])
  assert.equal(markdown(undefined), "")
  const started = performance.now()
  for (const part of ["*", "*a ", "**a ", "_a ", "[", "[a](", "`` `` ", ">", "- ", "~~a", "|", "|-", "# ", "\\", "("])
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
  const tags = /<(?:\/?(?:h[1-6]|p|strong|em|del|code|pre|ul|li|blockquote|table|thead|tbody|tr|th|td|a|div)|br|hr|pre tabindex="0"|code class="language-[\w+#.-]+"|a href="[^"<>]*"(?: title="[^"<>]*")?(?: target="_blank" rel="noopener noreferrer")?|div class="blasto-md-table" tabindex="0")>/g
  for (const source of attacks) {
    const html = markdown(source)
    assert.doesNotMatch(html.replace(tags, ""), /[<>"']/, source)
    for (const [, href] of html.matchAll(/href="([^"]*)"/g)) assert.match(href, /^https:\/\/[ae]\.example/, source)
  }
  assert.equal(markdown("&lt;b&gt;"), "<p>&amp;lt;b&amp;gt;</p>")
})

test("only assistant replies render Markdown", () => {
  for (const source of [worker, python]) {
    const rows = []
    const add = (parent, tag, text) => { const item = { tag, textContent: text }; rows.push(item); return item }
    runInNewContext(cut(source, "  function renderChat(){", "  onAction($('helpOpen')") + "\nrenderChat()", {
      add, BlastoUI: { renderMarkdown }, log: { replaceChildren() {} }, history: [{ role: "user", content: "**hi** <b>" }, { role: "assistant", content: "**hi** <b>" }],
    })
    assert.deepEqual(rows.map(row => [row.tag, row.className, row.textContent, row.innerHTML]), [
      ["article", "question", "", undefined], ["p", undefined, "**hi** <b>", undefined],
      ["article", undefined, "", undefined], ["div", undefined, "", '<div class="blasto-md"><p><strong>hi</strong> &lt;b&gt;</p></div>']])
  }
})
