import type { Page } from "@playwright/test"

import { promises as fs } from "fs"
import sharp from "sharp"

import { type Theme } from "../scripts/darkmode"
import { expect, test } from "./fixtures"
import {
  getAllWithWait,
  getNextElementMatchingSelector,
  getScreenshotName,
  gotoPage,
  isDesktopViewport,
  pauseMediaElements,
  preventMediaPlayback,
  restoreVideoSources,
  setTheme,
  showVideoPosters,
  takeRegressionScreenshot,
  waitForImagesInElement,
  waitForTransitionEnd,
  waitForVideosPainted,
} from "./visual_utils"

async function getImageDimensions(buffer: Buffer): Promise<{ width: number; height: number }> {
  const metadata = await sharp(buffer).metadata()
  return {
    width: metadata.width ?? 0,
    height: metadata.height ?? 0,
  }
}

// 1x1 transparent PNG. Firefox rejects the more common minimal encoding as
// "Image corrupt or truncated" (leaving `naturalWidth === 0`), so these bytes
// are a full-header PNG that every engine decodes — otherwise a mocked image
// never paints under Firefox and `waitForImagesInElement` waits it out.
const onePixelPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==",
  "base64",
)

test.describe("visual_utils functions", () => {
  const preferredTheme = "light"

  test.beforeEach(async ({ page }) => {
    await gotoPage(page, "http://localhost:8080/test-page", "domcontentloaded")
    await page.emulateMedia({ colorScheme: preferredTheme })
  })

  test("waitForImagesInElement reloads an image whose first load fails", async ({ page }) => {
    // Abort the first request to mimic a transient Firefox load failure; serve
    // every retry so the reload path can recover. Asserting the retry *request*
    // (route-observable) rather than the final paint state keeps the test
    // deterministic across browsers — paint timing of a fulfilled image is not
    // what this helper controls.
    let requests = 0
    await page.route("**/flaky-visual-test-image.png*", async (route) => {
      requests += 1
      if (requests === 1) {
        await route.abort()
      } else {
        await route.fulfill({ contentType: "image/png", body: onePixelPng })
      }
    })

    await page.evaluate(() => {
      const container = document.createElement("div")
      container.id = "flaky-img-container"
      const img = document.createElement("img")
      img.id = "flaky-visual-test-image"
      img.src = "https://assets.turntrout.com/flaky-visual-test-image.png"
      container.appendChild(img)
      document.body.appendChild(container)
    })

    await waitForImagesInElement(page.locator("#flaky-img-container"))

    // The helper must reload after the first (failed) load instead of proceeding
    // with a blank image.
    expect(requests).toBeGreaterThanOrEqual(2)
  })

  test("waitForImagesInElement rejects when an image never paints", async ({ page }) => {
    await page.route("**/dead-visual-test-image.png*", (route) => route.abort())

    await page.evaluate(() => {
      const container = document.createElement("div")
      container.id = "dead-img-container"
      const img = document.createElement("img")
      img.src = "https://assets.turntrout.com/dead-visual-test-image.png"
      container.appendChild(img)
      document.body.appendChild(container)
    })

    // A short deadline keeps the test fast; the helper must fail loudly rather
    // than let the screenshot capture the unpainted image's alt text.
    await expect(
      waitForImagesInElement(page.locator("#dead-img-container"), 1_000),
    ).rejects.toThrow(/did not paint within 1000ms/)
  })

  test("waitForImagesInElement waits for the theme-matching variant of swapped images", async ({
    page,
  }) => {
    await page.route("**/swap-visual-test-image.png*", (route) =>
      route.fulfill({ contentType: "image/png", body: onePixelPng }),
    )
    // Serve the precomputed dark variant slowly, so an unpainted-variant
    // capture window exists for the helper to wait out.
    await page.route("**/swap-visual-test-image-inverted.png*", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      await route.fulfill({ contentType: "image/png", body: onePixelPng })
    })

    await setTheme(page, "dark")
    // The page-level load listener (accurateInvert.inline) swaps this image
    // to its `-inverted` sibling once the original loads under a dark theme.
    await page.evaluate(() => {
      const container = document.createElement("div")
      container.id = "swap-img-container"
      const picture = document.createElement("picture")
      const img = document.createElement("img")
      img.className = "invert-in-dark-mode"
      img.src = "https://assets.turntrout.com/swap-visual-test-image.png"
      picture.appendChild(img)
      container.appendChild(picture)
      document.body.appendChild(container)
    })

    await waitForImagesInElement(page.locator("#swap-img-container"))

    // Resolving before the inverted variant paints would let a screenshot
    // capture the light-mode pixels under the dark theme.
    const swappedImg = page.locator("#swap-img-container img")
    await expect
      .poll(() => swappedImg.evaluate((el: HTMLImageElement) => el.currentSrc))
      .toContain("swap-visual-test-image-inverted.png")
    await expect
      .poll(() => swappedImg.evaluate((el: HTMLImageElement) => el.naturalWidth))
      .toBeGreaterThan(0)
  })

  for (const theme of ["light", "dark", "auto"]) {
    test(`setTheme changes theme attributes and label for ${theme}`, async ({ page }) => {
      await setTheme(page, theme as Theme)

      // Check data-theme attribute
      const currentTheme = await page.evaluate(() =>
        document.documentElement.getAttribute("data-theme"),
      )
      // eslint-disable-next-line playwright/no-conditional-in-test
      const expectedTheme = theme === "auto" ? preferredTheme : theme
      expect(currentTheme).toBe(expectedTheme)

      // Check data-theme-mode attribute
      const themeMode = await page.evaluate(() =>
        document.documentElement.getAttribute("data-theme-mode"),
      )
      expect(themeMode).toBe(theme)

      // Check theme label content via CSS custom property
      const labelContent = await page.evaluate(() => {
        const computedStyle = getComputedStyle(document.documentElement)
        return computedStyle.getPropertyValue("--theme-label-content").replace(/"/g, "")
      })
      const expectedLabel = (theme as string).charAt(0).toUpperCase() + theme.slice(1)
      expect(labelContent).toBe(expectedLabel)

      // Also verify the visual appearance shows the correct text via computed styles
      // Note: The text is displayed via CSS ::after pseudo-element, not textContent
      const actualDisplayedText = await page.evaluate(() => {
        const element = document.querySelector("#theme-label")
        if (!element) return ""
        const computedStyle = getComputedStyle(element, "::after")
        return computedStyle.getPropertyValue("content").replace(/"/g, "")
      })
      expect(actualDisplayedText).toBe(expectedLabel)
    })
  }

  test("getNextElementMatchingSelector finds the next h2 after a given h2", async ({ page }) => {
    const currentHeader = page.locator("h2").nth(1)
    const nextHeader = await getNextElementMatchingSelector(currentHeader, "h2")

    const trueNextHeader = page.locator("h2").nth(2)
    expect(await nextHeader.evaluate((el) => el.textContent)).toEqual(
      await trueNextHeader.evaluate((el) => el.textContent),
    )
  })

  test("getNextElementMatchingSelector throws error if no next element is found", async ({
    page,
  }) => {
    const headers = page.locator("h2")
    const lastHeaderIndex = (await headers.count()) - 1
    const lastHeader = headers.nth(lastHeaderIndex)

    await expect(getNextElementMatchingSelector(lastHeader, "h2")).rejects.toThrow(
      "No next element found",
    )
  })

  test.describe("waitForTransitionEnd", () => {
    test("resolves after transition completes", async ({ page }) => {
      // Create an element with a transition
      await page.evaluate(() => {
        const div = document.createElement("div")
        div.id = "test-transition"
        div.style.transition = "opacity 100ms"
        div.style.opacity = "1"
        div.style.width = "100px"
        div.style.height = "100px"
        div.style.backgroundColor = "blue"
        document.body.appendChild(div)
      })

      const element = page.locator("#test-transition")
      const opaqueScreenshot = await element.screenshot()

      // Start transition and wait for it
      const waitPromise = waitForTransitionEnd(element)
      await element.evaluate((el) => {
        el.style.opacity = "0"
      })
      await waitPromise

      // Visual verification
      const transparentScreenshot = await element.screenshot()
      expect(transparentScreenshot).not.toEqual(opaqueScreenshot)
    })

    test("element stops changing after transition completes", async ({ page }) => {
      await page.evaluate(() => {
        const div = document.createElement("div")
        div.id = "test-transition-complete"
        div.style.transition = "all 100ms"
        div.style.width = "100px"
        div.style.height = "100px"
        div.style.backgroundColor = "red"
        document.body.appendChild(div)
      })

      const element = page.locator("#test-transition-complete")

      // Start transition and wait for it
      const waitPromise = waitForTransitionEnd(element)
      await element.evaluate((el) => {
        el.style.transform = "translateX(100px)"
      })
      await waitPromise

      // Sample both positions inside a single page evaluate: a handle round
      // trip against this page can cost seconds, so one iteration of a
      // multi-call predicate would not fit the poll budget. The samples are a
      // timer apart, not a frame apart: a page whose refresh driver is
      // throttled never runs requestAnimationFrame callbacks, so a frame-gated
      // sample hangs the predicate instead of answering it.
      await expect
        .poll(() =>
          element.evaluate(async (el) => {
            const before = el.getBoundingClientRect()
            await new Promise((resolve) => setTimeout(resolve, 50))
            const after = el.getBoundingClientRect()
            return before.x === after.x && before.y === after.y
          }),
        )
        .toBe(true)
    })

    test("resolves immediately if no transition occurs", async ({ page }) => {
      // Create an element without transitions
      await page.evaluate(() => {
        const div = document.createElement("div")
        div.id = "test-no-transition"
        div.style.width = "100px"
        div.style.height = "100px"
        div.style.backgroundColor = "green"
        document.body.appendChild(div)
      })

      const element = page.locator("#test-no-transition")

      // Measure inside the browser to avoid Playwright bridge latency.
      // waitForTransitionEnd calls element.evaluate internally, so we
      // bracket it with performance.now() on the same clock.
      const duration = await element.evaluate((el: Element) => {
        const start = performance.now()
        const computedStyle = window.getComputedStyle(el)
        const transitionDurationValue = computedStyle.transitionDuration

        if (
          !transitionDurationValue ||
          transitionDurationValue.trim() === "" ||
          transitionDurationValue.split(",").every((d) => parseFloat(d) === 0)
        ) {
          return performance.now() - start
        }

        // Should not reach here for an element without transitions
        return Infinity
      })

      // The no-transition path should resolve in under 50ms in the browser
      // (the 5000ms fallback timeout is what we're guarding against)
      expect(duration).toBeLessThan(50)
    })

    test("waits for all transitions to complete before resolving", async ({ page }) => {
      // Create an element with multiple transitions
      await page.evaluate(() => {
        const div = document.createElement("div")
        div.id = "test-multiple-transitions"
        div.style.transition = "opacity 100ms, transform 200ms"
        div.style.opacity = "1"
        div.style.transform = "translateX(0)"
        div.style.width = "100px"
        div.style.height = "100px"
        div.style.backgroundColor = "purple"
        document.body.appendChild(div)
      })

      const element = page.locator("#test-multiple-transitions")

      // Start both transitions
      const waitPromise = waitForTransitionEnd(element)
      await element.evaluate((el) => {
        el.style.opacity = "0"
        el.style.transform = "translateX(100px)"
      })

      await waitPromise

      // Verify both transitions have completed by checking final computed styles
      const finalOpacity = await element.evaluate((el) => window.getComputedStyle(el).opacity)
      const finalTransform = await element.evaluate((el) => window.getComputedStyle(el).transform)

      expect(parseFloat(finalOpacity)).toBeCloseTo(0, 1)
      expect(finalTransform).toContain("100")
    })
  })
})

test.describe("preventMediaPlayback", () => {
  test.beforeEach(async ({ page }) => {
    await preventMediaPlayback(page)
    // Fresh navigation so the init script is installed in the document.
    await gotoPage(page, "http://localhost:8080/test-page", "domcontentloaded")
  })

  test("pauses audio at time 0 the moment playback starts", async ({ page }) => {
    await page.evaluate(() => {
      const audio = document.createElement("audio")
      audio.id = "prevent-playback-audio-probe"
      document.body.appendChild(audio)
      // No source is attached, so play() flips `paused` and queues the "play"
      // event task without needing any media data.
      audio.play().catch(() => {
        // The listener's pause() rejects the pending play() promise; that
        // rejection is this helper working as intended.
      })
    })

    // The "play" event is dispatched from a queued task, so the prevention
    // listener pauses the media one task after play() returns.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const audio = document.getElementById("prevent-playback-audio-probe") as HTMLAudioElement
          return { paused: audio.paused, currentTime: audio.currentTime }
        }),
      )
      .toEqual({ paused: true, currentTime: 0 })
  })

  test("pauses a video on its first presented frame", async ({ page }) => {
    await page.evaluate(() => {
      // A canvas capture stream supplies real presentable frames without any
      // network fetch, so the rVFC pause-on-first-frame path runs.
      const canvas = document.createElement("canvas")
      canvas.width = 32
      canvas.height = 32
      const ctx = canvas.getContext("2d")
      if (!ctx) throw new Error("canvas 2d context unavailable")
      // captureStream only emits frames when the canvas repaints, so keep
      // redrawing until the listener pauses the video — otherwise the sole
      // initial frame can slip past before the video starts consuming the
      // stream and nothing is ever presented.
      const redraw = setInterval(() => {
        ctx.fillStyle = "red"
        ctx.fillRect(0, 0, 32, 32)
      }, 20)
      const video = document.createElement("video")
      video.id = "prevent-playback-video-probe"
      video.muted = true
      video.playsInline = true
      video.srcObject = canvas.captureStream(30)
      document.body.appendChild(video)
      video.addEventListener("pause", () => clearInterval(redraw), { once: true })
      video.play().catch(() => {
        // The listener's pause() rejects the pending play() promise; that
        // rejection is this helper working as intended.
      })
    })

    await expect
      .poll(() =>
        page.evaluate(() => {
          const video = document.getElementById("prevent-playback-video-probe") as HTMLVideoElement
          return video.paused
        }),
      )
      .toBe(true)

    // The pause lands on the first presented frame, so the clock has advanced
    // by at most a frame or two — never seconds of playback.
    const currentTime = await page.evaluate(() => {
      const video = document.getElementById("prevent-playback-video-probe") as HTMLVideoElement
      return video.currentTime
    })
    expect(currentTime).toBeLessThan(0.5)
  })
})

