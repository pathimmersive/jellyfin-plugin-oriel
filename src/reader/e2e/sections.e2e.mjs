// Checks that counting pages never unloads a section the reader is turning
// into, in the browser named by ORIEL_BROWSER: webkit at iPhone size, or
// chromium at desktop size. In the long book, as a user made for the run with
// Pages chosen, the reader opens at Chapter One while the page count lays the
// book out, and so passes over the chapter the reader shows; the reader then
// goes to Chapter Three. A smaller window counts again from Chapter One. The
// check holds that count's load of Chapter One until the reader turns back
// into it, and holds the reader's own load until the count has laid the
// chapter out and let it go, as a slow phone would leave them. Chapter One then
// shows its text, its stylesheet and its image, and the `blob:` URL the reader
// was given still loads. Configured by environment: ORIEL_BASE (server URL
// including any BaseUrl), ORIEL_SERVER_ID, ORIEL_TOKEN (an admin's),
// ORIEL_LONG_ID (the long test EPUB) and ORIEL_BROWSER. Exits non-zero on the
// first failed check.
import { randomUUID } from 'node:crypto'
import { chromium, devices, webkit } from 'playwright'
import { DRESSED, STYLED, paragraph } from './make-long-epub.mjs'
import { until } from './wait.mjs'

const env = name => {
    const value = process.env[name]
    if (!value) {
        console.error(`FAIL: ${name} is not set`)
        process.exit(2)
    }
    return value
}

const base = env('ORIEL_BASE')
const itemId = env('ORIEL_LONG_ID')
const browserName = env('ORIEL_BROWSER')
const setups = {
    webkit: { engine: webkit, context: { ...devices['iPhone 13'] } },
    chromium: { engine: chromium, context: { viewport: { width: 1280, height: 800 } } },
}
const setup = setups[browserName]
if (!setup) {
    console.error(`FAIL: ORIEL_BROWSER is '${browserName}', expected webkit or chromium`)
    process.exit(2)
}

// The chapter held, as a section index, and the one the reader waits in.
const HELD = DRESSED - 1
const AWAY = HELD + 2

const fail = message => { throw new Error(message) }
const pass = message => console.log(`PASS: ${browserName}: ${message}`)
const header = (user, token) => `MediaBrowser Client="oriel-e2e", Device="e2e", DeviceId="oriel-e2e-sections-${user}", Version="1.0.0"${token ? `, Token="${token}"` : ''}`
const call = async (path, authorization, init = {}) => {
    const response = await fetch(`${base}${path}`, { ...init, headers: { Authorization: authorization, 'Content-Type': 'application/json', ...init.headers } })
    const text = await response.text()
    if (!response.ok) fail(`${init.method ?? 'GET'} ${path} returned ${response.status}: ${text}`)
    return text ? JSON.parse(text) : null
}

const progress = page => page.locator('#reading-footer .progress').innerText().then(text => text.trim())
const counted = (page, what) => until(async () => /^\d+\s*\/\s*\d+$/.test(await progress(page)),
    async () => `${what}: the footer still shows '${await progress(page)}', not page / total`, 60_000)

// The section the reader shows, and where the hidden paginator counting pages is, if one is.
const where = page => page.evaluate(() => {
    const view = document.querySelector('foliate-view')
    // The reader's own paginator is in the view's shadow root; the only one in the page is the count's.
    const counter = document.querySelector('foliate-paginator')
    return { shown: view.renderer.getContents()[0]?.index ?? null, counting: counter ? counter.getContents()[0]?.index ?? -1 : null }
})

// What the reader shows of the held chapter: its text, its stylesheet, its image, and whether its URL loads.
const shownHeld = (page, url) => page.evaluate(async ({ held, styled, url }) => {
    const contents = document.querySelector('foliate-view').renderer.getContents()[0]
    // A section whose frame failed to load leaves a document with no window.
    const doc = contents?.index === held && contents.doc?.defaultView ? contents.doc : null
    const image = doc?.querySelector('img')
    const seen = {
        text: doc?.querySelector('p')?.textContent ?? null,
        styled: doc ? doc.defaultView.getComputedStyle(doc.documentElement).getPropertyValue(styled).trim() : null,
        image: image ? image.complete && image.naturalWidth > 0 : null,
    }
    return { ...seen, loads: await fetch(url).then(response => response.ok, () => false) }
}, { held: HELD, styled: STYLED, url })

