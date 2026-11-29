import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AirHorner,
  DEFAULT_LOOP_END,
  DEFAULT_LOOP_START,
  DEFAULT_SOUND_URL,
  Horn,
  parseLoopPoints,
  registerAirHorner,
  resolveSoundSrc,
} from '../air-horner.js';

function createFakeAudioEnv({
  initialState = 'running',
  duration = 1.0,
  fetchDelayMs = 0,
  decodeDelayMs = 0,
  failFetch = false,
} = {}) {
  const fetchCalls = [];
  const createdSources = [];
  let ctxCreateCount = 0;

  class FakeSource {
    constructor() {
      this.buffer = null;
      this.loop = false;
      this.loopStart = 0;
      this.loopEnd = 0;
      this.connected = false;
      this.disconnected = false;
      this.started = false;
      this.stopped = false;
      this.startedAt = null;
      this.onended = null;
    }

    connect(dest) {
      this.connected = Boolean(dest);
    }

    disconnect() {
      this.disconnected = true;
    }

    start(when = 0) {
      this.started = true;
      this.startedAt = when;
    }

    stop() {
      this.stopped = true;
    }

    triggerEnded() {
      this.onended?.();
    }
  }

  const audioContext = {
    state: initialState,
    destination: { kind: 'destination' },
    resumeCalls: 0,
    async resume() {
      this.resumeCalls += 1;
      this.state = 'running';
    },
    createBufferSource() {
      const source = new FakeSource();
      createdSources.push(source);
      return source;
    },
    decodeAudioData(arrayBuffer, onResolve, onReject) {
      assert.ok(arrayBuffer instanceof ArrayBuffer);
      const run = async () => {
        if (decodeDelayMs > 0) {
          await new Promise((r) => setTimeout(r, decodeDelayMs));
        }
        return { duration };
      };
      const promise = run();
      if (typeof onResolve === 'function') {
        promise.then(onResolve, onReject);
      }
      return promise;
    },
  };

  const createAudioContext = () => {
    ctxCreateCount += 1;
    return audioContext;
  };

  const fetch = async (url) => {
    fetchCalls.push(url);
    if (fetchDelayMs > 0) {
      await new Promise((r) => setTimeout(r, fetchDelayMs));
    }
    if (failFetch) {
      return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
    }
    return {
      ok: true,
      status: 200,
      async arrayBuffer() {
        return new Uint8Array([1, 2, 3, 4]).buffer;
      },
    };
  };

  return {
    audioContext,
    createAudioContext,
    fetch,
    fetchCalls,
    createdSources,
    get ctxCreateCount() {
      return ctxCreateCount;
    },
  };
}

