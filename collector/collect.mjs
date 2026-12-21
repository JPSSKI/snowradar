// JPS 스노우레이더 운영현황 자동 수집기
// 스키장 공식 현황 페이지를 열어 오픈 슬로프·리프트 수를 읽고 live/slopes.json에 적는다.
// 읽지 못한 스키장은 건너뛴다(화면은 페이지에 넣어 둔 기존 정보를 그대로 보여 준다).
// 사용: node collect.mjs [출력폴더] [스키장id ...]
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const OUT = process.argv[2] || 'live';
const ONLY = process.argv.slice(3);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';

// ---- 도우미 ----
const norm = s => s.replace(/\r/g, '').replace(/[ \u00a0]+/g, ' ');
function sec(t, start, end) {
  const i = start ? t.indexOf(start) : 0;
  if (i < 0) return '';
  const from = i + (start ? start.length : 0);
  const j = end ? t.indexOf(end, from) : -1;
  return t.slice(from, j < 0 ? undefined : j);
}
const cnt = (s, re) => (s.match(re) || []).length;
const lines = s => s.split('\n').map(x => x.trim()).filter(Boolean);
const hhmm = s => s.replace(/\s/g, '').replace(/～|〜|-/g, '~');
function kst() {
  const d = new Date(Date.now() + 9 * 3600e3);
  const p = n => String(n).padStart(2, '0');
  return { date: `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`, time: `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`, m: d.getUTCMonth() + 1, day: d.getUTCDate() };
}
const NOW = kst();
// 페이지에 적힌 날짜가 오늘(한국 날짜 또는 하루 전 일본 갱신)인지 확인
function freshDate(m, d) { return m == NOW.m && Math.abs(d - NOW.day) <= 1; }

