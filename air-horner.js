/* Copyright 2017 Google Inc.

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
*/

export const DEFAULT_SOUND_URL = new URL('./sounds/airhorn.mp3', import.meta.url).href;
export const DEFAULT_LOOP_START = 0.24;
export const DEFAULT_LOOP_END = 0.34;

const DEFAULT_LABEL = 'Air horn';

let sharedAudioContext = null;
const sharedRawBufferCache = new Map();
const sharedDecodedBufferCache = new WeakMap();
let cachedTemplate = null;

/**
 * Resolves a sound URL against the document base URI, falling back to the
 * built-in default airhorn asset URL when omitted or blank.
 */
export function resolveSoundSrc(
  src,
  defaultSrc = DEFAULT_SOUND_URL,
  baseURI = globalThis.document?.baseURI,
) {
  if (typeof src === 'string' && src.trim() !== '') {
    if (baseURI) {
      try {
        return new URL(src, baseURI).href;
      } catch {
        return src;
      }
    }
    return src;
  }
  return defaultSrc;
}

/**
 * Parses and normalizes Web Audio loop boundaries for a decoded buffer.
 */
export function parseLoopPoints(opts = {}, duration = 0, isDefaultSrc = false) {
  const rawStart = opts.loopStart ?? opts.loopstart;
  const rawEnd = opts.loopEnd ?? opts.loopend;

  const hasExplicitStart = rawStart !== null && rawStart !== undefined && rawStart !== '';
  const hasExplicitEnd = rawEnd !== null && rawEnd !== undefined && rawEnd !== '';

  const parsedStart = hasExplicitStart ? Number(rawStart) : Number.NaN;
  const parsedEnd = hasExplicitEnd ? Number(rawEnd) : Number.NaN;

  let loopStart =
    Number.isFinite(parsedStart) && parsedStart >= 0
      ? parsedStart
      : isDefaultSrc
        ? DEFAULT_LOOP_START
        : 0;

  let loopEnd =
    Number.isFinite(parsedEnd) && parsedEnd > 0
      ? parsedEnd
      : isDefaultSrc
        ? DEFAULT_LOOP_END
        : duration;

  if (Number.isFinite(duration) && duration > 0) {
    loopStart = Math.min(Math.max(0, loopStart), duration);
    loopEnd = Math.min(Math.max(0, loopEnd), duration);

    if (loopEnd <= loopStart) {
      if (isDefaultSrc && duration > DEFAULT_LOOP_END) {
        return { loopStart: DEFAULT_LOOP_START, loopEnd: DEFAULT_LOOP_END };
      }
      return { loopStart: 0, loopEnd: duration };
    }
  }

  return { loopStart, loopEnd };
}

function getSharedAudioContext() {
  if (sharedAudioContext && sharedAudioContext.state !== 'closed') {
    return sharedAudioContext;
  }
  const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (typeof AudioCtx !== 'function') {
    return null;
  }
  sharedAudioContext = new AudioCtx();
  return sharedAudioContext;
}

function decodeAudioBuffer(audioCtx, arrayBuffer) {
  const copy = arrayBuffer.slice(0);
  return new Promise((resolve, reject) => {
    let settled = false;
    const onResolve = (decoded) => {
      if (!settled) {
        settled = true;
        resolve(decoded);
      }
    };
    const onReject = (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };

    try {
      const maybePromise = audioCtx.decodeAudioData(copy, onResolve, onReject);
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(onResolve, onReject);
      }
    } catch (err) {
      onReject(err);
    }
  });
}

/**
 * Zero-dependency Web Audio player with HTMLAudioElement fallback and safe
 * cancellation of pending loads/loops.
 */
export class Horn {
  #src;
  #defaultSrc;
  #injectedAudioContext;
  #createAudioContext;
  #fetchImpl;
  #createFallbackAudio;
  #rawCache;
  #decodedCache;
  #audioContext = null;
  #fallbackAudio = null;
  #activeSource = null;
  #currentSession = null;
  #sessionId = 0;

