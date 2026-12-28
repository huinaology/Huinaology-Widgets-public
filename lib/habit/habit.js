// =====================================================================
// 해빗트랙(habit.html) 서버 — api/habit.js 가 부른다.
// ---------------------------------------------------------------------
// 구조: 습관 묶음 = Daily DB 의 '관계형' 속성(Routine·DIET·EXERCISE·HEALTH·Mood·Medicine) → 각 항목 DB.
//   · 그날 했음 = 그날 Daily 페이지의 그 관계형에 항목이 연결돼 있음. 읽기는 언제나 Daily 쪽에서 한다.
//   · 화면에 올릴 라벨 = 항목 DB 의 표시용 체크박스(HABIT_PROPS)가 켜진 것. 그 속성이 없으면 habitProp:false 로 알린다.
//   · 선택 속성(없어도 동작): 'Sort'(묶음) · '순서'(숫자) · 'Color' · 'Theme' · 'Monthly Target' · 'Period' · 약 '종류'·'복용 현황'·'복용기준'·'기능'·'복용 시간(필터용)'
//   · 항목 DB ID 는 환경변수에 두지 않고 Daily 의 관계형 설정에서 찾는다.
// 관계 25개 함정: 페이지·조회 응답의 관계 값은 25개까지만 온다. 쓰기 전에는 언제나 끝까지 읽는다.
// 안전: 묶음은 정해진 이름만 / 페이지가 그 묶음 항목 DB 소속인지 확인 / 새 선택지는 만들지 않음(약 '영양제' 하나만 예외) /
//   새로 만들기·삭제는 분당 10건 / 오류 상세는 로그에만(토큰·ID 가림).
// =====================================================================
const Config = require('./config');
const { logError } = require('../common');
const FEATURES = require('./features');

const S = Config.SCHEMA, P_SCHEDULE = S.SCHEDULE.name;
// 표시용 체크박스 이름. 앞에서부터 찾는다: 'Habit' → 판매 템플릿의 'hide/show'(루틴)·'Check'(나머지 항목 DB). 셋 다 '대시보드에 보일 라벨' 표시라 뜻이 같음
const HABIT_PROPS = ['Habit', 'hide/show', 'Check'];
const habitPropOf = ps => HABIT_PROPS.find(n => ps && ps[n] && ps[n].type === 'checkbox') || null;
// 이름 비교용: 호환 분해(NFKD)로 전각·합자·결합 문자를 풀고 소문자로 한 뒤, 글자·숫자만 남긴다(기호·이모지·변이선택자 FE0F·ZWJ·공백·NBSP 제거). 양쪽(후보·노션 이름)에 같은 규칙을 쓰므로 한글 분해 형태(NFD)가 섞여도 같음
const norm = s => String(s || '').normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
// key 는 응답·요청에서 쓰는 묶음 이름. names = Daily 관계 속성 이름 후보. kind = 항목 DB 의 '종류' 속성 이름(선택·다중선택), color = 색 선택 속성 이름.
// 약 '종류'의 '영양제': 노션에 선택지가 없어도 고를 수 있고, 처음 저장할 때 그 선택지 하나만 노션에 생긴다(그 밖의 새 선택지는 만들지 않음).
const SUPP = '영양제';
// 약 탭 묶음(먹는·바르는·넣는 = '종류' 이름에 든 글자, 영양제 = 그 값이 있으면 먼저). ★ 같이 고칠 곳: habit.html formOf·medKinds
const MED_FORMS = ['먹는 약', '바르는 약', '넣는 약', SUPP];
const medForm = kinds => { if (kinds.includes(SUPP)) return SUPP; const k = kinds.join(' '); return /바르|연고|외용|패치|파스|붙이/.test(k) ? '바르는 약' : /주입|점안|넣|주사|흡입|좌약/.test(k) ? '넣는 약' : '먹는 약'; };
// 약을 다른 묶음으로 옮길 때의 새 '종류' 값들. 영양제로: 제형 값은 두고 더함 / 영양제에서: 뺌 / 제형 묶음끼리: 그 묶음의 값으로 바꿈. 맞는 선택지가 없으면 null
function medKinds(prev, to, options) {
    const rest = prev.filter(v => v !== SUPP);
    if (to === SUPP) return [SUPP, ...rest];
    if (medForm(rest) === to) return rest;
    if (to === '먹는 약') return rest.filter(v => medForm([v]) === to);
    const opt = options.find(v => v !== SUPP && medForm([v]) === to);
    return opt ? [opt] : null;
}
const ALL_GROUPS = [
    { key: 'routine', label: '루틴', names: ['Routine'], kw: ['routine'], kind: 'Theme', color: 'Color', target: 'Monthly Target', period: 'Period', cat: 'Sort', order: '순서', moveBy: 'cat' },
    { key: 'diet', label: '식이', names: ['DIET'], kw: ['diet', '식이', '다이어트'], cat: 'Sort', order: '순서', moveBy: 'cat' },
    { key: 'exercise', label: '운동', names: ['EXERCISE'], kw: ['exercise', '운동'], color: 'Color', order: '순서' },
    { key: 'health', label: '건강', names: ['HEALTH'], kw: ['health', '건강'], color: 'Color', cat: 'Sort', order: '순서', moveBy: 'cat' },
    { key: 'mood', label: '마음', names: ['Mood'], kw: ['mood', '감정', '마음'], kind: ['종류', 'Sort'], order: '순서', moveBy: 'kind' },
    { key: 'medicine', label: '약', names: ['약 복용', 'Medicine'], kw: ['medicine', '약복용', '복약'], kind: '종류', addKind: SUPP, moveBy: 'kind', status: '복용 현황', order: '순서', info: { dose: '복용기준', use: '기능', when: '복용 시간(필터용)' } },
    // 기간제 Habit(한동안 하다가 끝내는 습관): 진행 DB·완료 DB 두 개를 Daily 의 관계형 두 개가 가리킨다. features.js 의 period 가 켜져야 읽는다
    { key: 'extra', label: '기간제 Habit', names: ['Habit on-going', 'Additional Habit'], kw: ['habitongoing', 'additionalhabit'], ranged: true }
];
const GROUPS = ALL_GROUPS.filter(g => FEATURES.period || !g.ranged);
const PAST = { names: ['Habit Past', 'Additional Habit (Done)'], kw: ['habitpast'] };   // 끝낸 기간제 Habit 을 가리키는 Daily 관계
const GROUP_BY_KEY = Object.fromEntries(GROUPS.map(g => [g.key, g]));
// 식단이 쓰는 Daily 관계형: 이름이 label 과 같은 것(앞의 이모지는 비교에서 빠짐). features.js 의 meal 이 켜져야 읽는다
const MEALS = [{ key: 'breakfast', label: '아침' }, { key: 'lunch', label: '점심' }, { key: 'snack', label: '간식' }, { key: 'dinner', label: '저녁' }, { key: 'night', label: '야식' }, { key: 'drink', label: '음료' }];
const matchMeal = (x, rels) => rels.find(p => norm(p.name) === norm(x.label)) || null;
// 메뉴 DB 쪽에서 본 끼니 관계 이름(템플릿: 'Daily Breakfast'·'Daily night snack' 등, 한글 이름도 인정) → 끼니 key. 'night snack' 이 'snack' 보다 먼저
const mealKeyOfName = name => {
    const n = norm(name);
    return n.includes('night') || n.includes('야식') ? 'night' : n.includes('breakfast') || n.includes('아침') ? 'breakfast' : n.includes('lunch') || n.includes('점심') ? 'lunch'
        : n.includes('dinner') || n.includes('저녁') ? 'dinner' : n.includes('snack') || n.includes('간식') ? 'snack' : n.includes('drink') || n.includes('음료') ? 'drink' : null;
};
const sameId = (a, b) => { try { return decodeURIComponent(a) === decodeURIComponent(b); } catch (e) { return a === b; } };
const MEAL_REL_MAX_DBS = 12;   // 짝 속성을 찾느라 열어 보는 DB 수(Daily 의 다른 관계형이 가리키는 DB 들)
// Daily 의 끼니 관계형 찾기. ① Daily 에서 이름이 아침·점심·간식·저녁·야식·음료인 것 ② 못 찾은 끼니는 메뉴 DB('Restaurant' 관계가 있는 DB) 쪽의
// 'Daily Breakfast' 같은 관계의 짝 속성(synced_property_id)으로 Daily 쪽 관계를 찾는다 — 템플릿의 Daily 쪽 이름을 몰라도 된다.
// retrieve(dbId) → DB 객체 | 실패하면 던짐. rels = Daily 의 관계 속성들, used = 다른 묶음이 쓰는 속성 id. → { found:{key:속성}, via:{key:'name'|'pair'}, menuDbId, tried }
async function findMealRels(retrieve, dailyId, rels, used) {
    const found = {}, via = {}, free = rels.filter(r => !used.has(r.id));
    for (const x of MEALS) { const p = matchMeal(x, free); if (p) { found[x.key] = p; via[x.key] = 'name'; } }
    let menuDbId = null, tried = 0;
    if (MEALS.some(x => !found[x.key])) {
        const taken = new Set([...used, ...Object.values(found).map(p => p.id)]);
        const count = new Map();   // DB id → 그 DB 를 가리키는 Daily 관계 수. 끼니 관계는 같은 메뉴 DB 를 여러 개(최대 6) 가리키므로 많은 쪽부터 열어 본다
        for (const r of free) if (!taken.has(r.id) && r.relation && r.relation.database_id) count.set(hex32(r.relation.database_id), (count.get(hex32(r.relation.database_id)) || 0) + 1);
        const dbs = [...count.entries()].sort((x, y) => y[1] - x[1]).map(x => x[0]).slice(0, MEAL_REL_MAX_DBS);
        tried = dbs.length;
        const got = await Promise.all(dbs.map(id => retrieve(id).then(db => ({ id, db }), () => null)));
        for (const g of got) {
            if (!g || !g.db) continue;
            const props = Object.entries(g.db.properties || {}).map(([k, p]) => ({ ...p, name: (p && p.name) || k }));
            if (!props.some(p => p.type === 'relation' && norm(p.name) === 'restaurant')) continue;   // 메뉴 DB = 식당 관계가 있는 DB
            menuDbId = g.id;
            for (const p of props) {
                if (p.type !== 'relation' || hex32(p.relation && p.relation.database_id) !== hex32(dailyId)) continue;
                const key = mealKeyOfName(p.name);
                if (!key || found[key]) continue;
                const r = p.relation || {}, dual = r.dual_property || {}, sid = r.synced_property_id || dual.synced_property_id, sname = r.synced_property_name || dual.synced_property_name;
                const mine = free.filter(x => !taken.has(x.id) && hex32(x.relation && x.relation.database_id) === g.id);
                const daily = (sid && mine.find(x => sameId(x.id, sid))) || (sname && mine.find(x => x.name === sname)) || null;
                if (daily) { found[key] = daily; via[key] = 'pair'; taken.add(daily.id); }
            }
        }
    }
    return { found, via, menuDbId, tried };
}
const MEAL_TTL = 5 * 60e3;
let _mealFind = null;   // { at, daily, v } — 짝 속성 찾기는 DB 를 여러 개 열어서 5분간 보관
async function mealRels(d, daily, rels, used) {
    const t = d.now().getTime();
    if (_mealFind && _mealFind.daily === daily && t - _mealFind.at < MEAL_TTL) return _mealFind.v;
    const v = await findMealRels(id => d.call(() => d.notion.databases.retrieve({ database_id: id })), daily, rels, used);
    _mealFind = { at: t, daily, v };
    return v;
}

