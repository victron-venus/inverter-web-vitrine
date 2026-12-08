/**
 * INVVITRINE-1: offline Node vm regressions for gateway health UI.
 * Never calls a live backend — fetch is mocked.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

// scripts/ci.sh supplies JSON from the standard HTML parser on stdin.
const script = JSON.parse(fs.readFileSync(0, 'utf8'))
// Drop auto-start timers/boot refresh so tests drive refresh explicitly.
const body = script
  .replace(/\n\(function boot\(\) \{ refresh\(true\); \}\)\(\);[^\n]*\nsetInterval\(\(\) => refresh\(false\), 15000\);\s*\nsetInterval\(\(\) => refresh\(true\), 60000\);\s*/, '\n')

function el(id) {
  return {
    id,
    textContent: '',
    innerHTML: '',
    className: '',
  }
}

function makeDom() {
  const nodes = {
    solar: el('solar'),
    batt: el('batt'),
    grid: el('grid'),
    load: el('load'),
    bv: el('bv'),
    bi: el('bi'),
    bp: el('bp'),
    health: el('health'),
    mqtt: el('mqtt'),
    updated: el('updated'),
    dot: el('dot'),
    when: el('when'),
  }
  return {
    getElementById(id) {
      if (!nodes[id]) throw new Error('missing element ' + id)
      return nodes[id]
    },
    _nodes: nodes,
  }
}

function makeFetch(plan) {
  // plan: array of {urlIncludes, status, json}
  let i = 0
  return async (url) => {
    const step = plan[i++]
    if (!step) throw new Error('unexpected fetch ' + url)
    assert.ok(String(url).includes(step.urlIncludes), `url ${url} vs ${step.urlIncludes}`)
    step.onFetch?.()
    if (step.waitFor) await step.waitFor
    if (step.error) throw new Error(step.error)
    return {
      ok: step.status >= 200 && step.status < 300,
      status: step.status,
      async json() {
        step.onJson?.()
        if (step.jsonWaitFor) await step.jsonWaitFor
        if (step.jsonError) throw new Error(step.jsonError)
        return step.json
      },
    }
  }
}

async function runSequence(plan) {
  const document = makeDom()
  const context = {
    document,
    fetch: makeFetch(plan),
    console: { warn() {}, log() {} },
    setInterval() { return 0 },
    Date,
    JSON,
    Error,
    Promise,
  }
  vm.createContext(context)
  vm.runInContext(body, context)
  // Top-level function declarations are available directly on the VM context.
  const refresh = context.refresh
  assert.equal(typeof refresh, 'function')
  return { refresh, document, context }
}

const snapOk = {
  urlIncludes: '/api/gateway/snapshot',
  status: 200,
  json: { system: { '0/Dc/Pv/Power': 1 } },
}

{
  // Sequence A: health HTTP 503, then successful snapshot-only refresh.
  // Must not show mqtt=connected / healthy dot from optimistic init.
  const { refresh, document } = await runSequence([
    snapOk,
    { urlIncludes: '/api/gateway/health', status: 503, json: { status: 'ok', mqtt_connected: true } },
    snapOk,
  ])
  await refresh(true)
  assert.equal(document.getElementById('mqtt').textContent, 'down')
  assert.equal(document.getElementById('dot').className, 'dot bad')
  await refresh(false)
  assert.equal(document.getElementById('mqtt').textContent, 'down')
  assert.equal(document.getElementById('dot').className, 'dot bad')
  assert.notEqual(document.getElementById('health').textContent, 'ok')
}

{
  // Sequence B: negative health JSON 200, then snapshot-only keeps it.
  const { refresh, document } = await runSequence([
    snapOk,
    { urlIncludes: '/api/gateway/health', status: 200, json: { status: 'degraded', mqtt_connected: false } },
    snapOk,
  ])
  await refresh(true)
  assert.equal(document.getElementById('mqtt').textContent, 'down')
  assert.equal(document.getElementById('dot').className, 'dot bad')
  assert.equal(document.getElementById('health').textContent, 'degraded')
  await refresh(false)
  assert.equal(document.getElementById('mqtt').textContent, 'down')
  assert.equal(document.getElementById('dot').className, 'dot bad')
  assert.equal(document.getElementById('health').textContent, 'degraded')
}

{
  // Positive health still enables connected after unknown init.
  const { refresh, document } = await runSequence([
    snapOk,
    { urlIncludes: '/api/gateway/health', status: 200, json: { status: 'ok', mqtt_connected: true } },
  ])
  await refresh(true)
  assert.equal(document.getElementById('mqtt').textContent, 'connected')
  assert.equal(document.getElementById('dot').className, 'dot')
}