  constructor(src = null, options = {}) {
    this.#src = src;
    this.#defaultSrc = options.defaultSrc ?? DEFAULT_SOUND_URL;
    this.#injectedAudioContext = options.audioContext ?? null;
    this.#createAudioContext = options.createAudioContext ?? null;
    this.#fetchImpl = options.fetch ?? null;
    this.#createFallbackAudio = options.createFallbackAudio ?? null;

    // Isolate caches whenever custom dependencies are injected (e.g. unit tests).
    this.#rawCache = options.fetch ? new Map() : sharedRawBufferCache;
    this.#decodedCache = new WeakMap();

    this.onstopped = () => {};
    this.onerror = () => {};
  }

  get isPlaying() {
    return this.#currentSession !== null || this.#activeSource !== null;
  }

  setSrc(src) {
    this.#src = src;
  }

  preload(src = this.#src) {
    const fetchFn = this.#getFetch();
    if (!fetchFn) {
      return Promise.resolve(null);
    }
    const resolvedSrc = this.#resolveSrc(src);
    return this.#fetchArrayBuffer(resolvedSrc).catch(() => null);
  }

  start(opts = {}) {
    const resolvedSrc = this.#resolveSrc(opts.src ?? this.#src);
    const isDefaultSrc = resolvedSrc === this.#defaultSrc;
    const shouldLoop = Boolean(opts.loop);

    this.#cancelSessionAndSilencePrevious();

    const session = {
      id: ++this.#sessionId,
      cancelled: false,
      loop: shouldLoop,
      opts,
      resolvedSrc,
      isDefaultSrc,
    };
    this.#currentSession = session;

    const audioCtx = this.#ensureAudioContext();
    if (!audioCtx) {
      this.#startFallback(session);
      return Promise.resolve(true);
    }

    // Resume inside the synchronous user-gesture turn when suspended.
    let resumePromise = null;
    if (audioCtx.state === 'suspended' && typeof audioCtx.resume === 'function') {
      resumePromise = Promise.resolve(audioCtx.resume()).catch(() => {});
    }

    const cachedBuffer = this.#getDecodedBuffer(audioCtx, resolvedSrc);
    if (cachedBuffer && !resumePromise) {
      this.#playBuffer(session, audioCtx, cachedBuffer);
      return Promise.resolve(true);
    }

    return (async () => {
      try {
        if (resumePromise) {
          await resumePromise;
        }
        const decodedBuffer = cachedBuffer || (await this.#loadAndDecode(audioCtx, resolvedSrc));
        if (session.cancelled || this.#currentSession !== session) {
          return false;
        }
        this.#playBuffer(session, audioCtx, decodedBuffer);
        return true;
      } catch (err) {
        if (this.#currentSession === session) {
          this.#currentSession = null;
          this.onstopped();
        }
        this.onerror(err);
        return false;
      }
    })();
  }

  stop({ immediate = false } = {}) {
    if (this.#currentSession) {
      this.#currentSession.cancelled = true;
      this.#currentSession = null;
    }

    const source = this.#activeSource;
    if (source) {
      source.loop = false;
      if (immediate) {
        this.#activeSource = null;
        source.onended = null;
        try {
          source.stop();
        } catch {
          // Ignore InvalidStateError if source has not started or already stopped.
        }
        try {
          source.disconnect();
        } catch {
          // Ignore if already disconnected.
        }
      }
    }

    if (this.#fallbackAudio) {
      this.#fallbackAudio.loop = false;
      if (typeof this.#fallbackAudio.pause === 'function') {
        this.#fallbackAudio.pause();
      }
      if (immediate) {
        try {
          this.#fallbackAudio.currentTime = 0;
        } catch {
          // Ignore if media is not seekable yet.
        }
      }
    }

    this.onstopped();
  }

  #resolveSrc(src) {
    return resolveSoundSrc(src, this.#defaultSrc);
  }

  #getFetch() {
    if (this.#fetchImpl) {
      return this.#fetchImpl;
    }
    return typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null;
  }

