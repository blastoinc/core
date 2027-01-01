// Implement the WASI Preview 1 imports used by generated programs. Never compile
// code from a request. `print` gets the text from each write and its size.
function wasi(program, values, variables, clock, print, more = {}) {
  const encoder = new TextEncoder()
  const args = ['blasto', ...values].map(s => encoder.encode(s + '\0'))
  const environment = variables.map(s => encoder.encode(s + '\0'))
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const exit = new Error('normal exit')
  let draws = 0
  const memory = () => new DataView(instance.exports.memory.buffer)
  const sizes = (items, count, size) => {
    memory().setUint32(count, items.length, true)
    memory().setUint32(size, items.reduce((n, s) => n + s.length, 0), true)
    return 0
  }
  const write = (items, pointers, offset) => {
    const view = memory()
    for (const item of items) {
      view.setUint32(pointers, offset, true)
      new Uint8Array(view.buffer, offset, item.length).set(item)
      pointers += 4
      offset += item.length
    }
    return 0
  }
  const instance = new WebAssembly.Instance(program, {
    wasi_snapshot_preview1: {
      args_sizes_get(count, size) { return sizes(args, count, size) },
      args_get(argv, offset) { return write(args, argv, offset) },
      environ_sizes_get(count, size) { return sizes(environment, count, size) },
      environ_get(pointers, offset) { return write(environment, pointers, offset) },
      clock_time_get(id, precision, result) {
        if (id !== 0 && id !== 1) return 28 // EINVAL
        const ms = clock ? clock[id] : id === 0 ? Date.now() : performance.now()
        memory().setBigUint64(result, BigInt(Math.floor(ms)) * 1000000n, true)
        return 0
      },
      // A request that starts again gets the same random bytes in the same order.
      random_get(offset, size) {
        const kept = clock?.random ?? []
        const bytes = kept[draws] ??= crypto.getRandomValues(new Uint8Array(size))
        draws += 1
        if (bytes.length !== size) return 28 // EINVAL
        new Uint8Array(memory().buffer, offset, size).set(bytes)
        return 0
      },
      fd_write(fd, vectors, count, written) {
        if (fd !== 1) return 8 // EBADF
        const view = memory()
        let total = 0
        for (let i = 0; i < count; i++) {
          const ptr = view.getUint32(vectors + 8 * i, true)
          const size = view.getUint32(vectors + 8 * i + 4, true)
          print(decoder.decode(new Uint8Array(view.buffer, ptr, size), { stream: true }), size)
          total += size
        }
        view.setUint32(written, total, true)
        return 0
      },
      proc_exit(code) {
        if (code === 0) throw exit
        throw new Error('WASI command failed')
      },
      ...more,
    },
  })
  const finish = () => print(decoder.decode(), 0)
  return { instance, exit, finish, memory }
}

// Give each invocation fresh memory, argv and stdout. Return everything it prints.
function capture(program, values, maxBytes = Infinity, variables = [], clock = null, more = {}) {
  let output = ''
  let remaining = maxBytes + 1 // Include the final newline from println!
  const { instance, exit, finish } = wasi(program, values, variables, clock, (text, size) => {
    if (size > remaining) throw new RangeError(`Blasto output exceeds ${maxBytes} bytes`)
    remaining -= size
    output += text
  }, more)
  try {
    instance.exports._start()
  } catch (error) {
    if (error !== exit) {
      error.printed = output
      throw error
    }
  }
  finish()
  return output
}

// Return the text without the last line break.
function invoke(program, values, maxBytes, variables, clock) {
  const output = capture(program, values, maxBytes, variables, clock)
  if (!output && clock) return '' // A program with its own main may print nothing.
  if (!output.endsWith('\n')) throw new Error('Missing output')
  return output.slice(0, -1)
}

// Send one checked REST request with Workers fetch. A reply starts with "="
// for text or "!" for a reason. Reasons never repeat a path or a key.
function blastoRestBaseOk(url, open = false) {
  if (typeof url !== 'string' || url.length > 2048 || /[^\x21-\x7e]/.test(url) || url.includes('@')) {
    return false
  }
  if (url.startsWith('https://') && url.length > 8) return true
  // Plain http may also reach a server on the same private network.
  if (open && /^http:\/\/[^/?#]/.test(url)) return true
  const local = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/
  return local.test(url)
}

// Read the address, the key and the project of a Sentry DSN, such as
// https://key@cafe.ingest.sentry.io/42.
function blastoRestDsn(dsn) {
  const match = /^(https?):\/\/([A-Za-z0-9]+)(?::[^@/]*)?@([^@]+)\/([A-Za-z0-9]+)$/.exec(dsn)
  if (!match || !blastoRestBaseOk(`${match[1]}://${match[3]}`)) return null
  return { base: `${match[1]}://${match[3]}`, key: match[2], project: match[4] }
}

function blastoRestB64(text) {
  return btoa(text)
}

// Find the short code of a refusal in a header, in XML or in JSON. A code is
// safe to show. The message beside it can quote names and values.
async function blastoRestCode(response) {
  let text = ''
  try {
    const decoder = new TextDecoder()
    for await (const chunk of response.body ?? []) {
      text += decoder.decode(chunk, { stream: true })
      if (text.length > 65536) break
    }
  } catch {}
  // Google puts a number in "code" and the word in "status".
  const found = response.headers.get('x-amzn-errortype')
    ?? response.headers.get('x-ms-error-code')
    ?? /<Code>([^<]*)</.exec(text)?.[1]
    ?? /"__type"\s*:\s*"([^"]*)"/.exec(text)?.[1]
    ?? /"code"\s*:\s*"([^"]*)"/.exec(text)?.[1]
    ?? /"status"\s*:\s*"([A-Z_]*)"/.exec(text)?.[1]
    ?? ''
  const code = found.split('#').pop().split(':')[0]
  return /^[A-Za-z0-9._]{1,64}$/.test(code) ? code : ''
}