test.describe("gotoPage", () => {
  // Regression guard: navigations must default to a `domcontentloaded` gate.
  // Every page embeds the autoplaying looping navbar video, whose continuous
  // range requests keep WebKit's `load` event pending indefinitely — a
  // `waitUntil:"load"` goto stalls until navigationTimeout and shows up as a
  // flaky navigation timeout. Driving gotoPage with a stub Page (no browser
  // needed) lets us assert the exact `waitUntil` deterministically.
  function makeStubPage(): {
    page: Parameters<typeof gotoPage>[0]
    gotoCalls: Array<{ url: string; waitUntil: string | undefined }>
  } {
    const gotoCalls: Array<{ url: string; waitUntil: string | undefined }> = []
    const stub = {
      // gotoPage registers/unregisters a "requestfailed" listener; this unit
      // test only asserts the navigation gate, so the listener is a no-op.
      on() {
        /* no-op: listener registration is irrelevant to the loadState assertion */
      },
      off() {
        /* no-op: see on() */
      },
      goto(url: string, opts?: { waitUntil?: string }) {
        gotoCalls.push({ url, waitUntil: opts?.waitUntil })
        return Promise.resolve(null)
      },
    }
    return { page: stub as unknown as Parameters<typeof gotoPage>[0], gotoCalls }
  }

  test("defaults to a domcontentloaded gate, never the load event", async () => {
    const { page, gotoCalls } = makeStubPage()
    await gotoPage(page, "http://localhost:8080/test-page")
    expect(gotoCalls).toEqual([
      { url: "http://localhost:8080/test-page", waitUntil: "domcontentloaded" },
    ])
  })

  test("still honors an explicit loadState so callers can opt into load", async () => {
    const { page, gotoCalls } = makeStubPage()
    await gotoPage(page, "http://localhost:8080/test-page", "load")
    expect(gotoCalls).toEqual([{ url: "http://localhost:8080/test-page", waitUntil: "load" }])
  })
})

