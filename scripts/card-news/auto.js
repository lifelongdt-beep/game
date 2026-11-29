#!/usr/bin/env node
// 재부키 카드뉴스(docs/briefing-infographic.html)를 Claude 없이 스크립트만으로 만든다(2026-11-29 사용자 요청: "토큰 쓰기 싫어").
//   node scripts/card-news/auto.js [--index docs/index.html] [--dry]
//
// 예전에는 Claude 예약 작업이 후보를 읽고 골라 제목·요약을 새로 썼다. 이제는 정해진 규칙으로만 만든다.
//  1) 고르기: candidates.js와 같은 규칙(등급 [A정책] > [A] > [B], 매체 수, 오늘 발행, 검단 부동산 우선, AA17·국가 교통계획 필수,
//     최근 카드에 쓴 기사·3일 넘은 기사·[제외] 빼기)으로 점수를 매겨 표지 1 → 이슈 1~3 → 오버레이 1을 고른다. 같은 사건은 한 번만.
//  2) 기사 읽기: Playwright로 구글 뉴스 링크를 열어 대표 설명·본문 첫머리·대표 사진을 읽는다(news-summary.js와 같은 방식).
//  3) 문구: 표지·이슈 제목은 기사 제목을 줄로 나눈 것, 요약은 기사 첫머리 문장을 그대로 옮긴 것(AI 요약 아님).
//     재부키 인사이트는 docs/insight-facts.md에서 주제가 맞고 60일 안에 확인한 항목을 쓰고, 없으면 고정 안내 문구를 쓴다.
//  4) build-card.js로 조립하고 validate-card.js로 레이아웃을 검사한다. 검사에 걸리면 글을 줄여 한 번 더, 그래도 안 되면
//     카드를 그대로 둔다(종료 코드 0, 워크플로는 계속).
// 고를 후보가 3건(표지·이슈·오버레이)이 안 되면 카드를 바꾸지 않는다.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
process.chdir(ROOT);
const argv = process.argv.slice(2);
const getOpt = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const INDEX_PATH = path.resolve(getOpt('--index') || 'docs/index.html');
const CARD_PATH = path.resolve('docs/briefing-infographic.html');
const DRY = argv.includes('--dry');

const cand = require('./candidates');
const { tierOf } = require('../news-tier');
const { GEOMDAN_MUST_RE, TRANSPORT_PLAN_RE } = require('../geomdan-common');
const summary = require('../news-summary');

const log = (...a) => console.log('[카드뉴스 자동]', ...a);

// ---- 1) 고르기 ----
// 구글 뉴스 제목 끝의 " - 매체명"(가끔 두 번 붙음)을 떼어 낸다.
const headOf = (title) => {
  let t = String(title || '').trim();
  for (let i = 0; i < 3; i++) {
    const k = t.lastIndexOf(' - ');
    if (k <= 0 || t.length - k - 3 > 20) break;
    t = t.slice(0, k).trim();
  }
  return t;
};
const outletOf = (title) => (title.lastIndexOf(' - ') > 0 ? title.slice(title.lastIndexOf(' - ') + 3).trim() : '');
const TIER_SCORE = { P: 400, A: 300, B: 120, '-': 0 };
// 사람이 고를 때 빼던 것들: 사건·수사, 금융사 상품·실적 홍보, 지자체 행사·시설 소식, 연예·스포츠.
const SKIP_RE = /송치|기소|구속|입건|검거|혐의|적발|선고|재판|압수수색|횡령|사기|(?:은행|뱅크|카드|보험|증권|캐피탈|저축은행).{0,20}(?:누적|실적|출시|이벤트|상품|프로모션|돌파|상회|달성)|(?:누적|실적|출시|이벤트|상품|프로모션).{0,20}(?:은행|뱅크)|코인|비트코인|이더리움|가상자산|가상화폐|달러 지킬까|협약|정산금|비위|어린이|목조|축제|캠페인|봉사|기부|후원|교육생|설명회|박람회|간담회|시상|수상|업무협약|MOU|연예|배우|가수|야구|축구|골프|불이 나|불나|화재|화상|숨져|숨진|사망|부상|추락|교통사고|실종|워크숍|세미나|포럼|토론회|견본주택|모델하우스|홍보관|어업/i;
// 교통 계획 기사 중 지자체·의원의 반영 촉구·결의 같은 건의성 기사(검단 근처가 아니면 뺀다).
const LOBBY_RE = /촉구|결의|건의|사활|염원|유치|요청|보완해야|포함해야|반영해야|서명/;
const NEAR_RE = /인천|검단|김포|부천|계양|서구|청라|일산|마곡|수도권|GTX|서부권/;