// AWS also says that it is busy with HTTP 400 and one of these codes.
const blastoRestSlow = /^(BandwidthLimitExceeded|EC2ThrottledException|PriorRequestNotComplete|ProvisionedThroughputExceededException|RequestLimitExceeded|RequestThrottled(Exception)?|SlowDown|ThrottledException|Throttling(Exception)?)$/

// The bytes of a file arrive as base64 text behind a mark.
function blastoRestSent(body) {
  if (!body.startsWith('\0base64,')) return body
  return Uint8Array.from(atob(body.slice(8)), (c) => c.charCodeAt(0))
}

// Read up to 16 MiB as base64. Return null for more.
async function blastoRestBase64(parts) {
  let size = 0
  let binary = ''
  for await (const part of parts ?? []) {
    size += part.byteLength
    if (size > 16 * 1024 * 1024) return null
    for (let i = 0; i < part.length; i += 8192) binary += String.fromCharCode(...part.subarray(i, i + 8192))
  }
  return btoa(binary)
}

// An R2 binding takes options where a signed request has headers.
async function blastoRestStore(bucket, key, body, headers) {
  const httpMetadata = new Headers()
  const customMetadata = {}
  const onlyIf = new Headers()
  const options = { httpMetadata, customMetadata }
  for (const [given, value] of headers) {
    const name = given.toLowerCase()
    if (/^(content-(type|language|disposition|encoding)|cache-control|expires)$/.test(name)) httpMetadata.set(name, value)
    else if (name.startsWith('x-amz-meta-')) customMetadata[name.slice(11)] = value
    else if (/^if-(none-)?match$|^if-(un)?modified-since$/.test(name)) onlyIf.set(name, value)
    else if (name === 'x-amz-storage-class' && ['STANDARD', 'STANDARD_IA'].includes(value)) options.storageClass = value === 'STANDARD' ? 'Standard' : 'InfrequentAccess'
    else if (name === 'content-md5' && /^[A-Za-z0-9+/]{22}==$/.test(value)) options.md5 = blastoRestSent('\0base64,' + value)
    else return `!an R2 binding cannot use the ${given} header`
  }
  if ([...onlyIf].length) options.onlyIf = onlyIf
  return await bucket.put(key, blastoRestSent(body), options) === null ? '!HTTP 412 PreconditionFailed' : '=OK'
}

// The status, the headers and the body, even if the service refused.
function blastoRestWhole(response, binary) {
  const headers = new Map()
  for (const [name, value] of response.headers) {
    headers.set(name, headers.has(name) ? `${headers.get(name)}, ${value}` : value)
  }
  let text = null
  try {
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0))
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {}
  if (text?.includes('\0')) text = null
  return JSON.stringify({
    status: response.status,
    headers: Object.fromEntries(headers),
    body: text ?? '',
    bodyBase64: text === null ? btoa(binary) : '',
  })
}

