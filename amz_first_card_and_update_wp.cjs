// amz_first_card_and_update_wp.cjs
// 各PFのURLを「未登録ならだけ」自動取得して ACF に保存するスクリプト
// 依存: Node 18+（fetch）, Playwright

const { chromium } = require('playwright');

const LATEST_ENDPOINT =
  process.env.LATEST_ENDPOINT || 'https://hossy.org/wp-json/agent/v1/latest';
const META_ENDPOINT =
  process.env.META_ENDPOINT || 'https://hossy.org/wp-json/agent/v1/meta';

const WP_USER = process.env.WP_USER;
const WP_PASS = process.env.WP_PASS;

// 全てalready_has_value時のメール通知フラグ（デフォルト: true→送信、false→送信しない）
const NOTIFY_ON_SKIP_ALL =  false;

// Amazon
const AMAZON_CHANNEL_URL = 'https://music.amazon.co.jp/podcasts/e5b6823d-8e80-425f-8935-83bf019b8931/%E3%83%AA%E3%82%A2%E3%83%AB%E7%B5%8C%E5%96%B6%EF%BD%9C%E7%AD%89%E8%BA%AB%E5%A4%A7%E3%81%A7%E8%AA%9E%E3%82%8B%E5%8F%B0%E6%9C%AC%E3%81%AA%E3%81%8D%E7%A4%BE%E9%95%B7%E3%81%AE%E3%83%AA%E3%82%A2%E3%83%AB'; // Amazon Music の番組URL
const META_KEY_AMAZON  = 'amazon_podcast';        // ACF フィールド名 (meta_key)
const FIELD_KEY_AMAZON = 'field_680d867a57991';   // ACF field_key
// YouTube
const YT_FEED_URL =
  'https://www.youtube.com/feeds/videos.xml?channel_id=UC4vypjnhxhnyGERcqRGv5nA'; // Real Management Podcast YouTube channel feed
const META_KEY_YOUTUBE  = 'youtube_podcast';      // ACF フィールド名 (meta_key)
const FIELD_KEY_YOUTUBE = 'field_680bf82a6b5c0';  // ACF field_key
// Apple Podcasts
const ITUNES_LOOKUP_URL =
  'https://itunes.apple.com/lookup?id=1810690058&entity=podcastEpisode&country=jp';
const ITUNES_SHOW_ID = '1810690058';
// Apple Podcasts・Amazon Music が読む RSS
const PODCAST_FEED_URL = 'https://hossy.org/feed/podcast/media/';
const ITUNES_CHANNEL_URL = `https://podcasts.apple.com/jp/podcast/id${ITUNES_SHOW_ID}`;
const META_KEY_ITUNES  = 'apple_podcast';         // ACF フィールド名 (meta_key)
const FIELD_KEY_ITUNES = 'field_680bf86a6b5c2';   // ACF field_key
// Spotify
const SPOTIFY_SHOW_URL =
  'https://open.spotify.com/show/1F9Wl0HZBxkHsVToJhpyQl'; // Real Management Podcast show URL
const META_KEY_SPOTIFY  = 'spotify_podcast';      // ACF フィールド名 (meta_key)
const FIELD_KEY_SPOTIFY = 'field_680bf85c6b5c1';  // ACF field_key


// ----------------------------------------------------------------------------
// 共通ヘルパ
// ----------------------------------------------------------------------------

function basicAuthHeader() {
  if (!WP_USER || !WP_PASS) {
    throw new Error('WP_USER / WP_PASS が設定されていません');
  }
  const token = Buffer.from(`${WP_USER}:${WP_PASS}`).toString('base64');
  return 'Basic ' + token;
}

async function getJson(url, { retries = 3, retryDelay = 4000 } = {}) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          Accept: 'application/json',
        },
      });
      if (res.status === 429 && attempt < retries) {
        const wait = retryDelay * attempt;
        console.warn(`[WARN] 429 Too Many Requests (attempt ${attempt}/${retries}). Retrying in ${wait}ms...`);
        await sleep(wait);
        continue;
      }
      if (!res.ok) {
        throw new Error(`GET ${url} failed: ${res.status}`);
      }
      return res.json();
    } catch (err) {
      // ソケット切断・ネットワークエラー時もリトライ
      const isNetworkError = err instanceof TypeError || err?.cause?.code === 'UND_ERR_SOCKET';
      if (isNetworkError && attempt < retries) {
        const wait = retryDelay * attempt;
        console.warn(`[WARN] Network error (attempt ${attempt}/${retries}): ${err.message}. Retrying in ${wait}ms...`);
        await sleep(wait);
        continue;
      }
      throw err;
    }
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// 初回 latest が fields:{} を返すことがあるため、空ならリトライして既存 ACF を確実に読む
async function fetchLatestPost() {
  const maxAttempts = 3;
  let latest = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    latest = await getJson(
      `${LATEST_ENDPOINT}?t=${Date.now().toString()}&phase=before&attempt=${attempt}`
    );
    const fields = latest.fields || {};
    if (Object.keys(fields).length > 0 || attempt === maxAttempts - 1) {
      return latest;
    }
    await sleep(1500);
  }

  return latest;
}