  #ensureAudioContext() {
    if (this.#injectedAudioContext) {
      return this.#injectedAudioContext;
    }
    if (this.#audioContext && this.#audioContext.state !== 'closed') {
      return this.#audioContext;
    }
    if (this.#createAudioContext) {
      this.#audioContext = this.#createAudioContext();
      return this.#audioContext;
    }
    return getSharedAudioContext();
  }

  #getDecodedMap(audioCtx) {
    const store = this.#injectedAudioContext || this.#createAudioContext
      ? this.#decodedCache
      : sharedDecodedBufferCache;
    let map = store.get(audioCtx);
    if (!map) {
      map = new Map();
      store.set(audioCtx, map);
    }
    return map;
  }

  #getDecodedBuffer(audioCtx, resolvedSrc) {
    return this.#getDecodedMap(audioCtx).get(resolvedSrc) ?? null;
  }

  async #fetchArrayBuffer(resolvedSrc) {
    const cachedPromise = this.#rawCache.get(resolvedSrc);
    if (cachedPromise) {
      return cachedPromise;
    }

    const fetchFn = this.#getFetch();
    if (!fetchFn) {
      throw new Error('Fetch API is unavailable to load audio asset');
    }

    const loadPromise = (async () => {
      const response = await fetchFn(resolvedSrc);
      if (!response || (typeof response.ok === 'boolean' && !response.ok)) {
        throw new Error(`Failed to fetch audio (${response?.status ?? 'unknown'}): ${resolvedSrc}`);
      }
      return response.arrayBuffer();
    })().catch((err) => {
      this.#rawCache.delete(resolvedSrc);
      throw err;
    });

    this.#rawCache.set(resolvedSrc, loadPromise);
    return loadPromise;
  }

  async #loadAndDecode(audioCtx, resolvedSrc) {
    const existing = this.#getDecodedBuffer(audioCtx, resolvedSrc);
    if (existing) {
      return existing;
    }
    const rawBuffer = await this.#fetchArrayBuffer(resolvedSrc);
    const decoded = await decodeAudioBuffer(audioCtx, rawBuffer);
    this.#getDecodedMap(audioCtx).set(resolvedSrc, decoded);
    return decoded;
  }

  #cancelSessionAndSilencePrevious() {
    if (this.#currentSession) {
      this.#currentSession.cancelled = true;
      this.#currentSession = null;
    }

    const prevSource = this.#activeSource;
    if (prevSource) {
      this.#activeSource = null;
      prevSource.onended = null;
      prevSource.loop = false;
      try {
        prevSource.stop();
      } catch {
        // Ignore if already stopped.
      }
      try {
        prevSource.disconnect();
      } catch {
        // Ignore if already disconnected.
      }
    }
  }

  #playBuffer(session, audioCtx, decodedBuffer) {
    if (session.cancelled || this.#currentSession !== session) {
      return;
    }

    const source = audioCtx.createBufferSource();
    source.buffer = decodedBuffer;
    source.loop = session.loop;

    if (session.loop) {
      const { loopStart, loopEnd } = parseLoopPoints(
        session.opts,
        decodedBuffer?.duration ?? 0,
        session.isDefaultSrc,
      );
      if (loopEnd > loopStart) {
        source.loopStart = loopStart;
        source.loopEnd = loopEnd;
      }
    }

    source.connect(audioCtx.destination);
    source.onended = () => {
      if (this.#activeSource === source) {
        this.#activeSource = null;
        try {
          source.disconnect();
        } catch {
          // Ignore if already disconnected.
        }
        if (this.#currentSession === session) {
          this.#currentSession = null;
        }
        this.onstopped();
      }
    };

    this.#activeSource = source;
    source.start(0);
  }

  #ensureFallbackAudio() {
    if (this.#fallbackAudio) {
      return this.#fallbackAudio;
    }
    if (this.#createFallbackAudio) {
      this.#fallbackAudio = this.#createFallbackAudio();
    } else if (typeof globalThis.document?.createElement === 'function') {
      this.#fallbackAudio = globalThis.document.createElement('audio');
    }
    if (this.#fallbackAudio && typeof this.#fallbackAudio.addEventListener === 'function') {
      this.#fallbackAudio.addEventListener('ended', () => {
        this.#currentSession = null;
        this.onstopped();
      });
    }
    return this.#fallbackAudio;
  }

  #startFallback(session) {
    const audio = this.#ensureFallbackAudio();
    if (!audio) {
      this.#currentSession = null;
      this.onstopped();
      return;
    }

    if (audio.src !== session.resolvedSrc) {
      audio.src = session.resolvedSrc;
    }
    audio.loop = session.loop;
    try {
      audio.currentTime = 0;
    } catch {
      // Ignore if media metadata not loaded yet.
    }
    const playResult = audio.play?.();
    if (playResult && typeof playResult.catch === 'function') {
      playResult.catch((err) => {
        if (this.#currentSession === session) {
          this.#currentSession = null;
          this.onstopped();
        }
        this.onerror(err);
      });
    }
  }
}

