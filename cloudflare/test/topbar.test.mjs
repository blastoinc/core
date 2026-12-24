import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

const worker = readFileSync("src/ui.ts", "utf8")
const python = readFileSync("../blasto_node/ui.py", "utf8")
const header = text => text.match(/<header class="appBar blasto-topbar">[\s\S]*?<\/header>/)[0]

test("Python and Worker share the unified top bar", () => {
  assert.equal(header(worker), header(python))
  for (const source of [worker, python]) {
    const markup = header(source)
    assert.match(source, /--blasto-topbar-h:56px/)
    assert.match(source, /header\.appBar\{position:sticky/)
    assert.match(markup, /id="apps"/)
    assert.match(markup, /aria-haspopup="menu"/)
    assert.match(markup, /\[\[blasto_core\]\]/)
    assert.match(markup, /class="blasto-topbar-nav"/)
    assert.ok(markup.indexOf('id="apps"') < markup.indexOf('class="blasto-topbar-nav"'))
    assert.ok(markup.indexOf('class="blasto-topbar-nav"') < markup.indexOf('id="signOut"'))
    assert.match(markup, /id="signOut">\[\[sign_out\]\]<\/button><\/header>/)
  }
})