const MAP_TTL = 60e3,   // 스키마(Daily 관계·항목 DB 속성) 보관 시간. 방금 'Habit' 속성을 추가해도 금방 보이도록 60초. 항목의 Habit 체크 값 자체는 보관하지 않고 매번 읽음
     MAX_ITEMS = 500, MAX_NAME = 80, MAX_KINDS = 3, MAX_OPTIONS = 60, MAX_TITLE = 200, MAX_INFO = 1500;
const KEY_TTL_MS = 10 * 60e3, KEY_MAX = 500, THROTTLE_MAX = 10, THROTTLE_MS = 60e3;
const RELATION_MAX = 100,   // 노션 API: 한 번의 쓰기에 담을 수 있는 관계 수
      ORDER_MAX = 100, VALUES_MAX = 20, DELETE_MAX = 10,       // 순서 바꾸기 한 번에 받는 항목 수
      OVERFLOW_MAX = 40;    // 읽기 한 번에 끝까지 다시 읽는 '25개 넘는 관계 칸' 수

// 노션 색 이름(옵션의 color 값). 화면이 자기 팔레트로 바꿔 칠한다. 'default' 는 색 없음이라 보내지 않는다
const COLOR_OK = new Set(['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red']);
const colorOf = c => typeof c === 'string' && COLOR_OK.has(c) ? c : null;
const hex32 = id => String(id || '').replace(/-/g, '').toLowerCase();
const isHex32 = s => typeof s === 'string' && s.length <= 36 && /^[0-9a-f]{32}$/i.test(s.replace(/-/g, ''));
const bad = reason => Object.assign(new Error('bad_request:' + reason), { bad: reason });
const tooMany = () => Object.assign(new Error('too_many'), { tooMany: true });
const safeUrl = u => typeof u === 'string' && /^https:\/\/([a-z0-9-]+\.)?notion\.(so|com)\//i.test(u) ? u : null;
const fp = ids => '?' + ids.filter(Boolean).map(i => 'filter_properties=' + encodeURIComponent(i)).join('&');

let _map = null;                  // { at, v: { groups:{key:{propId,propName,dbId}}, ... } } — Daily 스키마에서 찾은 묶음 → 항목 DB
const _schema = new Map();        // dbId → { at, v }
const _keys = new Map();          // habit-add 의 key → { at, p }
let _recent = [], _dels = [];
const _locks = new Map();         // 'date|group' → 앞선 habit-log 쓰기
let _freshAt = [];                // fresh=1 요청 시각(남용 방지: 1분에 6번)
const FRESH_MAX = 6;