async function host_rest(request, env) {
  // A message of 1 MiB can take several times the room as JSON.
  const maxMiB = request.bytes || request.full || request.action === 'receive' ? 16 : 1
  const maxBytes = maxMiB * 1024 * 1024
  const read = (name) => (typeof env?.[name] === 'string' ? env[name] : '')
  const token = read(request.tokenEnv)
  if (!token && !['none', 'signed', 'signed-open'].includes(request.auth)) return `!missing environment variable ${request.tokenEnv}`
  if (!/^[\t -~]*$/.test(token)) {
    return `!environment variable ${request.tokenEnv} is not a valid header value`
  }
  const dsn = request.auth === 'dsn' ? blastoRestDsn(token) : null
  if (request.auth === 'dsn' && !dsn) return `!environment variable ${request.tokenEnv} is not a usable DSN`
  let base = dsn?.base ?? read(request.baseEnv)
  // Auth0 shows its domain without https.
  if (request.auth === 'domain' && base && !base.includes('://')) base = `https://${base}`
  if (!base) {
    if (!request.defaultBase) return `!missing environment variable ${request.baseEnv}`
    base = request.defaultBase
  } else if (!blastoRestBaseOk(base, request.auth === 'signed-open')) {
    return `!environment variable ${request.baseEnv} is not a usable web address`
  }
  if (!blastoRestBaseOk(base, request.auth === 'signed-open') && base !== request.defaultBase) {
    return `!environment variable ${request.baseEnv} is not a usable web address`
  }
  let path = request.path
  for (const [before, word] of [
    ['/Accounts/', 'ACCOUNT'],
    ['/accounts/', 'ACCOUNT'],
    ['marketplaceIds=', 'MARKETPLACE'],
  ]) {
    if (!request.userEnv || !path.includes(before + word)) continue
    const id = read(request.userEnv)
    if (!id) return `!missing environment variable ${request.userEnv}`
    if (!/^[A-Za-z0-9_.:@+=!-]{1,256}$/.test(id)) {
      return `!environment variable ${request.userEnv} is not a usable id`
    }
    path = path.replace(before + word, () => before + encodeURIComponent(id))
  }
  const [folder] = path.split('?')
  // Datadog takes in logs and new events at addresses of their own.
  if (request.auth === 'datadog' && request.method === 'POST') {
    if (folder === '/api/v2/logs') base = base.replace(/^https:\/\/api\./, 'https://http-intake.logs.')
    if (folder === '/api/v2/events') base = base.replace(/^https:\/\/api\./, 'https://event-management-intake.')
  }
  // The Firebase database takes an ID token or a database secret in the address.
  // A Google access token goes in a header.
  const inAddress = request.auth === 'firebase' && folder.endsWith('.json') && /^(eyJ.*|[A-Za-z0-9]{40})$/.test(token)
  if (inAddress) path += `${path.includes('?') ? '&' : '?'}auth=${encodeURIComponent(token)}`
  if (dsn) path = path.replace('PROJECT', dsn.project)
  // PagerDuty reads the key of an alert from the body.
  const body = request.auth === 'routing'
    ? request.body.replace('{', () => `{"routing_key":${JSON.stringify(token)},`)
    : blastoRestSent(request.body)
  const address = `${base.replace(/\/+$/, '')}${path}`
  const headers = new Headers({ 'User-Agent': 'blasto' })
  if (request.contentType) headers.set('Content-Type', request.contentType)
  for (const [name, value] of request.extra ?? []) headers.set(name, value)
  if (request.auth === 'basic') {
    const user = read(request.userEnv)
    if (!user) return `!missing environment variable ${request.userEnv}`
    headers.set('Authorization', `Basic ${blastoRestB64(`${user}:${token}`)}`)
  } else if (['routing', 'none', 'signed', 'signed-open'].includes(request.auth) || inAddress) {
    // The key is already in its place, or this path takes none.
  } else if (dsn) {
    headers.set(request.authHeader, `Sentry sentry_version=7, sentry_client=blasto/1.0, sentry_key=${dsn.key}`)
  } else if (request.auth === 'pagerduty') {
    headers.set(request.authHeader, `Token token=${token}`)
  } else if (['bearer', 'domain', 'firebase'].includes(request.auth)) {
    // Some people save a token with this word already in front.
    headers.set(request.authHeader, `Bearer ${token.replace(/^Bearer /, '')}`)
  } else if (request.auth === 'amqp') {
    // Read the user name and password in the address of a RabbitMQ server.
    const [, sign = 'guest:guest'] = /^[^:]*:\/\/(?:([^@/?]*)@)?/.exec(token) ?? [null, null]
    let pair
    try {
      const cut = sign.indexOf(':')
      pair = (cut < 0 ? [sign, ''] : [sign.slice(0, cut), sign.slice(cut + 1)]).map(decodeURIComponent)
    } catch {}
    if (!pair || pair[0].includes(':')) return `!write ${request.tokenEnv} as amqps://user:password@host/area`
    headers.set(request.authHeader, `Basic ${blastoRestB64(String.fromCharCode(...new TextEncoder().encode(pair.join(':'))))}`)
  } else if (request.auth === 'pair') {
    headers.set(request.authHeader, `Basic ${blastoRestB64(token)}`)
  } else if (request.auth === 'oauth') {
    const key = read(request.userEnv)
    if (!key) return `!missing environment variable ${request.userEnv}`
    if (!/^[!#-~]+$/.test(key) || token.includes('"')) return '!the Trello sign-in is not a valid header value'
    headers.set(request.authHeader, `OAuth oauth_consumer_key="${key}", oauth_token="${token}"`)
  } else if (request.auth === 'personal' && !token.startsWith('pk_')) {
    headers.set(request.authHeader, `Bearer ${token}`)
  } else if (request.auth === 'bot') {
    headers.set(request.authHeader, `Bot ${token}`)
  } else {
    headers.set(request.authHeader, token)
  }
  const more = request.userEnv ? read(request.userEnv) : ''
  if (['supabase', 'datadog'].includes(request.auth) && !/^[\t -~]*$/.test(more)) {
    return `!environment variable ${request.userEnv} is not a valid header value`
  }
  if (request.auth === 'supabase') {
    // Only the older keys are tokens too. The token of a person comes first.
    if (token.startsWith('eyJ') && !headers.has('Authorization')) headers.set('Authorization', `Bearer ${token}`)
    if (more) headers.set(request.method === 'GET' ? 'Accept-Profile' : 'Content-Profile', more)
  } else if (request.auth === 'datadog' && more) {
    headers.set('DD-APPLICATION-KEY', more)
  }
  const retries = request.retries ?? 2
  const end = Date.now() + (request.timeoutMs ?? 30000)
  for (let attempt = 0; ; attempt++) {
    try {
      let response = await fetch(address, {
        method: request.method,
        headers,
        body: body || undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(Math.max(1, end - Date.now())),
      })
      // A service can keep a file at another address. AWS redirects only when
      // the bucket is in another region.
      const file = request.method === 'GET' && (request.bytes || request.action === 'download')
      const moved = () => file && [301, 302, 303, 307, 308].includes(response.status)
      const follows = ['gcp', 'azure'].includes(request.module) && moved()
      const refused = !request.full && request.auth.startsWith('signed') && !response.ok && !follows
      let code = refused ? await blastoRestCode(response) : ''
      // A caller who wants the whole reply still needs its text after this.
      if (request.full && request.auth.startsWith('signed') && !response.ok && response.status !== 304) {
        const { status, headers } = response
        const chunks = []
        let size = 0
        for await (const chunk of response.body ?? []) {
          size += chunk.byteLength
          if (size > maxBytes) return `!the reply exceeds ${maxMiB} MiB`
          chunks.push(chunk)
        }
        const body = new Blob(chunks)
        code = await blastoRestCode(new Response(body, { headers }))
        response = new Response(body, { status, headers })
      }
      const again = response.status === 429 || response.status >= 500 || blastoRestSlow.test(code)
      if (again && attempt < retries && Date.now() + 500 * 2 ** attempt < end) {
        if (!refused) await response.body?.cancel()
        await new Promise((resolve) => setTimeout(resolve, Math.min(500 * 2 ** attempt, 30000)))
        continue
      }
      if (refused) return `!HTTP ${response.status} ${code}`
      // Ask at the other address without the token.
      let at = new URL(address)
      for (let hop = 0; moved(); hop++) {
        const next = URL.parse(response.headers.get('location') ?? '', at)
        await response.body?.cancel()
        if (hop === 3) return '!the file moved too many times'
        if (!next || (next.protocol !== 'https:' && next.origin !== new URL(address).origin)) {
          return '!the service sent an address that is not usable'
        }
        at = next
        response = await fetch(at, {
          headers: { 'User-Agent': 'blasto' },
          redirect: 'manual',
          signal: AbortSignal.timeout(Math.max(1, end - Date.now())),
        })
      }
      if (!response.ok && !request.full) {
        await response.body?.cancel()
        return `!HTTP ${response.status}`
      }
      const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      let size = 0
      let text = ''
      let binary = ''
      for await (const chunk of response.body ?? []) {
        size += chunk.byteLength
        if (size > maxBytes) return `!the reply exceeds ${maxMiB} MiB`
        if (request.bytes || request.full) {
          for (let i = 0; i < chunk.length; i += 8192) {
            binary += String.fromCharCode(...chunk.subarray(i, i + 8192))
          }
          continue
        }
        try {
          text += decoder.decode(chunk, { stream: true })
        } catch {
          return '!the reply is not UTF-8 text'
        }
      }
      if (request.bytes) return '=' + btoa(binary)
      if (request.full) return '=' + blastoRestWhole(response, binary)
      try {
        text += decoder.decode()
      } catch {
        return '!the reply is not UTF-8 text'
      }
      // LinkedIn names a new post in a header and leaves the reply empty.
      const id = response.headers.get('x-restli-id')
      if (!text && id) return '=' + JSON.stringify({ id })
      return text.includes('\0') ? '!the reply is not UTF-8 text' : '=' + text
    } catch (error) {
      const late = error?.name === 'TimeoutError'
      if (!late && attempt < retries && Date.now() + 500 * 2 ** attempt < end) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(500 * 2 ** attempt, 30000)))
        continue
      }
      return late ? '!the service took too long to answer' : '!the service call failed'
    }
  }
}