function createDomMocks() {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevCustomEvent = globalThis.CustomEvent;

  class EventTargetPoly {
    constructor() {
      this._listeners = new Map();
    }

    addEventListener(type, fn, opts = {}) {
      if (opts?.signal?.aborted) {
        return;
      }
      let set = this._listeners.get(type);
      if (!set) {
        set = new Set();
        this._listeners.set(type, set);
      }
      set.add(fn);
      if (opts?.signal) {
        opts.signal.addEventListener('abort', () => {
          set.delete(fn);
        }, { once: true });
      }
    }

    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }

    dispatchEvent(event) {
      if (!(event instanceof Event)) {
        if (!event.target) {
          event.target = this;
        }
        event.preventDefault ??= () => {
          event.defaultPrevented = true;
        };
      }
      const set = this._listeners.get(event.type);
      if (set) {
        for (const fn of [...set]) {
          fn.call(this, event);
        }
      }
      return !event.defaultPrevented;
    }
  }

  class MockClassList {
    constructor() {
      this._set = new Set();
    }
    add(...names) {
      for (const n of names) this._set.add(n);
    }
    remove(...names) {
      for (const n of names) this._set.delete(n);
    }
    toggle(name, force) {
      if (force === undefined) {
        if (this._set.has(name)) {
          this._set.delete(name);
          return false;
        }
        this._set.add(name);
        return true;
      }
      if (force) {
        this._set.add(name);
        return true;
      }
      this._set.delete(name);
      return false;
    }
    contains(name) {
      return this._set.has(name);
    }
  }

  class MockElement extends EventTargetPoly {
    constructor() {
      super();
      this._attrs = new Map();
      this.classList = new MockClassList();
      this.part = new MockClassList();
      this.isConnected = false;
    }

    getAttribute(name) {
      const key = String(name).toLowerCase();
      return this._attrs.has(key) ? this._attrs.get(key) : null;
    }

    setAttribute(name, value) {
      const key = String(name).toLowerCase();
      const oldValue = this.getAttribute(key);
      const nextValue = String(value);
      this._attrs.set(key, nextValue);
      this.attributeChangedCallback?.(key, oldValue, nextValue);
    }

    removeAttribute(name) {
      const key = String(name).toLowerCase();
      const oldValue = this.getAttribute(key);
      this._attrs.delete(key);
      this.attributeChangedCallback?.(key, oldValue, null);
    }

    hasAttribute(name) {
      return this._attrs.has(String(name).toLowerCase());
    }

    toggleAttribute(name, force) {
      const key = String(name).toLowerCase();
      const has = this.hasAttribute(key);
      const next = force === undefined ? !has : Boolean(force);
      if (next) {
        this.setAttribute(key, '');
      } else {
        this.removeAttribute(key);
      }
      return next;
    }
  }

  const windowTarget = new EventTargetPoly();
  const docElementTarget = new EventTargetPoly();
  const documentTarget = new EventTargetPoly();

  const mockButton = new MockElement();
  const mockHornDiv = new MockElement();

  documentTarget.baseURI = 'http://localhost:8080/index.html';
  documentTarget.visibilityState = 'visible';
  documentTarget.hidden = false;
  documentTarget.documentElement = docElementTarget;
  documentTarget.createElement = (tag) => {
    if (tag === 'template') {
      return {
        innerHTML: '',
        content: {
          cloneNode() {
            return {};
          },
        },
      };
    }
    return new MockElement();
  };

  class MockHTMLElement extends MockElement {
    attachShadow() {
      return {
        appendChild() {},
        getElementById(id) {
          return id === 'airhorn' ? mockButton : null;
        },
        querySelector(sel) {
          return sel === '.horn' ? mockHornDiv : null;
        },
      };
    }

    attachInternals() {
      return {
        states: new Set(),
      };
    }
  }

  globalThis.window = windowTarget;
  globalThis.document = documentTarget;
  globalThis.HTMLElement = MockHTMLElement;
  if (typeof globalThis.CustomEvent !== 'function') {
    globalThis.CustomEvent = class CustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
        this.bubbles = Boolean(init.bubbles);
        this.composed = Boolean(init.composed);
      }
    };
  }

  return {
    windowTarget,
    documentTarget,
    docElementTarget,
    mockButton,
    mockHornDiv,
    MockHTMLElement,
    async createElement(hornOptions) {
      const { AirHorner: DomAirHorner } = await import('../air-horner.js?dom=mock');
      const el = new DomAirHorner(hornOptions);
      el.isConnected = true;
      el.connectedCallback();
      return el;
    },
    restore() {
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
      globalThis.HTMLElement = prevHTMLElement;
      globalThis.CustomEvent = prevCustomEvent;
    },
  };
}

test('resolveSoundSrc falls back to default and resolves relative URLs', () => {
  assert.equal(resolveSoundSrc(null, DEFAULT_SOUND_URL, 'http://example.com/app/'), DEFAULT_SOUND_URL);
  assert.equal(resolveSoundSrc('   ', DEFAULT_SOUND_URL, 'http://example.com/app/'), DEFAULT_SOUND_URL);
  assert.equal(
    resolveSoundSrc('sounds/yo.mp3', DEFAULT_SOUND_URL, 'http://example.com/test/index.html'),
    'http://example.com/test/sounds/yo.mp3',
  );
  assert.equal(resolveSoundSrc('sounds/yo.mp3', DEFAULT_SOUND_URL, undefined), 'sounds/yo.mp3');
});