async function fetchCurrentFieldUrl(metaKey) {
  const snap = await getJson(
    `${LATEST_ENDPOINT}?t=${Date.now().toString()}&phase=precheck&field=${metaKey}`
  );
  return pickExistingUrl(snap.fields || {}, metaKey);
}

function pickUpdatedFromMeta(obj) {
  const meta = (obj && obj.meta) || {};
  if (typeof (obj && obj.updated) === 'boolean') return obj.updated;
  if (typeof meta.updated === 'boolean') return meta.updated;
  if (typeof meta.skipped === 'boolean') return meta.skipped === false;
  return false;
}

function pickReasonFromMeta(obj) {
  const meta = (obj && obj.meta) || {};
  return (
    (obj && (obj.reason || obj.skipped_reason)) ||
    meta.reason ||
    meta.skipped_reason ||
    null
  );
}

async function postMeta({ field, value, isAcf = true, skipIfExists = true, alsoUpdateFeeds = false, retries = 3, retryDelay = 4000 }) {
  const body = {
    field,
    value,
    is_acf: !!isAcf,
    skip_if_exists: !!skipIfExists,
    also_update_feeds: !!alsoUpdateFeeds,
  };

  let res, text;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      res = await fetch(META_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          Accept: 'application/json',
          Authorization: basicAuthHeader(),
        },
        body: JSON.stringify(body),
      });
      text = await res.text();

      // 429はHTMLで返ってくるのでステータスで判定
      if (res.status === 429 && attempt < retries) {
        const wait = retryDelay * attempt;
        console.warn(`[WARN] postMeta 429 (attempt ${attempt}/${retries}). Retrying in ${wait}ms...`);
        await sleep(wait);
        continue;
      }
      break;
    } catch (err) {
      const isNetworkError = err instanceof TypeError || err?.cause?.code === 'UND_ERR_SOCKET';
      if (isNetworkError && attempt < retries) {
        const wait = retryDelay * attempt;
        console.warn(`[WARN] postMeta network error (attempt ${attempt}/${retries}): ${err.message}. Retrying in ${wait}ms...`);
        await sleep(wait);
        continue;
      }
      throw err;
    }
  }

  let json;
  try {
    json = JSON.parse(text);
  } catch (e) {
    return {
      ok: false,
      updated: false,
      skipped: false,
      reason: 'invalid_json',
      raw: text,
    };
  }

  const meta = (json && json.meta) || {};

  const ok = res.ok && json.ok !== false;
  const updated = pickUpdatedFromMeta(json);
  const skipped = typeof meta.skipped === 'boolean' ? meta.skipped : !!json.skipped;
  let reason = pickReasonFromMeta(json);

  if (!ok && !reason) {
    reason = 'update_failed';
  }

  return {
    ok,
    updated,
    skipped,
    reason,
    meta,
  };
}

function pickExistingUrl(fields, key) {
  if (!fields || typeof fields !== 'object') return '';
  const v = fields[key];
  if (!v) return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v.url === 'string') return v.url.trim();
  if (typeof v.value === 'string') return v.value.trim();
  return '';
}

function isValidUrl(u) {
  return typeof u === 'string' && /^https?:\/\//i.test(u);
}

function episodeNumFromTitle(title) {
  if (!title || typeof title !== 'string') return null;
  // 例: "Episode 28｜..." "エピソード28" などから数値抜き出し
  const m = title.match(/(?:Episode|エピソード)[^\d]*(\d+)/i);
  if (m) return Number(m[1]);
  // 後ろの「28｜」だけ拾う保険
  const m2 = title.match(/(\d+)[^\d]*$/);
  if (m2) return Number(m2[1]);
  return null;
}

function episodeNumFromUrl(u) {
  if (!u || typeof u !== 'string') return null;
  const m = u.match(/episode[-/](\d+)/i);
  if (m) return Number(m[1]);
  return null;
}

function computeMatched(need, expected, actual) {
  if (!need) return null; // 既存URLあり → "--"
  if (expected == null || actual == null) return null; // 判定不能 → "--"
  return actual === expected;
}