function similar(a, b) {
  const ga = cand.bigrams(headOf(a));
  const gb = cand.bigrams(headOf(b));
  if (!ga.size || !gb.size) return false;
  let hit = 0;
  for (const x of ga) if (gb.has(x)) hit++;
  return hit / Math.min(ga.size, gb.size) >= 0.5;
}

function pick(html) {
  const all = [...cand.parseSection(html, '<h2>📰 부동산 뉴스</h2>'), ...cand.parseSection(html, '<h2>🏙️ 검단신도시 뉴스</h2>')];
  const cards = cand.recentCards();
  const scored = [];
  for (const a of all) {
    const tier = tierOf(a.title);
    const head = headOf(a.title);
    const aa17 = GEOMDAN_MUST_RE.test(a.title);
    const plan = !aa17 && TRANSPORT_PLAN_RE.test(a.title);
    // 먼 지역의 반영 촉구·결의 기사는 검단 독자와 관계가 없으니 쓰지 않는다.
    if (plan && LOBBY_RE.test(head) && !NEAR_RE.test(head)) continue;
    const must = aa17 || plan;
    const age = cand.daysSince(a.pub);
    if (cand.usedMark(a.title, cards)) continue;
    if (age !== null && age >= cand.STALE_DAYS) continue;
    if (!must && tier === 'X') continue;
    if (!must && SKIP_RE.test(headOf(a.title))) continue;
    if (!must && tier === '-' && !(a.src >= 3)) continue;
    let score = TIER_SCORE[tier] || 0;
    if (must) score += 2000;
    if (cand.isGeomdanRealEstate(a.title)) score += 250;
    score += Math.min(a.src || 0, 15) * 15;
    if (age === 0) score += 40;
    if (plan && NEAR_RE.test(head)) score += 300;
    scored.push({ ...a, tier, must, plan, score });
  }
  scored.sort((x, y) => y.score - x.score);
  // 교통 계획 필수 기사는 가장 나은 한 건만 필수로 두고, 나머지는 필수 가산점을 뺀다.
  let planSeen = false;
  for (const a of scored) {
    if (!a.plan) continue;
    if (planSeen) { a.score -= 2000; a.must = false; }
    planSeen = true;
  }
  scored.sort((x, y) => y.score - x.score);
  const chosen = [];
  for (const a of scored) {
    if (chosen.some((c) => similar(c.title, a.title))) continue;
    // 세 건(표지·이슈·오버레이)을 넘어서는 이슈는 점수가 충분할 때만 더한다(억지로 채우지 않음).
    if (chosen.length >= 3 && a.score < 150) break;
    chosen.push(a);
    if (chosen.length >= 5) break;
  }
  return chosen;
}

// ---- 2) 기사 읽기 ----
const { resolveOne } = require('../resolve-article-images');