// ───────── Daily 스키마 → 묶음별 항목 DB ─────────
async function dbIdFromRelation(d, dailyId, propName) {   // 관계 설정에 database_id 가 없을 때만 쓰는 대비책
    const res = await d.call(() => d.notion.databases.query({ database_id: dailyId, filter: { property: propName, relation: { is_not_empty: true } }, page_size: 1 }));
    const rel = res.results[0] && res.results[0].properties[propName] && res.results[0].properties[propName].relation;
    if (!rel || !rel.length) return null;
    const page = await d.call(() => d.notion.pages.retrieve({ page_id: rel[0].id }));
    return (page.parent && page.parent.database_id) || null;
}
// 이름 표시(진단용): 길이 + 앞 24글자의 유니코드 코드포인트. 화면으로는 보내지 않는다
const cpOf = name => ({ len: [...String(name || '')].length, cp: [...String(name || '')].slice(0, 24).map(c => c.codePointAt(0).toString(16)).join(' '), n: norm(name).slice(0, 24) });
function matchGroup(g, rels, used) {   // 정확히 같은 이름(정규화 뒤) 먼저, 없으면 키워드 포함. 관계(relation) 속성만, 이미 다른 묶음이 쓴 것은 제외
    const free = rels.filter(x => !used.has(x.id)), cand = g.names.map(norm);
    return free.find(x => cand.includes(norm(x.name))) || free.find(x => g.kw.some(k => norm(x.name).includes(norm(k)))) || null;
}
// Daily 속성 목록에서 묶음별 관계형 찾기 (연결 테스트·속성 점검용). → [{ key, label, expect, propName|null, dbId|null }]
function findGroups(props) {
    const rels = Object.entries(props || {}).map(([key, p]) => ({ ...p, name: (p && p.name) || key })).filter(p => p.type === 'relation'), used = new Set();
    const past = matchGroup(PAST, rels, used); if (past) used.add(past.id);
    return GROUPS.map(g => {
        const p = matchGroup(g, rels, used); if (p) used.add(p.id);
        const dbId = p && p.relation && p.relation.database_id;
        return { key: g.key, label: g.label, expect: g.names[g.names.length - 1], propName: p ? p.name : null, dbId: dbId ? hex32(dbId) : null };
    });
}
function errKind(e) { const s = e && Number(e.status); return s === 404 || s === 403 || s === 401 || (e && (e.code === 'object_not_found' || e.code === 'unauthorized' || e.code === 'restricted_resource')) ? 'no_access' : s === 429 || (e && e.code === 'rate_limited') ? 'rate_limited' : s >= 500 ? 'upstream' : 'other'; }
const PROBE_TTL = 10 * 60e3;
let _probe = null;   // { at, v }  — Daily 행에서 찾은 관계(스키마에 없을 때의 대비책) 결과를 10분 보관
async function probeRelations(d, daily, missing, used) {
    // 일부 묶음의 관계를 스키마에서 못 찾았을 때: Daily 행 하나의 속성 값에서 관계 속성을 찾는다(값은 스키마와 달리 목록에서 빠지지 않을 수 있음).
    // 찾으면 그 관계가 가리키는 DB 는 '관계가 걸린 Daily 행 → 연결된 페이지 → 그 부모 DB'로 알아낸다(dbIdFromRelation). 연결된 페이지를 못 읽으면(공유 안 됨) dbId 는 null.
    const t = d.now().getTime();
    if (_probe && t - _probe.at < PROBE_TTL) return _probe.v;
    const v = { groups: {}, diag: { ran: true, rows: 0, rels: 0, found: [], err: null } };
    try {
        const res = await d.call(() => d.notion.databases.query({ database_id: daily, page_size: 1 }));
        const page = (res.results || [])[0]; v.diag.rows = page ? 1 : 0;
        const rels = Object.entries((page && page.properties) || {}).filter(([, p]) => p && p.type === 'relation').map(([name, p]) => ({ name, id: p.id }));
        v.diag.rels = rels.length;
        const usedP = new Set(used);
        for (const g of missing) {
            const p = matchGroup(g, rels, usedP); if (!p) continue;
            usedP.add(p.id); v.diag.found.push(g.key);
            let dbId = null, err = null; try { dbId = await dbIdFromRelation(d, daily, p.name); } catch (e) { logError('[habit] probe db ' + g.key, e); err = v.diag.err = errKind(e); }
            v.groups[g.key] = { propId: p.id, propName: p.name, dbId: dbId ? hex32(dbId) : null, viaProbe: true, ...(err ? { err } : {}) };
        }
    } catch (e) { logError('[habit] probe', e); v.diag.err = errKind(e); }
    _probe = { at: t, v };
    return v;
}
async function getMap(d) {
    const t = d.now().getTime();
    if (_map && t - _map.at < MAP_TTL) return _map.v;
    const daily = Config.ENV.DAILY_DB_ID;
    if (!daily) throw new Error('DAILY_DB_ID not set');
    const db = await d.call(() => d.notion.databases.retrieve({ database_id: daily }));
    const ps = db.properties || {}, all = Object.entries(ps).map(([key, p]) => ({ ...p, name: (p && p.name) || key })), rels = all.filter(p => p && p.type === 'relation'), groups = {}, used = new Set();
    const past = matchGroup(PAST, rels, used); if (past) used.add(past.id);   // 진행 쪽 이름 후보('Additional Habit')에 완료 쪽이 걸리지 않게 먼저 차지
    for (const g of GROUPS) {
        const p = matchGroup(g, rels, used);
        if (!p) continue;
        used.add(p.id);
        let dbId = p.relation && p.relation.database_id;
        let err = null;
        if (!dbId) { try { dbId = await dbIdFromRelation(d, daily, p.name); } catch (e) { logError('[habit] relation db ' + g.key, e); err = errKind(e); } }
        groups[g.key] = { propId: p.id, propName: p.name, dbId: dbId ? hex32(dbId) : null, ...(err ? { err } : {}) };
    }
    if (groups.extra && past) {
        let dbId = past.relation && past.relation.database_id;
        if (!dbId) { try { dbId = await dbIdFromRelation(d, daily, past.name); } catch (e) { logError('[habit] past db', e); } }
        if (dbId) groups.extra.past = { propId: past.id, propName: past.name, dbId: hex32(dbId) };
    }
    // 진단(debug=1 에서만 응답에 실림): 속성 종류별 개수, 관계 속성 목록(코드포인트 표시), 이름에 키워드가 든 비(非)관계 속성
    const byType = {}; for (const p of all) byType[p.type] = (byType[p.type] || 0) + 1;
    const kws = GROUPS.flatMap(g => g.kw.map(norm));
    const diag = { props: all.length, byType, rels: rels.slice(0, 30).map(p => cpOf(p.name)), near: all.filter(p => p.type !== 'relation' && kws.some(k => norm(p.name).includes(k))).slice(0, 10).map(p => ({ type: p.type, ...cpOf(p.name) })), probe: { ran: false } };
    const missing = GROUPS.filter(g => !g.ranged && !groups[g.key]);   // 기간제는 없어도 정상이라 대비책을 쓰지 않음
    if (missing.length) {
        const pr = await probeRelations(d, daily, missing, used);
        Object.assign(groups, pr.groups); diag.probe = pr.diag;
    }
    const meals = {};
    const mr = FEATURES.meal ? await mealRels(d, daily, rels, used).catch(e => { logError('[habit] meal rels', e); return { found: {} }; }) : { found: {} };
    for (const x of MEALS) {
        const p = mr.found[x.key];
        if (!p) continue;
        let dbId = p.relation && p.relation.database_id;
        if (!dbId) { try { dbId = await dbIdFromRelation(d, daily, p.name); } catch (e) { logError('[habit] meal db ' + x.key, e); } }
        meals[x.key] = { propId: p.id, propName: p.name, dbId: dbId ? hex32(dbId) : null };
    }
    const v = { daily, schedId: ps[P_SCHEDULE] ? ps[P_SCHEDULE].id : null, groups, meals, diag };
    _map = { at: t, v };
    return v;
}

// 항목 DB 스키마 → { titleId, titleName, habit:bool, habitId, kind:{name,id,options[]}|null, colorId, targetId, period:{name,id}|null }
function schemaOf(g, db) {
    const ps = db.properties || {}, tp = Object.values(ps).find(p => p && p.type === 'title'), habitName = habitPropOf(ps);
    const optsOf = p => ((p[p.type] && p[p.type].options) || []).map(o => String(o.name || '')).filter(Boolean).slice(0, MAX_OPTIONS);
    const kindName = [].concat(g.kind || []).find(n => ps[n] && (ps[n].type === 'select' || ps[n].type === 'multi_select'));
    const kp = kindName ? ps[kindName] : null;
    const cp = g.color && ps[g.color] && ps[g.color].type === 'select' ? ps[g.color] : null;
    const kindColors = {};
    if (kp) for (const o of ((kp[kp.type] && kp[kp.type].options) || []).slice(0, MAX_OPTIONS)) { const c = colorOf(o.color); if (c && o.name) kindColors[String(o.name)] = c; }
    const num = g.target && ps[g.target] && ps[g.target].type === 'number' ? ps[g.target] : null;
    const per = g.period && ps[g.period] && ps[g.period].type === 'select' ? ps[g.period] : null;
    const ord = g.order && ps[g.order] && ps[g.order].type === 'number' ? ps[g.order] : null;
    const info = Object.entries(g.info || {}).filter(([, name]) => ps[name] && ['rich_text', 'select', 'multi_select'].includes(ps[name].type)).map(([key, name]) => ({ key, name, id: ps[name].id }));
    const selectOf = (name, multi) => { const p = name && ps[name] && (ps[name].type === 'select' || (multi && ps[name].type === 'multi_select')) ? ps[name] : null; if (!p) return null; const colors = {}; for (const o of ((p[p.type] && p[p.type].options) || []).slice(0, MAX_OPTIONS)) { const c = colorOf(o.color); if (c && o.name) colors[String(o.name)] = c; } return { name, id: p.id, type: p.type, options: optsOf(p), colors }; };
    return {
        info, order: ord ? { name: g.order, id: ord.id } : null, cat: selectOf(g.cat, true), status: selectOf(g.status),
        target: num ? { name: g.target, id: num.id } : null, period: per ? { name: g.period, id: per.id } : null,
        titleId: tp ? tp.id : null, titleName: tp ? tp.name : null,
        habit: !!habitName, habitName, habitId: habitName ? ps[habitName].id : null,
        kind: kp ? { name: kp.name, id: kp.id, type: kp.type, options: g.addKind && !optsOf(kp).includes(g.addKind) ? [...optsOf(kp), g.addKind] : optsOf(kp), colors: kindColors } : null, colorId: cp ? cp.id : null
    };
}
async function getSchema(d, g, dbId, fresh) {
    const t = d.now().getTime(), hit = _schema.get(dbId);
    if (!fresh && hit && t - hit.at < MAP_TTL) return hit.v;
    const v = schemaOf(g, await d.call(() => d.notion.databases.retrieve({ database_id: dbId })));
    _schema.set(dbId, { at: t, v });
    return v;
}

