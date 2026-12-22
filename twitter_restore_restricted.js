// ==UserScript==
// @name         Twitter Restore Geo-Restricted Tweets
// @namespace    https://github.com/llyyr/twitter_restore_restricted
// @downloadURL  https://github.com/llyyr/twitter_restore_restricted/raw/master/twitter_restore_restricted.js
// @updateURL    https://github.com/llyyr/twitter_restore_restricted/raw/master/twitter_restore_restricted.js
// @version      0.1.3
// @author       llyyr
// @description  Restore tweets that are restricted due to local regulations using alternate services.
// @include      https://x.com/*
// @include      https://twitter.com/*
// @include      https://mobile.twitter.com/*
// @connect      api.fxtwitter.com
// @connect      api.vxtwitter.com
// @run-at       document-end
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @license      MIT
// ==/UserScript==

/*
0.1.3
    Use the retweeted tweet's id, instead of the retweeter

0.1.2
    Handle failures on providers better

0.1.1
    Update for new Twitter layout.

0.1.0 - 09-11-2026
    Initial version.
*/


(() => {
    'use strict';

    const MESSAGE = 'Due to local regulations, this content is restricted on X.';
    const page = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
    const states = new Map(), cache = new Map(), dirty = new Set(), queue = [];

    const providers = [
        { name: 'FxTwitter', url: id => `https://api.fxtwitter.com/status/${id}` },
        { name: 'VxTwitter', url: id => `https://api.vxtwitter.com/Twitter/status/${id}` }
    ];

    let active = 0, scheduled = false;

    const numeric = value =>
        /^\d{5,}$/.test(String(value || '')) ? String(value) : null;

    const entryID = value =>
        String(value || '').match(/^tweet-(\d{5,})(?:-|$)/)?.[1];

    function propsID(root) {
        const todo = [[root, false]], seen = new Set();

        for (let i = 0; i < todo.length && i < 60; i++) {
            const [v, isTweet] = todo[i];

            if (!v || typeof v !== 'object' || Array.isArray(v) || seen.has(v)) continue;
            seen.add(v);

            const id = entryID(v.entryId) || entryID(v.entry_id) || entryID(v.itemId) ||
                numeric(v.tweetId) || numeric(v.tweet_id) ||
                ((isTweet || v.__typename === 'Tweet') &&
                    (numeric(v.rest_id) || numeric(v.id_str)));

            if (id) return id;

            for (const key of [
                'item', 'entry', 'content', 'itemContent',
                'tweet_results', 'tweetResult', 'result', 'tweet', 'data'
            ]) {
                if (v[key]) todo.push([v[key], isTweet || /tweet/i.test(key)]);
            }
        }

        return null;
    }

    function getID(row) {
        try {
            const descriptors = page.Object.getOwnPropertyDescriptors(
                row.wrappedJSObject || row
            );

            for (const [key, descriptor] of Object.entries(descriptors)) {
                if (key.startsWith('__reactProps$')) {
                    const id = propsID(descriptor.value);
                    if (id) return id;
                }

                if (!key.startsWith('__reactFiber$')) continue;

                let fiber = descriptor.value;

                for (
                    let depth = 0;
                    fiber && depth < 25;
                    depth++, fiber = fiber.return
                ) {
                    const id = entryID(fiber.key) || propsID(fiber.memoizedProps);
                    if (id) return id;
                }
            }
        } catch {}

        const time = [...row.querySelectorAll('time')]
            .find(n => !n.closest('[data-restored-tweet]'));

        return time?.closest('a[href]')?.getAttribute('href')
            ?.match(/\/status\/(\d{5,})(?:[/?#]|$)/)?.[1] || null;
    }

    function normalize(data) {
        const outer = data?.tweet || data;
        const t = outer?.retweet && typeof outer.retweet === 'object'
            ? outer.retweet : outer;

        if (typeof t?.text !== 'string')
            throw Error('Tweet unavailable');

        const a = t.author || {};
        const repostedBy = outer.reposted_by || (t !== outer ? {
            name: outer.author?.name || outer.user_name,
            screen_name: outer.author?.screen_name || outer.user_screen_name
        } : null);

        return {
            id: numeric(t.id || t.tweetID),
            repostedBy,
            text: t.text,
            author: a.screen_name || t.user_screen_name,
            name: a.name || t.user_name,
            avatar: a.avatar_url || t.user_profile_image_url,
            verified: (a.verified ?? t.user_verified) === true,
            createdAt: t.created_at || t.created_timestamp || t.date || t.date_epoch,
            stats: {
                replies: t.replies,
                retweets: t.retweets,
                likes: t.likes,
                views: t.views
            },
            media: t.media?.all || (t.media_extended?.length
                ? t.media_extended
                : (t.mediaURLs || []).map(url => ({
                    url,
                    type: /\.(mp4|webm)(?:[?#]|$)/i.test(url)
                        ? 'video' : 'image'
                })))
        };
    }

    function request(url) {
        return new Promise((resolve, reject) => GM_xmlhttpRequest({
            method: 'GET',
            url,
            anonymous: true,
            timeout: 15000,

            onload(response) {
                try {
                    if (response.status !== 200) {
                        const error = Error(`HTTP ${response.status}`);
                        error.status = response.status;

                        const retry = response.responseHeaders
                            ?.match(/^retry-after:\s*([^\r\n]+)/im)?.[1]?.trim();

                        error.retryAfter = !retry ? 0
                            : /^\d+$/.test(retry) ? Number(retry) * 1000
                            : Math.max(0, Date.parse(retry) - Date.now()) || 0;

                        throw error;
                    }

                    resolve(normalize(JSON.parse(response.responseText)));
                } catch (error) {
                    reject(error);
                }
            },

            onerror: () => reject(Error('Network error')),
            ontimeout: () => reject(Error('Request timed out'))
        }));
    }

    async function tryProviders(id) {
        const available = providers.filter(p => !(p.until > Date.now()));
        const failures = [];

        if (Math.random() < 0.5) available.reverse();

        for (const provider of available) {
            try {
                const tweet = await request(provider.url(id));

                if (!tweet.text && !tweet.media.length)
                    throw Error('Empty tweet');

                return tweet;
            } catch (error) {
                failures.push(`${provider.name}: ${error.message}`);
                console.debug(
                    `[Restricted tweets] ${provider.name}:`,
                    error.message
                );

                if (
                    [401, 403, 429].includes(error.status) ||
                    error.status >= 500 ||
                    (!error.status &&
                        /Network|timed out|JSON|Unexpected/i.test(error.message))
                ) {
                    provider.until = Date.now() + Math.max(
                        error.status === 403 ? 300000 : 60000,
                        error.retryAfter || 0
                    );
                }
            }
        }

        throw Error(
            failures.join('; ') ||
            'Alternate services are temporarily paused'
        );
    }

    function pump() {
        while (active < 2 && queue.length) {
            const { id, resolve, reject } = queue.shift();
            active++;

            tryProviders(id).then(resolve, reject).finally(() => {
                active--;
                pump();
            });
        }
    }

    function fetchTweet(id) {
        if (cache.has(id)) return cache.get(id);

        const promise = new Promise((resolve, reject) =>
            queue.push({ id, resolve, reject })
        );

        cache.set(id, promise);

        promise.catch(() => setTimeout(() => {
            if (cache.get(id) === promise) cache.delete(id);
        }, 60000));

        pump();
        return promise;
    }

    function safeURL(value) {
        try {
            const url = new URL(value);
            return url.protocol === 'https:' ? url.href : null;
        } catch {
            return null;
        }
    }

    const LINK =
        'rounded-xs disabled:cursor-not-allowed disabled:opacity-70 x-link hover:underline max-w-full';

    const CARD =
        'relative isolate outline-focus transition-colors before:pointer-events-none before:absolute before:inset-0 before:-z-1 before:bg-hover-subtle motion-safe:before:transition-opacity focus-visible:outline-2 focus-visible:-outline-offset-2 px-horizontal py-vertical [--media-overhang-end:var(--spacing-horizontal)] [--media-overhang-start:var(--spacing-horizontal)] border-b border-divider before:opacity-0 motion-safe:before:duration-500 motion-safe:before:ease-in-out group/entry cursor-pointer hover:bg-hover-faint';

    const MORE =
        "group x-button transition-colors h-8 text-subtext1 [&_svg:not([class*='size-'])]:size-4 hover:bg-btn-ghost-hover aria-expanded:bg-btn-ghost-hover active:bg-btn-ghost-pressed w-8 min-w-8 px-0 [&_svg]:transition-transform [&_svg]:duration-200 group-hover:[&_svg]:scale-110 text-tertiary hover:text-primary -my-2 shrink-0";

    const MEDIA =
        'relative overflow-hidden after:pointer-events-none after:absolute after:inset-0 after:z-10 after:rounded-[inherit] after:border after:border-normal after:[corner-shape:inherit] rounded-md';

    function el(tag, classes = '', children = [], attrs = {}) {
        const node = document.createElement(tag);
        node.className = classes;
        node.append(...[children].flat().filter(child =>
            child !== null && child !== undefined
        ));

        for (const [key, value] of Object.entries(attrs)) {
            if (value !== null && value !== undefined) {
                node.setAttribute(key, String(value));
            }
        }

        return node;
    }

    const link = (text, href, classes = LINK) =>
        el('a', classes, text, { href });

    function icon(name) {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');

        for (const [key, value] of Object.entries({
            viewBox: '0 0 24 24',
            width: '1em',
            height: '1em',
            fill: 'currentColor',
            'aria-hidden': 'true'
        })) {
            svg.setAttribute(key, value);
        }

        const use = document.createElementNS(svg.namespaceURI, 'use');
        use.setAttribute('href', `#${name}`);
        svg.append(use);
        return svg;
    }

    function shortCount(value) {
        return value === null || value === undefined || value === '' ||
            !Number.isFinite(Number(value)) ? ''
            : new Intl.NumberFormat(navigator.language, {
                notation: 'compact',
                maximumFractionDigits: 1
            }).format(Number(value));
    }

    function timeLink(raw, url) {
        const stamp = raw === null || raw === undefined || raw === '' ? NaN
            : typeof raw === 'number' ? raw * (raw < 1e12 ? 1000 : 1)
            : Date.parse(raw);

        const time = el('time', '', 'View post');
        const a = link(time, url, `${LINK} text-body text-secondary inline-flex w-fit`);

        if (Number.isFinite(stamp)) {
            const date = new Date(stamp);
            const age = Math.max(0, Date.now() - stamp);

            time.dateTime = date.toISOString();
            a.title = date.toLocaleString();

            time.textContent = age < 60000 ? `${Math.floor(age / 1000)}s`
                : age < 3600000 ? `${Math.floor(age / 60000)}m`
                : age < 86400000 ? `${Math.floor(age / 3600000)}h`
                : new Intl.DateTimeFormat(navigator.language, {
                    month: 'short',
                    day: 'numeric',
                    ...(date.getFullYear() === new Date().getFullYear()
                        ? {} : { year: 'numeric' })
                }).format(date);
        }

        return a;
    }

    function textBody(text) {
        const body = el(
            'div',
            'max-w-full text-body font-normal text-primary whitespace-pre-wrap letterforms-chirp wrap-anywhere',
            [],
            { dir: 'auto' }
        );

        let offset = 0;

        for (const match of text.matchAll(
            /https?:\/\/[^\s]+|[#＃][\p{L}\p{M}\p{N}_]+|@[A-Za-z0-9_]{1,15}/gu
        )) {
            const token = match[0];

            const href = /^https?:/i.test(token) ? token
                : token[0] === '@' ? `https://x.com/${token.slice(1)}`
                : `https://x.com/hashtag/${encodeURIComponent(token.slice(1))}`;

            body.append(
                text.slice(offset, match.index),
                link(token, href, `${LINK} text-brand`)
            );

            offset = match.index + token.length;
        }

        body.append(text.slice(offset));
        return body;
    }

    function mediaGallery(media, url) {
        const items = (Array.isArray(media) ? media : [])
            .filter(m => m && safeURL(m.url));

        if (!items.length) return null;

        const gallery = el('div', MEDIA);

        if (items.length > 1) {
            gallery.style.cssText =
                'display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:2px;aspect-ratio:16/9';
        }

        items.forEach((m, index) => {
            const video = /video|gif/i.test(m.type || '');
            const frame = el('div', 'relative h-full w-full min-w-0 overflow-hidden');

            if (items.length === 3 && index === 0) frame.style.gridRow = 'span 2';

            const dimensions = (w, h) => {
                if (items.length === 1 && Number(w) > 0 && Number(h) > 0) {
                    gallery.style.aspectRatio = `${w} / ${h}`;
                    gallery.style.maxWidth = `${510 * w / h}px`;
                }
            };

            dimensions(m.width || m.size?.width, m.height || m.size?.height);

            const image = el(
                video ? 'video' : 'img',
                items.length === 1 ? 'w-full' : 'h-full w-full object-cover'
            );

            if (video) {
                image.controls = image.playsInline = true;
                image.preload = 'none';

                const poster = safeURL(m.thumbnail_url);
                if (poster) image.poster = poster;

                image.addEventListener('loadedmetadata', () =>
                    dimensions(image.videoWidth, image.videoHeight)
                );

                frame.append(image);
            } else {
                image.alt = m.altText || m.alt_text || 'Image';
                image.loading = 'lazy';
                image.decoding = 'async';
                image.referrerPolicy = 'no-referrer';
                image.draggable = false;

                image.addEventListener('load', () =>
                    dimensions(image.naturalWidth, image.naturalHeight)
                );

                const a = link(
                    image,
                    `${url}/photo/${index + 1}`,
                    'rounded-xs disabled:cursor-not-allowed disabled:opacity-70 x-link max-w-full block h-full w-full cursor-zoom-in text-inherit'
                );

                a.setAttribute('aria-label', 'Image');
                a.onclick = e => {
                    e.preventDefault();
                    window.open(
                        image.currentSrc || image.src,
                        '_blank',
                        'noopener,noreferrer'
                    );
                };

                frame.append(a);
            }

            image.addEventListener('error', () => {
                image.style.display = 'none';

                const a = link(
                    `Open attachment ${index + 1}`,
                    m.url,
                    'block text-brand'
                );

                a.target = '_blank';
                a.rel = 'noopener noreferrer';
                frame.append(a);
            }, { once: true });

            const src = new URL(m.url);

            if (
                !video &&
                src.hostname === 'pbs.twimg.com' &&
                src.pathname.startsWith('/media/')
            ) {
                src.pathname = src.pathname.replace(
                    /:(orig|large|medium|small|thumb)$/,
                    ''
                );
                src.searchParams.set('name', 'large');
                src.hash = '';
            }

            image.src = src.href;
            gallery.append(frame);
        });

        return el('div', 'flex flex-col gap-3 empty:hidden', gallery);
    }

    function engagement(symbol, label, href, count, color = 'brand', compact = false) {
        const control = el(
            href ? 'a' : 'button',
            `group x-engagement-button transition-colors hover:text-${color} text-secondary`,
            [],
            {
                href,
                type: href ? undefined : 'button',
                title: label,
                'aria-label': label
            }
        );

        const pill = el(
            'span',
            `x-engagement-pill h-9 [&>:first-child]:size-[18.75px] before:bg-${color}/10 ${
                compact ? 'w-9 justify-center px-0' : 'px-2.5'
            }`,
            icon(symbol)
        );

        const text = shortCount(count);

        if (text) {
            pill.append(el(
                'span',
                'inline-flex tabular-nums text-subtext2 ps-1',
                text
            ));
        }

        control.append(pill);
        return control;
    }

    function render(row, panel, tweet, id) {
        id = tweet.id || id;
        const state = states.get(row);
        const handle = tweet.author || 'i';
        const profile = `https://x.com/${encodeURIComponent(handle)}`;
        const url = `${profile}/status/${id}`;

        const avatar = safeURL(tweet.avatar)
            ? el('img', 'size-full object-cover', [], {
                src: safeURL(tweet.avatar),
                alt: `@${handle}`,
                loading: 'lazy',
                decoding: 'async',
                referrerpolicy: 'no-referrer'
            })
            : el(
                'span',
                'flex size-full items-center justify-center text-secondary',
                (tweet.name || handle).slice(0, 1)
            );

        const avatarColumn = el(
            'div',
            'relative flex w-10 shrink-0 flex-col items-center self-stretch',
            link(
                avatar,
                profile,
                'x-avatar relative z-10 rounded-full size-10 shrink-0 overflow-hidden bg-secondary'
            )
        );

        const names = el(
            'span',
            'inline-flex max-w-full min-w-0 items-center gap-1',
            [
                link(
                    tweet.name || `@${handle}`,
                    profile,
                    `${LINK} text-body font-semibold text-primary truncate min-w-0`
                ),
                tweet.verified ? icon('icon-verified-premium-color') : null,
                tweet.author
                    ? link(`@${handle}`, profile, `${LINK} text-body text-secondary`)
                    : null
            ]
        );

        const identity = el(
            'div',
            'x-middot-group max-w-full text-body font-normal text-secondary min-w-0',
            [names, timeLink(tweet.createdAt, url)]
        );

        const controls = el(
            'div',
            '-me-[5px] relative flex shrink-0 items-center gap-1 whitespace-nowrap'
        );

        const header = el(
            'div',
            '@container/post flex items-start justify-between gap-2',
            [identity, controls]
        );

        // Required by the clipboard script's six-parent header lookup.
        let cursor = controls;

        for (let i = 0; i < 4; i++) {
            const wrapper = el('div');
            wrapper.style.display = 'contents';
            cursor.append(wrapper);
            cursor = wrapper;
        }

        const more = el(
            'button',
            MORE,
            el('span', 'x-button-slot', icon('icon-more-dots-hor')),
            {
                type: 'button',
                'data-slot': 'xds-menu-trigger',
                'aria-label': 'More',
                'aria-haspopup': 'menu',
                'aria-expanded': 'false'
            }
        );

        more.style.borderRadius = '9999px';
        cursor.append(more);

        const menu = el(
            'div',
            'absolute end-0 top-full z-50 min-w-44 rounded-md border border-normal bg-secondary text-primary p-2 shadow-lg',
            [
                link('Open on X', url, `${LINK} block p-2`),
                link(
                    'Open on FixupX',
                    `https://fixupx.com/${encodeURIComponent(handle)}/status/${id}`,
                    `${LINK} block p-2`
                )
            ],
            { role: 'menu' }
        );

        menu.hidden = true;
        controls.append(menu);

        const close = () => {
            menu.hidden = true;
            more.setAttribute('aria-expanded', 'false');
        };

        more.onclick = () => {
            menu.hidden = !menu.hidden;
            more.setAttribute('aria-expanded', String(!menu.hidden));
        };

        const abort = new AbortController();
        state.cleanup = () => abort.abort();

        document.addEventListener('click', e => {
            if (!controls.contains(e.target)) close();
        }, { signal: abort.signal });

        document.addEventListener('keydown', e => {
            if (e.key === 'Escape') close();
        }, { signal: abort.signal });

        const actions = el(
            'div',
            '-mx-2 flex h-5 min-h-5 w-[calc(100%+16px)] items-center justify-between overflow-visible @max-[290px]:[&>:not(:last-child)]:flex-auto',
            [],
            { role: 'group' }
        );

        for (const [key, label, symbol, color] of [
            ['replies', 'reply', 'icon-reply', 'brand'],
            ['retweets', 'repost', 'icon-repost', 'green-500'],
            ['likes', 'like', 'icon-heart', 'magenta-500'],
            ['views', 'view analytics', 'icon-bar-chart', 'brand']
        ]) {
            actions.append(el(
                'div',
                'min-w-0 flex-1',
                engagement(
                    symbol,
                    `Open post to ${label}`,
                    key === 'views' ? `${url}/analytics` : url,
                    tweet.stats?.[key],
                    color
                )
            ));
        }

        const share = engagement(
            'icon-share-ios',
            'Copy post link',
            null,
            null,
            'brand',
            true
        );

        share.onclick = async () => {
            try {
                await navigator.clipboard.writeText(url);
                share.title = 'Copied';
            } catch {
                window.prompt('Copy post link:', url);
            }
        };

        actions.append(el(
            'div',
            'flex shrink-0 items-center',
            [
                engagement(
                    'icon-bookmark',
                    'Open post to bookmark',
                    url,
                    null,
                    'brand',
                    true
                ),
                share
            ]
        ));

        const content = el(
            'div',
            'flex min-w-0 flex-1 flex-col gap-3 [--media-overhang-start:calc(var(--media-overhang-end,0px)+--spacing(12))]',
            [
                el('div', 'flex flex-col gap-0.5', [header, textBody(tweet.text)]),
                mediaGallery(tweet.media, url),
                el('div', '@container', actions)
            ]
        );

        row.prepend(panel);

        state.covered = [...row.children]
            .filter(n => n !== panel)
            .map(n => [n, n.style.display]);

        for (const [node] of state.covered) node.style.display = 'none';

        panel.removeAttribute('style');
        panel.className = CARD;
        panel.tabIndex = 0;
        const repost = tweet.repostedBy;
        const repostLabel = repost?.screen_name ? el(
            'div',
            'flex items-center gap-2',
            [
                el(
                    'span',
                    'text-secondary flex w-10 shrink-0 justify-end',
                    icon('icon-repost-fill')
                ),
                el(
                    'div',
                    'max-w-full text-subtext2 font-semibold text-secondary',
                    link(
                        `${repost.name || repost.screen_name} reposted`,
                        `https://x.com/${encodeURIComponent(repost.screen_name)}`
                    )
                )
            ]
        ) : null;

        panel.replaceChildren(el(
            'div',
            'flex flex-col gap-1',
            [
                repostLabel,
                el('div', 'flex gap-2', [avatarColumn, content])
            ]
        ));

        panel.onclick = e => {
            if (
                !e.defaultPrevented &&
                !e.target.closest('a,button,video,input,textarea') &&
                !window.getSelection()?.toString()
            ) {
                location.assign(url);
            }
        };

        panel.onkeydown = e => {
            if (e.target === panel && e.key === 'Enter') location.assign(url);
        };
    }

    function findNotice(row) {
        const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
        let text;

        while ((text = walker.nextNode())) {
            const parent = text.parentElement;

            if (
                parent &&
                parent.closest('li') === row &&
                !parent.closest('[data-restored-tweet]') &&
                (text.nodeValue || '').replace(/\s+/g, ' ').includes(MESSAGE)
            ) {
                return parent.closest('[dir="auto"]') || parent;
            }
        }

        return null;
    }

    function clear(row, state) {
        state.cleanup?.();

        for (const [node, display] of state.covered || []) {
            node.style.display = display;
        }

        state.panel.remove();
        states.delete(row);
    }

    function processArticle(row) {
        const notice = findNotice(row);
        const previous = states.get(row);

        if (!notice) {
            if (previous) clear(row, previous);
            return;
        }

        const id = getID(row);

        if (
            previous?.id === id &&
            previous.notice === notice &&
            previous.panel.isConnected &&
            (!previous.retryAt || Date.now() < previous.retryAt)
        ) return;

        if (previous) clear(row, previous);

        const panel = el(
            'article',
            '',
            id
                ? 'Loading alternate tweet…'
                : 'Cannot identify this tweet: X exposed no tweet ID on this card.'
        );

        panel.dataset.restoredTweet = '';
        panel.style.padding = '12px 16px';
        panel.addEventListener('click', e => e.stopPropagation());
        row.append(panel);

        const state = { id, notice, panel };
        states.set(row, state);

        if (!id) return;

        const current = () =>
            states.get(row) === state &&
            panel.isConnected &&
            getID(row) === id &&
            findNotice(row) === notice;

        fetchTweet(id).then(tweet => {
            if (current()) render(row, panel, tweet, id);
        }).catch(error => {
            if (!current()) return;
            console.debug('[Restricted tweets]', error);

            state.cleanup?.();

            for (const [node, display] of state.covered || []) {
                node.style.display = display;
            }

            state.covered = [];
            state.retryAt = Math.max(
                Date.now() + 60000,
                Math.min(...providers.map(p => p.until || 0))
            );
            panel.replaceChildren(document.createTextNode(
                `Could not restore this tweet: ${error.message}. Retrying automatically.`
            ));

            for (const [name, host] of [
                ['FixupX', 'fixupx.com'],
                ['VxTwitter', 'vxtwitter.com']
            ]) {
                const a = link(
                    `Try ${name}`,
                    `https://${host}/i/status/${id}`,
                    'block text-brand'
                );
                a.target = '_blank';
                a.rel = 'noopener noreferrer';
                panel.append(a);
            }
        });
    }

    function processNode(node) {
        if (node?.nodeType !== Node.ELEMENT_NODE) node = node?.parentElement;
        if (!node || node.closest('[data-restored-tweet]')) return;

        const row = node.closest('li');

        if (row) dirty.add(row);
        else node.querySelectorAll('li').forEach(li => dirty.add(li));

        if (scheduled) return;
        scheduled = true;

        requestAnimationFrame(() => {
            scheduled = false;

            for (const [row, state] of states) {
                if (!row.isConnected) clear(row, state);
            }

            const batch = [...dirty];
            dirty.clear();

            for (const row of batch) {
                if (!row.isConnected) continue;

                try {
                    processArticle(row);
                } catch (error) {
                    console.warn('[Restricted tweets] Card update failed:', error);
                }
            }
        });
    }

    processNode(document.body);

    new MutationObserver(changes => {
        for (const { addedNodes, target } of changes) {
            addedNodes.forEach(processNode);
            processNode(target);
        }
    }).observe(document.body, {
        childList: true,
        characterData: true,
        subtree: true
    });

    setInterval(() => processNode(document.body), 1000);
})();