async function readAll(list) {
  let browser;
  try {
    browser = await require('playwright').chromium.launch();
  } catch (err) {
    log('브라우저를 열 수 없어 기사 본문·사진 없이 만듭니다:', String(err.message).split('\n')[0]);
  }
  for (const a of list) {
    a.desc = '';
    a.body = '';
    a.img = '';
    if (!browser) continue;
    try {
      // 이미지 추출 작업에서 검증된 방식(구글 뉴스 SPA 리다이렉트 → 언론사 페이지)을 그대로 쓴다.
      const art = await resolveOne(browser, a.link);
      if (art.error) throw new Error(art.error);
      a.desc = art.desc || '';
      a.body = art.body || '';
      const bad = /로고|작은 썸네일/.test(art.note || '');
      a.img = art.image && art.hotlinkOk && !bad && /^https:/.test(art.image) ? art.image : '';
    } catch (err) {
      log('기사 읽기 실패:', headOf(a.title).slice(0, 40), String(err.message).split('\n')[0]);
    }
  }
  if (browser) await browser.close().catch(() => {});
}

// ---- 3) 문구 ----
// 기사 첫머리에서 요약을 뽑는다(제목만 되풀이하면 버림). 없으면 제목을 문장처럼 쓴다.
function leadText(a, max) {
  const norm = (s) => s.replace(/[^가-힣A-Za-z0-9]/g, '');
  const t = norm(headOf(a.title));
  const ok = (s) => {
    const n = norm(s);
    return n.length >= 40 && !(t && (n === t || (t.includes(n) && n.length < t.length + 10)));
  };
  const d = summary.cleanLead(a.desc);
  const b = summary.cleanLead(a.body);
  const chosen = ok(d) && !/\.\.\.$|…$/.test(d) ? d : ok(b) ? b : ok(d) ? d : '';
  if (chosen) return summary.shorten(chosen, max);
  return `${headOf(a.title)}.`;
}