const admin = header('admin', env('ORIEL_TOKEN'))
const name = `sections-${browserName}`
const password = randomUUID()
const browser = await setup.engine.launch()
let userId = null
let failed = false
try {
    userId = (await call('/Users/New', admin, { method: 'POST', body: JSON.stringify({ Name: name, Password: password }) })).Id
    const { AccessToken: token } = await call('/Users/AuthenticateByName', header(name), { method: 'POST', body: JSON.stringify({ Username: name, Pw: password }) })
    const credentials = JSON.stringify({
        Servers: [{ Id: env('ORIEL_SERVER_ID'), AccessToken: token, UserId: userId, ManualAddress: new URL(base).origin, DateLastAccessed: Date.now() }],
    })
    const context = await browser.newContext(setup.context)
    await context.addInitScript(credentials => {
        localStorage.setItem('jellyfin_credentials', credentials)
        localStorage.setItem('oriel-settings', JSON.stringify({ pageTurn: 'none', progress: 'pages' }))
    }, credentials)
    const page = await context.newPage()
    await page.goto(`${base}/Oriel/?id=${itemId}`)
    await page.waitForSelector('body[data-state="rendered"]', { timeout: 60_000 }).catch(() => fail('the reader did not render the long book'))
    await page.keyboard.press('Escape')

    // The first count passes over Chapter One while the reader shows it.
    if ((await where(page)).shown !== HELD) fail(`the long book opened at section ${(await where(page)).shown}, expected ${HELD}`)
    await counted(page, 'the first count')
    await page.evaluate(index => document.querySelector('foliate-view').goTo(index), AWAY)
    await until(async () => (await where(page)).shown === AWAY, `the reader did not go to section ${AWAY}`)

    // The next two loads of the held chapter, the count's and the reader's, each wait on a gate opened from here.
    await page.evaluate(held => {
        const section = document.querySelector('foliate-view').book.sections[held]
        const load = section.load
        const gates = []
        window.orielGates = gates
        section.load = function (...args) {
            if (gates.length === 2) return load.apply(this, args)
            const gate = { reached: false, url: null }
            gate.opened = new Promise(resolve => { gate.open = resolve })
            gates.push(gate)
            return Promise.resolve(load.apply(this, args)).then(async url => {
                gate.url = url
                gate.reached = true
                await gate.opened
                return url
            })
        }
    }, HELD)
    const gate = (index, what) => until(() => page.evaluate(index => window.orielGates[index]?.reached, index), what, 30_000)
    const open = index => page.evaluate(index => window.orielGates[index].open(), index)

    // A smaller window counts again, from Chapter One.
    const size = page.viewportSize()
    await page.setViewportSize({ width: size.width, height: size.height - 40 })
    await gate(0, 'the second count did not load Chapter One')
    if ((await where(page)).counting === null) fail('Chapter One was loaded, but not by the page count')

    // The reader turns into Chapter One while the count holds it.
    await page.evaluate(index => { void document.querySelector('foliate-view').goTo(index) }, HELD)
    await gate(1, 'the reader did not load Chapter One')
    await open(0)
    await until(async () => {
        const { counting } = await where(page)
        return counting > HELD
    }, 'the page count did not move past Chapter One', 30_000)
    const url = await page.evaluate(() => window.orielGates[1].url)
    await open(1)

    const want = paragraph(DRESSED, 1)
    const shown = await until(async () => {
        const seen = await shownHeld(page, url)
        return seen.text === want && seen.styled === 'yes' && seen.image ? seen : null
    }, async () => `after the count let it go, Chapter One shows ${JSON.stringify(await shownHeld(page, url))}, expected its first paragraph, its stylesheet and its image`)
    if (!shown.loads) fail('the blob: URL the reader was given for Chapter One no longer loads')
    pass('a chapter the reader turns into while the page count holds it shows its text, stylesheet and image, and its URL still loads')
} catch (error) {
    console.error(`FAIL: ${browserName}: ${error.message}`)
    failed = true
} finally {
    await browser.close()
    if (userId) await call(`/Users/${userId}`, admin, { method: 'DELETE' }).catch(error => { console.error(`FAIL: ${error.message}`); failed = true })
}
process.exit(failed ? 1 : 0)