// 共通化: fetch → 整合性チェック → 保存
async function fetchAndUpdatePlatform({
  name,
  need,
  existingUrl,
  fetchLatest,
  fieldKey,
  metaKey,
  expectedEpisode,
}) {
  let data = { url: existingUrl, title: null, episodeNum: null, error: null };
  let metaResult = {
    updated: false,
    skipped: !need,
    reason: need ? null : 'already_has_value',
    postMetaInvoked: false,
    acfUrlBeforeSave: null,
  };

  if (need) {
    data = await fetchLatest();

    // 一度ここで話数の整合性を判定し、不一致なら保存処理自体をスキップする
    const provisionalMatched = computeMatched(
      true,
      expectedEpisode,
      data.episodeNum
    );

    if (provisionalMatched === false) {
      metaResult.updated = false;
      metaResult.skipped = true;
      metaResult.reason = 'coherence_mismatch';
      // 整合性 NG 時点で ACF に値があれば、初回 fields:{} 誤判定か過去の誤保存の疑い
      if (metaKey) {
        metaResult.acfUrlBeforeSave = await fetchCurrentFieldUrl(metaKey);
      }
    } else if (
      expectedEpisode != null &&
      data.episodeNum == null &&
      data.url
    ) {
      // 期待話数は分かっているのに取得側の話数が判定できない → 誤保存防止のため送らない
      metaResult.updated = false;
      metaResult.skipped = true;
      metaResult.reason = 'coherence_unverified';
      if (metaKey) {
        metaResult.acfUrlBeforeSave = await fetchCurrentFieldUrl(metaKey);
      }
    } else if (data.url && fieldKey) {
      // 保存直前に ACF を再確認（初回 fields:{} で need=true になった誤判定を防ぐ）
      const acfUrlNow = metaKey ? await fetchCurrentFieldUrl(metaKey) : '';
      metaResult.acfUrlBeforeSave = acfUrlNow || null;

      if (isValidUrl(acfUrlNow) && acfUrlNow === data.url) {
        // 同じURLがすでに保存済み → スキップ（誤判定防止の本来の目的）
        metaResult.updated = false;
        metaResult.skipped = true;
        metaResult.reason = 'already_has_value';
      } else {
        metaResult.postMetaInvoked = true;
        metaResult = {
          ...metaResult,
          ...(await postMeta({
            field: fieldKey,
            value: data.url,
            isAcf: true,
            skipIfExists: false,
            alsoUpdateFeeds: false,
          })),
          postMetaInvoked: true,
          acfUrlBeforeSave: acfUrlNow || null,
        };
        if (metaResult.updated) {
          console.error(`[${name}] 整合性一致 (期待=${expectedEpisode}, 取得=${data.episodeNum}) → 保存: ${data.url}`);
        }
      }
    } else if (data.error) {
      metaResult.reason = data.error;
    }
  }

  const matched = computeMatched(need, expectedEpisode, data.episodeNum);

  return { data, metaResult, matched };
}

// ----------------------------------------------------------------------------
// 各PF取得
// ----------------------------------------------------------------------------

// チャンネルページの中にあるエピソードへのリンクを、部品の種類や見た目に関係なく全部拾う。
// （Shadow DOM の中も見る。ブラウザ内で実行する関数）
function collectAmazonEpisodeLinks() {
  const out = [];
  const seen = new Set();
  const visit = root => {
    root.querySelectorAll('*').forEach(el => {
      const href =
        el.getAttribute('primary-href') || (el.tagName === 'A' ? el.getAttribute('href') : null);
      if (href && href.includes('/episodes/') && !seen.has(href)) {
        seen.add(href);
        const text =
          el.getAttribute('primary-text') ||
          el.getAttribute('aria-label') ||
          el.getAttribute('title') ||
          el.textContent ||
          '';
        out.push({
          href,
          text: text.replace(/\s+/g, ' ').trim().slice(0, 300),
          tag: el.tagName.toLowerCase(),
        });
      }
      if (el.shadowRoot) visit(el.shadowRoot);
    });
  };
  visit(document);
  return out;
}

async function fetchAmazonLatest(context, expectedEpisode) {
  if (!AMAZON_CHANNEL_URL) {
    return { url: null, title: null, episodeNum: null, error: 'no_channel_url' };
  }

  const page = await context.newPage();
  try {
    await page.goto(AMAZON_CHANNEL_URL, {
      waitUntil: 'domcontentloaded',
      timeout: 90000,
    });

    // 旧コードと同様に networkidle まで待機（来なくても先へ進む）
    await page.waitForLoadState('networkidle', { timeout: 60000 }).catch(() => {});

    // 最終URLをデバッグ出力（リダイレクト有無の確認用）
    console.error('[AMZ] goto url =', AMAZON_CHANNEL_URL);
    console.error('[AMZ] final url =', page.url());

    // エピソードへのリンクがページに現れるまで待つ。
    // 以前は music-episode-row-item が「画面に見える」ことを待っていたが、2026-12-04 は
    // Ep84 がページに出ていたのにこの待ちが60秒で切れて no_episode_item になった。
    // 部品の種類・見えているかに頼らず、リンクがあればよいことにする。
    let links = [];
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      links = await page.evaluate(collectAmazonEpisodeLinks).catch(() => []);
      if (links.length) break;
      await sleep(2000);
    }

    if (!links.length) {
      const bodyText = await page
        .evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 200))
        .catch(() => '');
      console.error(
        `[AMZ] エピソード一覧が出ない title="${await page.title().catch(() => '')}" body="${bodyText}"`
      );
      await page.screenshot({ path: 'amz_no_episode_item.png', fullPage: true }).catch(() => {});
      return { url: null, title: null, episodeNum: null, error: 'no_episode_item' };
    }

    const { origin } = new URL(AMAZON_CHANNEL_URL);
    const episodes = links.map(l => {
      const url = l.href.startsWith('/') ? origin + l.href : l.href;
      const title = (l.text || '').trim() || null;
      return { url, title, episodeNum: episodeNumFromTitle(title) ?? episodeNumFromUrl(url), tag: l.tag };
    });

    // 対象回があればそれ、なければ番号がいちばん大きい回（照合で弾かれる）
    const target =
      (expectedEpisode != null && episodes.find(e => e.episodeNum === expectedEpisode)) ||
      episodes
        .filter(e => e.episodeNum != null)
        .sort((a, b) => b.episodeNum - a.episodeNum)[0] ||
      episodes[0];

    console.error(
      `[AMZ] リンク${episodes.length}件 / 選んだ回=${target.episodeNum} (${target.tag}) 期待=${expectedEpisode}`
    );

    return { url: target.url, title: target.title, episodeNum: target.episodeNum, error: null };
  } finally {
    await page.close();
  }
}