// ---- 스키장별 읽기 규칙 ----
// 반환: { open, total, nightOpen, day, nightHours, slopes } 중 읽은 것만. 슬로프 수를 못 읽으면 null.
const SITES = {
  kr: {
    yongpyong: {
      url: 'https://www.yongpyong.co.kr/mobile/kor/skiNboard/slope/openStatusBoard.do',
      src: '공식 홈페이지 슬로프 현황',
      parse(t) {
        const rows = lines(sec(t, '슬로프\t주간\t야간', '운영시간')).map(l => l.split('\t')).filter(c => /^(OPEN|CLOSE)$/.test(c[1]));
        if (rows.length < 15) return null;
        const open = rows.filter(c => c[1] === 'OPEN'), night = rows.filter(c => c[2] === 'OPEN');
        const lift = sec(t, '리프트 운행 현황', '리프트 운행 현황 표');
        const dm = lift.match(/주간\s*\n\s*([\d:~\s-]+)\n/), nm = lift.match(/야간\s*\n\s*([\d:~\s-]+)\n/);
        return {
          open: open.length, total: rows.length, nightOpen: night.length,
          day: dm ? hhmm(dm[1]) : undefined, nightHours: nm && night.length ? hhmm(nm[1]) : undefined,
          slopes: open.map(c => c[0]).join('·') + (night.length ? ` (야간 ${night.length}면)` : ''),
        };
      },
    },
    high1: {
      url: 'https://www.high1.com/ski/slopeView.do?key=748&mode=p',
      src: '공식 홈페이지 슬로프 오픈현황',
      tables: true,
      parse(t, tables) {
        const tb = tables.find(tb => tb.some(r => r.includes('OPEN') || r.includes('CLOSE')) && tb.length > 10);
        if (!tb) return null;
        let group = '';
        const rows = [];
        for (const r of tb) {
          const k = r.findIndex(c => c === 'OPEN' || c === 'CLOSE');
          if (k < 1) continue;
          if (k >= 2) group = r[k - 2].replace(/\(.*\)/, '').trim();
          rows.push({ name: group + r[k - 1], day: r[k] === 'OPEN', night: r[k + 1] === 'OPEN' });
        }
        if (rows.length < 15) return null;
        const open = rows.filter(r => r.day), night = rows.filter(r => r.night);
        const dayOnly = open.filter(r => !r.night).map(r => r.name);
        return {
          open: open.length, total: rows.length, nightOpen: night.length,
          slopes: open.map(r => r.name).join('·') + (dayOnly.length && night.length ? ` (${dayOnly.join('·')}는 주간만)` : ''),
        };
      },
    },
    phoenix: {
      url: 'https://phoenixhnr.co.kr/api/snowpark/slope',
      src: '공식 홈페이지 슬로프 오픈 현황',
      json: true,
      parse(_, __, j) {
        if (!Array.isArray(j) || j.length < 10) return null;
        const names = [...new Set(j.map(x => x.slopeNm))];
        const day = j.filter(x => x.slopeOpenDivNm === '주간' && x.slopeOpenYn === 'Y');
        const night = j.filter(x => x.slopeOpenDivNm === '야간' && x.slopeOpenYn === 'Y');
        const span = arr => {
          const ts = arr.map(x => (x.slopeOpenTime || '').split('-')).filter(a => a.length === 2);
          if (!ts.length) return undefined;
          return ts.map(a => a[0]).sort()[0] + '~' + ts.map(a => a[1]).sort().at(-1);
        };
        return {
          open: day.length, total: names.length, nightOpen: night.length,
          day: span(day), nightHours: night.length ? span(night) : undefined,
          slopes: day.map(x => x.slopeNm).join('·') + (night.length ? ` (야간: ${night.map(x => x.slopeNm).join('·')})` : ''),
        };
      },
    },
    vivaldi: {
      url: 'https://www.sonohotelsresorts.com/skiboard/status',
      src: '공식 홈페이지 운영상황',
      hoursOnly: true,
      parse(t) {
        const s = sec(t, '오늘의 운영상황', '운영상황\n12월');
        const dm = s.match(/(\d+)월 (\d+)일/);
        if (!dm || !freshDate(+dm[1], +dm[2])) return null;
        const d = s.match(/주간\s*\n\s*([\d:~ ]+)\n/), n = s.match(/야간\s*\n\s*([\d:~ ]+)\n/), m = s.match(/심야\s*\n\s*([^\n]+)\n/);
        return {
          day: d ? hhmm(d[1]) : undefined, nightHours: n ? hhmm(n[1]) : undefined,
          midnight: m && !/미운영/.test(m[1]) ? hhmm(m[1]).replace('익일', '') : '',
        };
      },
    },
  },
  jp: {
    niseko: {
      parse(t) {
        const L = sec(t, '곤돌라 및 리프트 운행 현황', '코스 개장');
        const C = sec(sec(t, '코스 개장·폐쇄 정보', '라이브 카메라'), '레벨');
        const lo = cnt(L, /운행 중\n|오늘 영업 종료/g), lt = lo + cnt(L, /운행 중단|운휴|운행 예정/g);
        const co = cnt(C, /\n오픈\n/g), ct = co + cnt(C, /\n폐쇄\n/g);
        if (ct < 15) return null;
        return { open: co, total: ct, lifts: [lo, lt] };
      },
    },
    rusutsu: {
      // 코스 목록은 산별로 접혀 있어 화면 글자가 아니라 페이지 구조(p.status open/close)로 센다
      dom: () => [...document.querySelectorAll('.trail-list .acc-item')]
        .filter(it => /ウエスト|イースト|イゾラ/.test((it.querySelector('h4') || {}).textContent || ''))
        .flatMap(it => [...it.querySelectorAll('.status-list p.status')].map(p => p.className)),
      parse(t, _, cls) {
        const L = sec(t, 'LIFT STATUS', 'TRAIL STATUS');
        const lo = cnt(L, /\n運行中|\n減速運転/g), lt = lo + cnt(L, /\n運休|\n運行待ち|\n待機調査中/g);
        const ct = (cls || []).length, co = (cls || []).filter(c => /\bopen\b/.test(c)).length;
        if (ct < 20 || lt < 10) return null;
        return { open: co, total: ct, lifts: [lo, lt] };
      },
    },
    kiroro: {
      parse(t) {
        const L = sec(t, 'LIFT STATUS', 'COURSE STATUS'), C = sec(t, 'COURSE STATUS', 'TREE RUN STATUS');
        const lo = cnt(L, /\tOperating/g), lt = lo + cnt(L, /\tClosed|\tStandby|\tSuspended/g);
        const co = cnt(C, /\tOpen/g), ct = co + cnt(C, /\tClosed/g);
        if (ct < 15) return null;
        return { open: co, total: ct, lifts: [lo, lt] };
      },
    },
    teine: {
      parse(t) {
        const L = sec(sec(t, 'リフトの運行状況', 'パーク\n'), '⑩');
        const lo = cnt(L, /\n運行中/g), lt = lo + cnt(L, /\n運休中|\n一時運休中|\n運行予定|\n天候調査中/g);
        if (lt < 6) return null;
        return { lifts: [lo, lt] };
      },
    },
    kokusai: {
      parse(t) {
        const C = sec(t, 'コース情報', 'リフト運行情報'), L = sec(t, 'リフト運行情報', 'パーク情報');
        const cr = lines(C).filter(l => /\t[○△×]$/.test(l) && !/ソリ|そり/.test(l));
        const co = cr.filter(l => /\t[○△]$/.test(l)).length;
        const lr = lines(L).filter(l => /運行時間|運休/.test(l) && !/スノーエスカレーター/.test(l));
        const lo = lr.filter(l => /運行時間/.test(l)).length;
        if (cr.length < 5) return null;
        return { open: co, total: cr.length, lifts: [lo, lr.length] };
      },
    },
    nozawa: {
      parse(t) {
        const C = sec(t, 'コースNo.', 'エリアマップ') || sec(t, 'コースNo.');
        const cr = lines(C).filter(l => /^\d+\t.+\t[◯○△×]$/.test(l));
        if (cr.length < 20) return null;
        const co = cr.filter(l => /[◯○△]$/.test(l)).length;
        return { open: co, total: cr.length };
      },
    },
    gala: {
      parse(t) {
        const C = sec(t, 'Opening soon', 'CHAIRLIFT OPERATING STATUS');
        const cr = lines(C).filter(l => /[○△×]$/.test(l));
        if (cr.length < 15) return null;
        const L = sec(sec(t, 'CHAIRLIFT OPERATING STATUS'), 'Schedule');
        const lr = lines(L.split('scrollable')[0] || L).filter(l => /[○×－]$/.test(l));
        return { open: cr.filter(l => /[○△]$/.test(l)).length, total: cr.length, lifts: lr.length ? [lr.filter(l => /○$/.test(l)).length, lr.length] : undefined };
      },
    },
    appi: {
      parse(t) {
        const L = sec(t, 'LIFT OPERATION\nリフト運行状況', '●運行中');
        const ls = lines(L);
        const pairs = [];
        for (let i = 0; i + 1 < ls.length; i += 2) pairs.push([ls[i], ls[i + 1]]);
        if (pairs.length < 4) return null;
        return { lifts: [pairs.filter(p => /\d/.test(p[1])).length, pairs.length] };
      },
    },
    zao: {
      parse(t) {
        const C = sec(t, 'コース・ゲレンデ名', 'HOME');
        const cr = lines(C).filter(l => /(営業中|閉鎖中|一部営業)/.test(l));
        if (cr.length < 15) return null;
        return { open: cr.filter(l => /営業中|一部営業/.test(l)).length, total: cr.length };
      },
    },
  },
};

