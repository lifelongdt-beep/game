#!/usr/bin/env node
'use strict';

// 지역 선택형 아침 브리핑 데이터 수집.
// 전국 시군구(scripts/regions-kr.json)마다 동네 부동산 뉴스와 최근 실거래를 모으고,
// 주제별 전국 부동산 뉴스를 모아 docs/regions/data/에, 아파트별 과거 매매·전월세 기록을 docs/regions/apt/에 JSON으로 쓴다. 화면(docs/regions/index.html)은 이 JSON을
// 읽어 동네·주제·법정동 선택과 '나만의 동네'(여러 법정동 + 아파트 넣고 빼기, 기기에 저장)를 브라우저에서 처리한다. 기존 검단 카드뉴스·카카오톡(kakao-realestate-news.js)과는
// 따로 돌고, 그쪽의 뉴스 수집·실거래 조회 함수만 가져다 쓴다.
//
// 환경 변수
//   DATA_GO_KR_SERVICE_KEY     국토부 실거래가 키. 없으면 실거래는 건너뛴다(뉴스는 그대로).
//   REGION_CODES               쉼표로 고른 시군구 코드만 새로 모은다(기본: 전부). 시험 실행용.
//   REGION_SKIP_NEWS=true      동네 뉴스 수집을 건너뛴다(실거래만 확인할 때).
//   REGION_TX_MONTHS           브리핑 화면 실거래 기간(개월, 기본 3).
//   REGION_TX_CONCURRENCY      실거래를 동시에 받는 시군구 수(기본 3).
//   REGION_TX_BUDGET_MS        시군구 하나에 쓰는 실거래 조회 시간(기본 300000 = 5분).
//   REGION_TOTAL_BUDGET_MS     실거래 전체 시간 예산(기본 4200000 = 70분). 넘으면 남은 곳은 쌓아 둔 기록을 쓴다.
//   REGION_HIST_TRADE_MONTHS / REGION_HIST_RENT_MONTHS / REGION_REFRESH_MONTHS / REGION_CALL_LIMIT / REGION_RAW_DIR
//                              과거 기록 설정(regional-history.js 참고)
//   BLD_SERVICE_KEY            건축물대장 키(탑층 표시). 없으면 DATA_GO_KR_SERVICE_KEY를 쓴다. BLD_CALL_LIMIT(기본 8000)·BLD_MAX_AGE_DAYS(365)
//   REGION_OUT_DIR             출력 폴더(기본 docs/regions). 데이터는 그 아래 data/.

const fs = require('fs');
const path = require('path');
const { NEWS_QUERY, fetchNewsSafe, windowStart, sleep } = require('./kakao-realestate-news');
const history = require('./regional-history');
const { addSummaries } = require('./news-summary');
const { tierOf } = require('./news-tier');
const { pricePerPyeong, isRealEstateNews, TRANSPORT_PLAN_RE } = require('./geomdan-common');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.resolve(ROOT, process.env.REGION_OUT_DIR || 'docs/regions');
const DATA_DIR = path.join(OUT_DIR, 'data');
const APT_DIR = path.join(OUT_DIR, 'apt');
const SERVICE_KEY = process.env.DATA_GO_KR_SERVICE_KEY || '';
const TX_MONTHS = Number(process.env.REGION_TX_MONTHS || 3);
const TX_CONCURRENCY = Number(process.env.REGION_TX_CONCURRENCY || 3);
const TX_BUDGET_MS = Number(process.env.REGION_TX_BUDGET_MS || 300000);
const TOTAL_BUDGET_MS = Number(process.env.REGION_TOTAL_BUDGET_MS || 4200000);
// 뉴스 핵심 내용(기사 첫머리) 읽기에 쓰는 시간. 못 읽은 기사는 다음 날 이어서 읽는다.
const SUMMARY_BUDGET_MS = Number(process.env.REGION_SUMMARY_BUDGET_MS || 900000);
const SKIP_NEWS = process.env.REGION_SKIP_NEWS === 'true';
const LOCAL_NEWS_COUNT = 15;
const TOPIC_NEWS_COUNT = 8;
const MAIN_NEWS_COUNT = 10;
const NEWS_DELAY_MS = Number(process.env.REGION_NEWS_DELAY_MS || 400); // 구글 뉴스에 한꺼번에 몰리지 않게 요청 사이를 띄운다.