// Send one checked request with Workers fetch. A reply starts with "=" for
// text or "!" for a reason. Reasons never repeat an address or a secret.
async function host_http(request, env, run) {
  const { shape, maxBytes } = request
  if (shape === 'next') return run.open.get(request.stream)?.next() ?? '='
  if (shape === 'close') {
    run.open.get(request.stream)?.close()
    run.open.delete(request.stream)
    return '=OK'
  }
  const full = shape === 'full' || shape === 'fullBase64'
  const service = request.serviceBinding ? env?.[request.serviceBinding] : null
  if (request.serviceBinding && typeof service?.fetch !== 'function') {
    return `!missing service binding ${request.serviceBinding}`
  }
  const secrets = []
  for (const [name, prefix, key] of request.secrets) {
    const secret = env?.[key]
    if (typeof secret !== 'string' || !secret) return `!missing environment variable ${key}`
    if (!/^[\t -~]*$/.test(secret)) return `!environment variable ${key} is not a valid header value`
    secrets.push([name, prefix + secret])
  }
  if (request.basicEnv) {
    let secret = env?.[request.basicEnv]
    if (typeof secret !== 'string' || !secret) return `!missing environment variable ${request.basicEnv}`
    if (!secret.includes(':')) secret += ':'
    if (!/^[\t -~]*$/.test(secret)) return `!environment variable ${request.basicEnv} is not a valid header value`
    secrets.push(['Authorization', 'Basic ' + btoa(secret)])
  }
  let bodyText = request.body || ''
  // Bytes that are not text can only be a form here. The fields go in front.
  let bytes = request.bodyBase64 ? Uint8Array.from(atob(request.bodyBase64), c => c.charCodeAt(0)) : null
  if (request.jsonEnv?.length) {
    // The program checked the body. It is a form or a JSON object.
    const fields = []
    for (const [name, key] of request.jsonEnv) {
      const secret = env?.[key]
      if (typeof secret !== 'string' || !secret) return `!missing environment variable ${key}`
      fields.push(request.form
        ? String(new URLSearchParams([[name, secret]]))
        : `${JSON.stringify(name)}:${JSON.stringify(secret)}`)
    }
    if (bytes) bytes = new Uint8Array([...new TextEncoder().encode(fields.join('&') + '&'), ...bytes])
    else if (request.form) bodyText = [...fields, ...bodyText ? [bodyText] : []].join('&')
    else bodyText = `{${fields}${bodyText === '{}' ? '' : ','}${bodyText.slice(1)}`
  }
  let address = request.url
  if (request.queryEnv?.length) {
    const url = new URL(address)
    for (const [name, key] of request.queryEnv) {
      const secret = env?.[key]
      if (typeof secret !== 'string' || !secret) return `!missing environment variable ${key}`
      url.searchParams.set(name, secret)
    }
    address = url.href
  }
  const sent = bytes ?? (bodyText || undefined)
  // One limit covers every try, redirect and wait.
  const end = Date.now() + request.timeoutMs
  // A stream may take longer than one limit. Its limit covers the start and
  // then each wait for more text.
  const control = shape === 'stream' || shape === 'socket' ? new AbortController() : null
  const signal = control?.signal ?? AbortSignal.timeout(request.timeoutMs)
  const timer = control && setTimeout(() => control.abort(), request.timeoutMs)
  const problem = (reason, again = false) => ({ reason: '!' + reason, again })

  async function attempt() {
    let { method } = request
    let url = new URL(address)
    let body = sent
    let dropped = false
    let trusted = true
    for (let followed = 0; ; followed++) {
      const headers = new Headers(request.headers)
      if (dropped) headers.delete('content-type')
      if (trusted) for (const [name, value] of secrets) headers.set(name, value)
      // A redirect could carry a secret header to another site. Follow one
      // only when asked, with the checks below.
      const options = { method, headers, body, redirect: 'manual', signal }
      // A redirect to another site leaves the bound Worker for good.
      const response = service && trusted
        ? await service.fetch(url.href, options)
        : await fetch(url.href, options)
      const { status } = response
      const place = response.headers.get('location')
      const moved = [301, 302, 303, 307, 308].includes(status)
      if (!moved || place === null || !request.redirects) return read(response, url.href)
      await response.body?.cancel()
      if (followed === request.redirects) return problem('too many redirects')
      let next
      try {
        next = new URL(place, url)
      } catch {}
      const safe = next && (next.protocol === 'https:' || next.protocol === url.protocol)
      if (!safe || next.username || next.password) {
        return problem('a redirect leads to an address that is not safe to open')
      }
      // Another site never sees a secret, even if it sends the call back.
      trusted &&= next.origin === url.origin
      // Follow the same rules as a browser. Only 307 and 308 repeat a POST.
      if ((status === 303 && method !== 'HEAD') || (status < 303 && method === 'POST')) {
        method = 'GET'
        body = undefined
        dropped = true
      }
      url = next
    }
  }

  async function read(response, url) {
    const { status, ok } = response
    if (shape === 'socket' && status === 101) {
      clearTimeout(timer)
      return { text: run.opened(response) }
    }
    const again = status === 429 || status >= 500
    const retryAfter = response.headers.get('retry-after')
    if (!ok && !full) {
      await response.body?.cancel()
      return { ...problem(`HTTP ${status}`, again), retryAfter }
    }
    if (shape === 'socket') {
      await response.body?.cancel()
      return problem('the server did not open a WebSocket')
    }
    if (control) {
      clearTimeout(timer)
      run.open.set(request.stream, blastoHttpStream(request, run, response.body, control))
      return { text: '=' }
    }
    const chunks = []
    let size = 0
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength
      if (size > maxBytes) {
        const limit = maxBytes % 1048576 ? `${maxBytes} bytes` : `${maxBytes / 1048576} MiB`
        return problem(`the reply exceeds ${limit}`)
      }
      chunks.push(chunk)
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    const base64 = () => {
      let binary = ''
      for (let i = 0; i < size; i += 8192) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
      }
      return btoa(binary)
    }
    if (shape === 'base64') return { text: '=' + base64() }
    let text = null
    if (shape !== 'fullBase64') {
      try {
        text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
      } catch {}
      if (text?.includes('\0')) text = null
    }
    if (!full) return text === null ? problem('the reply is not UTF-8 text') : { text: '=' + text }
    const headers = new Map()
    for (const [name, value] of response.headers) {
      headers.set(name, headers.has(name) ? `${headers.get(name)}, ${value}` : value)
    }
    const reply = {
      status,
      headers: Object.fromEntries(headers),
      body: text ?? '',
      bodyBase64: text === null ? base64() : '',
      url,
    }
    return { text: '=' + JSON.stringify(reply), again, retryAfter }
  }

  // Read Retry-After as seconds or as a date, and return milliseconds.
  function hint(value) {
    if (/^\d+$/.test(value?.trim() ?? '')) return Number(value) * 1000
    const date = / GMT$/.test(value ?? '') ? Date.parse(value) : NaN
    return Number.isNaN(date) ? null : Math.max(0, date - Date.now())
  }

  for (let tries = 0; ; tries++) {
    let result
    try {
      result = await attempt()
    } catch (error) {
      const late = error?.name === 'TimeoutError' || signal.aborted
      result = problem(late ? 'request timed out' : 'request failed', !late)
    }
    const wait = hint(result.retryAfter) ?? Math.min(request.retryDelayMs * 2 ** tries, 30000)
    if (!result.again || tries === request.retries || Date.now() + wait >= end) {
      clearTimeout(timer)
      return result.text ?? result.reason
    }
    await new Promise(resolve => setTimeout(resolve, wait))
  }
}

