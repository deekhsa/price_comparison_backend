const express = require('express');
const multer  = require('multer');
const csv     = require('csv-parser');
const fs      = require('fs');
const puppeteer = require('puppeteer');
const cors    = require('cors');
require('dotenv').config();

const app = express();
app.use(express.json());
app.use(cors());

const upload = multer({ dest: 'uploads/' });

// ─────────────────────────────────────────────
// Browser / page helpers
// ─────────────────────────────────────────────

async function launchBrowser() {
  return puppeteer.launch({
    headless: 'new',
    executablePath: '/usr/bin/google-chrome',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
      '--window-size=1280,800',
    ],
    defaultViewport: { width: 1280, height: 800 },
  });
}
// ─────────────────────────────────────────────
// Hugging Face Inference
// ─────────────────────────────────────────────
async function huggingFaceInference(prompt) {
  const HUGGING_FACE_ACCESS_TOKEN = process.env.HUGGING_FACE_TOKEN; // <-- REPLACE WITH YOUR TOKEN
  const API_URL = 'https://api-inference.huggingface.co/models/mistralai/Mistral-7B-Instruct-v0.2';

  try {
    const response = await fetch(API_URL, {
      headers: {
        'Authorization': `Bearer ${HUGGING_FACE_ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
      },
      method: 'POST',
      body: JSON.stringify({
        inputs: prompt,
        parameters: {
          max_new_tokens: 50,
          temperature: 0.1,
          return_full_text: false,
        },
      }),
    });

    if (!response.ok) {
      const errorData = await response.text();
      console.error(`[HuggingFace] API Error: ${response.status} ${response.statusText}`, errorData);
      return null;
    }

    const result = await response.json();
    return result[0].generated_text;
  } catch (error) {
    console.error(`[HuggingFace] Fetch Error: ${error.message}`);
    return null;
  }
}

// ─────────────────────────────────────────────
// Hugging Face query optimizer
// Rewrites the user's search into a clean, precise product search string
// ─────────────────────────────────────────────
async function optimizeSearchQuery(userQuery) {
  const prompt = `You are a search query optimizer for an e-commerce price comparison tool.

A user wants to search for: "${userQuery}"

Rewrite this into the most precise product search query for Amazon and Flipkart.

Rules:
- Keep brand name exactly as-is (spelling matters)
- Keep model name/number exactly as-is  
- Keep size/weight/storage if mentioned
- Remove filler words like "buy", "best", "price", "online", "india", "cheap"
- Do NOT add words that weren't in the original query
- Do NOT change product names or model numbers
- Return ONLY the optimized query string, nothing else, no explanation, no quotes

Examples:
Input: "buy best iphone 15 128gb online cheap" → Output: iPhone 15 128GB
Input: "MuscleTech Nitro-Tech Whey Protein 907g 2lbs" → Output: MuscleTech Nitro-Tech Whey Protein 907g
Input: "sony wh1000xm5 headphones best price india" → Output: Sony WH-1000XM5 Headphones
Input: "samsung galaxy s24 ultra 256 gb" → Output: Samsung Galaxy S24 Ultra 256GB`;

  const optimized = await huggingFaceInference(prompt);

  if (!optimized) {
    console.warn(`[HuggingFace] Query optimizer failed — using original query`);
    return userQuery;
  }

  const cleaned = optimized.trim()
    .replace(/^["']|["']$/g, '')
    .split('\n')[0]
    .trim();

  if (!cleaned) return userQuery;

  console.log(`[HuggingFace] Query optimized: "${userQuery}" → "${cleaned}"`);
  return cleaned;
}
// ─────────────────────────────────────────────
// Hugging Face relevance check
// Returns true if the PDP title is genuinely relevant to the search query
// ─────────────────────────────────────────────
async function isTitleRelevant(pdpTitle, searchQuery) {
  const prompt = `You are a strict product relevance checker for a price comparison tool.

User searched for: "${searchQuery}"
Product page title: "${pdpTitle}"

Your job: Check if AT LEAST 99% of the meaningful keywords from the search query appear in the product title.

Meaningful keywords = brand names, model names, numbers, specific product identifiers.
Ignore filler words like "buy", "online", "best", "price", "india", "new".

Rules:
- "yes" ONLY if nearly all key identifiers from the search query are present in the title
- "no" if even one important keyword (brand, model number, product type) is missing
- "no" if the product is a different variant, accessory, or compatible item
- "no" if quantities/sizes differ significantly (e.g. searched "5kg" but found "1kg")

Examples:
Search: "MuscleTech Mass Tech Extreme 2000 5.44kg" | Title: "Muscletech Mass Tech Extreme 2000 High Protein Weight Gainer 5.44kg" → yes
Search: "MuscleTech Mass Tech Extreme 2000 5.44kg" | Title: "BN BAGRI NUTRITION Anabolic Muscle Mass Gainer 10lb" → no
Search: "iPhone 15 128GB" | Title: "Apple iPhone 15 Pro 128GB" → no  
Search: "iPhone 15 128GB" | Title: "Apple iPhone 15 128 GB Black" → yes
Search: "Sony WH-1000XM5" | Title: "Sony WH-1000XM5 Wireless Headphones" → yes
Search: "Sony WH-1000XM5" | Title: "Sony WH-1000XM4 Wireless Headphones" → no

Answer with ONLY "yes" or "no". No explanation.`;

  const answer = await huggingFaceInference(prompt);

  if (!answer) {
    console.warn(`[HuggingFace] Relevance check failed — rejecting to be safe`);
    return false;
  }

  const verdict = answer.trim().toLowerCase();
  console.log(`[HuggingFace] query="${searchQuery}" | title="${pdpTitle}" | verdict="${verdict}"`);

  return verdict.startsWith('yes');
}

const UAS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
];

async function configPage(page) {
  await page.setUserAgent(UAS[Math.floor(Math.random() * UAS.length)]);
  await page.setExtraHTTPHeaders({
    'Accept-Language': 'en-IN,en;q=0.9',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Upgrade-Insecure-Requests': '1',
  });
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, 'webdriver',  { get: () => false });
    Object.defineProperty(navigator, 'plugins',    { get: () => [1,2,3,4,5] });
    Object.defineProperty(navigator, 'languages',  { get: () => ['en-IN','en'] });
    window.chrome = { runtime: {} };
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ─────────────────────────────────────────────
// Currency helpers
// ─────────────────────────────────────────────

function formatINR(amount) {
  if (amount == null) return null;
  return '₹' + Number(amount).toLocaleString('en-IN', { maximumFractionDigits: 0 });
}

function formatUSD(amount) {
  if (amount == null) return null;
  return '$' + Number(amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// ─────────────────────────────────────────────
// Title relevance check
// Returns true if the page title looks related to the search query.
// Splits the query into tokens and checks how many appear in the title.
// ─────────────────────────────────────────────
function isTitleRelevant(pageTitle, query, threshold = 0.4) {
  const normalize = str => str.toLowerCase().replace(/[^a-z0-9 ]/g, ' ');
  const tokens = normalize(query).split(/\s+/).filter(t => t.length > 2);
  if (!tokens.length) return true;
  const title = normalize(pageTitle);
  const matches = tokens.filter(t => title.includes(t)).length;
  return (matches / tokens.length) >= threshold;
}

// ─────────────────────────────────────────────
// Amazon.in  →  { raw, inr, usd, title, url, image }
//
// FIX: navigate to the first product's detail page, then scrape price
// from the canonical PDP selectors. This avoids picking up ad/sponsored
// prices or prices from unrelated products on the search results page.
// ─────────────────────────────────────────────
async function scrapeAmazon(product, sendEvent = () => {}) {
  sendEvent({ status: 'Scraping Amazon...' });
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await configPage(page);

    const searchUrl = `https://www.amazon.in/s?k=${encodeURIComponent(product)}`;
    console.log(`[Amazon] → ${searchUrl}`);
    await page.goto(searchUrl, { waitUntil: 'networkidle2', timeout: 45000 });
    await sleep(1200 + Math.random() * 800);

    const searchTitle = await page.title();

    // Grab the href of the first organic (non-sponsored) product result.
    // Amazon wraps each result in a [data-component-type="s-search-result"] div.
    // The product link is the first <a class="a-link-normal"> that contains "/dp/".
    const productUrls = await page.evaluate(() => {
      const results = Array.from(
        document.querySelectorAll('[data-component-type="s-search-result"]')
      );
      const urls = [];
      for (const card of results) {
        if (card.querySelector('.puis-sponsored-label-text, [data-component-type="sp-sponsored-result"]')) {
          continue;
        }
        const links = Array.from(card.querySelectorAll('a.a-link-normal[href]'));
        for (const a of links) {
          const href = a.getAttribute('href');
          if (href && href.includes('/dp/')) {
            urls.push('https://www.amazon.in' + href.split('?')[0]);
            break;
          }
        }
      }
      return urls.slice(0, 5); // try up to 5 results
    });
    
    if (!productUrls.length) {
      console.log('[Amazon] ✗ no product URLs found on search page');
      sendEvent({ status: 'No product URLs found on Amazon.' });
      return null;
    }
    sendEvent({ status: `Found ${productUrls.length} potential products on Amazon. Checking relevance...` });
    
    let price = null;
    let approvedTitle = null;
    let approvedUrl = null;
    let imageUrl = null;
    
    for (const [i, productUrl] of productUrls.entries()) {
      sendEvent({ status: `[Amazon] Checking product ${i + 1}/${productUrls.length}...` });
      console.log(`[Amazon] trying: ${productUrl}`);
      await page.goto(productUrl, { waitUntil: 'networkidle2', timeout: 45000 });
      await sleep(1000 + Math.random() * 600);
    
      const pdpTitle = await page.title();
      console.log(`[Amazon] PDP title: "${pdpTitle}"`);
    
      const relevant = await isTitleRelevant(pdpTitle, product);
      if (!relevant) {
        sendEvent({ status: `[Amazon] Product ${i + 1} not relevant. Trying next...` });
        console.warn(`[Amazon] ✗ Llama3 rejected — "${pdpTitle}" | trying next result...`);
        await page.goto(searchUrl, { waitUntil: 'networkidle2', timeout: 45000 }); // go back
        continue;
      }
    
      sendEvent({ status: `[Amazon] Product ${i + 1} is relevant. Scraping details...` });
    
      console.log(`[Amazon] ✓ Llama3 approved — "${pdpTitle}"`);
    
      // PDP-specific price selectors
      const priceSelectors = [
        '#priceblock_ourprice',
        '#priceblock_dealprice',
        '#priceblock_saleprice',
        'span#price_inside_buybox',
        '.a-price .a-offscreen',
        '.a-price-whole',
        '#apex_offerDisplay_desktop .a-price .a-offscreen',
        '#corePrice_feature_div .a-price .a-offscreen',
        '#corePriceDisplay_desktop_feature_div .a-price .a-offscreen',
      ];
    
      for (const sel of priceSelectors) {
        try {
          await page.waitForSelector(sel, { timeout: 4000 });
          const raw = await page.$eval(sel, el =>
            (el.innerText || el.textContent || '').replace(/[^0-9.]/g, '')
          );
          const val = parseFloat(raw);
          if (val > 1) {
            console.log(`[Amazon] ✓ price ${val} via "${sel}"`);
            price = val;
            break;
          }
        } catch { /* try next selector */ }
      }
    
      if (price) {
        approvedTitle = pdpTitle;
        approvedUrl   = productUrl;
        
        // Scrape image
        const imageSelectors = [
          '#landingImage',
          '#imgBlkFront',
          '#ivLargeImage',
          '#maina_image-container .a-dynamica_image',
        ];

        for (const sel of imageSelectors) {
          try {
            await page.waitForSelector(sel, { timeout: 2000 });
            imageUrl = await page.$eval(sel, el => el.getAttribute('src'));
            if (imageUrl) {
              console.log(`[Amazon] ✓ image found via "${sel}"`);
              break;
            }
          } catch { /* try next selector */ }
        }
        
        sendEvent({ status: 'Successfully scraped product from Amazon.' });
        break; // found a relevant product with a price — stop looping
      }
    }
    
    if (!price) {
      console.log('[Amazon] ✗ no relevant product with price found across all results');
      sendEvent({ status: 'Could not find a matching product with a price on Amazon.' });
      return null;
    }
    
    return {
      raw:   price,
      inr:   formatINR(price),
      usd:   null,
      title: approvedTitle,
      url:   approvedUrl,
      image: imageUrl,
    };
  } catch (err) {
    console.error(`[Amazon] ${err.message}`);
    sendEvent({ status: 'An error occurred while scraping Amazon.' });
    return null;
  } finally {
    await browser.close();
  }
}

// ─────────────────────────────────────────────
// Flipkart  →  { raw, inr, usd, title, url }
//
// FIX: click through to the first organic product card, then scrape the
// PDP price. Flipkart PDP has a stable ._30jeq3 / .Nx9bqj selector for
// the selling price (not the MRP strike-through).
// ─────────────────────────────────────────────
async function scrapeFlipkart(product, sendEvent = () => {}) {
  sendEvent({ status: 'Scraping Flipkart...' });
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await configPage(page);

    const searchUrl = `https://www.flipkart.com/search?q=${encodeURIComponent(product)}&otracker=search`;
    console.log(`[Flipkart] → ${searchUrl}`);
    await page.goto(searchUrl, { waitUntil: 'networkidle2', timeout: 45000 });
    await sleep(1500 + Math.random() * 800);

    
    // Dismiss login modal
    for (const sel of ['button._2KpZ6l._2doB4z', 'button[class*="close"]', '._2doB4z']) {
      try {
        const btn = await page.$(sel);
        if (btn) { await btn.click(); console.log('[Flipkart] modal dismissed'); break; }
      } catch { /* ignore */ }
    }

    // Find the first product card link.
    // Flipkart search results: each card is wrapped in a <div class="_1AtVbE"> or similar.
    // The clickable product title link reliably contains "/p/" in its href.
    const productUrls = await page.evaluate((query) => {
      const normalize = str => str.toLowerCase().replace(/[^a-z0-9 ]/g, ' ');
      const keywords = normalize(query).split(/\s+/).filter(t => t.length > 2);
    
      const urls = [];
      const seen = new Set();
    
      // Target Flipkart's search result grid items
      // Each organic result is inside a container with a data-id attribute
      const cards = Array.from(document.querySelectorAll(
        'div[data-id], div._1AtVbE, div.tUxRFH, div._13oc-S, div.cPHDOP'
      ));
    
      for (const card of cards) {
        const cardText = (card.innerText || card.textContent || '').toLowerCase();
    
        // ── Skip sponsored cards ──
        if (cardText.includes('sponsored')) continue;
    
        // ── Get the product link ──
        const link = card.querySelector('a[href*="/p/"]');
        if (!link) continue;
    
        const rawHref = link.getAttribute('href') || '';
        if (!rawHref.includes('/p/')) continue;
    
        // ── CRITICAL: strip ALL query params — only keep the clean /p/ path ──
        const cleanPath = rawHref.split('?')[0];
        const full = cleanPath.startsWith('http')
          ? cleanPath
          : 'https://www.flipkart.com' + cleanPath;
    
        if (seen.has(full)) continue;
    
        // ── Keyword pre-filter on the card title ──
        const titleEl = card.querySelector(
          'div._4rR01T, a.IRpwTa, div.KzDlHZ, a[title], div.WKTcLC, div.fMghEO'
        );
        const titleText = normalize(
          titleEl?.innerText || titleEl?.getAttribute('title') || cardText
        );
    
        if (keywords.length > 0) {
          const matches = keywords.filter(k => titleText.includes(k)).length;
          if ((matches / keywords.length) < 0.5) continue; // skip obvious mismatches
        }
    
        seen.add(full);
        urls.push(full);
        if (urls.length >= 5) break;
      }
    
      return urls;
    }, product);
    
    if (!productUrls.length) {
      console.log('[Flipkart] ✗ no product URLs found on search page');
      sendEvent({ status: 'No product URLs found on Flipkart.' });
      return null;
    }
    sendEvent({ status: `Found ${productUrls.length} potential products on Flipkart. Checking relevance...` });
    
    const PROMO_RE = /\boff\b|emi|per month|cashback|coupon|exchange|instant|save|extra|voucher|discount/i;
    
    let price = null;
    let approvedTitle = null;
    let approvedUrl = null;
    let imageUrl = null;
    
    for (const [i, productUrl] of productUrls.entries()) {
      sendEvent({ status: `[Flipkart] Checking product ${i + 1}/${productUrls.length}...` });
      console.log(`[Flipkart] trying: ${productUrl}`);
      await page.goto(productUrl, { waitUntil: 'networkidle2', timeout: 45000 });
      await sleep(1000 + Math.random() * 600);
    
      const pdpTitle = await page.title();
      console.log(`[Flipkart] PDP title: "${pdpTitle}"`);
    
      const relevant = await isTitleRelevant(pdpTitle, product);
      if (!relevant) {
        sendEvent({ status: `[Flipkart] Product ${i + 1} not relevant. Trying next...` });
        console.warn(`[Flipkart] ✗ Llama3 rejected — "${pdpTitle}" | trying next result...`);
        await page.goto(searchUrl, { waitUntil: 'networkidle2', timeout: 45000 }); // go back
        continue;
      }
    
      sendEvent({ status: `[Flipkart] Product ${i + 1} is relevant. Scraping details...` });
    
      console.log(`[Flipkart] ✓ Llama3 approved — "${pdpTitle}"`);
    
      // Strategy 1: visual prominence scan
      price = await page.evaluate((PROMO_SRC) => {
        const PROMO_RE = new RegExp(PROMO_SRC, 'i');
    
        function isPromoAdjacent(el, levels = 4) {
          let node = el.parentElement;
          for (let i = 0; i < levels && node; i++) {
            const snippet = (node.innerText || node.textContent || '').slice(0, 300);
            if (PROMO_RE.test(snippet)) return true;
            node = node.parentElement;
          }
          return false;
        }
    
        function prominenceScore(el) {
          const cs = window.getComputedStyle(el);
          const fontSize   = parseFloat(cs.fontSize)   || 14;
          const fontWeight = parseFloat(cs.fontWeight)  || 400;
          return fontSize * (fontWeight >= 600 ? 2 : 1);
        }
    
        const btn = Array.from(document.querySelectorAll('button, a')).find(b =>
          /buy now|add to cart/i.test(b.innerText || b.textContent || '')
        );
    
        let buyBox = null;
        if (btn) {
          let node = btn.parentElement;
          for (let i = 0; i < 10 && node; i++) {
            if (/₹/.test(node.innerText || node.textContent || '')) { buyBox = node; break; }
            node = node.parentElement;
          }
        }
    
        const searchRoot = buyBox || document.body;
        const walker = document.createTreeWalker(searchRoot, NodeFilter.SHOW_ELEMENT);
        const candidates = [];
    
        while (walker.nextNode()) {
          const el = walker.currentNode;
          if (el.children.length !== 0) continue;
          const txt = (el.innerText || el.textContent || '').trim();
          if (!/^₹[\d,]+$/.test(txt)) continue;
          if (isPromoAdjacent(el)) continue;
          const cs = window.getComputedStyle(el);
          if (cs.textDecoration?.includes('line-through')) continue;
          const parentCs = window.getComputedStyle(el.parentElement || el);
          if (parentCs.textDecoration?.includes('line-through')) continue;
          const val = parseFloat(txt.replace(/[^0-9]/g, ''));
          if (!val) continue;
          candidates.push({ val, score: prominenceScore(el) });
        }
    
        if (!candidates.length) return null;
        candidates.sort((a, b) => b.score - a.score);
        return candidates[0].val;
      }, PROMO_RE.source);
    
      if (price) console.log(`[Flipkart] ✓ price ${price} via prominence scan`);
    
      // Strategy 2: class name fallback
      if (!price) {
        for (const sel of ['._30jeq3', '.Nx9bqj', '._16Jk6d']) {
          try {
            await page.waitForSelector(sel, { timeout: 3000 });
            const { val, isPromo } = await page.$eval(sel, (el, promoSrc) => {
              const PROMO_RE = new RegExp(promoSrc, 'i');
              const txt = (el.innerText || el.textContent || '').trim();
              const val = parseFloat(txt.replace(/[^0-9]/g, ''));
              let node = el.parentElement;
              for (let i = 0; i < 4 && node; i++) {
                if (PROMO_RE.test((node.innerText || '').slice(0, 200))) return { val, isPromo: true };
                node = node.parentElement;
              }
              return { val, isPromo: false };
            }, PROMO_RE.source);
            if (val && !isPromo) { price = val; break; }
          } catch { /* try next */ }
        }
      }
    
      if (price) {
        approvedTitle = pdpTitle;
        approvedUrl   = productUrl;
        
        // Scrape image
        imageUrl = await page.evaluate(() => {
          const images = Array.from(document.querySelectorAll('img'));
          let bestImage = null;
          let maxArea = 0;

          for (const img of images) {
            const width = img.naturalWidth || img.width;
            const height = img.naturalHeight || img.height;
            const area = width * height;

            if (width < 100 || height < 100) {
              continue;
            }

            if (area > maxArea) {
              maxArea = area;
              bestImage = img;
            }
          }

          if (bestImage) {
            let finalSrc = bestImage.src;
            if (finalSrc && finalSrc.startsWith('data:image')) {
              finalSrc = bestImage.dataset.src || finalSrc;
            }
            // Ensure we get a clean URL
            return finalSrc ? finalSrc.split('?')[0] : null;
          }
          return null;
        });

        if (imageUrl) {
          console.log(`[Flipkart] ✓ image found: ${imageUrl}`);
        } else {
          console.log('[Flipkart] ✗ image not found');
        }
        
        sendEvent({ status: 'Successfully scraped product from Flipkart.' });
        break; // found a relevant product with a price — stop looping
      }
    }
    
    if (!price) {
      console.log('[Flipkart] ✗ no relevant product with price found across all results');
      sendEvent({ status: 'Could not find a matching product with a price on Flipkart.' });
      return null;
    }
    
    return {
      raw:   price,
      inr:   formatINR(price),
      usd:   null,
      title: approvedTitle,
      url:   approvedUrl,
      image: imageUrl,
    };
  } catch (err) {
    console.error(`[Flipkart] ${err.message}`);
    sendEvent({ status: 'An error occurred while scraping Flipkart.' });
    return null;
  } finally {
    await browser.close();
  }
}

// ─────────────────────────────────────────────
// Aggregate
// ─────────────────────────────────────────────
async function getPrices(userQuery, sendEvent = () => {}) {
  sendEvent({ status: 'Optimizing search query...' });
  const optimizedQuery = await optimizeSearchQuery(userQuery);
  sendEvent({ status: `Optimized query: "${optimizedQuery}". Starting scrape...` });
  console.log(`[Search] Using optimized query: "${optimizedQuery}"`);

  const [amazon, flipkart] = await Promise.all([
    scrapeAmazon(optimizedQuery, sendEvent),
    scrapeFlipkart(optimizedQuery, sendEvent)
  ]);

  const stores = { amazon, flipkart };

  let cheaper = null, lowestPrice = Infinity;
  for (const [store, data] of Object.entries(stores)) {
    if (data && data.raw < lowestPrice) {
      lowestPrice = data.raw;
      cheaper = store;
    }
  }

  sendEvent({ status: 'Scraping complete. Finalizing results...' });

  return {
    product: userQuery,
    optimizedQuery,
    stores,
    cheaper,
    image: amazon?.image || flipkart?.image || null
  };
}

// ─────────────────────────────────────────────
// Routes
// ─────────────────────────────────────────────
app.get('/api/search', async (req, res) => {
  const product = (req.query.product || '').trim();
  if (!product) {
    return res.status(400).json({ error: 'Provide a "product" query parameter.' });
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  });

  const sendEvent = (data) => {
    if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    }
  };

  try {
    const result = await getPrices(product, sendEvent);
    sendEvent(result);
  } catch (err) {
    console.error('[SSE route]', err);
    sendEvent({ status: 'An error occurred during scraping.' });
  } finally {
    if (!res.writableEnded) {
      res.end();
    }
  }
});

app.post('/api/search', upload.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'POST requests to /api/search are for CSV uploads only. Please provide a file.' });
  }

  const rows = [];
  await new Promise((resolve, reject) => {
    fs.createReadStream(req.file.path)
      .pipe(csv())
      .on('data', row => rows.push(row))
      .on('end',  resolve)
      .on('error', reject);
  });
  fs.unlink(req.file.path, () => {});

  if (!rows.length)
    return res.status(400).json({ error: 'CSV is empty.' });

  const productNames = rows.map(r => (r.product_name || '').trim()).filter(Boolean);
  if (!productNames.length)
    return res.status(400).json({ error: 'CSV must have a "product_name" column.' });

  try {
    // Note: The CSV route does not support SSE progress updates in this implementation.
    const results = await Promise.all(productNames.map(p => getPrices(p)));
    return res.json(results);
  } catch (err) {
    console.error('[CSV route]', err);
    return res.status(500).json({ error: 'Failed to fetch prices for CSV.' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Backend running on port ${PORT}`));