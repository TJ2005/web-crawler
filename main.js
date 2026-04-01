const { chromium } = require('playwright');
const fs  = require('fs');
const path = require('path');
const crypto = require('crypto');

function sanitizeSegment(s) {
    return s.replace(/[<>:"/\\|?*\x00-\x1F]/g, '-').trim();
}

function canonicalizeUrl(raw) {
    const u = new URL(raw);
    u.hash = '';
    return u.toString();
}

function buildStoragePaths(baseDir, rawUrl, contentType = '') {
    const u = new URL(canonicalizeUrl(rawUrl));
    const host = sanitizeSegment(u.host);
    const pathname = u.pathname === '/' ? '/index' : u.pathname;
    const safePathname = pathname
        .split('/')
        .filter(Boolean)
        .map(sanitizeSegment)
        .join('/');

    const queryHash = u.search
        ? '_' + crypto.createHash('sha1').update(u.search).digest('hex').slice(0, 12)
        : '';

    let ext = '';
    const ct = (contentType || '').toLowerCase();
    if (ct.includes('text/html')) ext = '.html';
    else if (ct.includes('text/css')) ext = '.css';
    else if (ct.includes('javascript')) ext = '.js';
    else if (ct.includes('application/json')) ext = '.json';

    const bodyRel = host + '/' + safePathname + queryHash + ext;
    const metaRel = bodyRel + '.meta.json';

    return {
        bodyPath: path.join(baseDir, bodyRel),
        metaPath: path.join(baseDir, metaRel),
        bodyRel,
        metaRel
    };
}

function toPosixRelative(baseDir, absPath) {
    return path.relative(baseDir, absPath).split(path.sep).join('/');
}

function appendJsonl(filePath, record) {
    fs.appendFileSync(filePath, JSON.stringify(record) + '\n');
}

function createManifestStore(baseDir, startUrl) {
    const manifestDir = path.join(baseDir, '_manifest');
    fs.mkdirSync(manifestDir, { recursive: true });

    return {
        manifestDir,
        startUrl: canonicalizeUrl(startUrl),
        startedAt: new Date().toISOString(),
        finishedAt: null,
        assetsJsonlPath: path.join(manifestDir, 'assets.jsonl'),
        pagesJsonlPath: path.join(manifestDir, 'pages.jsonl'),
        errorsJsonlPath: path.join(manifestDir, 'errors.jsonl'),
        sessionPath: path.join(manifestDir, 'session.json'),
        counters: {
            assetsSaved: 0,
            assetErrors: 0,
            pagesSnapshotted: 0,
            pageErrors: 0,
            uniqueAssetUrls: 0,
            uniquePageUrls: 0
        }
    };
}

function recordAsset(manifest, record) {
    appendJsonl(manifest.assetsJsonlPath, record);
    manifest.counters.assetsSaved += 1;
}

function recordPage(manifest, record) {
    appendJsonl(manifest.pagesJsonlPath, record);
    manifest.counters.pagesSnapshotted += 1;
}

function recordError(manifest, record) {
    appendJsonl(manifest.errorsJsonlPath, {
        ...record,
        at: new Date().toISOString()
    });
}

function finalizeManifest(manifest, endReason) {
    manifest.finishedAt = new Date().toISOString();
    fs.writeFileSync(manifest.sessionPath, JSON.stringify({
        schemaVersion: 1,
        type: 'interactive-crawl-session',
        startUrl: manifest.startUrl,
        startedAt: manifest.startedAt,
        finishedAt: manifest.finishedAt,
        endReason,
        counters: manifest.counters,
        files: {
            assets: '_manifest/assets.jsonl',
            pages: '_manifest/pages.jsonl',
            errors: '_manifest/errors.jsonl'
        }
    }, null, 2));
}

function buildSnapshotPaths(baseDir, rawUrl) {
    const u = new URL(canonicalizeUrl(rawUrl));
    const host = sanitizeSegment(u.host);
    const pathname = u.pathname === '/' ? '/index' : u.pathname;
    const safePathname = pathname
        .split('/')
        .filter(Boolean)
        .map(sanitizeSegment)
        .join('/');
    const queryHash = u.search
        ? '_' + crypto.createHash('sha1').update(u.search).digest('hex').slice(0, 12)
        : '';

    const relPath = '_snapshots/' + host + '/' + safePathname + queryHash + '.html';
    return path.join(baseDir, relPath);
}

async function extractPageStructure(page) {
    return await page.evaluate(() => {
        const toAbs = (value) => {
            if (!value) return '';
            try {
                return new URL(value, document.baseURI).toString();
            } catch {
                return '';
            }
        };

        const links = Array.from(document.querySelectorAll('a[href]'))
            .map((el) => toAbs(el.getAttribute('href')))
            .filter(Boolean);

        const scripts = Array.from(document.querySelectorAll('script[src]'))
            .map((el) => toAbs(el.getAttribute('src')))
            .filter(Boolean);

        const stylesheets = Array.from(document.querySelectorAll('link[rel~="stylesheet"][href]'))
            .map((el) => toAbs(el.getAttribute('href')))
            .filter(Boolean);

        const images = Array.from(document.querySelectorAll('img[src]'))
            .map((el) => toAbs(el.getAttribute('src')))
            .filter(Boolean);

        const canonicalNode = document.querySelector('link[rel="canonical"]');

        return {
            title: document.title || '',
            lang: document.documentElement?.lang || '',
            canonicalHref: canonicalNode ? toAbs(canonicalNode.getAttribute('href')) : '',
            links,
            scripts,
            stylesheets,
            images,
            counts: {
                links: links.length,
                scripts: scripts.length,
                stylesheets: stylesheets.length,
                images: images.length,
                domNodes: document.querySelectorAll('*').length
            }
        };
    });
}

async function saveSnapshot(page, dir, seenSnapshots, trigger, manifest) {
    const currentUrl = page.url();
    if (!/^https?:\/\//i.test(currentUrl)) return;

    const snapshotKey = canonicalizeUrl(currentUrl);
    if (seenSnapshots.has(snapshotKey)) return;
    seenSnapshots.add(snapshotKey);
    manifest.counters.uniquePageUrls += 1;

    const html = await page.content();
    const structure = await extractPageStructure(page);
    const snapshotPath = buildSnapshotPaths(dir, currentUrl);
    const metaPath = snapshotPath + '.meta.json';
    const snapshotRel = toPosixRelative(dir, snapshotPath);
    const metaRel = toPosixRelative(dir, metaPath);

    fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
    fs.writeFileSync(snapshotPath, html, 'utf8');
    fs.writeFileSync(metaPath, JSON.stringify({
        schemaVersion: 1,
        url: snapshotKey,
        capturedAt: new Date().toISOString(),
        trigger,
        htmlRelativePath: snapshotRel,
        structure
    }, null, 2));

    recordPage(manifest, {
        schemaVersion: 1,
        url: snapshotKey,
        capturedAt: new Date().toISOString(),
        trigger,
        htmlRelativePath: snapshotRel,
        metadataRelativePath: metaRel,
        structureSummary: {
            title: structure.title,
            canonicalHref: structure.canonicalHref,
            counts: structure.counts
        }
    });

    console.log('Snapshot:', path.relative(dir, snapshotPath));
}

async function crawlSession(url, dir) {
    const browser = await chromium.launch({
        headless: false,
        args: [
            '--disable-dev-shm-usage',
            '--disable-background-timer-throttling',
            '--disable-renderer-backgrounding'
        ]
    });

    let browserDisconnected = false;
    let expectedShutdown = false;
    const seenResponses = new Set();
    const seenSnapshots = new Set();
    const manifest = createManifestStore(dir, url);

    browser.on('disconnected', () => {
        browserDisconnected = true;
        if (!expectedShutdown) {
            console.error('Browser disconnected unexpectedly.');
        }
    });

    const context = await browser.newContext();

    const attachPageHandlers = (page) => {
        page.on('crash', () => {
            console.error('Page crashed.');
        });

        page.on('response', async (response) => {
            try {
                const resourceUrl = response.url();
                const status = response.status();
                const method = response.request().method();
                const headers = response.headers();
                const contentType = headers['content-type'] || '';

                if (!/^https?:\/\//i.test(resourceUrl)) return;
                if (status >= 300 && status < 400) return;
                if (method === 'OPTIONS' || method === 'HEAD') return;

                const key = method + ' ' + canonicalizeUrl(resourceUrl);
                if (seenResponses.has(key)) return;
                seenResponses.add(key);
                manifest.counters.uniqueAssetUrls += 1;

                const paths = buildStoragePaths(dir, resourceUrl, contentType);
                const buffer = await response.body();

                fs.mkdirSync(path.dirname(paths.bodyPath), { recursive: true });
                fs.writeFileSync(paths.bodyPath, buffer);

                const meta = {
                    url: canonicalizeUrl(resourceUrl),
                    originalUrl: resourceUrl,
                    method,
                    status,
                    headers,
                    contentType,
                    sizeBytes: buffer.length,
                    savedAt: new Date().toISOString(),
                    bodyRelativePath: paths.bodyRel
                };
                fs.writeFileSync(paths.metaPath, JSON.stringify(meta, null, 2));

                let frameUrl = '';
                try {
                    const frame = response.frame();
                    frameUrl = frame ? canonicalizeUrl(frame.url()) : '';
                } catch {
                    frameUrl = '';
                }

                recordAsset(manifest, {
                    schemaVersion: 1,
                    url: canonicalizeUrl(resourceUrl),
                    originalUrl: resourceUrl,
                    method,
                    status,
                    resourceType: response.request().resourceType(),
                    contentType,
                    sizeBytes: buffer.length,
                    frameUrl,
                    requestReferrer: response.request().headers()['referer'] || '',
                    savedAt: meta.savedAt,
                    bodyRelativePath: paths.bodyRel,
                    metadataRelativePath: paths.metaRel
                });

                console.log('Saved:', paths.bodyRel);
            }
            catch (error) {
                manifest.counters.assetErrors += 1;
                recordError(manifest, {
                    type: 'asset-response',
                    message: error.message
                });
                console.error('Error processing response:', error.message);
            }
        });

        page.on('framenavigated', (frame) => {
            if (frame === page.mainFrame()) {
                saveSnapshot(page, dir, seenSnapshots, 'navigation', manifest).catch((error) => {
                    manifest.counters.pageErrors += 1;
                    recordError(manifest, {
                        type: 'snapshot',
                        url: page.url(),
                        message: error.message
                    });
                    console.error('Error saving snapshot:', error.message);
                });
            }
        });
    };

    context.on('page', attachPageHandlers);

    const page = await context.newPage();
    attachPageHandlers(page);

    try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await saveSnapshot(page, dir, seenSnapshots, 'initial', manifest).catch((error) => {
            manifest.counters.pageErrors += 1;
            recordError(manifest, {
                type: 'snapshot',
                url: page.url(),
                message: error.message
            });
        });

        console.log('Interactive capture started. Browse freely in the opened browser.');
        console.log('When finished, return to terminal and press Enter to stop and save.');

        process.stdin.resume();
        process.stdin.setEncoding('utf8');

        const stopByUser = new Promise((resolve) => {
            process.stdin.once('data', () => resolve('user'));
        });

        const stopByBrowser = new Promise((resolve) => {
            browser.once('disconnected', () => resolve('browser'));
        });

        await Promise.race([stopByUser, stopByBrowser]);

        if (browserDisconnected) {
            finalizeManifest(manifest, 'browser-disconnected');
            return 2;
        }

        finalizeManifest(manifest, 'user-stopped');
        return 0;
    } catch (error) {
        recordError(manifest, {
            type: 'session',
            message: error.message
        });
        finalizeManifest(manifest, 'session-error');
        throw error;
    } finally {
        if (browser.isConnected()) {
            expectedShutdown = true;
            await browser.close().catch(() => {});
        }
    }
}


    async function main(url){
        const dir = url
            .replace(/^https?:\/\//, '')   // remove http:// or https://
            .replace(/[<>:"/\\|?*]/g, '-') // remove ALL invalid chars

        if (!fs.existsSync(dir)){
            fs.mkdirSync(dir);
        } 
        else{
            console.log("Directory already exists are you sure you want to continue? (y/n)");
            const answer = await new Promise((resolve) => {
                process.stdin.once('data', (data) => {
                    resolve(data.toString().trim());
                });
            });
            if (answer.toLowerCase() !== 'y') {
                console.log("Exiting...");
                return 0;
            }
            else{
                fs.rmSync(dir,{recursive:true,force:true});
                fs.mkdirSync(dir, { recursive: true });
                console.log("Directory removed, Continuing...");}
            }

        console.log('Starting interactive session...');
        return await crawlSession(url, dir);
    }
const url = process.argv[2];

if (!url) {
    console.log("Usage: node main.js <url>");
    process.exit(1);
}

main(url)
    .then((code) => { process.exitCode = code; })
    .catch((err) => {
        console.error(err);
        process.exitCode = 1;
    });