async function queryPages(d, dbId, filter, qs, sorts, cap) {
    const pages = []; let cursor;
    do {
        const res = await d.call(() => d.notion.request({ path: `databases/${dbId}/query${qs || ''}`, method: 'post', body: { page_size: 100, ...(filter ? { filter } : {}), ...(sorts ? { sorts } : {}), ...(cursor ? { start_cursor: cursor } : {}) } }));
        pages.push(...(res.results || [])); cursor = res.has_more ? res.next_cursor : null;
    } while (cursor && pages.length < (cap || 100000));
    return pages;
}

// ───────── 읽기: GET /api/habit?mode=habit&year=YYYY ─────────
const plain = (rt, n) => (rt || []).map(t => t.plain_text || '').join('').trim().slice(0, n);
function itemOf(page, sc) {
    const ps = page.properties || {}, tp = sc.titleName && ps[sc.titleName];
    const name = tp ? plain(tp.title, MAX_NAME) : '';
    const o = { id: hex32(page.id), name: name || '(이름 없음)', habit: !!(sc.habit && ps[sc.habitName] && ps[sc.habitName].checkbox === true) };
    if (page.icon && page.icon.type === 'emoji' && page.icon.emoji) o.icon = page.icon.emoji;
    if (sc.kind) {
        const kp = ps[sc.kind.name], v = kp && (kp.type === 'multi_select' ? kp.multi_select : kp.select ? [kp.select] : []);
        const kinds = (v || []).map(x => String(x.name || '')).filter(Boolean).slice(0, MAX_KINDS);
        if (kinds.length) o.kind = kinds;
    }
    const cp = sc.colorId && Object.values(ps).find(p => p && p.id === sc.colorId);
    if (cp && cp.select && cp.select.name) { o.color = String(cp.select.name); const ck = colorOf(cp.select.color); if (ck) o.colorK = ck; }
    const nv = sc.target && ps[sc.target.name] && ps[sc.target.name].number;
    if (typeof nv === 'number' && nv >= 1) o.target = Math.floor(nv);
    const pv = sc.period && ps[sc.period.name] && ps[sc.period.name].select;
    if (pv && pv.name) o.period = String(pv.name).slice(0, MAX_NAME);
    const sv = k => { const p = sc[k] && ps[sc[k].name], v = p && (p.multi_select ? p.multi_select[0] : p.select); return v && v.name ? String(v.name).slice(0, MAX_NAME) : null; };
    const cat = sv('cat'), status = sv('status');
    if (cat) o.cat = cat;
    if (status) o.status = status;
    for (const f of sc.info || []) {
        const p = ps[f.name]; if (!p) continue;
        const v = p.rich_text ? (plain(p.rich_text, MAX_INFO) || null) : (p.multi_select || (p.select ? [p.select] : [])).map(x => String(x.name || '').slice(0, MAX_NAME)).filter(Boolean).slice(0, 8);
        if (v && v.length) o[f.key] = v;
    }
    const ov = sc.order && ps[sc.order.name] && ps[sc.order.name].number;
    if (typeof ov === 'number' && Number.isFinite(ov)) o.order = ov;
    return o;
}
// 오류를 '종류'만 분류한다(debug 진단용 — 메시지·id·이름은 응답에 넣지 않음): no_access(공유 안 됨·없음) / rate_limited / upstream(노션 5xx) / other
// 기간제 Habit 의 항목 DB 속성: 제목(이름은 무엇이든), 'Schedule'(날짜), Daily 로 가는 관계('Daily Backup')
async function periodSchema(d, dbId, dailyId, fresh) {
    const t = d.now().getTime(), key = 'p:' + dbId, hit = _schema.get(key);
    if (!fresh && hit && t - hit.at < MAP_TTL) return hit.v;
    const ps = Object.entries((await d.call(() => d.notion.databases.retrieve({ database_id: dbId }))).properties || {}).map(([k, p]) => ({ ...p, name: (p && p.name) || k }));
    const title = ps.find(p => p.type === 'title'), date = ps.find(p => p.type === 'date' && p.name === P_SCHEDULE) || ps.find(p => p.type === 'date');
    const backs = ps.filter(p => p.type === 'relation' && p.relation && hex32(p.relation.database_id) === hex32(dailyId)), back = backs.find(p => norm(p.name) === 'dailybackup') || backs[0];
    const note = ps.find(p => p.type === 'rich_text' && norm(p.name) === 'note');
    const v = { titleName: title ? title.name : null, titleId: title ? title.id : null, dateName: date ? date.name : null, dateId: date ? date.id : null, noteName: note ? note.name : null, backName: back ? back.name : null, backId: back ? back.id : null };
    _schema.set(key, { at: t, v });
    return v;
}
// 진행 항목 + 완료 항목(ended:true)을 한 묶음으로. start·end = Schedule 의 날짜(있을 때만)
async function readPeriod(d, g, m, done, diag, base) {
    if (!m.dbId) { diag.err = 'no_db'; diag.at = 'relation'; return done(m.err === 'no_access' ? { ...base, err: 'no_access' } : base); }
    const daily = Config.ENV.DAILY_DB_ID;
    const one = async (rel, ended) => {
        const sc = await periodSchema(d, rel.dbId, daily);
        if (!sc.titleName) return [];
        const pages = await queryPages(d, rel.dbId, null, fp([sc.titleId, sc.dateId]), [{ timestamp: 'created_time', direction: 'ascending' }], MAX_ITEMS);
        return pages.slice(0, MAX_ITEMS).map(p => {
            const o = { id: hex32(p.id), name: plain(p.properties && p.properties[sc.titleName] && p.properties[sc.titleName].title, MAX_NAME) || '(이름 없음)', habit: true };
            const dt = sc.dateName && p.properties && p.properties[sc.dateName] && p.properties[sc.dateName].date;
            if (dt && dt.start) o.start = dt.start.slice(0, 10);
            if (dt && dt.end) o.end = dt.end.slice(0, 10);
            if (p.icon && p.icon.type === 'emoji' && p.icon.emoji) o.icon = p.icon.emoji;
            if (ended) o.ended = true;
            return o;
        });
    };
    diag.at = 'items';
    const [live, past] = await Promise.all([one(m, false), m.past ? one(m.past, true) : []]);
    const items = [...live, ...past];
    diag.ok = true; diag.habitProp = true; diag.titleProp = true; diag.n = items.length; diag.on = items.length; diag.at = null;
    const canNew = !!(await periodSchema(d, m.dbId, daily)).titleName;   // 새 항목은 진행 DB 에만(lib/period.js op add)
    return done({ ...base, ok: true, habitProp: true, ranged: true, canEnd: !!m.past, canNew, items });
}
async function readGroup(d, g, m) {   // 실패하면 그 묶음만 비운다(ok:false). 표시용 체크박스가 없으면 항목 조회를 건너뛴다(habitProp:false)
    const base = { key: g.key, label: g.label, ok: false, habitProp: false, canAdd: false, items: [] };
    const diag = { rel: true, db: !!m.dbId, ok: false, habitProp: false, n: 0, err: null, at: null };   // 진단(debug=1): 단계(at)·분류(err)만
    const done = o => Object.defineProperty(o, '_diag', { value: diag, enumerable: false });
    try {
        if (g.ranged) return await readPeriod(d, g, m, done, diag, base);
        if (!m.dbId) { diag.err = 'no_db'; diag.at = 'relation'; return done(m.err === 'no_access' ? { ...base, err: 'no_access' } : base); }
        diag.at = 'schema';
        const sc = await getSchema(d, g, m.dbId);
        diag.ok = true; diag.titleProp = !!sc.titleId;
        if (!sc.habit || !sc.titleId) { diag.err = !sc.habit ? 'no_habit_prop' : 'no_title'; return done({ ...base, ok: true }); }
        diag.at = 'items';
        const pages = await queryPages(d, m.dbId, null, fp([sc.titleId, sc.habitId, sc.kind && sc.kind.id, sc.colorId, sc.target && sc.target.id, sc.period && sc.period.id, sc.cat && sc.cat.id, sc.status && sc.status.id, sc.order && sc.order.id, ...(sc.info || []).map(f => f.id)]), [{ timestamp: 'created_time', direction: 'ascending' }], MAX_ITEMS);
        const items = pages.slice(0, MAX_ITEMS).map(p => itemOf(p, sc));
        diag.habitProp = true; diag.n = items.length; diag.on = items.filter(x => x.habit).length; diag.at = null;
        const out = done({ ...base, ok: true, habitProp: true, canAdd: true, items });
        if (sc.kind) { out.kindProp = sc.kind.name; out.kindMulti = sc.kind.type === 'multi_select'; out.kindOptions = sc.kind.options; if (Object.keys(sc.kind.colors).length) out.kindColors = sc.kind.colors; }
        if (sc.cat) { out.catOptions = sc.cat.options; out.catColors = sc.cat.colors; }
        if (sc.status) out.statusOptions = sc.status.options;
        if (sc.order) out.canSort = true;
        return out;
    } catch (e) { logError('[habit] group ' + g.key, e); diag.ok = false; diag.err = errKind(e); return done(diag.err === 'no_access' ? { ...base, err: 'no_access' } : base); }
}
const QUARTERS = [['01-01', '03-31'], ['04-01', '06-30'], ['07-01', '09-30'], ['10-01', '12-31']];
async function relationIds(d, pageId, propId) {   // 관계 속성 하나를 끝까지 읽는다(25개 함정). 응답이 예상과 다르면 던짐 — 일부만 읽은 목록을 쓰는 일이 없게
    const ids = []; let cursor;
    do {
        const r = await d.call(() => d.notion.pages.properties.retrieve({ page_id: pageId, property_id: propId, page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) }));
        if (!r || !Array.isArray(r.results) || (r.has_more && !r.next_cursor)) throw new Error('bad relation response');
        for (const x of r.results) { if (!x || !x.relation || !x.relation.id) throw new Error('bad relation item'); ids.push(x.relation.id); }
        cursor = r.has_more ? r.next_cursor : null;
    } while (cursor);
    return ids;
}
async function readDays(d, year, map, active) {   // Daily 의 그 해 행에서 묶음별 연결(관계)만 받아 온다. → { days: { 'YYYY-MM-DD': { 묶음: [원본 항목 id…] } }, partial: [다 못 읽은 날짜] }
    // 읽을 칸: 묶음마다 하나. 기간제 Habit 은 완료 쪽 칸(k + '~past')을 하나 더
    const cols = active.flatMap(k => { const g = map.groups[k]; return [{ k, propId: g.propId, propName: g.propName }, ...(g.past ? [{ k: k + '~past', propId: g.past.propId, propName: g.past.propName }] : [])]; });
    const ids = [map.schedId, ...cols.map(c => c.propId)];
    const parts = await Promise.all(QUARTERS.map(([a, b]) => queryPages(d, map.daily, { and: [{ property: P_SCHEDULE, date: { on_or_after: `${year}-${a}` } }, { property: P_SCHEDULE, date: { on_or_before: `${year}-${b}` } }] }, fp(ids), null, 1000)));
    const days = {}, over = [];
    for (const p of parts.flat()) {
        const sd = p.properties && p.properties[P_SCHEDULE] && p.properties[P_SCHEDULE].date; if (!sd || !sd.start) continue;
        const date = sd.start.slice(0, 10); if (date.slice(0, 4) !== String(year)) continue;
        for (const { k, propId, propName } of cols) {
            const prop = p.properties[propName], rel = (prop && prop.relation) || []; if (!rel.length) continue;
            const day = days[date] || (days[date] = {});
            (day[k] || (day[k] = [])).push(...rel.map(r => hex32(r.id)));
            if (prop.has_more) over.push({ date, k, propId, pageId: p.id });
        }
    }
    const near = x => Math.abs(Date.parse(x.date) - d.now().getTime()), partial = new Set();
    over.sort((a, b) => near(a) - near(b));
    for (const x of over.slice(OVERFLOW_MAX)) partial.add(x.date);
    const todo = over.slice(0, OVERFLOW_MAX);
    for (let i = 0; i < todo.length; i += 3) {
        await Promise.all(todo.slice(i, i + 3).map(async x => {
            try { days[x.date][x.k].push(...(await relationIds(d, x.pageId, x.propId)).map(hex32)); }
            catch (e) { logError('[habit] overflow ' + x.k, e); partial.add(x.date); }
        }));
    }
    return { days, partial: [...partial].sort() };
}