// ---- 실행 ----

async function readSite(ctx, area, id, cfg) {
  const url = cfg.url || JP_URL[id];
  if (!url) throw new Error('주소 없음');
  if (cfg.json) {
    // 브라우저와 같은 방식으로 받는다(일반 fetch는 해외 서버에서 막히는 곳이 있음)
    const r = await ctx.request.get(url, { headers: { accept: 'application/json', referer: new URL(url).origin + '/' }, timeout: 30000 });
    if (!r.ok()) throw new Error('HTTP ' + r.status());
    return cfg.parse('', [], await r.json());
  }
  const page = await ctx.newPage();
  try {
    const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    if (!res || res.status() >= 400) throw new Error('HTTP ' + (res && res.status()));
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    const t = norm(await page.evaluate(all => all ? document.body.innerText + '\n' + document.body.textContent : document.body.innerText, cfg.text === 'all'));
    const dom = cfg.dom ? await page.evaluate(cfg.dom) : null;
    const tables = cfg.tables ? await page.evaluate(() => [...document.querySelectorAll('table')].map(tb => [...tb.rows].map(r => [...r.cells].map(c => c.textContent.replace(/\s+/g, ' ').trim())))) : [];
    return cfg.parse(t, tables, dom);
  } finally { await page.close(); }
}