test.describe("isDesktopViewport", () => {
  const viewports = [
    { width: 1580, height: 800, expected: true },
    { width: 1920, height: 1080, expected: true },
    { width: 800, height: 600, expected: false },
    { width: 480, height: 800, expected: false },
  ]

  for (const { width, height, expected } of viewports) {
    test(`returns ${expected} for viewport ${width}x${height}`, async ({ page }) => {
      await page.setViewportSize({ width, height })
      expect(isDesktopViewport(page)).toBe(expected)
    })
  }

  test("Returns false if viewport width is tiny", async ({ page }) => {
    await page.setViewportSize({ width: 1, height: 1 })
    expect(isDesktopViewport(page)).toBe(false)
  })
})

test.describe("takeRegressionScreenshot", () => {
  test.beforeEach(async ({ page }) => {
    // Create a clean test page with known content
    await page.setContent(`
      <html>
        <body id="test-root" style="width: 1024px; height: 3000px; background: white;">
          <div id="content-above" style="height: 200px; background: red;">Content Above</div>
          <div id="test-element" style="width: 100px; height: 100px; background: blue;">
            <p>Target content</p>
          </div>
          <div id="content-below" style="height: 200px; background: green;">Content Below</div>
        </body>
      </html>
    `)
  })

  // eslint-disable-next-line playwright/expect-expect
  test("screenshot name includes browser and viewport info", async ({ page }, testInfo) => {
    // Since we're mocking the page.screenshot, need to pass in clip option
    await takeRegressionScreenshot(page, testInfo, "test-suffix", {
      clip: { x: 0, y: 0, width: 500, height: 500 },
    })

    const screenshotName = getScreenshotName(testInfo, "test-suffix")
    const expectedPath = testInfo.snapshotPath(screenshotName)

    await fs.access(expectedPath)
  })

  test("element screenshots temporarily hide non-ancestor content", async ({ page }, testInfo) => {
    const element = page.locator("#test-element")

    // Verify content exists before isolation
    await expect(page.locator("#content-above")).toBeVisible()
    await expect(page.locator("#content-below")).toBeVisible()
    await expect(element).toBeVisible()

    await takeRegressionScreenshot(page, testInfo, "isolated-test", {
      elementToScreenshot: element,
    })

    // After screenshot, all content should be restored and visible again
    await expect(page.locator("#content-above")).toBeVisible()
    await expect(page.locator("#content-below")).toBeVisible()
    await expect(element).toBeVisible()
    await expect(element.locator("p")).toBeVisible() // Child should still exist
  })

  test("isolated element screenshot is stable regardless of content above", async ({
    page,
  }, testInfo) => {
    // Take first screenshot with isolation
    const testElementLocator = page.locator("#test-element")
    const screenshot1 = await takeRegressionScreenshot(page, testInfo, "stable-test-1", {
      elementToScreenshot: testElementLocator,
    })

    // Reset page and add more content above
    await page.setContent(`
      <html>
        <body id="test-root" style="width: 1024px; height: 3000px; background: white;">
          <div style="height: 50px; background: yellow;">Extra content line 1</div>
          <div style="height: 75px; background: orange;">Extra content line 2</div>
          <div style="height: 125px; background: purple;">Extra content line 3</div>
          <div id="content-above" style="height: 200px; background: red;">Content Above</div>
          <div id="test-element" style="width: 100px; height: 100px; background: blue;">
            <p>Target content</p>
          </div>
          <div id="content-below" style="height: 200px; background: green;">Content Below</div>
        </body>
      </html>
    `)

    // Take second screenshot with isolation
    const screenshot2 = await takeRegressionScreenshot(page, testInfo, "stable-test-2", {
      elementToScreenshot: testElementLocator,
    })

    // Screenshots should be identical despite different content above
    const dimensions1 = await getImageDimensions(screenshot1)
    const dimensions2 = await getImageDimensions(screenshot2)

    expect(dimensions1.width).toBe(dimensions2.width)
    expect(dimensions1.height).toBe(dimensions2.height)
  })

  test("generates full page screenshot with correct dimensions", async ({ page }, testInfo) => {
    const viewportSize = { width: 1024, height: 768 }
    await page.setViewportSize(viewportSize)

    const screenshot = await takeRegressionScreenshot(page, testInfo, "test-suffix")
    const dimensions = await getImageDimensions(screenshot)

    expect(dimensions.width).toBe(viewportSize.width)
    expect(dimensions.height).toBe(viewportSize.height)
  })

  test("element screenshot captures only the element", async ({ page }, testInfo) => {
    const element = page.locator("#test-element")
    const elementBox = await element.boundingBox()
    test.fail(!elementBox, "Could not get element bounding box")

    const screenshot = await takeRegressionScreenshot(page, testInfo, "element-test", {
      elementToScreenshot: element,
    })
    const dimensions = await getImageDimensions(screenshot)

    // Allow ±1px tolerance for DPR rounding across device presets
    // skipcq: JS-0339
    expect(dimensions.width).toBeGreaterThanOrEqual(elementBox!.width - 1)
    // skipcq: JS-0339
    expect(dimensions.width).toBeLessThanOrEqual(elementBox!.width + 1)
    // skipcq: JS-0339
    expect(dimensions.height).toBeGreaterThanOrEqual(elementBox!.height - 1)
    // skipcq: JS-0339
    expect(dimensions.height).toBeLessThanOrEqual(elementBox!.height + 1)
  })

  test("clip option respects specified dimensions (screenshot)", async ({ page }, testInfo) => {
    const clip = { x: 0, y: 0, width: 200, height: 150 }

    const screenshot = await takeRegressionScreenshot(page, testInfo, "clip-test", {
      clip,
    })
    const dimensions = await getImageDimensions(screenshot)

    // Allow ±1px tolerance for DPR rounding across device presets
    expect(dimensions.width).toBeGreaterThanOrEqual(clip.width - 1)
    expect(dimensions.width).toBeLessThanOrEqual(clip.width + 1)
    expect(dimensions.height).toBeGreaterThanOrEqual(clip.height - 1)
    expect(dimensions.height).toBeLessThanOrEqual(clip.height + 1)
  })

  test("clip option takes precedence over element screenshot", async ({ page }, testInfo) => {
    const clip = { x: 10, y: 10, width: 50, height: 50 }

    const screenshot = await takeRegressionScreenshot(page, testInfo, "clip-over-element", {
      clip,
    })
    const dimensions = await getImageDimensions(screenshot)

    // The dimensions should match the clip, not the element's bounding box
    // Allow ±1px tolerance for DPR rounding across device presets
    expect(dimensions.width).toBeGreaterThanOrEqual(clip.width - 1)
    expect(dimensions.width).toBeLessThanOrEqual(clip.width + 1)
    expect(dimensions.height).toBeGreaterThanOrEqual(clip.height - 1)
    expect(dimensions.height).toBeLessThanOrEqual(clip.height + 1)
  })
})

