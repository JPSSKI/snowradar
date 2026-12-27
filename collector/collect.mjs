// JPS 스노우레이더 운영현황 자동 수집기
// 스키장 공식 현황 페이지를 열어 오픈 슬로프·리프트 수를 읽고 live/slopes.json에 적는다.
// 읽지 못한 스키장은 건너뛴다(화면은 페이지에 넣어 둔 기존 정보를 그대로 보여 준다).
// 사용: node collect.mjs [출력폴더] [스키장id ...]
//   환경변수 COLLECT_FILE=slopes_pc.json 이면 그 파일에 적는다(PC에서 휘닉스·갈라만 읽을 때)
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const OUT = process.argv[2] || 'live';
const FILE = process.env.COLLECT_FILE || 'slopes.json';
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
        // 같은 슬로프가 운영시간별로 두 줄 이상 올 수 있어(챔피온·환타지) 이름으로 한 번만 센다 (2026-12-23)
        const uniq = arr => [...new Set(arr.map(x => x.slopeNm))];
        const dayN = uniq(day), nightN = uniq(night);
        const span = arr => {
          const ts = arr.map(x => (x.slopeOpenTime || '').split('-')).filter(a => a.length === 2);
          if (!ts.length) return undefined;
          return ts.map(a => a[0]).sort()[0] + '~' + ts.map(a => a[1]).sort().at(-1);
        };
        // 금·토는 심야 마감(23:40)이 야간 줄에 같이 적혀 온다 → 야간은 22:00까지로 두고 심야 슬로프를 따로 적는다 (2026-12-25)
        const lateN = uniq(night.filter(x => (x.slopeOpenTime || '').split('-')[1] > '22:00'));
        const ns = night.length ? span(night) : undefined;
        return {
          open: dayN.length, total: names.length, nightOpen: nightN.length,
          day: span(day), nightHours: ns && lateN.length ? ns.split('~')[0] + '~22:00' : ns,
          slopes: dayN.join('·') + (nightN.length ? ` (야간: ${nightN.join('·')}${lateN.length ? ` / 심야: ${lateN.join('·')}` : ''})` : ''),
        };
      },
    },
    vivaldi: {
      url: 'https://www.sonohotelsresorts.com/skiboard/status',
      src: '공식 홈페이지 운영상황',
      // 슬로프별 운영 여부는 '운영상황' 버튼을 눌러야 나온다 (2026-12-24: 시간만 읽어 재즈·테크노Ⅱ 추가 오픈을 놓침)
      act: async page => {
        await page.locator('main button', { hasText: '운영상황' }).first().click({ timeout: 15000 });
        await page.getByText('테크노Ⅱ').first().waitFor({ timeout: 15000 });
      },
      parse(t) {
        const s = sec(t, '오늘의 운영상황', '운영상황\n12월');
        const dm = s.match(/(\d+)월 (\d+)일/);
        if (!dm || !freshDate(+dm[1], +dm[2])) return null;
        const L = lines(t), rows = [];
        for (let i = 0; i + 4 < L.length && rows.length < 11; i++) {
          if (/^(초심|초급|중급|중상급|상급|최상급)$/.test(L[i + 1]) && [2, 3, 4].every(k => /^(운영|운휴)$/.test(L[i + k]))) rows.push([L[i], L[i + 2], L[i + 3], L[i + 4]]);
        }
        if (rows.length < 11) return null;
        const on = rows.filter(r => r[1] === '운영'), night = rows.filter(r => r[2] === '운영'), late = rows.filter(r => r[3] === '운영');
        const d = s.match(/주간\s*\n\s*([\d:~ ]+)\n/), n = s.match(/야간\s*\n\s*([\d:~ ]+)\n/), m = s.match(/심야\s*\n\s*([^\n]+)\n/);
        return {
          open: on.length, total: rows.length, nightOpen: night.length,
          slopes: on.length ? on.map(r => r[0]).join('·') + ` (야간 ${night.length}면${late.length ? `, 심야 ${late.length}면` : ''})` : undefined,
          day: d ? hhmm(d[1]) : undefined, nightHours: n ? hhmm(n[1]) : undefined,
          midnight: m && !/미운영/.test(m[1]) ? hhmm(m[1]).replace('익일', '') : '',
        };
      },
    },
    o2: {
      // 슬로프 이름 표와 오픈 표(그림 icon_slope_open/closed)가 따로 있고 줄 순서가 같다 (2026-12-24 대표님 지시로 추가)
      url: 'https://www.o2resort.com/SKI/slopeOpen.jsp',
      src: '공식 홈페이지 슬로프 오픈현황',
      dom: () => {
        const tb = [...document.querySelectorAll('table')];
        const nt = tb.find(t => /슬로프명/.test(t.textContent)), ot = tb.find(t => t !== nt && t.querySelector('img[src*="icon_slope_"]'));
        if (!nt || !ot) return null;
        return {
          names: [...nt.rows].map(r => r.textContent.replace(/\s+/g, ' ').match(/([가-힣]+\d*) ?\(([A-Z]+\d*)\)/)).filter(Boolean).map(m => m[1]),
          marks: [...ot.rows].map(r => [...r.querySelectorAll('img[src*="icon_slope_"]')].map(i => /icon_slope_open/.test(i.src))).filter(x => x.length === 2),
        };
      },
      parse(t, __, d) {
        // 이름 12개 뒤에 부대시설 3줄(하프파이프·눈썰매장·익스트림파크). 줄 수가 다르면 표가 바뀐 것이라 쓰지 않는다
        if (!d || d.names.length !== 12 || d.marks.length !== 15) return null;
        const on = d.names.filter((_, i) => d.marks[i][0]), night = d.names.filter((_, i) => d.marks[i][1]);
        const h = t.match(/주간\(오전\) *(\d\d:\d\d)[^\n]*?\(오후\) *\d\d:\d\d~(\d\d:\d\d)[^\n]*?야간 *(\d\d:\d\d~\d\d:\d\d)/);
        return {
          open: on.length, total: d.names.length, nightOpen: night.length,
          day: h ? `${h[1]}~${h[2]}` : undefined, nightHours: h && night.length ? h[3] : undefined,
          slopes: on.length ? on.join('·') + (night.length ? ` (야간: ${night.join('·')})` : '') : undefined,
          nightLabel: night.length ? '야간 운영' : '오늘 야간 없음', nightCls: night.length ? 'on' : 'off',
        };
      },
    },
    elysian: {
      // 페이지가 부르는 슬로프 데이터(브라우저 안에서만 받아짐)를 그대로 읽는다
      url: 'https://www.elysian.co.kr/about-gangchon/ski',
      src: '공식 홈페이지 슬로프 오픈 현황',
      xhr: /resort-Intro\/slope-list/,
      parse(_, __, j) {
        const d = (j && j.data) || [];
        if (d.length < 5 || !d.every(x => x.SLOPE_DATE === NOW.date)) return null;
        const on = d.filter(x => x.WEEKLY === '1'), night = d.filter(x => x.NIGHT_TIME === '1');
        return {
          open: on.length, total: d.length, nightOpen: night.length,
          slopes: on.map(x => x.SLOPE).join('·') + (night.length ? ` (야간: ${night.map(x => x.SLOPE).join('·')})` : ''),
          nightLabel: night.length ? '야간 운영' : '오늘 야간 슬로프 없음', nightCls: night.length ? 'on' : 'off',
        };
      },
    },
    oak: {
      url: 'https://api.oakvalley.co.kr/api/v1/skis/slopes',
      src: '공식 홈페이지 슬로프 현황',
      json: true,
      parse(_, __, j) {
        const g = j && j.data && j.data.groups;
        if (!g) return null;
        const items = g.flatMap(x => x.items);
        const t = j.data, slot = n => items.filter(x => x['open' + n]);
        // 22~23시(5번 칸)는 끝 시간이 늘 적혀 있어도 슬로프가 켜진 날만 운영 → 켜진 칸까지만 야간 시간으로 (2026-12-27)
        const on = items.filter(x => [1, 2, 3].some(n => x['open' + n])), night = items.filter(x => x.open4 || x.open5);
        if (items.length < 4) return null;
        return {
          open: on.length, total: items.length, nightOpen: night.length,
          day: on.length ? `${t.startTime1}~${t.endTime2}` : undefined, nightHours: night.length ? `${t.startTime4}~${night.some(x => x.open5) && t.endTime5 ? t.endTime5 : t.endTime4}` : undefined,
          slopes: on.length ? on.map(x => x.name).join('·') + (night.length ? ` (야간 ${night.length}면)` : '') : undefined,
        };
      },
    },
    konjiam: {
      url: 'https://www.konjiamresort.co.kr/ski/slopeOpenClose.dev',
      src: '공식 홈페이지 슬로프 현황',
      parse(t) {
        const rows = lines(sec(t, '슬로프\t수준\t주간\t야간', '슬로프 상태는')).map(l => l.split('\t')).filter(c => /^(Open|Close)/i.test(c[2] || ''));
        if (rows.length < 6) return null;
        const on = rows.filter(c => /^open/i.test(c[2])), night = rows.filter(c => /^open/i.test(c[3]));
        return { open: on.length, total: rows.length, nightOpen: night.length, slopes: on.length ? on.map(c => c[0]).join('·') : undefined };
      },
    },
    alpensia: {
      url: 'https://www.alpensia.com/ski/slope-now.do',
      src: '공식 홈페이지 슬로프 운영현황',
      parse(t) {
        const s = sec(t, '슬로프 운영 현황', '· 기상');
        const dm = s.match(/(\d{4})-(\d\d)-(\d\d)/);
        if (!dm || !freshDate(+dm[2], +dm[3])) return null;
        const rows = lines(s).map(l => l.split('\t')).filter(c => c.length >= 4 && /^(OPEN|CLOSE)$/.test(c[2]) && !/눈썰매/.test(c[0]));
        if (rows.length < 5) return null;
        const on = rows.filter(c => c[2] === 'OPEN'), night = rows.filter(c => c[3] === 'OPEN');
        const dh = s.match(/주간\s*\n?\s*\((\d\d:\d\d ~ \d\d:\d\d)\)/), nh = s.match(/야간\s*\n?\s*\((\d\d:\d\d ~ \d\d:\d\d)\)/);
        return {
          open: on.length, total: rows.length, nightOpen: night.length,
          day: dh ? hhmm(dh[1]) : undefined, nightHours: nh && night.length ? hhmm(nh[1]) : undefined,
          slopes: on.map(c => c[0]).join('·'),
        };
      },
    },
    jisan: {
      url: 'https://www.jisanresort.co.kr/w/ski/slopes/info.asp',
      src: '공식 홈페이지 슬로프 오픈 현황',
      // 오픈 여부가 그림(slope_open/ready/close.png)이라 그림 이름으로 센다. 첫 표 = 슬로프
      dom: () => {
        const tb = document.querySelector('table');
        if (!tb) return null;
        const names = [...tb.rows[0].cells].slice(1).map(c => c.textContent.trim());
        const row = re => { const r = [...tb.rows].find(r => re.test(r.cells[0].textContent)); return r ? [...r.cells].slice(1).map(c => (c.querySelector('img') || {}).src || '') : []; };
        return { names, day: row(/주간/), night: row(/야간/), title: (document.querySelector('.slope_tab .on') || {}).textContent || '' };
      },
      parse(_, __, d) {
        if (!d || !d.names.length) return null;
        const m = d.title.match(/(\d{4})년\s*(\d+)월\s*(\d+)일/);
        if (!m) return null;
        const when = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
        // 앞날 안내는 오늘 현황이 아니다. 개장 예고면 지난 값도 지워 화면이 '개장 전'을 보여 주게 한다 (2026-12-23)
        if (when > NOW.date) return /개장/.test(d.title) ? { drop: `${when} 개장 예고라 쓰지 않음` } : null;
        if (!freshDate(+m[2], +m[3])) return null; // 지난 안내(지난 시즌 등)는 건너뜀
        const on = d.names.filter((_, i) => /slope_open/.test(d.day[i])), night = d.names.filter((_, i) => /slope_open/.test(d.night[i]));
        return { open: on.length, total: d.names.length, nightOpen: night.length, slopes: on.length ? on.join('·') : undefined };
      },
    },
    muju: {
      url: 'https://www.mdysresort.com/index_2026_winter_renew.asp',
      src: '공식 홈페이지 오픈 슬로프 현황',
      // 메인 화면 '오픈 슬로프 현황' 오늘 칸: 슬로프마다 새벽·오전·오후·야간·자정 5칸, 오픈이면 칸에 표시가 들어감
      dom: () => {
        const con = document.querySelector('.slope_con.on');
        const day = (document.querySelector('.today .on') || {}).textContent || '';
        if (!con) return null;
        return { day, rows: [...con.querySelectorAll('.slope_list > ul > li')].map(li => ({
          name: (li.querySelector('p') || {}).textContent || '',
          marks: [...li.querySelectorAll('ul > li')].map(x => !!(x.className.trim() || x.children.length || x.textContent.trim())),
        })) };
      },
      parse(_, __, d) {
        if (!d || d.rows.length < 10) return null;
        const m = d.day.match(/(\d\d)\.(\d\d)\.(\d\d)/);
        if (!m || !freshDate(+m[2], +m[3])) return null;
        const on = d.rows.filter(r => r.marks.slice(0, 3).some(Boolean)), night = d.rows.filter(r => r.marks.slice(3).some(Boolean));
        return { open: on.length, total: d.rows.length, nightOpen: night.length, slopes: on.length ? on.map(r => r.name.trim()).join('·') + (night.some(r => !on.includes(r)) || on.some(r => !night.includes(r)) ? ` (야간: ${night.map(r => r.name.trim()).join('·') || '없음'})` : '') : undefined };
      },
    },
  },
  jp: {
    tomamu: {
      dom: () => ({
        courses: [...document.querySelectorAll('.course-map-wrap .tooltip-box')].map(e => e.className),
        lifts: [...document.querySelectorAll('.lift-map-wrap-sp .lift-name')].map(e => e.className),
      }),
      parse(_, __, d) {
        if (!d || d.courses.length < 20) return null;
        const lo = d.lifts.filter(c => /is-running/.test(c)).length;
        return { open: d.courses.filter(c => /is-running/.test(c)).length, total: d.courses.length, lifts: d.lifts.length ? [lo, d.lifts.length] : undefined };
      },
    },
    hakuba: {
      // 공식 '리프트 운행/코스 상황' 페이지에 들어 있는 지도(gelandemap)의 자료를 읽는다 (2026-12-23 공식 페이지 개편)
      // 오픈 지도(theme_openclose)에 보이는 코스만 센다: closed = 폐쇄, open·partial·groomed·ungroomed = 활주 가능
      urls: [
        'https://gelandemap.com/api/public/maps/happo-one',
        'https://gelandemap.com/api/public/maps/happo-one/library',
        'https://gelandemap.com/api/public/external/yukiyama?skiarea=229',
      ],
      parse(_, __, [map, lib, yuki]) {
        const hidden = map && map.mapSettings && map.mapSettings.themeHiddenIds && map.mapSettings.themeHiddenIds.theme_openclose;
        if (!hidden || !lib || !Array.isArray(lib.areas) || !yuki || yuki.stale || !yuki.updatedAt) return null;
        const areas = lib.areas.filter(x => x.openStatus && !hidden.includes(x.id));
        if (areas.length < 20) return null;
        const pageDate = new Date(Date.parse(yuki.updatedAt) + 9 * 3600e3).toISOString().slice(0, 10);
        if ((Date.parse(NOW.date) - Date.parse(pageDate)) / 864e5 > 3) return null;
        return { open: areas.filter(x => /^(open|partial|groomed|ungroomed)$/.test(x.openStatus)).length, total: areas.length, pageDate };
      },
    },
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
      keepText: true,
      parse(t) {
        const C = sec(t, 'コースNo.', 'エリアマップ') || sec(t, 'コースNo.');
        const cr = lines(C).filter(l => /^\d+\t.+\t[◯〇○△×]$/.test(l));
        if (cr.length < 20) return null;
        const co = cr.filter(l => /[◯〇○△]$/.test(l)).length;
        return { open: co, total: cr.length };
      },
    },
    gala: {
      keepText: true,
      parse(t) {
        // 눈놀이공원·스노우파크는 스키 코스가 아니라 빼고, A·B로 나뉜 코스는 하나로 센다 → 공식 안내의 16코스와 같음 (2026-12-27)
        const C = sec(t, 'Opening soon', 'CHAIRLIFT OPERATING STATUS');
        const trails = new Map();
        for (const l of lines(C).filter(l => /[○△×]$/.test(l) && !/Snow (Enjoyment )?Park/i.test(l))) {
          const name = l.replace(/\s*[○△×]$/, '').split('\t').pop().replace(/\s*\(un-?groomed\)/i, '').replace(/ [AB]$/, '').trim();
          trails.set(name, trails.get(name) || /[○△]$/.test(l));
        }
        if (trails.size < 12) return null;
        const L = sec(sec(t, 'CHAIRLIFT OPERATING STATUS'), 'Schedule');
        const lr = lines(L.split('scrollable')[0] || L).filter(l => /[○×－]$/.test(l));
        return { open: [...trails.values()].filter(Boolean).length, total: trails.size, lifts: lr.length ? [lr.filter(l => /○$/.test(l)).length, lr.length] : undefined };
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
  if (cfg.urls) {
    // 자료 주소가 여러 개인 곳
    const js = await Promise.all(cfg.urls.map(async u => {
      const r = await ctx.request.get(u, { headers: { accept: 'application/json' }, timeout: 30000 });
      if (!r.ok()) throw new Error('HTTP ' + r.status());
      return r.json();
    }));
    return cfg.parse('', [], js);
  }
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
    // 페이지가 따로 부르는 데이터가 필요한 곳(cfg.xhr)은 그 응답을 기다려 받는다
    const wait = cfg.xhr ? page.waitForResponse(r => cfg.xhr.test(r.url()), { timeout: 60000 }) : null;
    if (wait) wait.catch(() => {}); // 페이지가 늦게 열려 이 기다림이 먼저 끝나도 프로그램 전체가 꺼지지 않게 (2026-12-23)
    const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    if (!res || res.status() >= 400) throw new Error('HTTP ' + (res && res.status()));
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    if (cfg.act) await cfg.act(page);
    const t = norm(await page.evaluate(all => all ? document.body.innerText + '\n' + document.body.textContent : document.body.innerText, cfg.text === 'all'));
    const dom = cfg.dom ? await page.evaluate(cfg.dom) : null;
    const tables = cfg.tables ? await page.evaluate(() => [...document.querySelectorAll('table')].map(tb => [...tb.rows].map(r => [...r.cells].map(c => c.textContent.replace(/\s+/g, ' ').trim())))) : [];
    const data = wait ? await (await wait).json() : dom;
    return cfg.parse(t, tables, data);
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
  tomamu: 'https://www.snowtomamu.jp/winter/ski/ski-slope/condition/',
};

function toFields(area, id, cfg, r) {
  const o = { at: `${NOW.date} ${NOW.time}`, auto: true };
  if (cfg.hoursOnly) {
    if (r.day) o.day = r.day;
    if (r.nightHours) o.nightHours = r.nightHours;
    return o;
  }
  // status(운영 중/일부 운영 등)는 보내지 않는다: 화면이 기존 값을 쓰고, 개장 전인데 오픈이 생기면 화면에서 '운영 중'으로 바꾼다
  if (r.open !== undefined) Object.assign(o, { open: r.open, total: r.total, asof: r.pageDate || `${NOW.date} ${NOW.time}`, src: (cfg.src || '공식 홈페이지 코스 현황') + ' (자동)' });
  if (r.nightOpen !== undefined) o.nightOpen = r.nightOpen;
  if (r.day) o.day = r.day;
  if (r.nightHours) o.nightHours = r.nightHours;
  if (r.nightLabel) { o.nightLabel = r.nightLabel; o.nightCls = r.nightCls; }
  if (area === 'kr' && r.slopes) o.slopes = r.slopes;
  if (area === 'jp') {
    const parts = [];
    if (r.lifts) parts.push(`리프트 ${r.lifts[0]}/${r.lifts[1]} 운행`);
    if (r.open !== undefined) parts.push(`코스 ${r.open}/${r.total} 오픈`);
    // 쉬는 날(오픈 0)에는 '관광 영업만' 같은 안내 글을 숫자로 덮지 않는다 (2026-12-25)
    if (parts.length && !(cfg.keepText && r.open === 0)) o.slopes = parts.join(' · ') + (r.open === undefined ? ` (${NOW.m}/${NOW.day} ${NOW.time} 자동)` : '');
  }
  return o;
}

const browser = await chromium.launch();
const ctx = await browser.newContext({ locale: 'ko-KR', userAgent: UA, viewport: { width: 1280, height: 900 } });
const out = { updated: `${NOW.date} ${NOW.time}`, kr: {}, jp: {}, report: [] };
const dropped = new Set(); // 지난 값까지 지울 곳
const jobs = [];
for (const area of ['kr', 'jp']) for (const [id, cfg] of Object.entries(SITES[area])) {
  if (ONLY.length && !ONLY.includes(id)) continue;
  jobs.push((async () => {
    try {
      let r;
      try { r = await readSite(ctx, area, id, cfg); }
      catch (e) { await new Promise(s => setTimeout(s, 5000)); r = await readSite(ctx, area, id, cfg); } // 한 번 더 시도
      if (!r) { out.report.push(`${id}: 페이지는 열렸지만 현황을 읽지 못함`); return; }
      if (r.drop) { dropped.add(id); out.report.push(`${id}: ${r.drop}`); return; }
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
try { prev = JSON.parse(fs.readFileSync(path.join(OUT, FILE), 'utf8')); } catch {}
for (const area of ['kr', 'jp']) {
  for (const [id, p] of Object.entries(prev[area] || {})) {
    const n = out[area][id];
    if (!n) { if (!dropped.has(id)) out[area][id] = p; continue; }
    const sameDay = p.asof && n.asof && p.asof.slice(0, 10) === n.asof.slice(0, 10);
    if (sameDay && n.open === 0 && p.open > 0) {
      out[area][id] = { ...p, at: n.at };
      out.report.push(`${id}: 오픈 0으로 바뀌어 오늘 낮 값 유지`);
      continue;
    }
    // 일본은 15시부터 리프트가 차례로 마감되며 공식 페이지의 코스·리프트 수가 줄어든다(키로로 22→2) → 15시 이후에는 늘어난 경우만 받고 낮 값을 쓴다 (2026-12-22)
    const sameDayAt = p.at && n.at && p.at.slice(0, 10) === n.at.slice(0, 10);
    if (area === 'jp' && NOW.time >= '15:00' && sameDayAt && !(n.open > p.open) && !(n.open === 0 && p.open === 0)) {
      out[area][id] = { ...p, at: n.at };
      out.report.push(`${id}: 마감 시간대라 오늘 낮 값 유지`);
    }
  }
}
// PC에서 따로 읽어 올린 결과(live/slopes_pc.json: 해외 서버에서 막히는 휘닉스·갈라)가 더 새것이면 그것을 쓴다
if (FILE === 'slopes.json') {
  let pc = {};
  try { pc = JSON.parse(fs.readFileSync(path.join(OUT, 'slopes_pc.json'), 'utf8')); } catch {}
  const stamp = x => String((x && (x.asof || x.at)) || '');
  for (const area of ['kr', 'jp']) for (const [id, p] of Object.entries(pc[area] || {})) {
    if (stamp(p) > stamp(out[area][id])) { out[area][id] = p; out.report.push(`${id}: PC에서 읽은 값 사용 (${stamp(p)})`); }
  }
}
out.report.sort();
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, FILE), JSON.stringify(out, null, 1));
console.log(out.report.join('\n'));
console.log(`읽음: 국내 ${Object.keys(out.kr).length} · 일본 ${Object.keys(out.jp).length}`);