// debug=1 이면 diag:{cache:'hit'|'miss', fresh, missing:[Daily 에서 못 찾은 묶음 key], groups:{key:{rel,db,ok,habitProp,n,on,titleProp,err,at}}, days:{sched,active,ok,rows,err}} 를 더한다(위 설명 참고: err 분류 = no_db·no_habit_prop·no_title·no_access·rate_limited·upstream·other, at = 실패한 단계 relation·schema·items)
// 색: items[].colorK = 항목의 Color(선택) 옵션의 노션 색 이름(gray·brown·orange·yellow·green·blue·purple·pink·red, 없으면 필드 없음), groups[].kindColors = { 종류(Theme·종류) 옵션 이름: 노션 색 이름 }. items[].color 는 Color 옵션 '이름'(예: Brown 이 실제로는 orange 색일 수 있음 → 칠할 때는 colorK 를 쓸 것)
// → { year, habit:1, groups:[{key,label,ok,err?,habitProp,canAdd,items,kindProp?,kindMulti?,kindOptions?,kindColors?,catOptions?,catColors?,statusOptions?,canSort?}] (items[].cat·status·order 는 값이 있을 때만), days:{날짜:{묶음:[items 번호…]}}, daysOk }
//   days 는 '전체 연결'(habit 이 꺼진 항목 포함)을 항목 번호(items 배열 위치)로 준다: 라벨을 새로 지정해도 다시 받지 않고 바로 계산할 수 있다. 번호는 이 응답 안에서만 유효.
async function readHabit(d, year, opts) {   // opts.fresh: 보관한 스키마를 버리고 새로 읽음(1분 6번까지, 넘으면 보관값 + freshLimited)
    let freshLimited = false;
    if (opts && opts.fresh) {
        const t = d.now().getTime(); _freshAt = _freshAt.filter(x => t - x < 60e3);
        if (_freshAt.length < FRESH_MAX) { _freshAt.push(t); _map = null; _probe = null; _schema.clear(); } else freshLimited = true;
    }
    const wasCached = !!(_map && d.now().getTime() - _map.at < MAP_TTL);
    const m = await getMap(d);   // Daily 를 읽지 못하면 던짐 → 호출한 쪽이 502
    const keys = GROUPS.map(g => g.key).filter(k => m.groups[k]);
    const gs = await Promise.all(keys.map(k => readGroup(d, GROUP_BY_KEY[k], m.groups[k])));
    const active = gs.filter(g => g.habitProp).map(g => g.key);
    const out = { year, habit: 1, groups: gs, days: {}, daysOk: true, ...(freshLimited ? { freshLimited: true } : {}) };
    const dg = { sched: !!m.schedId, active: active.length, ok: null, rows: 0, err: null };
    if (active.length && m.schedId) {
        try {
            const { days: raw, partial } = await readDays(d, year, m, active); dg.ok = true; dg.rows = Object.keys(raw).length;
            if (partial.length) out.partial = partial;
            const idx = {}; for (const g of gs) if (g.habitProp) idx[g.key] = new Map(g.items.map((it, i) => [it.id, i]));
            const itemsOf = Object.fromEntries(gs.map(g => [g.key, g.items]));
            for (const [date, byG] of Object.entries(raw)) for (const [col, list] of Object.entries(byG)) {
                const past = col.endsWith('~past'), k = past ? col.slice(0, -5) : col;   // 완료 쪽 칸의 값은 지금 완료인 항목만 인정(되살린 항목에 남은 값은 진행 칸이 기준)
                const nums = list.map(id => idx[k].get(id)).filter(i => i !== undefined && (!past || itemsOf[k][i].ended));
                if (nums.length) { const day = out.days[date] || (out.days[date] = {}); day[k] = [...new Set([...(day[k] || []), ...nums])]; }
            }
        } catch (e) { logError('[habit] days', e); out.days = {}; out.daysOk = false; dg.ok = false; dg.err = errKind(e); }
    } else if (active.length) out.daysOk = false;
    if (opts && opts.debug) {   // 비밀 아님: 묶음별 상태·개수·오류 '분류'만(이름·id·내용·메시지 없음)
        out.diag = { cache: wasCached ? 'hit' : 'miss', fresh: !!(opts.fresh && !freshLimited), missing: GROUPS.map(g => g.key).filter(k => !m.groups[k]), daily: m.diag, groups: Object.fromEntries(gs.map(g => [g.key, g._diag])), days: dg };
    }
    return out;
}