function getTemplate() {
  if (cachedTemplate) {
    return cachedTemplate;
  }

  const template = document.createElement('template');
  template.innerHTML = `
    <style>
      :host {
        display: inline-block;
        inline-size: var(--air-horner-width, var(--air-horner-size, 100px));
        block-size: var(--air-horner-height, var(--air-horner-size, 100px));
        box-sizing: border-box;
        vertical-align: middle;
        -webkit-tap-highlight-color: transparent;
      }

      :host([hidden]) {
        display: none;
      }

      #airhorn {
        appearance: none;
        display: block;
        inline-size: 100%;
        block-size: 100%;
        margin: 0;
        padding: 0;
        border: 0;
        background: transparent;
        font: inherit;
        color: inherit;
        text-align: start;
        cursor: pointer;
        user-select: none;
        touch-action: manipulation;
        border-radius: var(--air-horner-border-radius, 50%);
      }

      #airhorn:focus-visible {
        outline: 3px solid var(--air-horner-focus-color, #1565c0);
        outline-offset: var(--air-horner-focus-offset, 4px);
      }

      #airhorn:disabled {
        opacity: 0.55;
        cursor: not-allowed;
      }

      .horn,
      .horn .inner,
      .horn .center {
        box-sizing: border-box;
        border-radius: var(--air-horner-border-radius, 50%);
      }

      .horn,
      .horn .inner {
        display: flex;
        align-items: center;
        justify-content: center;
      }

      .horn {
        inline-size: 100%;
        block-size: 100%;
        background-color: var(--air-horner-outer-color, var(--air-horner-color, #f44336));
        border: var(--air-horner-border, none);
        box-shadow: var(--air-horner-shadow, 0 2px 2px 0 rgb(0 0 0 / 0.85));
        transition:
          box-shadow 0.2s cubic-bezier(0.4, 0, 1, 1),
          transform 0.12s ease-out;
      }

      .horn .inner {
        inline-size: var(--air-horner-inner-size, 80%);
        block-size: var(--air-horner-inner-size, 80%);
        background-color: var(--air-horner-inner-color, #b71c1c);
      }

      .horn .inner .center {
        inline-size: var(--air-horner-center-size, 20%);
        block-size: var(--air-horner-center-size, 20%);
        background-color: var(--air-horner-center-color, rgb(0 0 0 / 0.9));
      }

      .horn.horning {
        box-shadow: var(--air-horner-active-shadow, 0 0 0 4px rgb(21 101 192 / 0.35));
        animation: horning var(--air-horner-animation-duration, 45ms) infinite alternate;
      }

      .horn.horning .inner {
        animation: middle-horning var(--air-horner-animation-duration, 45ms) infinite alternate;
      }

      .horn.horning .center {
        animation: center-horning var(--air-horner-center-animation-duration, 55ms) infinite alternate;
      }

      @keyframes horning {
        from {
          transform: scale(1);
        }
        to {
          transform: scale(0.99, 1.01);
        }
      }

      @keyframes middle-horning {
        from {
          transform: scale(1);
        }
        to {
          transform: scale(0.985, 1.015);
        }
      }

      @keyframes center-horning {
        from {
          transform: scale(1);
        }
        to {
          transform: scale(1.1, 0.9);
        }
      }

      @media (prefers-reduced-motion: reduce) {
        .horn,
        .horn .inner,
        .horn .center {
          transition: none;
        }

        .horn.horning,
        .horn.horning .inner,
        .horn.horning .center {
          animation: none;
        }

        .horn.horning {
          transform: scale(0.96);
        }
      }

      @media (forced-colors: active) {
        .horn {
          border: 2px solid ButtonText;
          background-color: ButtonFace;
        }

        .horn .inner {
          border: 2px solid ButtonText;
        }

        .horn .center {
          border: 2px solid ButtonText;
          background-color: ButtonText;
        }

        .horn.horning {
          border-color: Highlight;
          outline: 2px solid Highlight;
        }
      }
    </style>
    <button id="airhorn" type="button" part="button" aria-label="${DEFAULT_LABEL}" aria-pressed="false">
      <slot>
        <div class="horn" part="horn">
          <div class="inner" part="inner">
            <div class="center" part="center"></div>
          </div>
        </div>
      </slot>
    </button>
  `;

  cachedTemplate = template;
  return template;
}