// Each failure has its own context and fetch plan; only its refresh calls depend
// on one another, so independent cases can run concurrently.
await Promise.all([
  { error: 'network unavailable' },
  { status: 200, jsonError: 'malformed health response' },
].map(async (failure) => {
  const { refresh, document } = await runSequence([
    snapOk,
    { urlIncludes: '/api/gateway/health', status: 200, json: { status: 'ok', mqtt_connected: true } },
    snapOk,
    { urlIncludes: '/api/gateway/health', ...failure },
    snapOk,
  ])
  await refresh(true)
  assert.equal(document.getElementById('mqtt').textContent, 'connected')
  await refresh(true)
  await refresh(false)
  assert.equal(document.getElementById('mqtt').textContent, 'down')
  assert.equal(document.getElementById('dot').className, 'dot bad')
}))

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

await Promise.all([
  { stale: { status: 200, json: { status: 'ok', mqtt_connected: true } }, latest: { status: 503 }, expected: 'down' },
  { stale: { status: 503 }, latest: { status: 200, json: { status: 'ok', mqtt_connected: true } }, expected: 'connected' },
  { stale: { error: 'old request failed' }, latest: { status: 200, json: { status: 'ok', mqtt_connected: true } }, expected: 'connected' },
  { stale: { status: 200, json: { status: 'ok', mqtt_connected: true } }, latest: { status: 503 }, expected: 'down', delayJson: true },
].map(async ({ stale, latest, expected, delayJson }) => {
  const started = deferred()
  const response = deferred()
  const { refresh, document } = await runSequence([
    snapOk,
    { urlIncludes: '/api/gateway/health', ...stale, ...(delayJson
      ? { onJson: started.resolve, jsonWaitFor: response.promise }
      : { onFetch: started.resolve, waitFor: response.promise }) },
    snapOk,
    { urlIncludes: '/api/gateway/health', ...latest },
    snapOk,
  ])
  const older = refresh(true)
  await started.promise
  await refresh(true)
  response.resolve()
  await older
  assert.equal(document.getElementById('mqtt').textContent, expected)
  assert.equal(document.getElementById('dot').className, expected === 'connected' ? 'dot' : 'dot bad')
  await refresh(false)
  assert.equal(document.getElementById('mqtt').textContent, expected)
}))

{
  const started = deferred()
  const response = deferred()
  const { refresh, document } = await runSequence([
    { ...snapOk, onFetch: started.resolve, waitFor: response.promise },
    snapOk,
    { urlIncludes: '/api/gateway/health', status: 503 },
    snapOk,
  ])
  const older = refresh(true)
  await started.promise
  await refresh(true)
  response.resolve()
  await older
  assert.equal(document.getElementById('mqtt').textContent, 'down')
  assert.equal(document.getElementById('dot').className, 'dot bad')
  await refresh(false)
  assert.equal(document.getElementById('mqtt').textContent, 'down')
}

// A pending health check must retain a known failure while clearing prior success.
await Promise.all([
  {
    initial: { status: 503 }, initialStatus: 'error', pendingStatus: 'error',
    replacement: { status: 200, json: { status: 'ok', mqtt_connected: true } },
    finalStatus: 'ok', finalMqtt: 'connected',
  },
  {
    initial: { status: 200, json: { status: 'degraded', mqtt_connected: false } },
    initialStatus: 'degraded', pendingStatus: 'degraded',
    replacement: { status: 200, json: { status: 'ok', mqtt_connected: true } },
    finalStatus: 'ok', finalMqtt: 'connected',
  },
  {
    initial: { status: 200, json: { status: 'ok', mqtt_connected: true } },
    initialStatus: 'ok', pendingStatus: 'unknown',
    replacement: { status: 503 }, finalStatus: 'error', finalMqtt: 'down',
  },
].map(async ({ initial, initialStatus, pendingStatus, replacement, finalStatus, finalMqtt }) => {
  const started = deferred()
  const response = deferred()
  const { refresh, document } = await runSequence([
    snapOk,
    { urlIncludes: '/api/gateway/health', ...initial },
    snapOk,
    { urlIncludes: '/api/gateway/health', ...replacement, onFetch: started.resolve, waitFor: response.promise },
    snapOk,
    snapOk,
  ])
  await refresh(true)
  assert.equal(document.getElementById('health').textContent, initialStatus)
  const pending = refresh(true)
  await started.promise
  await refresh(false)
  try {
    assert.equal(document.getElementById('health').textContent, pendingStatus)
    assert.equal(document.getElementById('mqtt').textContent, 'down')
    assert.equal(document.getElementById('dot').className, 'dot bad')
  } finally {
    response.resolve()
  }
  await pending
  assert.equal(document.getElementById('health').textContent, finalStatus)
  assert.equal(document.getElementById('mqtt').textContent, finalMqtt)
  assert.equal(document.getElementById('dot').className, finalMqtt === 'connected' ? 'dot' : 'dot bad')
  await refresh(false)
  assert.equal(document.getElementById('health').textContent, finalStatus)
  assert.equal(document.getElementById('mqtt').textContent, finalMqtt)
}))

