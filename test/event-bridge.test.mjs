import assert from 'node:assert/strict'
import { mock, test } from 'node:test'

import { createEventBridge, KEYS } from '../lib/event-bridge.js'

/**
 * @param {object} [options]
 */
function harness(options = {}) {
  /** @type {Array<{ eventKey: string, handlers: any, stopped: boolean }>} */
  const consumers = []
  const cli = {
    async probeEvent() {
      return { status: 'ready', eventKey: KEYS.card }
    },
    consume(eventKey, handlers) {
      const record = { eventKey, handlers, stopped: false }
      consumers.push(record)
      setImmediate(() => handlers.onReady?.())
      return {
        eventKey,
        get ready() {
          return true
        },
        stop() {
          record.stopped = true
          if (options.reportExitOnStop !== false) {
            handlers.onExit({ code: 0, signal: null, ready: true, error: undefined })
          }
        },
      }
    },
  }
  const bridge = createEventBridge({
    config: { answerMode: 'race', approvalMode: 'always' },
    cli,
    store: { rememberEvent: () => false },
    logger: { info: () => {}, warn: () => {}, debug: () => {} },
    onMessage: () => {},
    onCardAction: () => {},
  })
  return { bridge, consumers }
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}

test('stale consumers are recycled and immediately respawned', async () => {
  mock.timers.enable({ apis: ['setInterval', 'Date'] })
  const { bridge, consumers } = harness()
  try {
    bridge.start()
    await flush()
    assert.equal(consumers.length, 2)
    assert.deepEqual(
      consumers.map((c) => c.eventKey).sort(),
      [KEYS.card, KEYS.message].sort(),
    )
    assert.equal(bridge.state.messageReady, true)
    assert.equal(bridge.state.cardReady, true)

    // The first recycle happens at 12h + the next 30-minute sweep.
    mock.timers.tick(12 * 60 * 60 * 1000 + 30 * 60 * 1000)
    await flush()

    // Old consumers were stopped AND two replacements were spawned.
    assert.equal(consumers.length, 4, 'recycle must spawn replacement consumers')
    assert.equal(consumers[0].stopped, true)
    assert.equal(consumers[1].stopped, true)
    assert.equal(consumers[2].stopped, false)
    assert.equal(consumers[3].stopped, false)
    assert.equal(bridge.state.messageReady, true)
    assert.equal(bridge.state.cardReady, true)
  } finally {
    bridge.stop()
    mock.timers.reset()
  }
})

test('a late exit from a replaced consumer cannot clear the new one', async () => {
  mock.timers.enable({ apis: ['setInterval', 'Date'] })
  const { bridge, consumers } = harness()
  try {
    bridge.start()
    await flush()
    mock.timers.tick(12 * 60 * 60 * 1000 + 30 * 60 * 1000)
    await flush()

    const oldMessage = consumers.find((c) => c.eventKey === KEYS.message)
    assert.ok(oldMessage)

    // Replay the old child's exit now that the replacement is already in place.
    oldMessage.handlers.onExit({ code: 1, signal: null, ready: false, error: new Error('late exit') })
    await flush()

    const liveAfter = consumers.filter((c) => !c.stopped)
    assert.equal(liveAfter.length, 2)
    assert.equal(bridge.state.messageReady, true)
    assert.equal(bridge.state.cardReady, true)
  } finally {
    bridge.stop()
    mock.timers.reset()
  }
})

test('a consumer that never becomes ready is restarted', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  /** @type {Array<{ eventKey: string, handlers: any, stopped: boolean }>} */
  const consumers = []
  const cli = {
    async probeEvent() {
      return { status: 'ready', eventKey: KEYS.card }
    },
    consume(eventKey, handlers) {
      const record = { eventKey, handlers, stopped: false }
      consumers.push(record)
      // No onReady: the bridge's 30s ready timeout must stop and restart it.
      return {
        eventKey,
        get ready() {
          return false
        },
        stop() {
          record.stopped = true
          handlers.onExit({ code: 0, signal: null, ready: false, error: undefined })
        },
      }
    },
  }
  const bridge = createEventBridge({
    config: { answerMode: 'race', approvalMode: 'always' },
    cli,
    store: { rememberEvent: () => false },
    logger: { info: () => {}, warn: () => {}, debug: () => {} },
    onMessage: () => {},
    onCardAction: () => {},
  })
  try {
    bridge.start()
    await flush()
    assert.equal(consumers.length, 2)
    mock.timers.tick(30000)
    await flush()
    mock.timers.tick(5000) // restart backoff is 1s after the first failure
    await flush()
    // The message consumer restarts quickly; the card consumer re-probes on the
    // slow path, so at least the message one must be back.
    const messageRecords = consumers.filter((c) => c.eventKey === KEYS.message)
    assert.ok(messageRecords.length >= 2, 'message consumer must restart after ready timeout')
    assert.equal(messageRecords[0].stopped, true)
  } finally {
    bridge.stop()
    mock.timers.reset()
  }
})