const BaseHTMLElement = globalThis.HTMLElement ?? class {};

/**
 * `<air-horner>` native Custom Element v1 with Shadow DOM, CSS custom property
 * and `::part()` styling hooks, slot projection, and resilient Web Audio looping.
 */
export class AirHorner extends BaseHTMLElement {
  static get observedAttributes() {
    return ['src', 'loopstart', 'loopend', 'loop-start', 'loop-end', 'label', 'aria-label', 'disabled'];
  }

  #abortController = null;
  #horning = false;
  #interactionMode = null;
  #activePointerId = null;
  #suppressNextClick = false;
  #clearSuppressClickTimer = null;

  constructor(hornOptions = {}) {
    super();

    this._horn = new Horn(null, hornOptions);
    this._horn.onstopped = () => {
      this.#interactionMode = null;
      this.#activePointerId = null;
      this.#setHorningState(false);
    };
    this._horn.onerror = (error) => {
      this.dispatchEvent?.(
        new CustomEvent('hornerror', {
          detail: { error },
          bubbles: true,
          composed: true,
        }),
      );
    };

    if (typeof this.attachInternals === 'function') {
      try {
        this._internals = this.attachInternals();
      } catch {
        this._internals = null;
      }
    } else {
      this._internals = null;
    }

    if (typeof this.attachShadow === 'function' && typeof globalThis.document !== 'undefined') {
      const root = this.attachShadow({ mode: 'open', delegatesFocus: true });
      root.appendChild(getTemplate().content.cloneNode(true));
      this._button = root.getElementById('airhorn');
      this._hornHost = root.querySelector('.horn');
    } else {
      this._button = null;
      this._hornHost = null;
    }
  }

  get horning() {
    return this.#horning;
  }

  get src() {
    return this.getAttribute('src');
  }

  set src(val) {
    if (val !== null && val !== undefined && val !== '') {
      this.setAttribute('src', String(val));
    } else {
      this.removeAttribute('src');
    }
  }

  get loopStart() {
    return this.getAttribute('loopStart') ?? this.getAttribute('loop-start');
  }

  set loopStart(val) {
    if (val !== null && val !== undefined && val !== '') {
      this.setAttribute('loopStart', String(val));
    } else {
      this.removeAttribute('loopStart');
      this.removeAttribute('loop-start');
    }
  }

  get loopEnd() {
    return this.getAttribute('loopEnd') ?? this.getAttribute('loop-end');
  }

  set loopEnd(val) {
    if (val !== null && val !== undefined && val !== '') {
      this.setAttribute('loopEnd', String(val));
    } else {
      this.removeAttribute('loopEnd');
      this.removeAttribute('loop-end');
    }
  }

  get label() {
    return this.getAttribute('label') ?? this.getAttribute('aria-label');
  }

  set label(val) {
    if (val !== null && val !== undefined && val !== '') {
      this.setAttribute('label', String(val));
    } else {
      this.removeAttribute('label');
    }
  }

  get disabled() {
    return this.hasAttribute('disabled');
  }

  set disabled(val) {
    this.toggleAttribute('disabled', Boolean(val));
  }

  attributeChangedCallback(name, _oldValue, newValue) {
    if (name === 'src') {
      this._horn.setSrc(newValue);
      if (this.isConnected) {
        void this._horn.preload(newValue);
      }
    } else if (name === 'label' || name === 'aria-label') {
      this.#syncLabel();
    } else if (name === 'disabled') {
      this.#syncDisabled();
    }
  }