// Read ahead a little, so one answer holds all the text that has arrived.
function blastoHttpStream({ stream, maxBytes, timeoutMs }, run, body, control) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const ahead = 262144
  let text = ''
  let size = 0
  let done = body ? null : '='
  let wake = () => {}
  let resume = () => {}
  const read = async () => {
    try {
      for await (const chunk of body) {
        size += chunk.byteLength
        if (size > maxBytes) return `!the reply exceeds ${maxBytes / 1048576} MiB`
        let part
        try {
          part = decoder.decode(chunk, { stream: true })
        } catch {}
        if (part === undefined || part.includes('\0')) return '!the reply is not UTF-8 text'
        text += part
        // A part can hold only the start of a character.
        if (text) wake()
        if (text.length > ahead) await new Promise(ready => { resume = ready })
      }
    } catch {
      return '!could not read the reply'
    }
    try {
      decoder.decode()
      return '='
    } catch {
      return '!the reply is not UTF-8 text'
    }
  }
  if (body) {
    read().then(result => {
      done ??= result
      wake()
    })
  }
  const close = () => {
    control.abort()
    resume()
  }
  return {
    close,
    async next() {
      if (!text && done === null) {
        const timer = setTimeout(() => {
          done ??= '!request timed out'
          close()
          wake()
        }, timeoutMs)
        await new Promise(ready => { wake = ready })
        clearTimeout(timer)
      }
      if (text) {
        const part = '=' + text
        text = ''
        resume()
        return part
      }
      // Leaving the loop early cancels the rest of the reply.
      run.open.delete(stream)
      return done
    },
  }
}