// 뉴스 방향(주제). 화면에서 고른 주제의 기사만 보여준다. 기사 하나가 여러 주제에 걸릴 수 있다.
// query는 주제별 전국 뉴스 검색어, re는 제목으로 주제를 붙이는 기준.
const TOPICS = [
  { key: 'subscription', label: '청약·분양', re: /청약|분양|입주자 ?모집|당첨|경쟁률|무순위|줍줍|견본주택|모델하우스/,
    query: '(청약 OR 분양 OR 무순위 OR 경쟁률 OR "입주자 모집") 아파트' },
  { key: 'policy', label: '정책·대출·세금', re: /대책|규제|대출|DSR|LTV|금리|주담대|세금|보유세|종부세|종합부동산세|양도세|취득세|재산세|토지거래허가|토허|조정대상|투기과열|국토부|국토교통부|금융위|기준금리/,
    query: '("부동산 대책" OR 주택담보대출 OR DSR OR 보유세 OR 양도세 OR 토지거래허가 OR 기준금리) 부동산' },
  { key: 'price', label: '시세·실거래', re: /시세|집값|매매가|실거래|신고가|거래량|아파트값|가격지수|호가|급매|미분양|상승세|하락세|오름세|내림세/,
    query: '(아파트값 OR 집값 OR 실거래 OR 신고가 OR 거래량 OR 매매가격지수 OR 미분양)' },
  { key: 'redevelop', label: '재개발·재건축', re: /재개발|재건축|정비사업|리모델링|정비구역|조합|안전진단|모아타운|신속통합|선도지구/,
    query: '(재건축 OR 재개발 OR 정비사업 OR 리모델링 OR 선도지구 OR 모아타운)' },
  { key: 'rent', label: '전월세', re: /전세|월세|임대차|역전세|갭투자|임대주택|보증금/,
    query: '(전세 OR 월세 OR 전월세 OR 임대차 OR 역전세 OR 전세가율) 아파트' },
  { key: 'transport', label: '교통·개발', // 국가철도망·광역교통 계획 같은 국가 교통 계획 기사(검단 카드뉴스가 반드시 넣는 기준)도 교통·개발로 본다.
    re: new RegExp(/GTX|철도|지하철|전철|노선|개통|착공|역세권|광역교통|고속도로|도로|신도시|택지|산업단지|개발사업|트램|BRT/.source + '|' + TRANSPORT_PLAN_RE.source),
    query: '(GTX OR 광역철도 OR "지하철 연장" OR 개통 OR 착공 OR 신도시 OR 택지) 부동산' },
];
const LOCAL_TOPIC_QUERY = '(부동산 OR 아파트 OR 분양 OR 청약 OR 재건축 OR 재개발 OR 전세 OR 집값 OR 실거래 OR 개통 OR 착공 OR 신도시)';

const headOf = (title) => (title.lastIndexOf(' - ') > 0 ? title.slice(0, title.lastIndexOf(' - ')) : title);
const topicsOf = (title) => TOPICS.filter((t) => t.re.test(headOf(title))).map((t) => t.key);

function kstNow() {
  return new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Seoul' }));
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data) + '\n');
}

// ── 지역 목록 ──────────────────────────────────────────

// 동네 뉴스로 볼 제목 기준. "수원시 장안구"처럼 시 아래 구는 구 이름이나 시 이름(수원)이 있으면 되고,
// 같은 이름이 여러 곳에 있는 중구·고성군 등은 시·도 이름(인천)도 함께 있어야 한다.
function newsRuleFor(region, duplicateNames) {
  // 세 글자 이상이면 끝의 시·군·구를 뗀 이름도 인정한다(강남구 → 강남, 분당구 → 분당, 화성시 → 화성).
  const strip = (n) => (n.length >= 3 ? n.replace(/[시군구]$/, '') : n);
  const uniq = (list) => [...new Set(list)];
  const orQuery = (list) => (list.length === 1 ? list[0] : `(${list.join(' OR ')})`);
  const parts = region.name.split(' ');
  if (parts.length === 2) {
    const any = uniq([parts[1], strip(parts[1]), strip(parts[0])]);
    return { query: orQuery(any), any, all: [] };
  }
  const any = uniq([region.name, strip(region.name)]);
  if (duplicateNames.has(region.name)) {
    return { query: orQuery(any.map((n) => `"${region.sido} ${n}"`)), any, all: [region.sido] };
  }
  return { query: orQuery(any), any, all: [] };
}