// ───────── 쓰기 1: 라벨 지정 — POST { kind:'habit-label', key?, group, pageId, on:boolean } ─────────
async function groupDb(d, group) {   // → { g, m } (그 묶음이 이 Daily 에 있고 항목 DB 를 찾았을 때). 아니면 bad('bad_group')
    const g = typeof group === 'string' && Object.prototype.hasOwnProperty.call(GROUP_BY_KEY, group) ? GROUP_BY_KEY[group] : null;
    if (!g) throw bad('bad_group');
    const m = (await getMap(d)).groups[g.key];
    if (!m || !m.dbId) throw bad('bad_group');
    return { g, m };
}
function checkKey(key) { if (key !== undefined && (typeof key !== 'string' || !/^[A-Za-z0-9_.:-]{8,80}$/.test(key))) throw bad('bad_key'); }

async function writeLabel(d, b) {   // → { ok:true, habit, unchanged? } | { ok:false, code:'forbidden'|'no_page', reason? }. 잘못된 요청은 bad(reason) 를 던진다(노션 호출 전에)
    if (!b || typeof b !== 'object') throw bad('bad_body');
    checkKey(b.key);
    if (typeof b.group !== 'string' || !Object.prototype.hasOwnProperty.call(GROUP_BY_KEY, b.group)) throw bad('bad_group');
    if (!isHex32(b.pageId)) throw bad('bad_page');
    if (typeof b.on !== 'boolean') throw bad('bad_on');
    const { m } = await groupDb(d, b.group), pageId = hex32(b.pageId);
    let page;
    try { page = await d.call(() => d.notion.pages.retrieve({ page_id: pageId })); }
    catch (e) { if (e && (e.status === 404 || e.code === 'object_not_found')) return { ok: false, code: 'no_page' }; throw e; }
    if (!page || page.archived || page.in_trash) return { ok: false, code: 'no_page' };
    if (hex32(page.parent && page.parent.database_id) !== m.dbId) return { ok: false, code: 'forbidden', reason: 'not_group' };
    const name = habitPropOf(page.properties), hp = name && page.properties[name];
    if (!hp) throw bad('no_habit_prop');
    if (hp.checkbox === b.on) return { ok: true, unchanged: true, habit: b.on };
    await d.call(() => d.notion.pages.update({ page_id: page.id, properties: { [name]: { checkbox: b.on } } }));
    return { ok: true, habit: b.on };
}