test('parseLoopPoints handles default, explicit, zero, clamping, and invalid values', () => {
  assert.deepEqual(parseLoopPoints({}, 1.0, true), {
    loopStart: DEFAULT_LOOP_START,
    loopEnd: DEFAULT_LOOP_END,
  });

  assert.deepEqual(
    parseLoopPoints({ loopStart: '0.616', loopEnd: '1.078' }, 1.8, false),
    { loopStart: 0.616, loopEnd: 1.078 },
  );

  // Explicit 0 must not be treated as falsy.
  assert.deepEqual(
    parseLoopPoints({ loopStart: 0, loopEnd: '0.5' }, 1.8, false),
    { loopStart: 0, loopEnd: 0.5 },
  );

  // Custom src without explicit loop points loops entire buffer.
  assert.deepEqual(parseLoopPoints({}, 1.8, false), { loopStart: 0, loopEnd: 1.8 });

  // Clamping & inverted fallback.
  assert.deepEqual(
    parseLoopPoints({ loopStart: '0.9', loopEnd: '0.4' }, 1.8, false),
    { loopStart: 0, loopEnd: 1.8 },
  );
  assert.deepEqual(
    parseLoopPoints({ loopStart: 'abc', loopEnd: '-3' }, 1.0, true),
    { loopStart: DEFAULT_LOOP_START, loopEnd: DEFAULT_LOOP_END },
  );
});

test('Horn creates AudioContext lazily, configures loop before start, and stops cleanly', async () => {
  const env = createFakeAudioEnv({ initialState: 'suspended', duration: 0.99 });
  const horn = new Horn(null, {
    createAudioContext: env.createAudioContext,
    fetch: env.fetch,
    defaultSrc: 'http://localhost/sounds/airhorn.mp3',
  });

  assert.equal(env.ctxCreateCount, 0);

  const started = await horn.start({ loop: true });
  assert.equal(started, true);
  assert.equal(env.ctxCreateCount, 1);
  assert.equal(env.audioContext.resumeCalls, 1);
  assert.equal(env.createdSources.length, 1);

  const source = env.createdSources[0];
  assert.equal(source.started, true);
  assert.equal(source.loop, true);
  assert.equal(source.loopStart, DEFAULT_LOOP_START);
  assert.equal(source.loopEnd, DEFAULT_LOOP_END);

  let stoppedNotified = 0;
  horn.onstopped = () => {
    stoppedNotified += 1;
  };
  horn.stop();

  assert.equal(source.loop, false);
  assert.equal(stoppedNotified, 1);

  // Second start uses cached decoded buffer synchronously.
  const started2 = await horn.start({ loop: true });
  assert.equal(started2, true);
  assert.equal(env.fetchCalls.length, 1);
  assert.equal(source.stopped, true);
  assert.equal(env.createdSources.length, 2);

  horn.stop({ immediate: true });
  assert.equal(env.createdSources[1].loop, false);
  assert.equal(env.createdSources[1].stopped, true);
  assert.equal(env.createdSources[1].disconnected, true);
});

test('Horn cancels pending async load if stop() fires before fetch/decode finishes', async () => {
  const env = createFakeAudioEnv({ fetchDelayMs: 25, decodeDelayMs: 25 });
  const horn = new Horn(null, {
    createAudioContext: env.createAudioContext,
    fetch: env.fetch,
    defaultSrc: 'http://localhost/sounds/airhorn.mp3',
  });

  const startPromise = horn.start({ loop: true });
  horn.stop();

  const started = await startPromise;
  assert.equal(started, false);
  assert.equal(env.createdSources.length, 0);
  assert.equal(horn.isPlaying, false);
});

test('Horn invalidates stale audio when src changes and recovers on fetch failure', async () => {
  const env = createFakeAudioEnv({ duration: 1.8 });
  const horn = new Horn('http://localhost/sounds/airhorn.mp3', {
    createAudioContext: env.createAudioContext,
    fetch: env.fetch,
  });

  await horn.start({ loop: false });
  assert.deepEqual(env.fetchCalls, ['http://localhost/sounds/airhorn.mp3']);

  horn.setSrc('http://localhost/sounds/yo.mp3');
  await horn.start({ loop: true, loopStart: '0.616', loopEnd: '1.078' });
  assert.deepEqual(env.fetchCalls, [
    'http://localhost/sounds/airhorn.mp3',
    'http://localhost/sounds/yo.mp3',
  ]);
  assert.equal(env.createdSources[1].loopStart, 0.616);
  assert.equal(env.createdSources[1].loopEnd, 1.078);

  const failingEnv = createFakeAudioEnv({ failFetch: true });
  const failingHorn = new Horn('http://localhost/missing.mp3', {
    createAudioContext: failingEnv.createAudioContext,
    fetch: failingEnv.fetch,
  });

  let errorCount = 0;
  let stoppedCount = 0;
  failingHorn.onerror = () => { errorCount += 1; };
  failingHorn.onstopped = () => { stoppedCount += 1; };

  const ok = await failingHorn.start({ loop: true });
  assert.equal(ok, false);
  assert.equal(errorCount, 1);
  assert.equal(stoppedCount, 1);
  assert.equal(failingHorn.isPlaying, false);
});

