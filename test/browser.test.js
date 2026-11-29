import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createStaticServer } from '../server.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME_BIN =
  process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

class CdpClient {
  #ws;
  #nextId = 1;
  #pending = new Map();
  #eventListeners = new Map();

  constructor(ws) {
    this.#ws = ws;
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id !== undefined) {
        const entry = this.#pending.get(msg.id);
        if (entry) {
          this.#pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(`CDP ${entry.method} failed: ${msg.error.message}`));
          } else {
            entry.resolve(msg.result);
          }
        }
        return;
      }
      if (msg.method) {
        const handlers = this.#eventListeners.get(msg.method);
        if (handlers) {
          for (const handler of handlers) {
            handler(msg.params);
          }
        }
      }
    });
  }

  on(method, handler) {
    let set = this.#eventListeners.get(method);
    if (!set) {
      set = new Set();
      this.#eventListeners.set(method, set);
    }
    set.add(handler);
    return () => set.delete(handler);
  }

  send(method, params = {}) {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject, method });
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(
        `Page exception: ${result.exceptionDetails.exception?.description || result.exceptionDetails.text}`,
      );
    }
    return result.result?.value;
  }

  close() {
    this.#ws.close();
  }
}

async function launchChromeAndConnect() {
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'air-horner-cdp-'));
  const chrome = spawn(
    CHROME_BIN,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-gpu',
      '--autoplay-policy=no-user-gesture-required',
      '--window-size=1280,900',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );

  const wsBrowserUrl = await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Chrome DevTools port. stderr: ${stderr}`));
    }, 15000);

    chrome.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });

    chrome.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited prematurely (${code}). stderr: ${stderr}`));
    });
  });

  const debugOrigin = wsBrowserUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '');
  const listRes = await fetch(`${debugOrigin}/json/list`);
  const targets = await listRes.json();
  const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
  assert.ok(pageTarget?.webSocketDebuggerUrl, 'Expected a page target WebSocket URL');

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  const client = new CdpClient(ws);
  await client.send('Page.enable');
  await client.send('Runtime.enable');
  await client.send('Network.enable');

  return {
    client,
    async dispose() {
      try {
        client.close();
      } catch {
        // Ignore close error.
      }
      chrome.kill('SIGKILL');
      await new Promise((resolve) => chrome.once('exit', resolve));
      await fs.rm(userDataDir, { recursive: true, force: true });
    },
  };
}

async function openAndSettle(client, url) {
  const consoleErrors = [];
  const pageExceptions = [];
  const failedRequests = [];

  const offConsole = client.on('Runtime.consoleAPICalled', (params) => {
    if (params.type === 'error') {
      consoleErrors.push(params.args.map((a) => a.value ?? a.description).join(' '));
    }
  });
  const offException = client.on('Runtime.exceptionThrown', (params) => {
    pageExceptions.push(params.exceptionDetails?.text || 'exceptionThrown');
  });
  const offFailed = client.on('Network.loadingFailed', (params) => {
    failedRequests.push(`${params.type}: ${params.errorText}`);
  });
  const offResponse = client.on('Network.responseReceived', (params) => {
    if (params.response.status >= 400) {
      failedRequests.push(`${params.response.status} ${params.response.url}`);
    }
  });

  const loaded = new Promise((resolve) => {
    const offLoad = client.on('Page.loadEventFired', () => {
      offLoad();
      resolve();
    });
  });
  await client.send('Page.navigate', { url });
  await loaded;
  await client.evaluate(`
    new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 150)))
  `);

  return {
    consoleErrors,
    pageExceptions,
    failedRequests,
    stopCollecting() {
      offConsole();
      offException();
      offFailed();
      offResponse();
    },
  };
}