// ───────── 쓰기 3: 그날 했다/취소 — POST { kind:'habit-log', key?, date, group, pageId(라벨), on:boolean } ─────────
function withLock(k, fn) {   // 같은 k 의 작업을 차례로. 앞 작업이 실패해도 다음 것은 실행
    const p = (_locks.get(k) || Promise.resolve()).then(fn), tail = p.catch(() => { });
    _locks.set(k, tail); tail.then(() => { if (_locks.get(k) === tail) _locks.delete(k); });
    return p;
}
const addDay = (s, n) => { const t = new Date(s + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
async function writeLog(d, b) {   // → { ok:true, on, unchanged? } | { ok:false, code:'forbidden'|'no_page'|'no_daily'|'too_many_links' }. 날짜의 범위·실재 검사는 api/habit.js
    if (!b || typeof b !== 'object') throw bad('bad_body');
    checkKey(b.key);
    if (typeof b.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(b.date)) throw bad('bad_date');
    if (typeof b.group !== 'string' || !Object.prototype.hasOwnProperty.call(GROUP_BY_KEY, b.group)) throw bad('bad_group');
    if (!isHex32(b.pageId)) throw bad('bad_page');
    if (typeof b.on !== 'boolean') throw bad('bad_on');
    const { g, m } = await groupDb(d, b.group), map = await getMap(d);
    return linkDay(d, map, g.ranged && m.past ? { ...m, also: m.past } : m, b.date, hex32(b.pageId), b.on, b.date + '|' + b.group);
}
// 관계 칸 쓰기. dbOf = { 속성 이름: 그 칸이 가리키는 DB } 를 주면(기간제 Habit), 노션이 '그 DB 에 없는 페이지'라며 거절할 때
// (다른 DB 로 옮겨 간 항목의 옛 값이 남은 경우) 그 DB 에 있는 항목만 남겨 한 번 더 — 옮겨 간 항목의 기록은 반대쪽 칸에 있다
async function writeRel(d, pageId, props, dbOf) {
    const send = p => d.call(() => d.notion.pages.update({ page_id: pageId, properties: Object.fromEntries(Object.entries(p).map(([name, ids]) => [name, { relation: ids.map(id => ({ id })) }])) }));
    try { await send(props); }
    catch (e) {
        if (!dbOf || !(e && e.code === 'validation_error')) throw e;
        logError('[habit] relation retry without moved items', e);
        const next = {};
        for (const [name, ids] of Object.entries(props)) {
            const ok = new Set((await queryPages(d, dbOf[name], null, '', null, MAX_ITEMS)).map(p => hex32(p.id)));
            next[name] = ids.filter(id => ok.has(hex32(id)));
        }
        await send(next);
    }
}
// 그날 Daily 의 관계 속성 하나(rel: { propId, propName, dbId })에 항목을 연결/해제.
// rel.also = 기간제 Habit 의 완료 쪽 칸: '끄기'는 두 칸 모두에서 뺀다
async function linkDay(d, map, rel, date, itemId, on, lockKey) {
    let item;
    try { item = await d.call(() => d.notion.pages.retrieve({ page_id: itemId })); }
    catch (e) { if (e && (e.status === 404 || e.code === 'object_not_found')) return { ok: false, code: 'no_page' }; throw e; }
    if (!item || item.archived || item.in_trash) return { ok: false, code: 'no_page' };
    const parent = hex32(item.parent && item.parent.database_id);
    if (parent !== rel.dbId) return { ok: false, code: 'forbidden', reason: rel.also && parent === rel.also.dbId ? 'ended' : 'not_group' };
    if (!map.schedId) throw new Error('daily schedule property not found');
    return withLock(lockKey, async () => {
        // 그날 Daily 찾기: 앞뒤 하루를 읽어 시작 날짜가 같은 행. 같은 날 행이 둘 이상이면 '켜기'는 첫 행에, '끄기'는 든 행 모두에서 뺀다(읽기가 합쳐서 보여 주므로)
        const rows = await queryPages(d, map.daily, { and: [{ property: P_SCHEDULE, date: { on_or_after: addDay(date, -1) } }, { property: P_SCHEDULE, date: { on_or_before: addDay(date, 1) } }] }, fp([map.schedId, rel.propId, rel.also && rel.also.propId]), null, 300);
        const hits = rows.filter(p => { const s = p.properties && p.properties[P_SCHEDULE] && p.properties[P_SCHEDULE].date; return !p.archived && !p.in_trash && s && s.start && s.start.slice(0, 10) === date; });
        if (!hits.length) return { ok: false, code: 'no_daily' };
        const lists = [];
        for (const p of hits) lists.push({ pageId: p.id, ids: await relationIds(d, p.id, rel.propId), alt: !on && rel.also ? await relationIds(d, p.id, rel.also.propId) : [] });
        const is = id => hex32(id) === itemId, has = l => l.ids.some(is), hasAlt = l => l.alt.some(is);
        const targets = on ? (lists.some(has) ? [] : [lists[0]]) : lists.filter(l => has(l) || hasAlt(l));
        if (!targets.length) return { ok: true, unchanged: true, on };
        const next = targets.map(l => {
            const props = {};
            if (on) props[rel.propName] = [...l.ids, item.id];
            else { if (has(l)) props[rel.propName] = l.ids.filter(id => !is(id)); if (hasAlt(l)) props[rel.also.propName] = l.alt.filter(id => !is(id)); }
            return { l, props };
        });
        if (next.some(n => Object.values(n.props).some(ids => ids.length > RELATION_MAX))) return { ok: false, code: 'too_many_links' };   // 잘라서 쓰지 않는다
        const dbOf = rel.also ? { [rel.propName]: rel.dbId, [rel.also.propName]: rel.also.dbId } : null;
        for (const n of next) await writeRel(d, n.l.pageId, n.props, dbOf);
        return { ok: true, on };
    });
}

// ───────── 쓰기 4: 순서 바꾸기 — POST { kind:'habit-order', key?, group, ids:[화면의 새 순서대로 라벨 id], move? } ─────────
// move = 다른 Sort 그룹으로 옮긴 라벨(ids 안에 있어야 함). { id, value } = 묶는 값을 value 로('' = 비우기) / { id, values:[…] } = 되돌리기(전 값 그대로).
// 묶는 속성 = 묶음의 moveBy(루틴·식이·건강 'Sort', 마음 '종류'). 다중 선택이면 묶는 데 쓰는 첫 값만 바꾸고 나머지는 둔다(대상 값이 뒤에 있으면 앞으로). 값은 노션에 지금 있는 선택지만(새 선택지는 만들지 않음).
// 새 '순서' 값: 받은 항목들이 모두 서로 다른 값을 가졌으면 그 값들을 새 순서대로 나눠 주고(옮긴 것만 쓰기), 아니면 10, 20, 30…
// ★ 같이 고칠 곳: habit.html orderValues (누른 직후 모습 계산)
function orderValues(cur) {
    const ok = cur.every(v => typeof v === 'number') && new Set(cur).size === cur.length;
    return ok ? [...cur].sort((a, b) => a - b) : cur.map((_, i) => (i + 1) * 10);
}
function checkMove(mv) {   // → { id, value } | { id, values } (형식만 — 선택지는 writeOrder 가 확인)
    if (!mv || typeof mv !== 'object' || !isHex32(mv.id)) throw bad('bad_move');
    const str = v => typeof v === 'string' && v.length <= 100;
    if (mv.values === undefined) { if (!str(mv.value)) throw bad('bad_move'); return { id: hex32(mv.id), value: mv.value }; }
    if (mv.value !== undefined || !Array.isArray(mv.values) || mv.values.length > VALUES_MAX || !mv.values.every(v => str(v) && v) || new Set(mv.values).size !== mv.values.length) throw bad('bad_move');
    return { id: hex32(mv.id), values: mv.values };
}
async function writeOrder(d, b) {   // → { ok:true, orders:{id:값}, move?:{ values, prev } } | { ok:false, code:'forbidden' }
    if (!b || typeof b !== 'object') throw bad('bad_body');
    checkKey(b.key);
    if (typeof b.group !== 'string' || !Object.prototype.hasOwnProperty.call(GROUP_BY_KEY, b.group)) throw bad('bad_group');
    const mv = b.move === undefined ? null : checkMove(b.move);
    if (!Array.isArray(b.ids) || b.ids.length < (mv ? 1 : 2) || b.ids.length > ORDER_MAX || !b.ids.every(isHex32)) throw bad('bad_ids');
    const ids = b.ids.map(hex32);
    if (new Set(ids).size !== ids.length) throw bad('bad_ids');
    if (mv && !ids.includes(mv.id)) throw bad('bad_move');
    const { g, m } = await groupDb(d, b.group);
    if (mv && !g.moveBy) throw bad('bad_move');
    const sc = await getSchema(d, g, m.dbId, !!mv);   // 옮길 때는 선택지를 항상 지금 노션 값으로 확인
    const s = sc.order ? sc : await getSchema(d, g, m.dbId, true);   // 방금 노션에 속성을 만든 경우
    if (!s.order) throw bad('no_order_prop');
    const sp = mv ? s[g.moveBy] : null;
    if (mv && !sp) throw bad('no_sort_prop');
    const med = g.key === 'medicine';   // 약은 value 가 묶음 이름(먹는 약·영양제 …)이고, 저장할 '종류' 값은 medKinds 가 정한다
    if (mv && med && mv.values === undefined) { if (!MED_FORMS.includes(mv.value)) throw bad('bad_sort'); }
    else if (mv) { const want = mv.values || (mv.value ? [mv.value] : []); if ((sp.type !== 'multi_select' && want.length > 1) || !want.every(v => sp.options.includes(v))) throw bad('bad_sort'); }
    return withLock('order|' + b.group, async () => {
        const pages = await queryPages(d, m.dbId, null, fp([s.order.id, sp && sp.id]), null, MAX_ITEMS);
        const byId = new Map(pages.filter(p => !p.archived && !p.in_trash).map(p => [hex32(p.id), p]));
        if (!ids.every(id => byId.has(id))) return { ok: false, code: 'forbidden', reason: 'not_group' };
        const cur = ids.map(id => { const v = byId.get(id).properties && byId.get(id).properties[s.order.name]; return v && typeof v.number === 'number' ? v.number : null; });
        const next = orderValues(cur), orders = {};
        ids.forEach((id, i) => { orders[id] = next[i]; });
        const write = (id, properties) => d.call(() => d.notion.pages.update({ page_id: byId.get(id).id, properties }));
        let moved = null;
        if (mv) {   // 옮긴 라벨을 먼저 한 번에(분류 + 순서). 여기서 실패하면 아무것도 바뀌지 않는다
            const p = byId.get(mv.id).properties[sp.name], multi = sp.type === 'multi_select';
            const prev = !p ? [] : multi ? (p.multi_select || []).map(x => x.name) : p.select ? [p.select.name] : [];
            const head = mv.value ? [mv.value] : [];
            const made = !mv.values && med ? medKinds(prev, mv.value, sp.options) : null;
            if (!mv.values && med && !made) throw bad('bad_sort');
            const values = mv.values || (made ? (multi ? made : made.slice(0, 1)) : multi ? [...head, ...prev.slice(1).filter(v => v !== mv.value)] : head);
            const props = {}, i = ids.indexOf(mv.id);
            if (JSON.stringify(values) !== JSON.stringify(prev)) props[sp.name] = multi ? { multi_select: values.map(name => ({ name })) } : { select: values[0] ? { name: values[0] } : null };
            if (cur[i] !== next[i]) props[s.order.name] = { number: next[i] };
            if (Object.keys(props).length) await write(mv.id, props);
            moved = { values, prev };
        }
        for (let i = 0; i < ids.length; i++) if (cur[i] !== next[i] && !(mv && ids[i] === mv.id)) await write(ids[i], { [s.order.name]: { number: next[i] } });
        return { ok: true, orders, ...(moved ? { move: moved } : {}) };
    });
}

// ───────── 쓰기 5: 약 '복용 현황' 바꾸기 — POST { kind:'habit-status', key?, pageId(약), status } (status '' = 비우기) ─────────
async function writeStatus(d, b) {   // → { ok:true, status, unchanged? } | { ok:false, code:'forbidden'|'no_page' }
    if (!b || typeof b !== 'object') throw bad('bad_body');
    checkKey(b.key);
    if (!isHex32(b.pageId)) throw bad('bad_page');
    if (typeof b.status !== 'string' || b.status.length > 100) throw bad('bad_status');
    const { g, m } = await groupDb(d, 'medicine');
    const sc = await getSchema(d, g, m.dbId, true);   // 선택지는 항상 지금 노션 값으로 확인
    if (!sc.status) throw bad('no_status_prop');
    if (b.status !== '' && !sc.status.options.includes(b.status)) throw bad('bad_status');
    let page;
    try { page = await d.call(() => d.notion.pages.retrieve({ page_id: hex32(b.pageId) })); }
    catch (e) { if (e && (e.status === 404 || e.code === 'object_not_found')) return { ok: false, code: 'no_page' }; throw e; }
    if (!page || page.archived || page.in_trash) return { ok: false, code: 'no_page' };
    if (hex32(page.parent && page.parent.database_id) !== m.dbId) return { ok: false, code: 'forbidden', reason: 'not_group' };
    const cur = page.properties && page.properties[sc.status.name];
    if (((cur && cur.select && cur.select.name) || '') === b.status) return { ok: true, unchanged: true, status: b.status };
    await d.call(() => d.notion.pages.update({ page_id: page.id, properties: { [sc.status.name]: { select: b.status ? { name: b.status } : null } } }));
    return { ok: true, status: b.status };
}

// ───────── 쓰기 2: 새 해빗(항목) 추가 — POST { kind:'habit-add', key, group, title, itemKind?, status? } ─────────
function validateAdd(b) {
    if (!b || typeof b !== 'object') throw bad('bad_body');
    if (typeof b.key !== 'string' || !/^[A-Za-z0-9_.:-]{8,80}$/.test(b.key)) throw bad('bad_key');
    if (typeof b.group !== 'string' || !Object.prototype.hasOwnProperty.call(GROUP_BY_KEY, b.group)) throw bad('bad_group');
    if (typeof b.title !== 'string') throw bad('bad_title');
    const title = b.title.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
    if (!title || title.length > MAX_TITLE) throw bad('bad_title');
    let kind = null;
    if (b.itemKind !== undefined && b.itemKind !== null && b.itemKind !== '') { if (typeof b.itemKind !== 'string' || b.itemKind.length > 100) throw bad('bad_kind'); kind = b.itemKind; }
    let status = null;
    if (b.status !== undefined && b.status !== null && b.status !== '') { if (typeof b.status !== 'string' || b.status.length > 100) throw bad('bad_status'); status = b.status; }
    let sort = null;   // 묶는 값(루틴·식이·건강 Sort, 마음 종류)
    if (b.sort !== undefined && b.sort !== null && b.sort !== '') { if (typeof b.sort !== 'string' || b.sort.length > 100) throw bad('bad_sort'); sort = b.sort; }
    return { key: b.key, group: b.group, title, kind, status, sort };
}
async function runAdd(d, n) {
    const { g, m } = await groupDb(d, n.group);
    const sc = await getSchema(d, g, m.dbId, true);   // 선택지는 항상 지금 노션 값으로 확인
    if (!sc.habit || !sc.titleName) throw bad('no_habit_prop');
    if (n.kind !== null && !(sc.kind && sc.kind.options.includes(n.kind))) throw bad('bad_kind');   // 서버가 읽은 기존 선택지 안에서만
    if (n.status !== null && !(sc.status && sc.status.options.includes(n.status))) throw bad('bad_status');   // 약 '복용 현황'
    const sp = n.sort && g.moveBy ? sc[g.moveBy] : null;
    if (n.sort && !(sp && sp.options.includes(n.sort))) throw bad('bad_sort');   // 새 선택지는 만들지 않는다
    const same = (await d.call(() => d.notion.databases.query({ database_id: m.dbId, filter: { property: sc.titleName, title: { equals: n.title } }, page_size: 5 }))).results || [];
    const hit = same.find(p => !p.archived && !p.in_trash && plain(p.properties && p.properties[sc.titleName] && p.properties[sc.titleName].title, 400).toLowerCase() === n.title.toLowerCase());
    if (hit) {   // 같은 제목이 이미 있으면 새로 만들지 않고 그것을 알려 준다(화면은 필요하면 habit-label 로 켠다)
        const hp = hit.properties && hit.properties[sc.habitName];
        return { ok: true, existing: true, id: hex32(hit.id), url: safeUrl(hit.url), habit: !!(hp && hp.checkbox === true) };
    }
    const properties = { [sc.titleName]: { title: [{ text: { content: n.title } }] }, [sc.habitName]: { checkbox: true } };
    if (n.kind !== null) properties[sc.kind.name] = sc.kind.type === 'multi_select' ? { multi_select: [{ name: n.kind }] } : { select: { name: n.kind } };
    if (n.status !== null) properties[sc.status.name] = { select: { name: n.status } };
    if (sp) properties[sp.name] = sp.type === 'multi_select' ? { multi_select: [{ name: n.sort }] } : { select: { name: n.sort } };
    const page = await d.call(() => d.notion.pages.create({ parent: { database_id: m.dbId }, properties }));
    return { ok: true, id: hex32(page.id), url: safeUrl(page.url), habit: true };
}
const addItem = (d, n) => once(d, n.key, () => runAdd(d, n));
async function once(d, key, run) {   // 새 페이지 만들기 공용(해빗·메뉴): 같은 key 는 10분간 한 번만(진행 중이면 같이 기다림, 실패한 key 는 풀어 줌) / 분당 10건 넘으면 tooMany
    const t = d.now().getTime();
    for (const [k, v] of _keys) if (t - v.at > KEY_TTL_MS) _keys.delete(k);
    const hit = _keys.get(key);
    if (hit) return hit.p.then(r => ({ ...r, duplicate: true }));
    _recent = _recent.filter(x => t - x < THROTTLE_MS);
    if (_recent.length >= THROTTLE_MAX || _keys.size >= KEY_MAX) throw tooMany();
    _recent.push(t);
    const p = run();
    _keys.set(key, { at: t, p });
    p.catch(() => { if (_keys.get(key) && _keys.get(key).p === p) _keys.delete(key); });
    return p;
}

// ───────── 쓰기 6: 라벨 삭제 — POST { kind:'habit-delete', key?, group, pageId } → 노션 휴지통으로(archived). 한 번에 하나, 분당 DELETE_MAX 개까지 ─────────
// 휴지통으로 가면 Daily(와 다른 DB)의 관계 속성에서도 그 라벨이 안 보인다 — 화면이 확인 창에서 알린다. 그 묶음의 항목 DB 소속 페이지만 받는다.
async function deleteLabel(d, b) {   // → { ok:true, unchanged? } | { ok:false, code:'forbidden'|'no_page' }
    if (!b || typeof b !== 'object') throw bad('bad_body');
    checkKey(b.key);
    if (typeof b.group !== 'string' || !Object.prototype.hasOwnProperty.call(GROUP_BY_KEY, b.group)) throw bad('bad_group');
    if (!isHex32(b.pageId)) throw bad('bad_page');
    const { g, m } = await groupDb(d, b.group);
    if (g.ranged && m.past) throw bad('period_group');
    let page;
    try { page = await d.call(() => d.notion.pages.retrieve({ page_id: hex32(b.pageId) })); }
    catch (e) { if (e && (e.status === 404 || e.code === 'object_not_found')) return { ok: false, code: 'no_page' }; throw e; }
    if (!page) return { ok: false, code: 'no_page' };
    if (hex32(page.parent && page.parent.database_id) !== m.dbId) return { ok: false, code: 'forbidden', reason: 'not_group' };
    if (page.archived || page.in_trash) return { ok: true, unchanged: true };
    const t = d.now().getTime();
    _dels = _dels.filter(x => t - x < THROTTLE_MS);
    if (_dels.length >= DELETE_MAX) throw tooMany();
    _dels.push(t);
    await d.call(() => d.notion.pages.update({ page_id: page.id, archived: true }));
    return { ok: true };
}

module.exports = { findMealRels, mealKeyOfName, SUPP, periodSchema, relationIds, withLock, writeRel, groupDb, deleteLabel, MEALS, getMap, readDays, queryPages, linkDay, once, plain, fp, hex32, isHex32, bad, checkKey, safeUrl, errKind, GROUPS, findGroups, habitPropOf, readHabit, writeLabel, writeLog, writeOrder, writeStatus, validateAdd, addItem, _reset: () => { _map = null; _schema.clear(); _keys.clear(); _recent = []; _dels = []; _freshAt = []; _probe = null; _locks.clear(); _mealFind = null; } };