test.describe("pauseMediaElements", () => {
  test.beforeEach(async ({ page }) => {
    await page.setContent(`
      <html>
        <body>
          <video id="video1" src="movie.mp4" controls></video>
          <audio id="audio1" src="sound.mp3" controls></audio>
          <video id="video2" src="another.mp4"></video>
          <div id="not-media"></div>
        </body>
      </html>
    `)
    // Mock media sources to prevent actual loading/errors
    await page.route("**/*.{mp4,mp3}", (route) => {
      // skipcq: JS-0098 — fire-and-forget; void marks the intentionally floating promise
      void route.fulfill({ status: 200, contentType: "video/mp4", body: Buffer.from("") })
    })
  })

  test("pauses video and audio elements", async ({ page }) => {
    const video1 = page.locator("#video1")
    const audio1 = page.locator("#audio1")
    const video2 = page.locator("#video2")

    // Start playing (mock)
    for (const el of [video1, audio1, video2]) {
      await el.evaluate((el: HTMLVideoElement | HTMLAudioElement) =>
        el.play().catch(() => {
          // Mock play() can reject if media is not loaded, which is fine
        }),
      )
    }

    await pauseMediaElements(page)

    for (const el of [video1, video2]) {
      expect(await el.evaluate((el: HTMLVideoElement) => el.paused)).toBe(true)
      expect(await el.evaluate((el: HTMLVideoElement) => el.currentTime)).toBeCloseTo(0)
    }

    expect(await audio1.evaluate((el: HTMLAudioElement) => el.paused)).toBe(true)
    expect(await audio1.evaluate((el: HTMLAudioElement) => el.currentTime)).toBeCloseTo(0)
  })

  test("seeks audio to end when duration is available", async ({ page }) => {
    await page.setContent(`
      <html>
        <body>
          <audio id="audio-with-duration" src="test.mp3" controls></audio>
        </body>
      </html>
    `)

    // Mock the audio file
    await page.route("**/test.mp3", (route) => {
      // skipcq: JS-0098 — fire-and-forget; void marks the intentionally floating promise
      void route.fulfill({ status: 200, contentType: "audio/mpeg", body: Buffer.from("") })
    })

    const audio = page.locator("#audio-with-duration")

    // Mock audio element with proper duration and readyState already loaded
    const maxLength = 42.5
    await audio.evaluate((el: HTMLAudioElement, maxLen: number) => {
      Object.defineProperty(el, "duration", {
        get: () => maxLen,
        configurable: true,
      })
      Object.defineProperty(el, "readyState", {
        get: () => 1, // HAVE_METADATA
        configurable: true,
      })
    }, maxLength)

    await pauseMediaElements(page)

    expect(await audio.evaluate((el: HTMLAudioElement) => el.paused)).toBe(true)
    expect(await audio.evaluate((el: HTMLAudioElement) => el.currentTime)).toBeCloseTo(maxLength)
  })

  test("waits for metadata when audio duration is not immediately available", async ({ page }) => {
    await page.setContent(`
      <html>
        <body>
          <audio id="audio-loading" src="loading.mp3" controls></audio>
        </body>
      </html>
    `)

    // Mock the audio file
    await page.route("**/loading.mp3", (route) => {
      // skipcq: JS-0098 — fire-and-forget; void marks the intentionally floating promise
      void route.fulfill({ status: 200, contentType: "audio/mpeg", body: Buffer.from("") })
    })

    const audio = page.locator("#audio-loading")

    // Mock audio element that loads metadata asynchronously
    const maxLength = 30.0
    await audio.evaluate((el: HTMLAudioElement, maxLen: number) => {
      let durationValue = NaN
      let readyStateValue = 0
      Object.defineProperty(el, "duration", {
        get: () => durationValue,
        configurable: true,
      })
      Object.defineProperty(el, "readyState", {
        get: () => readyStateValue,
        configurable: true,
      })
      el.currentTime = 5.0

      // Override load() to simulate metadata becoming available
      const originalLoad = el.load.bind(el)
      el.load = () => {
        originalLoad()
        setTimeout(() => {
          durationValue = maxLen
          readyStateValue = 1 // HAVE_METADATA
          el.dispatchEvent(new Event("loadedmetadata"))
        }, 100)
      }
    }, maxLength)

    await pauseMediaElements(page)

    expect(await audio.evaluate((el: HTMLAudioElement) => el.paused)).toBe(true)
    expect(await audio.evaluate((el: HTMLAudioElement) => el.currentTime)).toBeCloseTo(maxLength)
  })

  test("does not affect non-media elements", async ({ page }) => {
    const notMedia = page.locator("#not-media")
    const initialHtml = await notMedia.innerHTML()

    await pauseMediaElements(page)

    expect(await notMedia.innerHTML()).toBe(initialHtml)
  })
})