// 제목을 n줄로 나눈다(단어 단위, 줄 길이를 고르게). 너무 길면 뒤 단어를 덜어 낸다.
function splitLines(text, n, maxLen) {
  text = text.replace(/\s+/g, ' ').trim();
  // 너무 길면 말줄임(…)·쉼표 앞부분만 쓴다(뒤 낱말을 잘라 뜻이 바뀌는 것보다 낫다).
  if (text.length > maxLen) {
    const seg = text.split(/…|\.\.\.|,\s/)[0].trim();
    if (seg.length >= 10 && seg.length <= maxLen) text = seg;
  }
  let words = text.split(' ');
  while (words.join(' ').length > maxLen && words.length > n) words = words.slice(0, -1);
  if (words.length <= n) return words;
  const total = words.join(' ').length;
  const lines = [];
  let cur = [];
  for (const w of words) {
    const target = total / n;
    if (cur.length && lines.length < n - 1 && (cur.join(' ') + ' ' + w).length > target + 2) {
      lines.push(cur.join(' '));
      cur = [];
    }
    cur.push(w);
  }
  lines.push(cur.join(' '));
  return lines;
}
// 제목 앞뒤의 [단독]·(종합)·말머리 따옴표 정리
const cleanHead = (t) =>
  headOf(t)
    .replace(/^\s*[[(【<][^\])】>]{1,12}[\])】>]\s*/, '') // 앞 말머리 [시세] (종합)
    .replace(/\s*[[【][^\]】]{1,12}[\]】]\s*$/, '') // 뒤 꼬리표 [머니뭐니]
    .replace(/\s*[[(【<](종합|속보|단독|포토|영상)\d*[\])】>]\s*/g, ' ')
    .replace(/[‘’“”"]/g, (q) => ('‘“"'.includes(q) ? '' : ''))
    .replace(/\s+/g, ' ')
    .trim();

const TAG_WORDS = [
  ['검단', '검단신도시'], ['AA17', '검단 AA17'], ['GTX', 'GTX'], ['철도', '철도'], ['광역교통', '광역교통'], ['지하철', '지하철'],
  ['주담대', '주담대'], ['대출', '대출'], ['DSR', 'DSR'], ['금리', '금리'], ['기준금리', '기준금리'], ['전세', '전세'], ['월세', '월세'],
  ['청약', '청약'], ['분양', '분양'], ['미분양', '미분양'], ['입주', '입주'], ['재건축', '재건축'], ['재개발', '재개발'],
  ['종부세', '종부세'], ['양도세', '양도세'], ['세금', '세금'], ['공시가', '공시가격'], ['토지거래허가', '토지거래허가'], ['규제', '규제'],
  ['공급', '주택공급'], ['집값', '집값'], ['아파트값', '아파트값'], ['거래량', '거래량'], ['실거래', '실거래'], ['인천', '인천'], ['서울', '서울'], ['수도권', '수도권'],
];
function tagsFor(list) {
  const text = list.map((a) => headOf(a.title)).join(' ');
  const tags = [];
  for (const [word, tag] of TAG_WORDS) {
    if (text.includes(word) && !tags.includes(tag) && !tags.some((t) => t.includes(tag) || tag.includes(t))) tags.push(tag);
    if (tags.length === 3) break;
  }
  for (const t of ['부동산', '검단신도시', '오늘의 뉴스']) if (tags.length < 3 && !tags.includes(t)) tags.push(t);
  return tags.slice(0, 3).map((t) => `# ${t}`);
}

// 재부키 인사이트: insight-facts.md에서 기사 제목과 겹치는 낱말이 가장 많은 항목(60일 안 확인)을 쓴다.
function insightFor(a) {
  const file = path.resolve('docs/insight-facts.md');
  const fallback = '재부키 체크: 정책·지표 기사는 발표 단계인지 시행된 것인지, 대상과 시기가 어떻게 되는지 기사 원문에서 꼭 확인하세요. 검단 실거래 흐름은 아래 순위에서 함께 볼 수 있어요.';
  if (!fs.existsSync(file)) return fallback;
  const text = fs.readFileSync(file, 'utf8');
  const head = cleanHead(a.title);
  const words = new Set((head.match(/[가-힣A-Za-z0-9]{2,}/g) || []).flatMap((w) => [w, w.slice(0, 2)]));
  const today = Date.now() + 9 * 3600e3;
  let best = null;
  for (const sec of text.split(/^## /m).slice(1)) {
    const m = /^(.+?) \(확인 (\d{4}-\d{2}-\d{2})\)\n([\s\S]*)$/.exec(sec);
    if (!m || (today - Date.parse(m[2])) / 864e5 > 60) continue;
    const topic = m[1];
    const tw = topic.match(/[가-힣A-Za-z0-9]{2,}/g) || [];
    const hit = tw.filter((w) => words.has(w) || words.has(w.slice(0, 2))).length;
    if (hit >= 1 && (!best || hit > best.hit)) best = { hit, body: m[3] };
  }
  if (!best) return fallback;
  const lines = best.body.split('\n').map((l) => l.replace(/^\s*-\s*/, '').trim()).filter(Boolean);
  let out = '';
  for (const l of lines) {
    if ((out + ' ' + l).length > 230) break;
    out = (out + ' ' + l).trim();
  }
  return out || fallback;
}

function buildContent(list, short) {
  const max = short ? 130 : 200;
  const [cover, ...rest] = list;
  const overlay = rest.length >= 2 ? rest[rest.length - 1] : null;
  const issues = overlay ? rest.slice(0, -1) : rest;
  const ch = cleanHead(cover.title);
  const headline = splitLines(ch, 3, short ? 30 : 60);
  const img = (a) => (a.img ? { img: a.img, alt: cleanHead(a.title) } : {});
  const outlets = [...new Set(list.map((a) => outletOf(a.title)).filter(Boolean))];
  const content = {
    cover: { ...img(cover), headline, highlight: headline.length > 1 ? 1 : 0, summary: leadText(cover, short ? 160 : 240), tags: tagsFor(list) },
    issues: issues.slice(0, 4).map((a) => {
      const lines = splitLines(cleanHead(a.title), 2, short ? 26 : 50);
      return { ...img(a), title: lines.join('\n'), text: leadText(a, max) };
    }),
    outlets: outlets.join(' / ') || '구글 뉴스',
    overlay: null,
    sources: { cover: outletOf(cover.title) || '구글 뉴스', split: issues.map((a) => outletOf(a.title)).filter(Boolean).join(' + ') || '구글 뉴스', overlay: '' },
  };
  const o = overlay || cover;
  const ol = splitLines(cleanHead(o.title), 2, short ? 26 : 44);
  content.overlay = {
    ...img(o),
    script: { P: '오늘의 정책 체크', A: '시장 지표 체크', B: '검단·인천 소식' }[o.tier] || '오늘의 흐름',
    lead: ol.length === 2 ? ol : [ol[0]],
    body: leadText(o, short ? 120 : 170),
    insight: insightFor(o),
    source: outletOf(o.title) || '구글 뉴스',
  };
  content.sources.overlay = content.overlay.source;
  if (!overlay) content.issues = content.issues.length ? content.issues : [{ title: ch, text: content.cover.summary }];
  return { content, links: [cover, ...issues.slice(0, 4), o].map((a) => a.link) };
}

// ---- 4) 조립·검증 ----
function runNode(script, args) {
  const r = spawnSync('node', [path.join(__dirname, script), ...args], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64e6 });
  return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

async function main() {
  const html = fs.readFileSync(INDEX_PATH, 'utf8');
  const list = pick(html);
  log(`고른 기사 ${list.length}건:`);
  list.forEach((a, i) => log(`  ${i + 1}. [${a.tier}${a.must ? '·필수' : ''} 점수 ${a.score}] ${a.title.slice(0, 70)}`));
  if (list.length < 3) {
    log('쓸 만한 기사가 3건이 안 돼 오늘은 카드를 바꾸지 않습니다.');
    return;
  }
  await readAll(list);
  log(`사진 ${list.filter((a) => a.img).length}/${list.length}건, 본문 ${list.filter((a) => a.desc || a.body).length}/${list.length}건`);
  const backup = fs.readFileSync(CARD_PATH, 'utf8');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'card-auto-'));
  for (const short of [false, true]) {
    const { content, links } = buildContent(list, short);
    fs.writeFileSync(path.join(dir, 'content.json'), JSON.stringify(content, null, 2));
    fs.writeFileSync(path.join(dir, 'links.txt'), links.join('\n') + '\n');
    const build = runNode('build-card.js', ['--content', path.join(dir, 'content.json'), '--index', INDEX_PATH, '--links', path.join(dir, 'links.txt')]);
    if (build.code !== 0) {
      log('조립 실패:', (build.err || build.out).slice(-400));
      fs.writeFileSync(CARD_PATH, backup);
      continue;
    }
    const val = runNode('validate-card.js', []);
    const bad = val.out.split('\n').filter((l) => /^\[\d+px\]/.test(l) && !/ OK /.test(l));
    if (val.code === 0 && !bad.length) {
      log(`완료: 표지 "${content.cover.headline.join(' ')}"${short ? ' (글을 줄여서)' : ''}`);
      if (DRY) {
        fs.writeFileSync(path.join(dir, 'card.html'), fs.readFileSync(CARD_PATH));
        fs.writeFileSync(CARD_PATH, backup);
        log('--dry: 카드 파일은 되돌렸고 결과는', dir);
      }
      return;
    }
    log('레이아웃 검사 실패' + (short ? '' : ', 글을 줄여 다시 만듭니다') + ':', (bad.join(' | ') || val.err || val.out).slice(0, 400));
    fs.writeFileSync(CARD_PATH, backup);
  }
  log('카드를 바꾸지 않고 그대로 둡니다.');
}

main().catch((err) => {
  console.error('[카드뉴스 자동] 오류:', err.stack || err.message);
  process.exitCode = 0; // 카드 갱신 실패로 뉴스 페이지 갱신까지 막지 않는다
});
