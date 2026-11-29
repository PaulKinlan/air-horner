# Air Horner (`<air-horner>`)

A zero-dependency native Custom Element v1 (`HTMLElement` + Shadow DOM ES module) that renders an interactive air horn powered by the Web Audio API.

```html
<script type="module" src="./air-horner.js"></script>
<air-horner></air-horner>
```

## Installation & Usage

### Direct Browser ESM

Serve the module alongside `sounds/airhorn.mp3` (default audio asset resolved relative to `air-horner.js`) and import it as an ES module:

```html
<script type="module" src="./air-horner.js"></script>
<air-horner label="Stadium air horn"></air-horner>
```

Or import from another module (auto-defines `<air-horner>`):

```js
import './air-horner.js';
// Or import the class / helper explicitly:
import { AirHorner, Horn, DEFAULT_SOUND_URL } from './air-horner.js';
```

### Interaction & Loop Safety

- **Pointer / Touch**: Press and hold to loop continuously; releasing (`pointerup` / `mouseup` / `touchend`), dragging off the element or window (`pointerleave` / `mouseleave`), cancelling (`pointercancel`), losing focus (`blur`), or switching tabs (`visibilitychange`) stops the Web Audio loop cleanly so audio never gets stuck.
- **Keyboard**: Focus the element (`Tab`) and hold `Space` or `Enter` to loop; release to stop.
- **Accessibility**: Uses a native `<button part="button">` inside Shadow DOM (`delegatesFocus: true`) with `aria-pressed`, `aria-label` (via `label`), `:focus-visible` indicator, `@media (prefers-reduced-motion: reduce)`, and `@media (forced-colors: active)`.

## Sizing

`:host` defaults to `display: inline-block` at `100px × 100px`. Override dimensions with standard CSS or `--air-horner-size` / `--air-horner-width` / `--air-horner-height`:

```html
<style>
  air-horner.large {
    width: 200px;
    height: 200px;
  }

  air-horner.token-sized {
    --air-horner-size: 150px;
  }
</style>

<air-horner class="large"></air-horner>
<air-horner class="token-sized"></air-horner>
```

## Styling (`CSS Custom Properties` & `::part()`)

`<air-horner>` exposes both CSS custom properties for quick theming and Shadow DOM `::part(...)` hooks for full control over every visual layer.

### CSS Custom Properties

| Custom Property | Default | Description |
| :--- | :--- | :--- |
| `--air-horner-size` | `100px` | Shorthand width and height |
| `--air-horner-width` | `var(--air-horner-size, 100px)` | Element width |
| `--air-horner-height` | `var(--air-horner-size, 100px)` | Element height |
| `--air-horner-outer-color` | `#f44336` | Outer horn ring color (also falls back to `--air-horner-color`) |
| `--air-horner-inner-color` | `#b71c1c` | Inner cone color |
| `--air-horner-center-color` | `rgb(0 0 0 / 0.9)` | Center throat color |
| `--air-horner-border-radius` | `50%` | Border radius applied to horn layers & focus ring |
| `--air-horner-border` | `none` | Border on the outer horn layer |
| `--air-horner-shadow` | `0 2px 2px 0 rgb(0 0 0 / 0.85)` | Resting box shadow |
| `--air-horner-active-shadow` | `0 0 0 4px rgb(21 101 192 / 0.35)` | Box shadow while horning |
| `--air-horner-inner-size` | `80%` | Inner ring diameter relative to outer ring |
| `--air-horner-center-size` | `20%` | Center cap diameter relative to inner ring |
| `--air-horner-focus-color` | `#1565c0` | `:focus-visible` outline color |
| `--air-horner-focus-offset` | `4px` | `:focus-visible` outline offset |
| `--air-horner-animation-duration` | `45ms` | Outer/inner vibration animation duration |
| `--air-horner-center-animation-duration` | `55ms` | Center cap vibration animation duration |

Example using CSS custom properties:

```css
air-horner.ocean {
  --air-horner-size: 132px;
  --air-horner-outer-color: #0284c7;
  --air-horner-inner-color: #0369a1;
  --air-horner-center-color: #082f49;
  --air-horner-border-radius: 26%;
  --air-horner-active-shadow: 0 0 0 6px rgb(2 132 199 / 0.35);
}
```

### CSS Shadow Parts & State Selectors

| Part / Selector | Element / Meaning |
| :--- | :--- |
| `::part(button)` | Inner `<button>` element |
| `::part(horn)` | Outer horn ring (also receives `horning` part token while playing) |
| `::part(inner)` | Middle horn ring |
| `::part(center)` | Center horn throat |
| `:state(horning)` / `.horning` | Active state on `<air-horner>` while sounding |

Example using `::part()` and `:state(horning)`:

```css
air-horner.gold::part(horn) {
  background: radial-gradient(circle at 35% 30%, #fde047, #eab308 70%, #a16207);
  border: 3px solid #713f12;
}

air-horner.gold::part(inner) {
  background: radial-gradient(circle, #ca8a04, #854d0e);
}

air-horner.gold::part(center) {
  background-color: #422006;
}

air-horner.gold:state(horning)::part(horn) {
  filter: brightness(1.08);
}
```

### Custom Slotted Graphics

Provide custom light-DOM markup inside `<air-horner>` to replace the default horn graphic via `<slot>`. When active, the `.horning` class and `:state(horning)` state are applied to `<air-horner>`.

```html
<style>
  #jakehorner {
    width: 206px;
    height: 264px;
  }

  #jakehorner .head {
    position: relative;
    width: 206px;
    height: 264px;
  }

  #jakehorner .face,
  #jakehorner .mouth {
    position: absolute;
    inset: 0;
  }

  @keyframes jaking {
    0% { transform: translateY(8px); }
    100% { transform: translateY(12px); }
  }

  #jakehorner.horning .mouth {
    animation: jaking 60ms infinite alternate;
  }
</style>

<air-horner
  id="jakehorner"
  src="test/sounds/yo.mp3"
  loopStart="0.616"
  loopEnd="1.078"
  label="Jake air horn"
>
  <div class="head">
    <img class="face" src="test/images/jakehead.png" alt="">
    <img class="mouth" src="test/images/jakemouth.png" alt="">
  </div>
</air-horner>
```

## JavaScript API

### Attributes & Properties

- `src`: URL of the audio file to play (defaults to `./sounds/airhorn.mp3` relative to `air-horner.js`).
- `loopStart` (`loopstart` / `loop-start`): Loop start offset in seconds (defaults to `0.24` for the built-in air horn sound, or `0` for custom `src`).
- `loopEnd` (`loopend` / `loop-end`): Loop end offset in seconds (defaults to `0.34` for the built-in air horn sound, or buffer duration for custom `src`).
- `label`: Accessible label forwarded to the internal button's `aria-label` (defaults to `"Air horn"`).
- `disabled`: Boolean attribute/property disabling interaction and playback.
- `horning` *(read-only property)*: `true` while the element is actively sounding.

### Methods & Events

- `element.start(options?)`: Starts playback (`{ loop: false }` by default; pass `{ loop: true }` to loop until `stop()`). Returns a `Promise<boolean>`.
- `element.stop(options?)`: Stops looping cleanly (`{ immediate: false }` allows the natural release tail to finish; `{ immediate: true }` stops audio output immediately).
- Events: `hornstart`, `hornstop`, and `hornerror` (`CustomEvent` with `{ bubbles: true, composed: true }`).

## Local Development & Testing

Requires Node.js >= 20 (zero npm dependencies):

```sh
# Start local dev/demo server (http://127.0.0.1:8080/)
npm start

# Run syntax checks
npm run check

# Run Node unit tests + headless Google Chrome CDP browser integration tests
npm test
```