const JP_URL = {
  niseko: 'https://www.grand-hirafu.jp/snow/status/',
  rusutsu: 'https://rusutsu.com/lift-and-trail-status/',
  kiroro: 'https://www.kiroro.co.jp/dashboard/',
  kokusai: 'https://www.sapporo-kokusai.jp/slopes/',
  teine: 'https://sapporo-teine.com/snow/gelande-report',
  appi: 'https://www.appi.co.jp/snow-mountain-resort/info/',
  zao: 'https://zaomountainresort.com/course-gelande-infomation/',
  gala: 'https://gala.co.jp/winter/gelande/',
  nozawa: 'https://nozawaski.com/winter/course/',
};

function toFields(area, id, cfg, r) {
  const o = { at: `${NOW.date} ${NOW.time}`, auto: true };
  if (cfg.hoursOnly) {
    if (r.day) o.day = r.day;
    if (r.nightHours) o.nightHours = r.nightHours;
    return o;
  }
  // status(운영 중/일부 운영 등)는 보내지 않는다: 화면이 기존 값을 쓰고, 개장 전인데 오픈이 생기면 화면에서 '운영 중'으로 바꾼다
  if (r.open !== undefined) Object.assign(o, { open: r.open, total: r.total, asof: `${NOW.date} ${NOW.time}`, src: (cfg.src || '공식 홈페이지 코스 현황') + ' (자동)' });
  if (r.nightOpen !== undefined) o.nightOpen = r.nightOpen;
  if (r.day) o.day = r.day;
  if (r.nightHours) o.nightHours = r.nightHours;
  if (area === 'kr' && r.slopes) o.slopes = r.slopes;
  if (area === 'jp') {
    const parts = [];
    if (r.lifts) parts.push(`리프트 ${r.lifts[0]}/${r.lifts[1]} 운행`);
    if (r.open !== undefined) parts.push(`코스 ${r.open}/${r.total} 오픈`);
    if (parts.length) o.slopes = parts.join(' · ') + (r.open === undefined ? ` (${NOW.m}/${NOW.day} ${NOW.time} 자동)` : '');
  }
  return o;
}

const browser = await chromium.launch();
const ctx = await browser.newContext({ locale: 'ko-KR', userAgent: UA, viewport: { width: 1280, height: 900 } });
const out = { updated: `${NOW.date} ${NOW.time}`, kr: {}, jp: {}, report: [] };
const jobs = [];
for (const area of ['kr', 'jp']) for (const [id, cfg] of Object.entries(SITES[area])) {
  if (ONLY.length && !ONLY.includes(id)) continue;
  jobs.push((async () => {
    try {
      let r;
      try { r = await readSite(ctx, area, id, cfg); }
      catch (e) { await new Promise(s => setTimeout(s, 5000)); r = await readSite(ctx, area, id, cfg); } // 한 번 더 시도
      if (!r) { out.report.push(`${id}: 페이지는 열렸지만 현황을 읽지 못함`); return; }
      out[area][id] = toFields(area, id, cfg, r);
      out.report.push(`${id}: ${JSON.stringify(r)}`);
    } catch (e) { out.report.push(`${id}: 실패 ${e.message.split('\n')[0]}`); }
  })());
}
await Promise.all(jobs);
await browser.close();

// 지난번 결과와 합치기: 이번에 못 읽은 곳은 지난 값을 그대로 두고,
// 영업이 끝나 오픈이 0으로 바뀐 경우(오늘 이미 오픈을 읽었으면)는 오늘 낮의 값을 유지한다
let prev = {};
try { prev = JSON.parse(fs.readFileSync(path.join(OUT, 'slopes.json'), 'utf8')); } catch {}
for (const area of ['kr', 'jp']) {
  for (const [id, p] of Object.entries(prev[area] || {})) {
    const n = out[area][id];
    if (!n) { out[area][id] = p; continue; }
    const sameDay = p.asof && n.asof && p.asof.slice(0, 10) === n.asof.slice(0, 10);
    if (sameDay && n.open === 0 && p.open > 0) {
      out[area][id] = { ...p, at: n.at };
      out.report.push(`${id}: 오픈 0으로 바뀌어 오늘 낮 값 유지`);
    }
  }
}
out.report.sort();
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'slopes.json'), JSON.stringify(out, null, 1));
console.log(out.report.join('\n'));
console.log(`읽음: 국내 ${Object.keys(out.kr).length} · 일본 ${Object.keys(out.jp).length}`);