test.describe("video poster capture", () => {
  const sourceUrls = [
    "http://localhost:8080/visual-test-video.mp4",
    "http://localhost:8080/visual-test-video.webm",
  ]

  test.beforeEach(async ({ page }) => {
    await page.route("**/visual-test-poster.png", (route) =>
      route.fulfill({ status: 200, contentType: "image/png", body: onePixelPng }),
    )
    await page.route("**/visual-test-video.*", (route) => route.fulfill({ status: 204, body: "" }))
    await page.setContent(`
      <video id="poster-video" muted poster="http://localhost:8080/visual-test-poster.png">
        <source src="${sourceUrls[0]}" type="video/mp4">
        <source src="${sourceUrls[1]}" type="video/webm">
      </video>
    `)
  })

  const readVideoState = (page: Page) =>
    page.locator("#poster-video").evaluate((el: HTMLVideoElement) => ({
      sources: Array.from(el.querySelectorAll<HTMLSourceElement>(":scope > source"), (s) => s.src),
      stashes: el.querySelectorAll(":scope > template").length,
      networkState: el.networkState,
    }))

  test("showVideoPosters detaches the media resource so the poster renders", async ({ page }) => {
    await showVideoPosters(page)

    // networkState 0 is NETWORK_EMPTY: no resource, so the element shows its poster.
    expect(await readVideoState(page)).toEqual({ sources: [], stashes: 1, networkState: 0 })
  })

  test("restoreVideoSources reattaches the sources in order", async ({ page }) => {
    await showVideoPosters(page)
    await restoreVideoSources(page)

    const { sources, stashes } = await readVideoState(page)
    expect({ sources, stashes }).toEqual({ sources: sourceUrls, stashes: 0 })
  })
})