async function fetchYouTubeLatest() {
  if (!YT_FEED_URL) {
    return { url: null, title: null, episodeNum: null, error: 'no_feed_url' };
  }
  const res = await fetch(YT_FEED_URL);
  if (!res.ok) {
    return {
      url: null,
      title: null,
      episodeNum: null,
      error: `http_${res.status}`,
    };
  }
  const xml = await res.text();
  const entryMatch = xml.match(/<entry>[\s\S]*?<\/entry>/i);
  if (!entryMatch) {
    return { url: null, title: null, episodeNum: null, error: 'no_entry' };
  }
  const entry = entryMatch[0];
  // YouTube Atom フィードは <link rel="alternate" href="..."/> の順（rel が先）のため
  // 両方の属性順に対応する
  const linkMatch =
    entry.match(/<link[^>]*rel="alternate"[^>]*href="([^"]+)"/i) ||
    entry.match(/<link[^>]*href="([^"]+)"[^>]*rel="alternate"/i);
  const titleMatch = entry.match(/<title[^>]*>([\s\S]*?)<\/title>/i);

  const url = linkMatch ? linkMatch[1] : null;
  const rawTitle = titleMatch ? titleMatch[1] : null;
  const title = rawTitle ? rawTitle.replace(/\s+/g, ' ').trim() : null;
  const episodeNum = episodeNumFromTitle(title) ?? episodeNumFromUrl(url);

  return { url, title, episodeNum, error: null };
}

async function fetchItunesFromApi() {
  // Apple Lookup API は Akamai CDN で max-age=86400（24時間）キャッシュされる。
  // Cache-Control: no-cache を付けることで CDN にオリジンへの再取得を強制する。
  const res = await fetch(ITUNES_LOOKUP_URL, {
    headers: {
      'Cache-Control': 'no-cache',
      'Pragma': 'no-cache',
    },
  });
  if (!res.ok) {
    return {
      url: null,
      title: null,
      episodeNum: null,
      error: `http_${res.status}`,
    };
  }
  const json = await res.json();
  const results = json.results || [];
  const ep = results.find(r => r.wrapperType === 'podcastEpisode') || results[1];
  if (!ep) {
    return { url: null, title: null, episodeNum: null, error: 'no_episode' };
  }
  const url = ep.trackViewUrl || null;
  const title = ep.trackName || ep.collectionName || null;
  const episodeNum = episodeNumFromTitle(title) ?? episodeNumFromUrl(url);
  return { url, title, episodeNum, error: null };
}

// Apple Podcasts のチャンネルページに埋め込まれた JSON（serialized-server-data）から最新回を読む。
// 2026-11-27 は、チャンネルページに Ep83 が出たあとも Lookup API が 08:21 まで Ep82 を返していた。
async function fetchItunesFromChannelPage() {
  try {
    const res = await fetch(ITUNES_CHANNEL_URL, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
        'Accept-Language': 'ja-JP,ja;q=0.9',
      },
      redirect: 'follow',
    });
    if (!res.ok) {
      return { url: null, title: null, episodeNum: null, error: `page_http_${res.status}` };
    }
    const html = await res.text();
    const m = html.match(
      /<script type="application\/json" id="serialized-server-data">([\s\S]*?)<\/script>/
    );
    if (!m) {
      return { url: null, title: null, episodeNum: null, error: 'page_no_data' };
    }
    const data = JSON.parse(m[1]);

    // storeUrl（エピソードURL）と title を持つエピソード情報を集める
    const episodes = new Map();
    const walk = o => {
      if (Array.isArray(o)) return o.forEach(walk);
      if (!o || typeof o !== 'object') return;
      if (
        typeof o.storeUrl === 'string' &&
        o.storeUrl.includes(`id${ITUNES_SHOW_ID}?i=`) &&
        typeof o.title === 'string'
      ) {
        episodes.set(o.storeUrl, {
          url: o.storeUrl,
          title: o.title,
          releaseDate: o.releaseDate || '',
          episodeNum: episodeNumFromTitle(o.title) ?? episodeNumFromUrl(o.storeUrl),
        });
      }
      Object.values(o).forEach(walk);
    };
    walk(data);

    const latest = [...episodes.values()].sort((a, b) =>
      (b.releaseDate || '').localeCompare(a.releaseDate || '')
    )[0];
    if (!latest) {
      return { url: null, title: null, episodeNum: null, error: 'page_no_episode' };
    }
    return { url: latest.url, title: latest.title, episodeNum: latest.episodeNum, error: null };
  } catch (e) {
    return { url: null, title: null, episodeNum: null, error: 'page_error' };
  }
}