function snapshot(power, extra = {}) {
  return { ...snapOk, json: { system: { '0/Dc/Pv/Power': power } }, ...extra }
}

function assertPower(document, power) {
  assert.equal(document.getElementById('solar').innerHTML, `${power}<span class="unit">W</span>`)
}

function useDistinctUpdateTimes(context) {
  let updates = 0
  context.Date = class {
    toLocaleTimeString() { return `update-${++updates}` }
  }
}

// A stale response, JSON body or failure must not repaint a newer snapshot.
await Promise.all([
  {},
  { delayJson: true },
  { error: 'stale snapshot network failure' },
  { delayJson: true, jsonError: 'stale snapshot JSON failure' },
  { status: 503 },
].map(async ({ delayJson, ...stale }) => {
  const started = deferred()
  const response = deferred()
  const { refresh, document, context } = await runSequence([
    snapshot(1),
    { urlIncludes: '/api/gateway/health', status: 200, json: { status: 'ok', mqtt_connected: true } },
    snapshot(100, { ...stale, ...(delayJson
      ? { onJson: started.resolve, jsonWaitFor: response.promise }
      : { onFetch: started.resolve, waitFor: response.promise }) }),
    snapshot(200),
  ])
  useDistinctUpdateTimes(context)
  await refresh(true)
  const older = refresh(false)
  await started.promise
  await refresh(false)
  assertPower(document, 200)
  const updated = document.getElementById('updated').textContent
  response.resolve()
  await older
  assertPower(document, 200)
  assert.equal(document.getElementById('updated').textContent, updated)
  assert.equal(document.getElementById('when').textContent, 'live · gateway')
}))

// A full poll may finish health after a newer snapshot, but can update only health.
await Promise.all([
  { health: { status: 200, json: { status: 'ok', mqtt_connected: true } }, mqtt: 'connected' },
  { health: { status: 503 }, mqtt: 'down' },
  { health: { error: 'latest health failed' }, mqtt: 'down' },
].map(async ({ health, mqtt }) => {
  const started = deferred()
  const response = deferred()
  const { refresh, document, context } = await runSequence([
    snapshot(100),
    { urlIncludes: '/api/gateway/health', ...health, onFetch: started.resolve, waitFor: response.promise },
    snapshot(200),
  ])
  useDistinctUpdateTimes(context)
  const full = refresh(true)
  await started.promise
  await refresh(false)
  assertPower(document, 200)
  const updated = document.getElementById('updated').textContent
  response.resolve()
  await full
  assertPower(document, 200)
  assert.equal(document.getElementById('updated').textContent, updated)
  assert.equal(document.getElementById('mqtt').textContent, mqtt)
}))

{
  // A full poll's late snapshot must not cancel its independent health check.
  const started = deferred()
  const response = deferred()
  const { refresh, document, context } = await runSequence([
    snapshot(100, { onFetch: started.resolve, waitFor: response.promise }),
    snapshot(200),
    { urlIncludes: '/api/gateway/health', status: 200, json: { status: 'ok', mqtt_connected: true } },
  ])
  useDistinctUpdateTimes(context)
  const full = refresh(true)
  await started.promise
  await refresh(false)
  const updated = document.getElementById('updated').textContent
  response.resolve()
  await full
  assertPower(document, 200)
  assert.equal(document.getElementById('updated').textContent, updated)
  assert.equal(document.getElementById('mqtt').textContent, 'connected')
}

{
  // A late snapshot-only success cannot undo the newest full poll's failure state.
  const started = deferred()
  const response = deferred()
  const { refresh, document } = await runSequence([
    snapshot(100, { onFetch: started.resolve, waitFor: response.promise }),
    snapshot(200),
    { urlIncludes: '/api/gateway/health', status: 503 },
  ])
  const older = refresh(false)
  await started.promise
  await refresh(true)
  response.resolve()
  await older
  assertPower(document, 200)
  assert.equal(document.getElementById('health').textContent, 'error')
  assert.equal(document.getElementById('dot').className, 'dot bad')
}

{
  // A late health success cannot hide a newer snapshot failure.
  const started = deferred()
  const response = deferred()
  const { refresh, document } = await runSequence([
    snapshot(100),
    { urlIncludes: '/api/gateway/health', status: 200, json: { status: 'ok', mqtt_connected: true },
      onFetch: started.resolve, waitFor: response.promise },
    snapshot(200, { error: 'newest snapshot failed' }),
    snapshot(300),
  ])
  const full = refresh(true)
  await started.promise
  await refresh(false)
  response.resolve()
  await full
  assert.equal(document.getElementById('when').textContent, 'proxy/error · newest snapshot failed')
  assert.equal(document.getElementById('dot').className, 'dot warn')
  await refresh(false)
  assertPower(document, 300)
  assert.equal(document.getElementById('when').textContent, 'live · gateway')
}

console.log('ok: 24 health/snapshot refresh sequences')