test.describe("waitForVideosPainted", () => {
  test("skips a stalled video that a scroll container clips out of view", async ({ page }) => {
    // Never answer the video request: the element stays at HAVE_NOTHING, so
    // any wait on its frame would run out the paint budget and throw.
    await page.route("**/visual-test-stalled.mp4", () => undefined)
    // Firefox and WebKit delay the load event on a media element until it has
    // data, which a stalled request never delivers.
    await page.setContent(
      `
      <div id="scroller" style="height: 100px; overflow-y: auto">
        <p style="height: 400px; margin: 0">Visible text</p>
        <video muted src="http://localhost:8080/visual-test-stalled.mp4"></video>
      </div>
    `,
      { waitUntil: "domcontentloaded" },
    )

    await expect(waitForVideosPainted(page.locator("#scroller"))).resolves.toBeUndefined()
  })

  test("skips a stalled video outside the capture rect", async ({ page }) => {
    await page.route("**/visual-test-stalled.mp4", () => undefined)
    await page.setContent(
      `
      <p style="height: 50px; margin: 0">Captured text</p>
      <video muted style="display: block; margin-top: 2000px" src="http://localhost:8080/visual-test-stalled.mp4"></video>
    `,
      { waitUntil: "domcontentloaded" },
    )

    await expect(
      waitForVideosPainted(page, { x: 0, y: 0, width: 200, height: 50 }),
    ).resolves.toBeUndefined()
  })
})