test('headless Chrome CDP verifies rendering, styling hooks, audio state, and Issue #3 stop behavior', async () => {
  const server = createStaticServer(REPO_ROOT);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const chromeSession = await launchChromeAndConnect();
  const { client } = chromeSession;

  try {
    // Instrument AudioContext.createBufferSource before any page script runs.
    await client.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        (() => {
          const sources = [];
          window.__hornAudioSources = sources;
          const origCreateBufferSource = AudioContext.prototype.createBufferSource;
          AudioContext.prototype.createBufferSource = function(...args) {
            const src = origCreateBufferSource.apply(this, args);
            src.__stoppedCalled = false;
            const origStop = src.stop.bind(src);
            src.stop = function(...stopArgs) {
              src.__stoppedCalled = true;
              return origStop(...stopArgs);
            };
            sources.push(src);
            return src;
          };
        })();
      `,
    });

    const diag = await openAndSettle(client, `${baseUrl}/index.html`);

    // 1. Rendering, Custom Element registration, CSS Custom Properties, ::part(), and <slot>.
    const domCheck = await client.evaluate(`
      (() => {
        const def = document.getElementById('default-horn');
        const customProps = document.getElementById('custom-props-horn');
        const partStyled = document.getElementById('part-styled-horn');
        const jake = document.getElementById('jakehorner');

        const defRect = def.getBoundingClientRect();
        const customRect = customProps.getBoundingClientRect();
        const customHornStyle = getComputedStyle(customProps.shadowRoot.querySelector('.horn'));
        const partHornStyle = getComputedStyle(partStyled.shadowRoot.querySelector('.horn'));
        const slot = jake.shadowRoot.querySelector('slot');
        const imgs = [...jake.querySelectorAll('img')];

        return {
          defined: Boolean(customElements.get('air-horner')),
          defWidth: Math.round(defRect.width),
          defHeight: Math.round(defRect.height),
          hasButtonPart: Boolean(def.shadowRoot.querySelector('[part="button"]')),
          hasHornPart: Boolean(def.shadowRoot.querySelector('[part~="horn"]')),
          hasInnerPart: Boolean(def.shadowRoot.querySelector('[part="inner"]')),
          hasCenterPart: Boolean(def.shadowRoot.querySelector('[part="center"]')),
          customWidth: Math.round(customRect.width),
          customHeight: Math.round(customRect.height),
          customBg: customHornStyle.backgroundColor,
          customRadius: customHornStyle.borderTopLeftRadius,
          partBorderWidth: partHornStyle.borderTopWidth,
          partBgImage: partHornStyle.backgroundImage,
          jakeAssignedCount: slot.assignedElements().length,
          jakeImagesLoaded: imgs.every((img) => img.complete && img.naturalWidth > 0),
          initialAudioSources: window.__hornAudioSources.length,
        };
      })()
    `);

    assert.equal(domCheck.defined, true);
    assert.equal(domCheck.defWidth, 100);
    assert.equal(domCheck.defHeight, 100);
    assert.equal(domCheck.hasButtonPart, true);
    assert.equal(domCheck.hasHornPart, true);
    assert.equal(domCheck.hasInnerPart, true);
    assert.equal(domCheck.hasCenterPart, true);
    assert.equal(domCheck.customWidth, 132);
    assert.equal(domCheck.customHeight, 132);
    assert.equal(domCheck.customBg, 'rgb(2, 132, 199)');
    assert.notEqual(domCheck.customRadius, '50%');
    assert.equal(domCheck.partBorderWidth, '3px');
    assert.match(domCheck.partBgImage, /gradient/);
    assert.equal(domCheck.jakeAssignedCount, 1);
    assert.equal(domCheck.jakeImagesLoaded, true);
    assert.equal(domCheck.initialAudioSources, 0);

    // 2. Programmatic blast & :state(horning) styling + status text update.
    await client.evaluate(`document.getElementById('blast-btn').click()`);
    await new Promise((r) => setTimeout(r, 80));
    const blastState = await client.evaluate(`
      (() => {
        const el = document.getElementById('default-horn');
        const src = window.__hornAudioSources.at(-1);
        return {
          horning: el.horning,
          status: document.getElementById('default-status').textContent,
          sourceCount: window.__hornAudioSources.length,
          loop: src?.loop,
        };
      })()
    `);
    assert.equal(blastState.horning, true);
    assert.equal(blastState.status, 'State: horning');
    assert.equal(blastState.sourceCount, 1);
    assert.equal(blastState.loop, false);

    // Wait for single blast to finish naturally (< 1.2s).
    await client.evaluate(`
      new Promise((resolve) => {
        const el = document.getElementById('default-horn');
        if (!el.horning) return resolve(true);
        el.addEventListener('hornstop', () => resolve(true), { once: true });
      })
    `);
    const afterBlast = await client.evaluate(`({
      horning: document.getElementById('default-horn').horning,
      status: document.getElementById('default-status').textContent,
    })`);
    assert.equal(afterBlast.horning, false);
    assert.equal(afterBlast.status, 'State: idle');

    // Compute element centers for real CDP pointer input.
    const boxes = await client.evaluate(`
      (() => {
        const getCenter = (id) => {
          const r = document.getElementById(id).getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        };
        return {
          def: getCenter('default-horn'),
          part: getCenter('part-styled-horn'),
        };
      })()
    `);

    // 3. Real CDP pointer press & release + :state(horning) CSS verification.
    await client.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: boxes.part.x,
      y: boxes.part.y,
      button: 'left',
      clickCount: 1,
    });
    await new Promise((r) => setTimeout(r, 80));
    const heldPartState = await client.evaluate(`
      (() => {
        const el = document.getElementById('part-styled-horn');
        const src = window.__hornAudioSources.at(-1);
        const hornStyle = getComputedStyle(el.shadowRoot.querySelector('.horn'));
        return {
          horning: el.horning,
          matchesState: el.matches(':state(horning)'),
          ariaPressed: el.shadowRoot.querySelector('[part="button"]').getAttribute('aria-pressed'),
          filter: hornStyle.filter,
          loop: src?.loop,
        };
      })()
    `);
    assert.equal(heldPartState.horning, true);
    assert.equal(heldPartState.matchesState, true);
    assert.equal(heldPartState.ariaPressed, 'true');
    assert.match(heldPartState.filter, /brightness\(1\.08\)/);
    assert.equal(heldPartState.loop, true);

    await client.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: boxes.part.x,
      y: boxes.part.y,
      button: 'left',
      clickCount: 1,
    });
    await new Promise((r) => setTimeout(r, 40));
    const releasedPartState = await client.evaluate(`({
      horning: document.getElementById('part-styled-horn').horning,
      matchesState: document.getElementById('part-styled-horn').matches(':state(horning)'),
      ariaPressed: document.getElementById('part-styled-horn').shadowRoot.querySelector('[part="button"]').getAttribute('aria-pressed'),
      loop: window.__hornAudioSources.at(-1)?.loop,
    })`);
    assert.equal(releasedPartState.horning, false);
    assert.equal(releasedPartState.matchesState, false);
    assert.equal(releasedPartState.ariaPressed, 'false');
    assert.equal(releasedPartState.loop, false);

    // 4. Issue #3: Click & hold then move pointer out of element/window (mouseleave) without mouseup.
    await client.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: boxes.def.x,
      y: boxes.def.y,
      button: 'left',
      clickCount: 1,
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(
      await client.evaluate(`document.getElementById('default-horn').horning && window.__hornAudioSources.at(-1).loop`),
      true,
    );

    await client.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: 2,
      y: 2,
      button: 'left',
      buttons: 1,
    });
    await new Promise((r) => setTimeout(r, 40));
    const afterLeave = await client.evaluate(`({
      horning: document.getElementById('default-horn').horning,
      loop: window.__hornAudioSources.at(-1)?.loop,
    })`);
    assert.equal(afterLeave.horning, false);
    assert.equal(afterLeave.loop, false);

    // Release mouse cleanly outside, then verify programmatic el.click() still works immediately.
    await client.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: 2,
      y: 2,
      button: 'left',
      clickCount: 1,
    });
    const countAfterLeave = await client.evaluate(`window.__hornAudioSources.length`);
    await client.evaluate(`document.getElementById('default-horn').click()`);
    await new Promise((r) => setTimeout(r, 60));
    const postLeaveClick = await client.evaluate(`({
      horning: document.getElementById('default-horn').horning,
      sourceCount: window.__hornAudioSources.length,
    })`);
    assert.equal(postLeaveClick.horning, true);
    assert.equal(postLeaveClick.sourceCount, countAfterLeave + 1);
    await client.evaluate(`document.getElementById('default-horn').stop({ immediate: true })`);

    // 5. Issue #3: Click & hold then window.blur.
    await client.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: boxes.def.x,
      y: boxes.def.y,
      button: 'left',
      clickCount: 1,
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(await client.evaluate(`document.getElementById('default-horn').horning`), true);

    await client.evaluate(`window.dispatchEvent(new Event('blur'))`);
    const afterBlur = await client.evaluate(`({
      horning: document.getElementById('default-horn').horning,
      loop: window.__hornAudioSources.at(-1)?.loop,
      stopped: window.__hornAudioSources.at(-1)?.__stoppedCalled,
    })`);
    assert.equal(afterBlur.horning, false);
    assert.equal(afterBlur.loop, false);
    assert.equal(afterBlur.stopped, true);

    await client.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: boxes.def.x,
      y: boxes.def.y,
      button: 'left',
      clickCount: 1,
    });

    // 6. Issue #3: Click & hold then pointercancel + visibilitychange (hidden).
    await client.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: boxes.def.x,
      y: boxes.def.y,
      button: 'left',
      clickCount: 1,
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(await client.evaluate(`document.getElementById('default-horn').horning`), true);
    await client.evaluate(`window.dispatchEvent(new PointerEvent('pointercancel'))`);
    const afterCancel = await client.evaluate(`({
      horning: document.getElementById('default-horn').horning,
      loop: window.__hornAudioSources.at(-1)?.loop,
      stopped: window.__hornAudioSources.at(-1)?.__stoppedCalled,
    })`);
    assert.equal(afterCancel.horning, false);
    assert.equal(afterCancel.loop, false);
    assert.equal(afterCancel.stopped, true);
    await client.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: boxes.def.x,
      y: boxes.def.y,
      button: 'left',
      clickCount: 1,
    });

    await client.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: boxes.def.x,
      y: boxes.def.y,
      button: 'left',
      clickCount: 1,
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(await client.evaluate(`document.getElementById('default-horn').horning`), true);
    await client.evaluate(`
      (() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
        document.dispatchEvent(new Event('visibilitychange'));
      })()
    `);
    const afterHidden = await client.evaluate(`({
      horning: document.getElementById('default-horn').horning,
      loop: window.__hornAudioSources.at(-1)?.loop,
      stopped: window.__hornAudioSources.at(-1)?.__stoppedCalled,
    })`);
    assert.equal(afterHidden.horning, false);
    assert.equal(afterHidden.loop, false);
    assert.equal(afterHidden.stopped, true);
    await client.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: boxes.def.x,
      y: boxes.def.y,
      button: 'left',
      clickCount: 1,
    });

    // Right-click must not trigger horning.
    const countBeforeRightClick = await client.evaluate(`window.__hornAudioSources.length`);
    await client.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: boxes.def.x,
      y: boxes.def.y,
      button: 'right',
      clickCount: 1,
    });
    await client.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: boxes.def.x,
      y: boxes.def.y,
      button: 'right',
      clickCount: 1,
    });
    assert.equal(await client.evaluate(`document.getElementById('default-horn').horning`), false);
    assert.equal(await client.evaluate(`window.__hornAudioSources.length`), countBeforeRightClick);

    // 7. Keyboard Spacebar hold & release + focus delegation.
    await client.evaluate(`document.getElementById('default-horn').focus()`);
    const focusInfo = await client.evaluate(`({
      activeHost: document.activeElement === document.getElementById('default-horn'),
      activeShadowButton:
        document.getElementById('default-horn').shadowRoot.activeElement ===
        document.getElementById('default-horn').shadowRoot.getElementById('airhorn'),
    })`);
    assert.equal(focusInfo.activeHost, true);
    assert.equal(focusInfo.activeShadowButton, true);

    await client.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: ' ',
      code: 'Space',
      windowsVirtualKeyCode: 32,
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(
      await client.evaluate(`document.getElementById('default-horn').horning && window.__hornAudioSources.at(-1).loop`),
      true,
    );
    await client.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: ' ',
      code: 'Space',
      windowsVirtualKeyCode: 32,
    });
    const afterKeyUp = await client.evaluate(`({
      horning: document.getElementById('default-horn').horning,
      loop: window.__hornAudioSources.at(-1)?.loop,
    })`);
    assert.equal(afterKeyUp.horning, false);
    assert.equal(afterKeyUp.loop, false);

    // Programmatic click() plays single blast; disabled prevents playback; dynamic src updates audio.
    const countBeforeElClick = await client.evaluate(`window.__hornAudioSources.length`);
    await client.evaluate(`document.getElementById('default-horn').click()`);
    await new Promise((r) => setTimeout(r, 60));
    const clickState = await client.evaluate(`({
      horning: document.getElementById('default-horn').horning,
      sourceCount: window.__hornAudioSources.length,
      loop: window.__hornAudioSources.at(-1)?.loop,
    })`);
    assert.equal(clickState.horning, true);
    assert.equal(clickState.sourceCount, countBeforeElClick + 1);
    assert.equal(clickState.loop, false);

    await client.evaluate(`document.getElementById('default-horn').disabled = true`);
    const disabledCheck = await client.evaluate(`
      (async () => {
        const el = document.getElementById('default-horn');
        const before = window.__hornAudioSources.length;
        const ok = await el.start({ loop: true });
        return {
          ok,
          horning: el.horning,
          sourceCountChanged: window.__hornAudioSources.length !== before,
        };
      })()
    `);
    assert.equal(disabledCheck.ok, false);
    assert.equal(disabledCheck.horning, false);
    assert.equal(disabledCheck.sourceCountChanged, false);
    await client.evaluate(`document.getElementById('default-horn').disabled = false`);

    // 8. Also verify legacy /test/index.html renders cleanly with 0 errors and plays custom yo.mp3.
    diag.stopCollecting();
    const testDiag = await openAndSettle(client, `${baseUrl}/test/index.html`);
    const legacyFixtures = await client.evaluate(`
      (async () => {
        const dimRect = document.getElementById('dimensions').getBoundingClientRect();
        const customBg = getComputedStyle(
          document.getElementById('custom-styled').shadowRoot.querySelector('.horn')
        ).backgroundColor;
        const yo = document.getElementById('yo');
        await yo.start({ loop: true });
        const src = window.__hornAudioSources.at(-1);
        const loopStart = src?.loopStart;
        const loopEnd = src?.loopEnd;
        yo.stop({ immediate: true });
        const jake = document.getElementById('jakehorner');
        const jakeImgs = [...jake.querySelectorAll('img')];
        return {
          dimWidth: Math.round(dimRect.width),
          dimHeight: Math.round(dimRect.height),
          customBg,
          loopStart,
          loopEnd,
          jakeImagesLoaded: jakeImgs.every((img) => img.complete && img.naturalWidth > 0),
        };
      })()
    `);

    assert.equal(legacyFixtures.dimWidth, 200);
    assert.equal(legacyFixtures.dimHeight, 200);
    assert.equal(legacyFixtures.customBg, 'rgb(30, 136, 229)');
    assert.ok(Math.abs(legacyFixtures.loopStart - 0.616) < 0.001);
    assert.ok(Math.abs(legacyFixtures.loopEnd - 1.078) < 0.001);
    assert.equal(legacyFixtures.jakeImagesLoaded, true);

    testDiag.stopCollecting();
    assert.deepEqual(diag.consoleErrors, []);
    assert.deepEqual(diag.pageExceptions, []);
    assert.deepEqual(diag.failedRequests, []);
    assert.deepEqual(testDiag.consoleErrors, []);
    assert.deepEqual(testDiag.pageExceptions, []);
    assert.deepEqual(testDiag.failedRequests, []);
  } finally {
    await chromeSession.dispose();
    await new Promise((resolve) => server.close(resolve));
  }
});