function loadRegions() {
  const all = readJson(path.join(__dirname, 'regions-kr.json')).regions;
  const counts = new Map();
  for (const r of all) counts.set(r.name, (counts.get(r.name) || 0) + 1);
  const dup = new Set([...counts].filter(([, c]) => c > 1).map(([n]) => n));
  for (const r of all) r.news = newsRuleFor(r, dup);
  return all;
}

// ── 뉴스 ──────────────────────────────────────────────

function compactArticle(a) {
  const idx = a.title.lastIndexOf(' - ');
  return {
    t: headOf(a.title),
    s: idx > 0 ? a.title.slice(idx + 3) : '',
    l: a.link,
    n: a.sourceCount || 1,
    d: a.pubDate && !isNaN(new Date(a.pubDate)) ? new Date(a.pubDate).toISOString() : null,
    tp: topicsOf(a.title),
    // 가치 등급(P 정책, A 지표, X 행사·광고 등 제외, - 판단 불가): 화면의 카드뉴스가 기사를 고르는 기준(검단 카드뉴스와 같은 규칙)
    g: tierOf(a.title, { local: null, transportA: true }),
  };
}

async function fetchLocalNewsForRegion(rule) {
  const filter = (title) => {
    const head = headOf(title);
    return rule.any.some((k) => head.includes(k)) && rule.all.every((k) => head.includes(k)) && isRealEstateNews(head);
  };
  // 동네 기사는 하루에 한 건도 없는 곳이 많아 최근 3일까지 찾는다(카드뉴스도 발행 3일 안의 기사까지 쓴다).
  return (await fetchNewsSafe(`${rule.query} ${LOCAL_TOPIC_QUERY} when:3d`, LOCAL_NEWS_COUNT, filter)).map(compactArticle);
}

async function fetchNationalNews() {
  const main = (await fetchNewsSafe(NEWS_QUERY, MAIN_NEWS_COUNT)).map(compactArticle);
  const topics = {};
  for (const t of TOPICS) {
    await sleep(NEWS_DELAY_MS);
    topics[t.key] = (await fetchNewsSafe(`${t.query} when:1d`, TOPIC_NEWS_COUNT, (title) => t.re.test(headOf(title)))).map(compactArticle);
  }
  return { main, topics };
}

// ── 실거래가 ──────────────────────────────────────────
// 과거 기록 쌓기·최근 거래·아파트별 기록 파일은 regional-history.js가 맡는다.

async function pool(list, size, worker) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, list.length) }, async () => {
      while (next < list.length) {
        const i = next++;
        await worker(list[i], i);
      }
    })
  );
}

// ── 실행 ──────────────────────────────────────────────