// Apple Podcasts・Amazon Music が読む RSS に対象回が載っているかを確かめる。
// 2026-11-27 は予約公開のあとも RSS に Ep83 が載らず、08:04 に投稿を保存し直すまで
// Apple・Amazon に反映されなかった（media シリーズの付け忘れが疑われる）。
async function checkPodcastFeed(expectedEpisode) {
  try {
    const res = await fetch(PODCAST_FEED_URL, {
      headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
    });
    if (!res.ok) {
      return { in_feed: null, latest_in_feed: null, error: `http_${res.status}` };
    }
    const xml = await res.text();
    const nums = [];
    for (const m of xml.matchAll(/<item>[\s\S]*?<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/g)) {
      const n = episodeNumFromTitle(m[1]);
      if (n != null) nums.push(n);
    }
    if (nums.length === 0) {
      return { in_feed: null, latest_in_feed: null, error: 'no_items' };
    }
    return {
      in_feed: nums.includes(expectedEpisode),
      latest_in_feed: Math.max(...nums),
      error: null,
    };
  } catch (e) {
    return { in_feed: null, latest_in_feed: null, error: 'fetch_error' };
  }
}

// Apple のチャンネルページに対象回が出ていなかったとき、その時点の画面を残す。
// 先方への報告に「まだ載っていない状態」を添えられるように（2026-12-18 Ep86 で画面が無く困った）。
async function saveItunesChannelScreenshot(context) {
  if (!context) return;
  const page = await context.newPage();
  try {
    await page.goto(ITUNES_CHANNEL_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
    await page.screenshot({ path: 'apple_channel_page.png', fullPage: false }).catch(() => {});
    console.error('[APPLE] チャンネルページの画面を apple_channel_page.png に保存');
  } catch (e) {
    console.error('[APPLE] チャンネルページの画面を保存できませんでした:', e.message);
  } finally {
    await page.close().catch(() => {});
  }
}

async function fetchItunesLatest(expectedEpisode, context) {
  const api = await fetchItunesFromApi();
  if (expectedEpisode != null && api.episodeNum === expectedEpisode) {
    return { ...api, source: 'api' };
  }
  // API が対象回を返さないときは、チャンネルページも見る
  const page = await fetchItunesFromChannelPage();
  console.error(
    `[APPLE] API=${api.episodeNum ?? api.error} / チャンネルページ=${page.episodeNum ?? page.error} (期待=${expectedEpisode})`
  );
  if (expectedEpisode != null && page.episodeNum === expectedEpisode) {
    return { ...page, source: 'channel_page' };
  }
  await saveItunesChannelScreenshot(context);
  // どちらも対象回でなければ、API の結果をそのまま返す（API が失敗していればページの結果）
  if (api.url || !page.url) return { ...api, source: 'api' };
  return { ...page, source: 'channel_page' };
}

async function fetchSpotifyLatest(context) {
  if (!SPOTIFY_SHOW_URL) {
    return { url: null, title: null, episodeNum: null, error: 'no_show_url' };
  }

  const page = await context.newPage();
  try {
    await page.goto(SPOTIFY_SHOW_URL, {
      waitUntil: 'domcontentloaded',
      timeout: 90000,
    });
    await page.waitForLoadState('networkidle', { timeout: 60000 });

    const firstEp = page.locator('a[href*="/episode/"]').first();
    if (!(await firstEp.count())) {
      return { url: null, title: null, episodeNum: null, error: 'no_episode_link' };
    }

    const href = await firstEp.getAttribute('href');
    const { origin } = new URL(SPOTIFY_SHOW_URL);
    const url = href.startsWith('http') ? href : origin + href;

    const container = firstEp.locator('xpath=ancestor-or-self::*[1]');
    const rawText = (await container.innerText()).trim();
    const title = rawText.split('\n').filter(Boolean)[0] || rawText;
    const episodeNum = episodeNumFromTitle(title) ?? episodeNumFromUrl(url);

    return { url, title, episodeNum, error: null };
  } finally {
    await page.close();
  }
}

// ----------------------------------------------------------------------------
// メイン
// ----------------------------------------------------------------------------

async function main() {
  let browser = null;
  let context = null;

  try {
    // 1) 最新投稿 & 既存フィールド取得（空返却時はリトライ）
    const latest = await fetchLatestPost();
    if (!latest.ok) throw new Error('latest endpoint error');

    const postId = latest.post_id;
    const targetTitle = latest.title;
    const targetUrl = latest.url;
    const fields = latest.fields || {};
    const expectedEpisode =
      process.env.EXPECTED_EPISODE != null
        ? Number(process.env.EXPECTED_EPISODE)
        : (typeof latest.episode_num === 'number' ? latest.episode_num : null);

    // 公開日ベースで「新しいエピソードが公開されていない可能性」を判定する
    // 優先して GMT 系フィールドを使い、なければローカル日時を JST とみなして UTC に変換
    const publishDateGmt = latest.post_date_gmt || latest.date_gmt || null;
    const publishDateLocal = latest.post_date || latest.date || null;

    let publishUtcMs = null;
    if (publishDateGmt) {
      const d = new Date(publishDateGmt);
      if (!isNaN(d)) {
        publishUtcMs = d.getTime();
      }
    } else if (publishDateLocal) {
      const d = new Date(publishDateLocal);
      if (!isNaN(d)) {
        // ローカル日時は JST 相当とみなし、UTC に変換
        publishUtcMs = d.getTime() - 9 * 60 * 60 * 1000;
      }
    }

    // 現在時刻から「プログラム開始した日の JST 05:00」を UTC ミリ秒で算出
    const nowUtc = new Date();
    const nowJst = new Date(nowUtc.getTime() + 9 * 60 * 60 * 1000);
    const jstYear = nowJst.getUTCFullYear();
    const jstMonth = nowJst.getUTCMonth();
    const jstDate = nowJst.getUTCDate();
    // JST 05:00 は UTC では前日の 20:00 だが、UTC ミリ秒としては下記で算出
    const thresholdUtcMs = Date.UTC(jstYear, jstMonth, jstDate, 5 - 9, 0, 0, 0);

    const warnNoNewEpisode =
      publishUtcMs != null && publishUtcMs < thresholdUtcMs;

    // 既存URL
    const existingAmazon = pickExistingUrl(fields, META_KEY_AMAZON);
    const existingYouTube = pickExistingUrl(fields, META_KEY_YOUTUBE);
    const existingItunes = pickExistingUrl(fields, META_KEY_ITUNES);
    const existingSpotify = pickExistingUrl(fields, META_KEY_SPOTIFY);

    const needAmazon = !isValidUrl(existingAmazon);
    const needYouTube = !isValidUrl(existingYouTube);
    const needItunes = !isValidUrl(existingItunes);
    const needSpotify = !isValidUrl(existingSpotify);

    const allAlreadyHasValue = !needAmazon && !needYouTube && !needItunes && !needSpotify;
    const isPublishedAfter5am = publishUtcMs != null && publishUtcMs >= thresholdUtcMs;
    if (allAlreadyHasValue && isPublishedAfter5am) {
      // 全て既存URLがあり、かつ本日5時以降に公開された記事の場合、処理をスキップ
      const resultJson = {
        skipped_all: true,
        notify_on_skip_all: NOTIFY_ON_SKIP_ALL,
        matched_post_id: postId,
        target_title: targetTitle,
        target_url: targetUrl,
        message: '全てのプラットフォームで既にURLが登録済みのため、処理をスキップしました。',
        publish_date_gmt: publishDateGmt || null,
        publish_date_local: publishDateLocal || null,
      };

      console.log(JSON.stringify(resultJson, null, 2));
      return;
    }

    // ブラウザを起動（条件がfalseの場合のみ）
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext({
      locale: 'ja-JP',
      timezoneId: 'Asia/Tokyo',
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
    });

    // Amazon
    let amazonData;
    let amazonMetaResult;
    let amazonMatched;
    {
      const r = await fetchAndUpdatePlatform({
        name: 'AMZ',
        need: needAmazon,
        existingUrl: existingAmazon,
        fetchLatest: () => fetchAmazonLatest(context, expectedEpisode),
        fieldKey: FIELD_KEY_AMAZON,
        metaKey: META_KEY_AMAZON,
        expectedEpisode,
      });
      amazonData = r.data;
      amazonMetaResult = r.metaResult;
      amazonMatched = r.matched;
    }

    const amazonPlatform = {
      name: 'amazon_music',
      // 既存URLがある場合はスキップ扱いとし、URLは表示しない（null）
      // 保存しなかった場合は候補URLを載せない（未保存なのにURLがあるように見えるのを防ぐ）
      episode_url:
        needAmazon && amazonMetaResult.updated
          ? amazonData.url || null
          : null,
      updated: needAmazon && !!amazonMetaResult.updated,
      skipped_reason: !needAmazon
        ? 'already_has_value'
        : amazonMetaResult.updated
          ? null
          : (amazonMetaResult.reason ||
              (!isValidUrl(amazonData.url) && amazonData.error
                ? amazonData.error
                : (!isValidUrl(amazonData.url) ? 'fetch_failed' : null))),
      coherence: {
        expected: expectedEpisode,
        actual: needAmazon ? amazonData.episodeNum : null,
        title: needAmazon ? amazonData.title : null,
        matched: amazonMatched,
      },
    };

    // YouTube
    let ytData;
    let ytMetaResult;
    let ytMatched;
    {
      const r = await fetchAndUpdatePlatform({
        name: 'YT',
        need: needYouTube,
        existingUrl: existingYouTube,
        fetchLatest: () => fetchYouTubeLatest(),
        fieldKey: FIELD_KEY_YOUTUBE,
        metaKey: META_KEY_YOUTUBE,
        expectedEpisode,
      });
      ytData = r.data;
      ytMetaResult = r.metaResult;
      ytMatched = r.matched;
    }

    const ytPlatform = {
      name: 'youtube',
      episode_url:
        needYouTube && ytMetaResult.updated ? ytData.url || null : null,
      updated: needYouTube && !!ytMetaResult.updated,
      skipped_reason: !needYouTube
        ? 'already_has_value'
        : ytMetaResult.updated
          ? null
          : (ytMetaResult.reason ||
              (!isValidUrl(ytData.url) && ytData.error
                ? ytData.error
                : (!isValidUrl(ytData.url) ? 'fetch_failed' : null))),
      coherence: {
        expected: expectedEpisode,
        actual: needYouTube ? ytData.episodeNum : null,
        title: needYouTube ? ytData.title : null,
        matched: ytMatched,
      },
    };

    // iTunes
    let itData;
    let itMetaResult;
    let itMatched;
    {
      const r = await fetchAndUpdatePlatform({
        name: 'APPLE',
        need: needItunes,
        existingUrl: existingItunes,
        fetchLatest: () => fetchItunesLatest(expectedEpisode, context),
        fieldKey: FIELD_KEY_ITUNES,
        metaKey: META_KEY_ITUNES,
        expectedEpisode,
      });
      itData = r.data;
      itMetaResult = r.metaResult;
      itMatched = r.matched;
    }

    const itPlatform = {
      name: 'itunes',
      episode_url:
        needItunes && itMetaResult.updated ? itData.url || null : null,
      updated: needItunes && !!itMetaResult.updated,
      skipped_reason: !needItunes
        ? 'already_has_value'
        : itMetaResult.updated
          ? null
          : (itMetaResult.reason ||
              (!isValidUrl(itData.url) && itData.error
                ? itData.error
                : (!isValidUrl(itData.url) ? 'fetch_failed' : null))),
      coherence: {
        expected: expectedEpisode,
        actual: needItunes ? itData.episodeNum : null,
        title: needItunes ? itData.title : null,
        matched: itMatched,
      },
    };

    // Spotify
    let spData;
    let spMetaResult;
    let spMatched;
    {
      const r = await fetchAndUpdatePlatform({
        name: 'SPOTIFY',
        need: needSpotify,
        existingUrl: existingSpotify,
        fetchLatest: () => fetchSpotifyLatest(context),
        fieldKey: FIELD_KEY_SPOTIFY,
        metaKey: META_KEY_SPOTIFY,
        expectedEpisode,
      });
      spData = r.data;
      spMetaResult = r.metaResult;
      spMatched = r.matched;
    }

    const spPlatform = {
      name: 'spotify',
      episode_url:
        needSpotify && spMetaResult.updated ? spData.url || null : null,
      updated: needSpotify && !!spMetaResult.updated,
      skipped_reason: !needSpotify
        ? 'already_has_value'
        : spMetaResult.updated
          ? null
          : (spMetaResult.reason ||
              (!isValidUrl(spData.url) && spData.error
                ? spData.error
                : (!isValidUrl(spData.url) ? 'fetch_failed' : null))),
      coherence: {
        expected: expectedEpisode,
        actual: needSpotify ? spData.episodeNum : null,
        title: needSpotify ? spData.title : null,
        matched: spMatched,
      },
    };

    // すべての更新処理が終わったあとに、実際に保存されたURLを再取得して最終結果を補正
    const latestAfter = await getJson(
      `${LATEST_ENDPOINT}?t=${Date.now().toString()}&phase=after`
    );
    const fieldsAfter = latestAfter.fields || {};
    const finalAmazon = pickExistingUrl(fieldsAfter, META_KEY_AMAZON);
    const finalYouTube = pickExistingUrl(fieldsAfter, META_KEY_YOUTUBE);
    const finalItunes = pickExistingUrl(fieldsAfter, META_KEY_ITUNES);
    const finalSpotify = pickExistingUrl(fieldsAfter, META_KEY_SPOTIFY);

    // "after" 補正: ACF から再取得した値を正として使う。
    // ただしコヒーレンス失敗（coherence_mismatch / coherence_unverified）のときは
    // 保存自体を行っていないため、ACF に古い URL が残っていても補正してはいけない。
    const COHERENCE_FAIL_REASONS = new Set(['coherence_mismatch', 'coherence_unverified']);

    // after 補正は postMeta を実際に呼んだ PF のみ（coherence 失敗・postMeta 失敗時は補正しない）
    if (
      needAmazon &&
      amazonMetaResult.postMetaInvoked &&
      amazonMetaResult.ok !== false &&
      isValidUrl(finalAmazon) &&
      !COHERENCE_FAIL_REASONS.has(amazonMetaResult.reason)
    ) {
      amazonPlatform.episode_url = finalAmazon;
      amazonPlatform.updated = true;
      amazonPlatform.skipped_reason = null;
    }

    if (
      needYouTube &&
      ytMetaResult.postMetaInvoked &&
      ytMetaResult.ok !== false &&
      isValidUrl(finalYouTube) &&
      !COHERENCE_FAIL_REASONS.has(ytMetaResult.reason)
    ) {
      ytPlatform.episode_url = finalYouTube;
      ytPlatform.updated = true;
      ytPlatform.skipped_reason = null;
    }

    if (
      needItunes &&
      itMetaResult.postMetaInvoked &&
      itMetaResult.ok !== false &&
      isValidUrl(finalItunes) &&
      !COHERENCE_FAIL_REASONS.has(itMetaResult.reason)
    ) {
      itPlatform.episode_url = finalItunes;
      itPlatform.updated = true;
      itPlatform.skipped_reason = null;
    }

    if (
      needSpotify &&
      spMetaResult.postMetaInvoked &&
      spMetaResult.ok !== false &&
      isValidUrl(finalSpotify) &&
      !COHERENCE_FAIL_REASONS.has(spMetaResult.reason)
    ) {
      spPlatform.episode_url = finalSpotify;
      spPlatform.updated = true;
      spPlatform.skipped_reason = null;
    }

    // Apple / Amazon が読む RSS に対象回が載っているか（どちらかがまだ取れていないときだけ確認）
    const rssCheck =
      (needAmazon || needItunes) && expectedEpisode != null
        ? await checkPodcastFeed(expectedEpisode)
        : null;
    if (rssCheck) {
      console.error(
        `[RSS] 対象回=${expectedEpisode} 掲載=${rssCheck.in_feed} 最新=${rssCheck.latest_in_feed ?? rssCheck.error}`
      );
    }

    const resultJson = {
      matched_post_id: postId,
      target_title: targetTitle,
      target_url: targetUrl,
      warn_no_new_episode: warnNoNewEpisode,
      rss_check: rssCheck,
      publish_date_gmt: publishDateGmt || null,
      publish_date_local: publishDateLocal || null,
      platforms: [amazonPlatform, ytPlatform, itPlatform, spPlatform],
      debug: {
        expectedEpisode,
        needAmazon,
        needYouTube,
        needItunes,
        needSpotify,
        existingAmazon,
        existingYouTube,
        existingItunes,
        existingSpotify,
        amazonData,
        ytData,
        itData,
        spData,
        amazonMetaResult,
        ytMetaResult,
        itMetaResult,
        spMetaResult,
        // 追加デバッグ
        fieldsKeys: Object.keys(fields),
        rawAmazonField: fields[META_KEY_AMAZON],
        rawYouTubeField: fields[META_KEY_YOUTUBE],
        rawItunesField: fields[META_KEY_ITUNES],
        rawSpotifyField: fields[META_KEY_SPOTIFY],
        finalAmazon,
        finalYouTube,
        finalItunes,
        finalSpotify,
        acfAudit: {
          amazon: {
            postMetaInvoked: amazonMetaResult.postMetaInvoked || false,
            acfUrlBeforeSave: amazonMetaResult.acfUrlBeforeSave || null,
          },
          youtube: {
            postMetaInvoked: ytMetaResult.postMetaInvoked || false,
            acfUrlBeforeSave: ytMetaResult.acfUrlBeforeSave || null,
          },
          itunes: {
            postMetaInvoked: itMetaResult.postMetaInvoked || false,
            acfUrlBeforeSave: itMetaResult.acfUrlBeforeSave || null,
          },
          spotify: {
            postMetaInvoked: spMetaResult.postMetaInvoked || false,
            acfUrlBeforeSave: spMetaResult.acfUrlBeforeSave || null,
          },
        },
        publishDateGmt,
        publishDateLocal,
        publishUtcMs,
        thresholdUtcMs,
        warnNoNewEpisode,
      },
    };

    // GitHub Actions のメール整形側が読む前提の JSON 出力
    console.log(JSON.stringify(resultJson, null, 2));
  } finally {
    if (context) {
      await context.close();
    }
    if (browser) {
      await browser.close();
    }
  }
}

main().catch(err => {
  console.error('Script failed:', err);
  process.exit(1);
});