test('Horn falls back cleanly when AudioContext is unavailable', async () => {
  const listeners = new Map();
  const fakeAudio = {
    src: '',
    loop: false,
    currentTime: 0,
    paused: true,
    play() {
      this.paused = false;
      return Promise.resolve();
    },
    pause() {
      this.paused = true;
    },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
  };

  const horn = new Horn('http://localhost/sounds/airhorn.mp3', {
    createFallbackAudio: () => fakeAudio,
  });

  let stopped = 0;
  horn.onstopped = () => { stopped += 1; };

  await horn.start({ loop: true });
  assert.equal(fakeAudio.src, 'http://localhost/sounds/airhorn.mp3');
  assert.equal(fakeAudio.loop, true);
  assert.equal(fakeAudio.paused, false);

  horn.stop();
  assert.equal(fakeAudio.loop, false);
  assert.equal(fakeAudio.paused, true);
  assert.equal(stopped, 1);

  listeners.get('ended')?.();
  assert.equal(stopped, 2);
});

test('registerAirHorner defines custom element once without throwing', () => {
  const defined = new Map();
  const registry = {
    get(name) {
      return defined.get(name);
    },
    define(name, ctor) {
      defined.set(name, ctor);
    },
  };

  registerAirHorner(registry);
  registerAirHorner(registry);

  assert.equal(defined.size, 1);
  assert.equal(defined.get('air-horner'), AirHorner);
});