  connectedCallback() {
    this.#abortController?.abort();
    this.#abortController = new AbortController();
    const { signal } = this.#abortController;

    this.#syncLabel();
    this.#syncDisabled();
    this._horn.setSrc(this.src);
    void this._horn.preload(this.src);

    const onPointerDown = (e) => {
      if (this.disabled) {
        return;
      }
      if (e.pointerType === 'mouse' && typeof e.button === 'number' && e.button !== 0) {
        return;
      }
      if (
        this.#horning &&
        this.#interactionMode === 'pointer' &&
        this.#activePointerId !== null &&
        e.pointerId !== this.#activePointerId
      ) {
        return;
      }

      this.#suppressNextClick = true;
      this.#clearScheduledSuppressReset();
      this.#activePointerId = e.pointerId ?? null;
      this.#startFromInteraction('pointer');
    };

    const onMouseDown = (e) => {
      if (this.disabled) {
        return;
      }
      if (typeof e.button === 'number' && e.button !== 0) {
        return;
      }
      if (this.#horning && this.#interactionMode === 'pointer') {
        return;
      }
      this.#suppressNextClick = true;
      this.#clearScheduledSuppressReset();
      this.#startFromInteraction('pointer');
    };

    const onTouchStart = (e) => {
      if (this.disabled) {
        return;
      }
      if (e.touches && e.touches.length > 1) {
        return;
      }
      if (e.cancelable) {
        e.preventDefault();
      }
      if (this.#horning && this.#interactionMode === 'pointer') {
        return;
      }
      this.#suppressNextClick = true;
      this.#clearScheduledSuppressReset();
      this.#startFromInteraction('pointer');
    };

    const onPointerRelease = (e) => {
      if (this.#interactionMode !== 'pointer') {
        return;
      }
      if (
        e?.type === 'pointerup' &&
        this.#activePointerId !== null &&
        e.pointerId !== undefined &&
        e.pointerId !== null &&
        e.pointerId !== this.#activePointerId
      ) {
        return;
      }
      const immediate = e?.type === 'pointercancel' || e?.type === 'touchcancel';
      if (immediate) {
        this.#clearSuppressClick();
      } else {
        this.#scheduleSuppressReset();
      }
      this.stop({ immediate });
    };

    const onPointerLeave = () => {
      if (this.#interactionMode !== 'pointer') {
        return;
      }
      this.#clearSuppressClick();
      this.stop();
    };

    const onPointerMove = (e) => {
      if (this.#interactionMode !== 'pointer') {
        return;
      }
      if (e.pointerType === 'mouse' && typeof e.buttons === 'number' && (e.buttons & 1) === 0) {
        this.#clearSuppressClick();
        this.stop();
      }
    };

    const onBlurStop = () => {
      if (!this.#horning) {
        return;
      }
      this.#clearSuppressClick();
      this.stop({ immediate: true });
    };

    const onVisibilityChange = () => {
      if (globalThis.document?.visibilityState === 'hidden' || globalThis.document?.hidden) {
        if (this.#horning || this._horn.isPlaying) {
          this.#clearSuppressClick();
          this.stop({ immediate: true });
        }
      }
    };

    const onKeyDown = (e) => {
      if (this.disabled) {
        return;
      }
      if (e.key !== ' ' && e.key !== 'Enter') {
        return;
      }
      e.preventDefault();
      if (e.repeat || (this.#horning && this.#interactionMode === 'keyboard')) {
        return;
      }
      this.#startFromInteraction('keyboard');
    };

    const onKeyUp = (e) => {
      if (e.key !== ' ' && e.key !== 'Enter') {
        return;
      }
      if (this.#interactionMode === 'keyboard') {
        this.stop();
      }
    };

    const onClick = (e) => {
      if (this.disabled) {
        return;
      }
      if (this.#suppressNextClick || (typeof e.detail === 'number' && e.detail > 0)) {
        this.#clearSuppressClick();
        return;
      }
      if (this.#interactionMode === 'pointer' || this.#interactionMode === 'keyboard') {
        return;
      }
      this.start({ loop: false });
    };

    const onDragStart = (e) => {
      e.preventDefault();
    };

    this.addEventListener('pointerdown', onPointerDown, { signal });
    this.addEventListener('mousedown', onMouseDown, { signal });
    this.addEventListener('touchstart', onTouchStart, { passive: false, signal });
    this.addEventListener('pointerleave', onPointerLeave, { signal });
    this.addEventListener('mouseleave', onPointerLeave, { signal });
    this.addEventListener('dragstart', onDragStart, { signal });
    this.addEventListener('keydown', onKeyDown, { signal });
    this.addEventListener('keyup', onKeyUp, { signal });
    this.addEventListener('click', onClick, { signal });
    this.addEventListener('blur', onBlurStop, { signal });
    this.addEventListener('focusout', onBlurStop, { signal });

    if (this._button) {
      this._button.addEventListener('blur', onBlurStop, { signal });
    }

    if (typeof globalThis.window !== 'undefined') {
      globalThis.window.addEventListener('pointerup', onPointerRelease, { signal });
      globalThis.window.addEventListener('pointercancel', onPointerRelease, { signal });
      globalThis.window.addEventListener('mouseup', onPointerRelease, { signal });
      globalThis.window.addEventListener('touchend', onPointerRelease, { signal });
      globalThis.window.addEventListener('touchcancel', onPointerRelease, { signal });
      globalThis.window.addEventListener('pointermove', onPointerMove, { signal });
      globalThis.window.addEventListener('blur', onBlurStop, { signal });
      globalThis.window.addEventListener('contextmenu', onBlurStop, { signal });
    }

    if (typeof globalThis.document !== 'undefined') {
      globalThis.document.addEventListener('visibilitychange', onVisibilityChange, { signal });
      globalThis.document.documentElement?.addEventListener('mouseleave', onPointerLeave, { signal });
    }
  }

  disconnectedCallback() {
    this.#abortController?.abort();
    this.#abortController = null;
    this.#clearSuppressClick();
    this.stop({ immediate: true });
  }

  start(hornParams) {
    if (this.disabled) {
      return Promise.resolve(false);
    }
    const params = hornParams || { loop: false };
    if (hornParams === undefined || hornParams === null) {
      this.#interactionMode = 'programmatic';
    }
    this.#setHorningState(true);
    return this._horn.start({
      loop: Boolean(params.loop),
      loopStart: params.loopStart ?? this.loopStart,
      loopEnd: params.loopEnd ?? this.loopEnd,
      src: params.src ?? this.src,
    });
  }

  stop(options = {}) {
    this.#interactionMode = null;
    this.#activePointerId = null;
    this.#setHorningState(false);
    this._horn.stop(options);
  }

  #startFromInteraction(mode) {
    this.#interactionMode = mode;
    return this.start({
      loop: true,
      loopStart: this.loopStart,
      loopEnd: this.loopEnd,
      src: this.src,
    });
  }