// Read one value with JSON.parse. The Rust side has checked the pointer.
async function host_json({ action, json, pointer, reasons }) {
  const [invalid, missing, large] = reasons
  let value
  try {
    value = JSON.parse(json)
  } catch {
    return action === 'validate' ? '=false' : '!' + invalid
  }
  if (action === 'validate') return '=true'
  for (const part of pointer.split('/').slice(1)) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~')
    const holds = Array.isArray(value)
      ? /^(?:0|[1-9][0-9]*)$/.test(key)
      : typeof value === 'object' && value !== null
    if (!holds || !Object.hasOwn(value, key)) return '!' + missing
    value = value[key]
  }
  if (typeof value === 'string') {
    return value.includes('\0') ? '!the value is not plain text' : '=' + value
  }
  // JavaScript has already rounded a number this large.
  let rounded = false
  try {
    const text = JSON.stringify(value, (_, item) => {
      rounded ||= typeof item === 'number' && Math.abs(item) > Number.MAX_SAFE_INTEGER
      return item
    })
    return rounded ? '!' + large : '=' + text
  } catch {
    return '!' + invalid
  }
}

// Send one message through a mail server. The program already checked and wrote
// the message. Reasons never repeat an address, a password or a server's text.
async function host_smtp(request, env) {
  let open
  let timer
  let sent = false
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject('the mail server took too long to answer. The message may still have been sent'), 30000)
  })
  // A string is a fixed reason. Anything else could hold private details.
  try {
    const work = smtpRun(request, env, socket => { open = socket }, () => { sent = true })
    return '=' + await Promise.race([work, late])
  } catch (error) {
    if (typeof error === 'string') return '!' + error
    return sent
      ? '!the mail server did not confirm the message. It may still have been sent'
      : '!could not connect to the mail server'
  } finally {
    clearTimeout(timer)
    try { open?.close()?.catch(() => {}) } catch {}
  }
}