test('AirHorner handles pointerup, pointerleave/mouseleave, pointercancel, blur, visibilitychange, and keyboard cleanly', async () => {
  const dom = createDomMocks();
  const env = createFakeAudioEnv({ duration: 1.5 });

  try {
    const el = await dom.createElement({
      createAudioContext: env.createAudioContext,
      fetch: env.fetch,
      defaultSrc: 'http://localhost/sounds/airhorn.mp3',
    });

    // Attribute & property reflection including numeric 0.
    el.loopStart = 0;
    assert.equal(el.loopStart, '0');
    el.loopEnd = '0.5';
    assert.equal(el.loopEnd, '0.5');
    el.label = 'Fog horn';
    assert.equal(el._button.getAttribute('aria-label'), 'Fog horn');

    // Right-click must not start horning.
    el.dispatchEvent({ type: 'pointerdown', pointerType: 'mouse', button: 2, pointerId: 1 });
    assert.equal(el.horning, false);

    // 1. pointerdown -> pointerup stops cleanly.
    el.dispatchEvent({ type: 'pointerdown', pointerType: 'mouse', button: 0, pointerId: 1 });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(el.horning, true);
    assert.equal(el.classList.contains('horning'), true);
    assert.equal(el._hornHost.part.contains('horning'), true);
    assert.equal(el._internals.states.has('horning'), true);
    assert.equal(el._button.getAttribute('aria-pressed'), 'true');
    assert.equal(env.createdSources.at(-1).loop, true);

    dom.windowTarget.dispatchEvent({ type: 'pointerup', pointerId: 1 });
    assert.equal(el.horning, false);
    assert.equal(env.createdSources.at(-1).loop, false);

    // 1b. pointerId === 0 is respected as active pointer and secondary pointerup is ignored.
    el.dispatchEvent({ type: 'pointerdown', pointerType: 'touch', pointerId: 0 });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(el.horning, true);
    dom.windowTarget.dispatchEvent({ type: 'pointerup', pointerId: 2 });
    assert.equal(el.horning, true);
    dom.windowTarget.dispatchEvent({ type: 'pointerup', pointerId: 0 });
    assert.equal(el.horning, false);
    assert.equal(env.createdSources.at(-1).loop, false);

    // 2. pointerdown -> mouseleave + outside pointerup must not swallow subsequent click(detail: 0).
    el.dispatchEvent({ type: 'pointerdown', pointerType: 'mouse', button: 0, pointerId: 2 });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(el.horning, true);
    assert.equal(env.createdSources.at(-1).loop, true);
    el.dispatchEvent({ type: 'mouseleave' });
    assert.equal(el.horning, false);
    assert.equal(env.createdSources.at(-1).loop, false);
    dom.windowTarget.dispatchEvent({ type: 'pointerup', pointerId: 2 });
    el.dispatchEvent({ type: 'click', detail: 0 });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(el.horning, true);
    el.stop({ immediate: true });

    // 3. pointerdown -> pointercancel stops immediately.
    el.dispatchEvent({ type: 'pointerdown', pointerType: 'touch', pointerId: 3 });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(el.horning, true);
    dom.windowTarget.dispatchEvent({ type: 'pointercancel', pointerId: 3 });
    assert.equal(el.horning, false);
    assert.equal(env.createdSources.at(-1).loop, false);
    assert.equal(env.createdSources.at(-1).stopped, true);

    // 4. pointerdown -> window blur stops immediately.
    el.dispatchEvent({ type: 'pointerdown', pointerType: 'mouse', button: 0, pointerId: 4 });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(el.horning, true);
    dom.windowTarget.dispatchEvent({ type: 'blur' });
    assert.equal(el.horning, false);
    assert.equal(env.createdSources.at(-1).loop, false);
    assert.equal(env.createdSources.at(-1).stopped, true);

    // 5. pointerdown -> document visibilitychange hidden stops immediately.
    el.dispatchEvent({ type: 'pointerdown', pointerType: 'mouse', button: 0, pointerId: 5 });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(el.horning, true);
    dom.documentTarget.visibilityState = 'hidden';
    dom.documentTarget.hidden = true;
    dom.documentTarget.dispatchEvent({ type: 'visibilitychange' });
    assert.equal(el.horning, false);
    assert.equal(env.createdSources.at(-1).loop, false);
    assert.equal(env.createdSources.at(-1).stopped, true);

    // 6. pointerdown -> pointermove with buttons === 0 stops cleanly and allows subsequent click().
    dom.documentTarget.visibilityState = 'visible';
    dom.documentTarget.hidden = false;
    el.dispatchEvent({ type: 'pointerdown', pointerType: 'mouse', button: 0, pointerId: 6 });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(el.horning, true);
    dom.windowTarget.dispatchEvent({ type: 'pointermove', pointerType: 'mouse', buttons: 0 });
    assert.equal(el.horning, false);
    assert.equal(env.createdSources.at(-1).loop, false);
    el.dispatchEvent({ type: 'click', detail: 0 });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(el.horning, true);
    el.stop({ immediate: true });

    // 7. Keyboard Space down/up + repeat guard.
    el.dispatchEvent({ type: 'keydown', key: ' ', repeat: false });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(el.horning, true);
    const keySourceCount = env.createdSources.length;
    el.dispatchEvent({ type: 'keydown', key: ' ', repeat: true });
    assert.equal(env.createdSources.length, keySourceCount);
    el.dispatchEvent({ type: 'keyup', key: ' ' });
    assert.equal(el.horning, false);
    assert.equal(env.createdSources.at(-1).loop, false);

    // 8. Disabled attribute prevents start and stops active horn.
    el.dispatchEvent({ type: 'keydown', key: 'Enter', repeat: false });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(el.horning, true);
    el.disabled = true;
    assert.equal(el.horning, false);
    assert.equal(el._button.disabled, true);
    const startedWhileDisabled = await el.start({ loop: true });
    assert.equal(startedWhileDisabled, false);
    assert.equal(el.horning, false);

    // 9. disconnectedCallback cleans up global listeners and silences playback.
    el.disabled = false;
    await el.start({ loop: true });
    assert.equal(el.horning, true);
    el.disconnectedCallback();
    assert.equal(el.horning, false);
    assert.equal(env.createdSources.at(-1).stopped, true);
  } finally {
    dom.restore();
  }
});