async function main() {
  const startedAt = Date.now();
  const all = loadRegions();
  const only = (process.env.REGION_CODES || '').split(',').map((s) => s.trim()).filter(Boolean);
  const targets = only.length ? all.filter((r) => only.includes(r.code)) : all;
  fs.mkdirSync(DATA_DIR, { recursive: true });

  const now = kstNow();
  const generatedAt = new Date().toISOString();
  const generatedAtText = `${now.getMonth() + 1}월 ${now.getDate()}일 ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

  // 1) 전국 뉴스(주요 + 주제별)
  const national = await fetchNationalNews();
  writeJson(path.join(DATA_DIR, 'national.json'), { generatedAt, generatedAtText, ...national });
  console.log(`전국 뉴스: 주요 ${national.main.length}건, ${TOPICS.map((t) => `${t.label} ${national.topics[t.key].length}`).join(', ')}`);

  // 2) 실거래 기록 쌓기(시군구 단위, 동시에 몇 곳씩). 최근 달은 다시 받고, 비어 있는 지난 달을 채운다.
  const recentOk = new Map();
  const report = { ok: 0, failed: 0, missing: 0, empty: [] };
  if (SERVICE_KEY) {
    const globalDeadline = startedAt + TOTAL_BUDGET_MS;
    await pool(targets, TX_CONCURRENCY, async (r) => {
      const res = await history.updateRegion(r.code, now, Math.min(Date.now() + TX_BUDGET_MS, globalDeadline), 'recent');
      recentOk.set(r.code, res.ok);
      report[res.ok ? 'ok' : 'failed']++;
    });
    await pool(targets, TX_CONCURRENCY, async (r) => {
      report.missing += (await history.updateRegion(r.code, now, Math.min(Date.now() + TX_BUDGET_MS, globalDeadline), 'backfill')).missing;
    });
    // 탑층 표시용 건축물대장 층수(필지마다 한 번 받아 두고 1년 동안 쓴다)
    let bldMissing = 0;
    // 검단(인천 서구)처럼 샘플로 보여주는 곳을 먼저 채운다.
    const first = ['28290'];
    const ordered = targets.filter((r) => first.includes(r.code)).concat(targets.filter((r) => !first.includes(r.code)));
    await pool(ordered, TX_CONCURRENCY, async (r) => {
      bldMissing += await history.updateBuildings(r.code, now, Math.min(Date.now() + TX_BUDGET_MS, globalDeadline));
    });
    console.log(`건축물대장: 호출 ${history.calls.b}번, 아직 못 받은 필지 ${bldMissing}곳`);
    // 지도 단지 점: 건축물대장 도로명 코드로 좌표제공 API(JUSO_KEY)에서 좌표를 받는다(필지마다 한 번).
    {
      let coordMissing = 0;
      let namedMissing = 0;
      // 좌표제공 API는 동시에 부르면 막혀서 시군구를 하나씩, 하루 최대 JUSO_BUDGET_MS(기본 25분)만 돈다. 남은 곳은 다음 날 이어 받는다.
      const coordDeadline = Math.min(Date.now() + Number(process.env.JUSO_BUDGET_MS || 1500000), globalDeadline);
      await pool(ordered, 1, async (r) => {
        coordMissing += await history.updateCoords(r.code, now, coordDeadline);
        namedMissing += await history.updateNamed(r.code, now, globalDeadline);
      });
      console.log(`단지 좌표: 호출 ${history.calls.j}번, 찾음 ${history.coordStats.ok}곳(주소 API ${history.coordStats.juso || 0}, 오픈스트리트맵 ${history.coordStats.osm || 0}, OSM 호출 ${history.calls.o || 0}번), 좌표 없음 ${history.coordStats.none}곳, 아직 못 받은 필지 ${coordMissing}곳`);
      console.log(`지도 단지 이름 위치: 받은 시군구 ${history.coordStats.named || 0}곳(Overpass 호출 ${history.calls.ov || 0}번), 아직 못 받은 시군구 ${namedMissing}곳`);
    }
    console.log(`실거래 기록: 최근 달 갱신 ${report.ok}곳, 실패 ${report.failed}곳, 아직 못 채운 지난 달 ${report.missing}개 ` +
      `(호출 매매 ${history.calls.t}번, 전월세 ${history.calls.r}번, 분양권 ${history.calls.s}번)`);
  } else {
    console.log('DATA_GO_KR_SERVICE_KEY가 없어 실거래는 새로 받지 않습니다(쌓아 둔 기록만 씁니다).');
  }

  // 3) 시군구별 파일(뉴스 + 최근 실거래)과 법정동별 아파트 기록 파일
  const cutoff = windowStart(now, TX_MONTHS);
  let aptFiles = 0;
  let stale = 0;
  for (const r of targets) {
    const file = path.join(DATA_DIR, `${r.code}.json`);
    const prev = readJson(file, null);
    let news = prev?.news || [];
    if (!SKIP_NEWS) {
      await sleep(NEWS_DELAY_MS);
      news = await fetchLocalNewsForRegion(r.news);
    }
    const recent = history.recentTrades(r.code, now, TX_MONTHS, cutoff, pricePerPyeong);
    let tx;
    if (!recent.any) tx = { status: SERVICE_KEY ? 'error' : 'nokey', months: TX_MONTHS, items: [] };
    else {
      tx = { status: 'ok', months: TX_MONTHS, items: recent.items };
      if (recentOk.get(r.code) === false || (!SERVICE_KEY && recent.lastAt)) {
        // 오늘 최근 달을 새로 받지 못했으면 쌓아 둔 기록을 "지난 자료"로 보여준다.
        const t = new Date(new Date(recent.lastAt).toLocaleString('en-US', { timeZone: 'Asia/Seoul' }));
        Object.assign(tx, { stale: true, staleFrom: `${t.getMonth() + 1}월 ${t.getDate()}일` });
        stale++;
      }
      if (!recent.items.length && recentOk.get(r.code)) report.empty.push(`${r.sido} ${r.name}(${r.code})`);
    }
    writeJson(file, { code: r.code, sido: r.sido, name: r.name, generatedAt, generatedAtText, news, tx });
    aptFiles += history.writeAptFiles(r, now, APT_DIR);
  }
  console.log(`시군구 ${targets.length}곳 저장(지난 실거래 사용 ${stale}곳), 아파트 기록 파일 ${aptFiles}개 갱신`);
  console.log(`지도 점: 단지 이름으로 찍은 곳 ${history.coordStats.nameHit || 0}곳, 이름을 못 찾은 곳 ${history.coordStats.nameMiss || 0}곳`);
  // 3-1) 뉴스 핵심 내용: 전국 뉴스 먼저, 그다음 시군구 뉴스. 읽은 내용(x)을 파일에 다시 써 넣는다.
  if (!SKIP_NEWS && process.env.REGION_NEWS_SUMMARY !== '0') {
    const regionFiles = targets.map((r) => path.join(DATA_DIR, `${r.code}.json`)).map((f) => ({ f, d: readJson(f, null) })).filter((o) => o.d);
    const lists = [national.main, ...TOPICS.map((t) => national.topics[t.key]), ...regionFiles.map((o) => o.d.news)];
    const st = await addSummaries(lists, { deadline: Date.now() + SUMMARY_BUDGET_MS });
    writeJson(path.join(DATA_DIR, 'national.json'), { generatedAt, generatedAtText, ...national });
    for (const o of regionFiles) writeJson(o.f, o.d);
    console.log(`뉴스 핵심 내용: 새로 읽은 기사 ${st.read}건(내용 찾음 ${st.found}건, 사진 ${st.images}건), 시간이 모자라 못 읽은 기사 ${st.skipped}건, 내용이 붙은 기사 ${st.withX}건`);
  }
  if (report.empty.length) console.log(`::warning::최근 ${TX_MONTHS}개월 매매가 한 건도 없는 시군구(코드 확인 필요): ${report.empty.join(', ')}`);

  // 4) 화면이 처음 읽는 목록(나만의 동네 설정에서 법정동을 고를 수 있게 동 목록도 싣는다)
  writeJson(path.join(DATA_DIR, 'index.json'), {
    generatedAt,
    generatedAtText,
    topics: TOPICS.map(({ key, label }) => ({ key, label })),
    history: { tradeMonths: history.TRADE_MONTHS, rentMonths: history.RENT_MONTHS },
    regions: all.map((r) => ({ code: r.code, sido: r.sido, name: r.name, dongs: r.dongs })),
  });
  writeJson(path.join(DATA_DIR, 'samples.json'), buildSamples());
  console.log(`완료: ${path.relative(ROOT, DATA_DIR)} (${Math.round((Date.now() - startedAt) / 1000)}초)`);
}

// 나만의 동네 샘플: 기존 검단 카드뉴스의 4개 법정동과 "신도시가 아닌 기존 단지" 목록을 그대로 옮긴다.
// 화면은 처음 한 번 이 샘플을 보통 나만의 동네처럼 넣어 주고, 사용자가 고치거나 지울 수 있다.
const GEOMDAN_SAMPLE_DONGS = ['당하동', '마전동', '불로동', '원당동'];
// 화면의 aptKey와 똑같이 만든다: 코드|법정동|단지명(괄호 안 덧붙임과 공백을 뺀다).
const sampleAptKey = (code, dong, apt) => `${code}|${dong}|${apt.replace(/\([^)]*\)/g, '').replace(/\s+/g, '')}`;
function buildSamples(file = path.join(__dirname, 'geomdan-excluded-apartments.txt')) {
  const code = '28290';
  const ex = [];
  let dong = '';
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (err) { console.error(`샘플용 제외 단지 목록을 읽지 못했습니다: ${err.message}`); }
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const head = line.match(/^#\s*(\S+동)\s*$/);
    if (head) { dong = head[1]; continue; }
    if (line.startsWith('#') || !GEOMDAN_SAMPLE_DONGS.includes(dong)) continue;
    const key = sampleAptKey(code, dong, line);
    if (!ex.includes(key)) ex.push(key);
  }
  return {
    samples: [{ key: 'geomdan', name: '검단신도시', areas: GEOMDAN_SAMPLE_DONGS.map((d) => ({ c: code, d })), ex }],
  };
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { main, buildSamples, TOPICS, topicsOf, newsRuleFor };