async function smtpRun(request, env, opened, sending) {
  const { sign, relay, startTls } = request
  // A connected account brings its own token and address.
  const byToken = Boolean(sign.token || request.token)
  const [url, user, password] = [
    [sign.url, request.url], [sign.user, request.user], [sign.token, request.token || request.password],
  ].map(([given, name]) => {
    if (given) return given
    // Nobody signs in to a relay.
    if (relay && name !== request.url) return ''
    const value = env?.[name]
    if (typeof value !== 'string' || !value) throw `missing environment variable ${name}`
    return value
  })
  const from = request.from || user
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+$/i.test(from) || from.length > 254) {
    throw 'add from to the message, since the user name is not an address'
  }
  const { hostname, port, secure } = smtpPlace(url, request.url)
  const local = ['127.0.0.1', '::1', 'localhost'].includes(hostname)
  if (port === 25 && !local && !blastoOwnConnect()) throw 'a Worker cannot use port 25. Use port 465 or 587'

  const connect = await blastoConnect()
  let socket = connect({ hostname, port }, { secureTransport: secure ? 'on' : 'starttls', allowHalfOpen: false })
  opened(socket)
  let line = smtpLine(socket)
  if ((await line.read()).code !== 220) throw 'the mail server is not ready'
  let offers = await line.hello()
  // Send to a relay as the address says. A private server often has a
  // certificate that nobody can check. startTls asks for one that Blasto can.
  if (!secure && (!relay || startTls)) {
    if (offers.includes('STARTTLS')) {
      // Anything sent before the safe connection could be forged.
      if ((await line.ask('STARTTLS\r\n')).code !== 220 || line.held()) {
        throw 'could not make a safe connection to the mail server'
      }
      line.release()
      socket = socket.startTls()
      opened(socket)
      line = smtpLine(socket)
      offers = await line.hello()
    } else if (!local || startTls) {
      throw 'the mail server does not offer a safe connection, so nothing was sent'
    }
  }

  const ways = offers.find(offer => offer.startsWith('AUTH '))?.split(' ') ?? []
  let code = 235
  if (relay) {
    // The server trusts this computer.
  } else if (byToken) {
    if (!ways.includes('XOAUTH2')) throw 'the mail server does not accept an access token'
    const proof = smtpBase64(`user=${user}\x01auth=Bearer ${password}\x01\x01`);
    ({ code } = await line.ask(`AUTH XOAUTH2 ${proof}\r\n`))
    // The server explains a refusal and wants an empty answer.
    if (code === 334) ({ code } = await line.ask('\r\n'))
  } else if (ways.includes('PLAIN')) {
    ({ code } = await line.ask(`AUTH PLAIN ${smtpBase64(`\0${user}\0${password}`)}\r\n`))
  } else if (ways.includes('LOGIN')) {
    ({ code } = await line.ask('AUTH LOGIN\r\n'))
    for (const text of [user, password]) {
      if (code === 334) ({ code } = await line.ask(smtpBase64(text) + '\r\n'))
    }
  } else if (!local) {
    throw 'the mail server does not accept a user name and password'
  }
  if (code !== 235) throw `the mail server refused the user name or ${byToken ? 'access token' : 'password'}`

  const step = async (text, what, ...right) => {
    const { code } = await line.ask(text)
    if (!right.includes(code)) throw `the mail server refused ${what} with code ${code}`
  }
  await step(`MAIL FROM:<${from}>\r\n`, 'the sender', 250)
  // Send to everyone or to nobody.
  for (const to of request.to) await step(`RCPT TO:<${to}>\r\n`, 'a recipient', 250, 251)
  await step('DATA\r\n', 'the message', 354)
  sending()
  const date = new Date().toUTCString().replace('GMT', '+0000')
  const id = `${crypto.randomUUID()}@${from.split('@')[1]}`
  const sender = request.from ? '' : `From: ${from}\r\n`
  await step(`Date: ${date}\r\nMessage-ID: <${id}>\r\n${sender}${request.mail}.\r\n`, 'the message', 250)
  await line.write('QUIT\r\n').catch(() => {})
  return 'OK'
}