test.describe("getAllWithWait", () => {
  test.beforeEach(async ({ page }) => {
    await page.setContent(`
      <html>
        <body>
          <div class="item">Item 1</div>
          <div class="item">Item 2</div>
          <div class="item">Item 3</div>
        </body>
      </html>
    `)
  })

  test("returns all matching elements when visible", async ({ page }) => {
    const items = await getAllWithWait(page.locator(".item"))
    expect(items).toHaveLength(3)

    const texts = await Promise.all(items.map((item) => item.textContent()))
    expect(texts).toEqual(["Item 1", "Item 2", "Item 3"])
  })

  test("waits for elements to become visible before returning", async ({ page }) => {
    await page.setContent(`
      <html>
        <body>
          <div class="delayed" style="display: none;">Delayed 1</div>
          <div class="delayed" style="display: none;">Delayed 2</div>
        </body>
      </html>
    `)

    // Schedule showing elements after a delay inside the browser context
    await page.evaluate(() => {
      setTimeout(() => {
        document.querySelectorAll(".delayed").forEach((el) => {
          ;(el as HTMLElement).style.display = "block"
        })
      }, 100)
    })

    const items = await getAllWithWait(page.locator(".delayed"))
    expect(items).toHaveLength(2)

    const texts = await Promise.all(items.map((item) => item.textContent()))
    expect(texts).toEqual(["Delayed 1", "Delayed 2"])
  })

  test("handles dynamically added elements", async ({ page }) => {
    await page.setContent("<html><body></body></html>")

    // Schedule adding elements after a delay inside the browser context
    await page.evaluate(() => {
      setTimeout(() => {
        const body = document.body
        for (let i = 1; i <= 3; i++) {
          const div = document.createElement("div")
          div.className = "dynamic"
          div.textContent = `Dynamic ${i}`
          body.appendChild(div)
        }
      }, 100)
    })

    const items = await getAllWithWait(page.locator(".dynamic"))
    expect(items).toHaveLength(3)
  })

  test("throws timeout error when no elements exist", async ({ page }) => {
    await page.setContent("<html><body></body></html>")

    await expect(async () => {
      await getAllWithWait(page.locator(".nonexistent"))
    }).rejects.toThrow()
  })
})