  #setHorningState(active) {
    const nextState = Boolean(active);
    const changed = this.#horning !== nextState;
    this.#horning = nextState;

    this.classList?.toggle('horning', nextState);
    this._hornHost?.classList?.toggle('horning', nextState);
    this._hornHost?.part?.toggle('horning', nextState);
    this._button?.setAttribute('aria-pressed', String(nextState));

    if (this._internals?.states) {
      if (nextState) {
        this._internals.states.add('horning');
      } else {
        this._internals.states.delete('horning');
      }
    }

    if (changed && typeof CustomEvent === 'function') {
      this.dispatchEvent?.(
        new CustomEvent(nextState ? 'hornstart' : 'hornstop', {
          bubbles: true,
          composed: true,
        }),
      );
    }
  }

  #syncLabel() {
    if (!this._button) {
      return;
    }
    const labelText = this.getAttribute('label') || this.getAttribute('aria-label') || DEFAULT_LABEL;
    this._button.setAttribute('aria-label', labelText);
  }

  #syncDisabled() {
    const isDisabled = this.disabled;
    if (this._button) {
      this._button.disabled = isDisabled;
    }
    if (isDisabled && (this.#horning || this._horn.isPlaying)) {
      this.stop({ immediate: true });
    }
  }

  #clearScheduledSuppressReset() {
    if (this.#clearSuppressClickTimer !== null) {
      clearTimeout(this.#clearSuppressClickTimer);
      this.#clearSuppressClickTimer = null;
    }
  }

  #clearSuppressClick() {
    this.#clearScheduledSuppressReset();
    this.#suppressNextClick = false;
  }

  #scheduleSuppressReset() {
    this.#clearScheduledSuppressReset();
    this.#clearSuppressClickTimer = setTimeout(() => {
      this.#clearSuppressClickTimer = null;
      this.#suppressNextClick = false;
    }, 0);
  }
}

export function registerAirHorner(registry = globalThis.customElements) {
  if (registry && typeof registry.get === 'function' && !registry.get('air-horner')) {
    registry.define('air-horner', AirHorner);
  }
}

registerAirHorner();

export default AirHorner;