// Read smtps://host, smtp://host:587 or host:587. Port 465 is encrypted from
// the start.
function smtpPlace(url, name) {
  const parts = /^(?:(smtps?):\/\/)?(?:\[([0-9a-f:.]+)\]|([a-z0-9.-]+))(?::(\d{1,5}))?\/*$/i.exec(url.trim())
  const port = Number(parts?.[4] ?? (parts?.[1] === 'smtps' ? 465 : 587))
  if (!parts || port < 1 || port > 65535) {
    throw `write ${name} as smtps://mail.example.com or smtp://mail.example.com:587`
  }
  return { hostname: parts[2] ?? parts[3], port, secure: parts[1] === 'smtps' || port === 465 }
}

function smtpBase64(text) {
  return btoa(String.fromCharCode(...new TextEncoder().encode(text)))
}

function smtpLine(socket) {
  // A failed connection also rejects these. The read below reports it.
  socket.opened?.catch(() => {})
  socket.closed?.catch(() => {})
  const reader = socket.readable.getReader()
  const writer = socket.writable.getWriter()
  reader.closed.catch(() => {})
  writer.closed.catch(() => {})
  const decoder = new TextDecoder()
  let held = ''
  const line = {
    held: () => held,
    write: text => writer.write(new TextEncoder().encode(text)),
    async read() {
      const lines = []
      for (;;) {
        for (let end; (end = held.indexOf('\n')) !== -1;) {
          const text = held.slice(0, end).trimEnd()
          held = held.slice(end + 1)
          const parts = /^(\d{3})(?:([ -])(.*))?$/.exec(text)
          if (!parts) throw 'the address did not answer like a mail server'
          lines.push(parts[3] ?? '')
          if (parts[2] !== '-') return { code: Number(parts[1]), lines }
        }
        const { value, done } = await reader.read()
        if (done || held.length + lines.length > 65536) throw new Error('closed')
        held += decoder.decode(value, { stream: true })
      }
    },
    async ask(text) {
      await line.write(text)
      return line.read()
    },
    async hello() {
      const { code, lines } = await line.ask('EHLO blasto.invalid\r\n')
      if (code !== 250) throw 'the address did not answer like a mail server'
      return lines.map(text => text.toUpperCase())
    },
    release() {
      reader.releaseLock()
      writer.releaseLock()
    },
  }
  return line
}

// Only Workers have this module, so load it when a program opens a connection.
let blastoOwn = null
const blastoOwnConnect = () => blastoOwn !== null
async function blastoConnect() {
  return blastoOwn ?? (await import('cloudflare:sockets')).connect
}

// A server outside Cloudflare brings its own way to open a connection. Pass
// connect from node.mjs once, before the first run.
export function useConnect(connect) {
  blastoOwn = connect
}
const hosts = { rest: host_rest, http: host_http, json: host_json, smtp: host_smtp }
const maxCalls = 20
const maxVisitCalls = 1000 // For one visitor who stays for a while.
const maxParts = 10000 // Parts of open replies, which are not new calls.
const maxRequest = 33554432 // Room for one upload on top of the printed text.

// Run the program and return what it printed. A call can only name the
// variables and bindings in env.
export async function run(program, args, env = {}, options = {}) {
  let output = ''
  await start(program, args, env, options, text => { output += text })
  return output.endsWith('\n') ? output.slice(0, -1) : output
}

// Send each line as soon as the program prints it.
export function stream(program, args, env = {}, options = {}) {
  const encoder = new TextEncoder()
  let stopped = false
  const run = { open: new Map() }
  // When the visitor leaves, stop at the next line or call. Some runtimes only
  // notice after one more line.
  const check = () => { if (stopped) throw new Error('The visitor left') }
  return new ReadableStream({
    start(controller) {
      const send = text => {
        check()
        controller.enqueue(encoder.encode(text))
      }
      start(program, args, env, options, send, check, run).then(
        () => stopped || controller.close(),
        error => stopped || controller.error(error),
      )
    },
    // Stop paying for a reply that nobody reads.
    cancel() {
      stopped = true
      closeAll(run)
    },
  })
}

function closeAll({ open }) {
  for (const reply of open.values()) reply.close()
}

function canPause() {
  return typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function'
}

async function start(program, args, env, { maxBytes = 4194304 }, print, check = () => {}, run = { open: new Map() }) {
  if (args.some(arg => arg.includes('\0'))) throw new Error('Invalid program input')
  const encoder = new TextEncoder()
  let size = 0
  let calls = 0
  let parts = 0
  const pause = canPause()
  // A visitor can stay all day if nothing has to be kept for a new start.
  const patient = run.visit && pause
  const send = text => {
    size += encoder.encode(text).length
    if (size > maxBytes + 1) throw new RangeError(`Blasto output exceeds ${maxBytes} bytes`)
    if (text) print(text)
  }
  const answer = async text => {
    check()
    const request = JSON.parse(text)
    // Reading on is not a new call to a service.
    if (request.shape === 'next' || request.shape === 'close') {
      if (parts++ === maxParts && !patient) throw new Error('Too many parts of a reply')
    } else if (calls++ === (patient ? maxVisitCalls : maxCalls)) throw new Error('Too many outside calls')
    const reply = await hosts[request.module](request, env, run)
    check()
    return reply.includes('\0') ? '!the reply is not text' : reply
  }
  try {
    await (pause ? paused : restarted)(program, args, maxBytes, send, answer)
  } finally {
    closeAll(run)
  }
}

// Pause the program at each call and continue with the reply. It writes a
// request after a random mark that it never sees as text, then reads stdin.
async function paused(program, args, maxBytes, send, answer) {
  const mark = crypto.randomUUID()
  const encoder = new TextEncoder()
  let line = ''
  let request = null
  let input = new Uint8Array(0)
  const print = text => {
    const lines = (line + text).split('\n')
    line = lines.pop()
    if (line.length > maxBytes + maxRequest) throw new RangeError(`Blasto output exceeds ${maxBytes} bytes`)
    let ready = ''
    for (const item of lines) {
      // A Rust block can print text without a line break before a call.
      const at = item.indexOf(mark)
      ready += at === -1 ? item + '\n' : item.slice(0, at)
      if (at !== -1) request = item.slice(at + mark.length)
    }
    send(ready)
  }
  const { instance, exit, finish, memory } = wasi(program, args, [`BLASTO_HOST=${mark}`, 'BLASTO_PAUSE=1'], null, print, {
    fd_read: new WebAssembly.Suspending(async (fd, vectors, count, read) => {
      if (fd !== 0) return 8 // EBADF
      if (!input.length && request !== null) {
        const reply = encoder.encode(await answer(request))
        request = null
        const length = encoder.encode(`${reply.length}\n`)
        input = new Uint8Array(length.length + reply.length)
        input.set(length)
        input.set(reply, length.length)
      }
      const view = memory()
      let total = 0
      for (let i = 0; i < count; i++) {
        const part = input.subarray(0, view.getUint32(vectors + 8 * i + 4, true))
        new Uint8Array(view.buffer, view.getUint32(vectors + 8 * i, true), part.length).set(part)
        input = input.subarray(part.length)
        total += part.length
      }
      view.setUint32(read, total, true)
      return 0
    }),
  })
  try {
    await WebAssembly.promising(instance.exports._start)()
  } catch (error) {
    if (error !== exit) throw error
  }
  finish()
  send(line)
}

// Older runtimes cannot pause. Start the program again for each reply, with
// the same inputs, time and random bytes, and skip the text that already went out.
async function restarted(program, args, maxBytes, send, answer) {
  const mark = crypto.randomUUID()
  const clock = Object.assign([Date.now(), performance.now()], { random: [] })
  const variables = [`BLASTO_HOST=${mark}`]
  let sent = 0
  for (let calls = 0; ; calls++) {
    let output
    try {
      output = capture(program, args, maxBytes + maxRequest, variables, clock, { fd_read: () => 8 })
    } catch (error) {
      // What a program prints before it fails still counts.
      if (error.printed) send(error.printed.slice(sent))
      throw error
    }
    const at = output.indexOf(mark)
    if (at === -1) return send(output.slice(sent))
    send(output.slice(sent, at))
    sent = at
    // A variable ends at the first NUL, so never pass on part of a reply.
    variables.push(`BLASTO_HOST_${calls}=${await answer(output.slice(at + mark.length))}`)
  }
}
