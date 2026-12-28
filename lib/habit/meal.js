// =====================================================================
// 해빗트랙 식단(habit.html 식이 탭의 '식단') 서버 — api/habit.js 가 GET ?mode=meal&year=YYYY 와 POST kind:'meal-log'·'meal-add'·'meal-cal'·'meal-edit' 을 이 파일로 넘긴다(api/ 파일을 늘리지 않음).
// 개인용 lib/meal.js 에서 옮겨 와 판매 템플릿(Food List·Restaurant List)의 속성 이름에 맞춘 것. 같이 고칠 곳: 개인용 my-notion-calendar/lib/meal.js
// ---------------------------------------------------------------------
// 구조: Daily 의 끼니 관계('아침·점심·간식·저녁·야식·음료', 또는 메뉴 DB 의 'Daily Breakfast' 등과 짝인 관계: habit.js findMealRels) → 모두 메뉴 DB(Food List). 메뉴 DB id 는 그 관계 설정에서 찾는다.
//   식당: 메뉴 DB 의 'Restaurant' 관계가 가리키는 DB(Restaurant List)를 읽을 수 있을 때만 이름·목록을 붙인다(통합 연결이 없으면 속성이 안 오거나 조회가 실패 → 식당 없이 그대로 동작).
//   Sort: 식당 DB 의 'Sort'(선택 또는 다중 선택)가 원본이고 메뉴 DB 의 'Sort' 는 그것을 끌어오는 롤업이라, 식당만 연결하면 메뉴 Sort 는 노션이 맞춘다. 메뉴 쪽에는 Sort 를 쓰지 않는다.
//   평점: 메뉴 DB 의 '평점'(숫자) 또는 'Rate'(숫자·선택). 선택이면 이름의 ★ 개수(없으면 이름 속 숫자)를 평점으로 본다.
// 쓰기: meal-log = 그날 Daily 의 그 끼니 관계 속성 하나만(habit-log 와 같은 linkDay: 25개 넘는 연결 끝까지 읽기, Daily 가 없으면 만들지 않음, 메뉴 DB 소속 확인).
//       meal-add = 메뉴 DB 에 새 페이지(제목 + 사용자가 고르거나 적은 'Calories' + 고른 식당 'Restaurant' 만). 같은 key 한 번만 · 분당 10건.
//                  식당: restId(기존 식당) 또는 restName(+sorts) — 같은 이름의 식당이 있으면 그것을 쓰고, 없을 때만 이름과 Sort(이미 있는 선택지만)로 새 식당을 만든다.
//                  같은 메뉴로 보는 기준: 식당을 골랐으면 '같은 제목 + 그 식당', 안 골랐으면 같은 제목(식당 없는 것 먼저). 있으면 만들지도 고치지도 않고 그것을 돌려준다.
//                  식당만 생기고 메뉴가 실패하면 noMenu 로 식당을 알려 준다(다시 눌러도 식당이 또 생기지 않음).
//       meal-cal = 메뉴 페이지의 'Calories' 숫자 하나만(사용자가 화면에서 적은 값). 메뉴 DB 소속 확인, 0~20000 정수.
//       meal-edit = 메뉴 페이지의 제목과 'Restaurant' 관계만(이름 고치기·식당 바꾸기/없애기/새 식당). 메뉴 DB 소속 확인. 메뉴 DB 를 고치므로 지난 날짜 기록에도 새 이름이 보인다. 같은 key 한 번만 · 분당 10건(meal-add 와 같은 제한).
// 읽기 호출 수: Daily 스키마 1(보관) + 메뉴 DB 스키마 1 + 메뉴 조회(100개당 1, 최대 MAX_MENUS) + 식당 DB 스키마 1 + 식당 조회(100개당 1) + Daily 해 조회 4. 함수 제한 시간(30초) 안에 끝나도록 상한을 낮게 둔다.
// =====================================================================
const H = require('./habit');


const RECENT = [{ timestamp: 'last_edited_time', direction: 'descending' }];
const MAX_MENUS = 1000, MAX_NAME = 80, MAX_TITLE = 200, MAX_SORTS = 5, MADE_TTL_MS = 10 * 60 * 1000;

function menuSchema(db) {
    const ps = Object.entries((db && db.properties) || {}).map(([key, p]) => ({ ...p, name: (p && p.name) || key }));
    const pick = (name, ...types) => ps.find(p => p.name === name && types.includes(p.type)) || null;
    const title = ps.find(p => p.type === 'title'), rest = pick('Restaurant', 'relation');
    return {
        titleId: title ? title.id : null, titleName: title ? title.name : null, price: pick('Price', 'number'), rating: pick('평점', 'number', 'select') || pick('Rate', 'number', 'select'), cal: pick('Calories', 'number'),
        rest: rest ? { id: rest.id, name: rest.name, dbId: rest.relation && rest.relation.database_id ? H.hex32(rest.relation.database_id) : null } : null
    };
}
// 숫자 속성은 그 값, 선택 속성(평점 'Rate')은 이름의 ★ 개수(없으면 이름 속 숫자)
const numberOf = p => {
    if (!p) return undefined;
    if (p.type === 'number') return p.number;
    const name = p.type === 'select' && p.select && p.select.name;
    if (!name) return undefined;
    const stars = (name.match(/[★⭐]/g) || []).length, num = name.match(/\d+(\.\d+)?/);
    return stars || (num ? Number(num[0]) : undefined);
};
const menuDbOf = m => { const x = H.MEALS.find(x => m.meals[x.key] && m.meals[x.key].dbId); return x ? m.meals[x.key].dbId : null; };
const getSchema = async (d, dbId) => menuSchema(await d.call(() => d.notion.databases.retrieve({ database_id: dbId })));

function restSchema(db, dbId) {
    const ps = Object.entries((db && db.properties) || {}).map(([key, p]) => ({ ...p, name: (p && p.name) || key }));
    const title = ps.find(p => p.type === 'title'), sort = ps.find(p => p.name === 'Sort' && (p.type === 'multi_select' || p.type === 'select'));
    if (!title) throw new Error('restaurant db without title');
    return { dbId, titleId: title.id, titleName: title.name, sortId: sort ? sort.id : null, sortName: sort ? sort.name : null, sortType: sort ? sort.type : null, options: sort ? ((sort[sort.type] && sort[sort.type].options) || []).map(o => o.name) : [] };
}
const getRestSchema = async (d, dbId) => restSchema(await d.call(() => d.notion.databases.retrieve({ database_id: dbId })), dbId);
function restOf(page, sc) {
    const ps = page.properties || {}, t = Object.values(ps).find(x => x && Array.isArray(x.title)), sp = sc.sortName && ps[sc.sortName], v = sp ? (sp.type === 'select' ? (sp.select ? [sp.select] : []) : sp.multi_select) : [];
    return { id: H.hex32(page.id), name: t ? H.plain(t.title, MAX_NAME) : '', sort: (v || []).map(o => o.name) };
}
async function restPages(d, sc) {
    const pages = await H.queryPages(d, sc.dbId, null, H.fp([sc.titleId, sc.sortId]), RECENT, MAX_MENUS);
    return pages.filter(p => !p.archived && !p.in_trash).map(p => restOf(p, sc)).filter(r => r.name);
}
async function readRests(d, dbId) {   // 실패해도 식단은 보여야 하므로 null
    try { const sc = await getRestSchema(d, dbId); return { list: await restPages(d, sc), options: sc.options }; }
    catch (e) { console.error('[meal] restaurant', e && e.status, e && e.code); return null; }
}

// → { year, meal:1, meals:[{key,label}], menus:[{id,name,rest?,price?,rating?,cal?}], rests?:[{id,name,sort}], restSorts?:[이름], days:{날짜:{끼니:[menus 번호]}}, daysOk, partial?, err? }
async function readMeal(d, year) {
    const m = await H.getMap(d), dbId = menuDbOf(m);
    const meals = H.MEALS.filter(x => m.meals[x.key] && m.meals[x.key].dbId === dbId);
    const out = { year, meal: 1, meals: dbId ? meals.map(x => ({ key: x.key, label: x.label })) : [], menus: [], days: {}, daysOk: true };
    if (!dbId) return out;
    let sc, pages;
    try {
        sc = await getSchema(d, dbId);
        pages = await H.queryPages(d, dbId, null, H.fp([sc.titleId, sc.rest && sc.rest.id, sc.price && sc.price.id, sc.rating && sc.rating.id, sc.cal && sc.cal.id]), RECENT, MAX_MENUS);   // 상한을 넘으면 최근에 고친(= 최근 먹은) 메뉴가 남는다
        if (pages.length >= MAX_MENUS) out.cut = true;
    } catch (e) { console.error('[meal] menus', e && e.status, e && e.code, e && e.message); out.err = H.errKind(e); return out; }
    const restData = sc.rest && sc.rest.dbId ? await readRests(d, sc.rest.dbId) : null;
    if (restData) { out.rests = restData.list; out.restSorts = restData.options; }
    const rests = new Map((restData ? restData.list : []).map(r => [r.id, r.name]));
    out.menus = pages.filter(p => !p.archived && !p.in_trash).map(p => {
        const ps = p.properties || {}, tp = sc.titleName && ps[sc.titleName];
        const o = { id: H.hex32(p.id), name: (tp ? H.plain(tp.title, MAX_NAME) : '') || '(이름 없음)' };
        const rel = sc.rest && ps[sc.rest.name] && ps[sc.rest.name].relation;
        const rest = (rel || []).map(r => rests.get(H.hex32(r.id))).filter(Boolean).slice(0, 2).join(' · ');
        if (rest) o.rest = rest;
        const rid = (rel || []).map(r => H.hex32(r.id)).filter(id => rests.has(id)).slice(0, 5);   // 고치기 칸이 '지금 연결된 식당'을 알도록
        if (rid.length) o.rid = rid;
        for (const [k, prop] of [['price', sc.price], ['rating', sc.rating], ['cal', sc.cal]]) { const v = prop && numberOf(ps[prop.name]); if (typeof v === 'number' && Number.isFinite(v)) o[k] = v; }
        return o;
    });
    const idx = new Map(out.menus.map((x, i) => [x.id, i]));
    if (!m.schedId) { out.daysOk = false; return out; }
    try {
        const { days, partial } = await H.readDays(d, year, { ...m, groups: m.meals }, meals.map(x => x.key));
        if (partial.length) out.partial = partial;
        for (const [date, byMeal] of Object.entries(days)) for (const [k, list] of Object.entries(byMeal)) {
            const nums = [...new Set(list.map(id => idx.get(id)).filter(i => i !== undefined))];
            if (nums.length) (out.days[date] || (out.days[date] = {}))[k] = nums;
        }
    } catch (e) { console.error('[meal] days', e && e.status, e && e.code, e && e.message); out.days = {}; out.daysOk = false; }
    return out;
}

// POST { kind:'meal-log', date, meal, pageId(메뉴), on } → habit-log 와 같은 응답. 날짜의 범위·실재 검사는 부르는 쪽(lib/planner.js isDateStr)
async function writeMealLog(d, b) {
    if (!b || typeof b !== 'object') throw H.bad('bad_body');
    H.checkKey(b.key);
    if (typeof b.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(b.date)) throw H.bad('bad_date');
    if (!H.MEALS.some(x => x.key === b.meal)) throw H.bad('bad_meal');
    if (!H.isHex32(b.pageId)) throw H.bad('bad_page');
    if (typeof b.on !== 'boolean') throw H.bad('bad_on');
    const m = await H.getMap(d), rel = m.meals[b.meal];
    if (!rel || !rel.dbId) throw H.bad('bad_meal');
    return H.linkDay(d, m, rel, b.date, H.hex32(b.pageId), b.on, b.date + '|meal|' + b.meal);
}

// POST { kind:'meal-cal', key?, pageId(메뉴), cal } → { ok:true, id, cal } | { ok:false, code:'forbidden'|'no_page'|'no_cal' }
const MAX_CAL = 20000;
async function writeCal(d, b) {
    if (!b || typeof b !== 'object') throw H.bad('bad_body');
    H.checkKey(b.key);
    if (!H.isHex32(b.pageId)) throw H.bad('bad_page');
    if (!Number.isInteger(b.cal) || b.cal < 0 || b.cal > MAX_CAL) throw H.bad('bad_cal');
    const dbId = menuDbOf(await H.getMap(d));
    if (!dbId) throw H.bad('bad_meal');
    const id = H.hex32(b.pageId);
    let page; try { page = await d.call(() => d.notion.pages.retrieve({ page_id: id })); }
    catch (e) { if (e && (e.status === 404 || e.code === 'object_not_found')) return { ok: false, code: 'no_page' }; throw e; }
    if (!page || page.archived || page.in_trash) return { ok: false, code: 'no_page' };
    if (H.hex32(page.parent && page.parent.database_id) !== dbId) return { ok: false, code: 'forbidden' };
    const sc = await getSchema(d, dbId);
    if (!sc.cal) return { ok: false, code: 'no_cal' };
    await d.call(() => d.notion.pages.update({ page_id: id, properties: { [sc.cal.name]: { number: b.cal } } }));
    return { ok: true, id, cal: b.cal };
}

// POST { kind:'meal-add', key, title, cal?, restId? | restName?, sorts? } → { ok:true, id, name, cal?, existing?, noCal?, rest?:{id,name,sort,made} }
//   | { ok:true, noMenu:true, rest } (새 식당은 만들었고 메뉴는 실패) | { ok:false, code:'no_rest'|'no_page' }
const clean = v => v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
// validateMenu·validateEdit 공용: restId(기존 식당) | restName(+sorts, 새 식당)
function restFields(b, out) {
    if (b.restId !== undefined) {
        if (!H.isHex32(b.restId) || b.restName !== undefined) throw H.bad('bad_rest');
        out.restId = H.hex32(b.restId);
    }
    if (b.restName !== undefined) {
        const name = typeof b.restName === 'string' ? clean(b.restName).replace(/\s+/g, ' ') : '';
        if (!name || name.length > MAX_NAME) throw H.bad('bad_rest');
        out.restName = name; out.sorts = [];
    }
    if (b.sorts !== undefined) {
        if (!out.restName || !Array.isArray(b.sorts) || b.sorts.length > MAX_SORTS || b.sorts.some(x => typeof x !== 'string' || !x || x.length > 100)) throw H.bad('bad_sort');
        out.sorts = [...new Set(b.sorts)];
    }
}
function validateMenu(b) {
    if (!b || typeof b !== 'object') throw H.bad('bad_body');
    if (typeof b.key !== 'string' || !/^[A-Za-z0-9_.:-]{8,80}$/.test(b.key)) throw H.bad('bad_key');
    if (typeof b.title !== 'string') throw H.bad('bad_title');
    const title = clean(b.title);
    if (!title || title.length > MAX_TITLE) throw H.bad('bad_title');
    if (b.cal !== undefined && (!Number.isInteger(b.cal) || b.cal < 0 || b.cal > MAX_CAL)) throw H.bad('bad_cal');
    const out = { key: b.key, title, ...(b.cal !== undefined ? { cal: b.cal } : {}) };
    restFields(b, out);
    return out;
}
// 같은 이름(띄어쓰기·대소문자 무시)의 식당이 있으면 그것, 없으면 새로 만든다.
// 방금 만든 식당은 노션 조회에 늦게 잡힐 수 있어 10분간 기억한다(메뉴 만들기가 실패해 다시 눌러도 또 만들지 않음)
const _made = new Map();   // dbId|이름 → { at, p }
const plainName = v => String(v || '').toLowerCase().replace(/\s+/g, '');
function findOrMakeRest(d, sc, name, sorts) {
    const key = sc.dbId + '|' + plainName(name), t = d.now().getTime();
    for (const [k, v] of _made) if (t - v.at > MADE_TTL_MS) _made.delete(k);
    const hit = _made.get(key);
    if (hit) return hit.p.then(r => ({ ...r, made: false }));
    const p = (async () => {
        const found = (await restPages(d, sc)).find(r => plainName(r.name) === plainName(name));
        if (found) return { ...found, made: false };
        const properties = { [sc.titleName]: { title: [{ text: { content: name } }] }, ...(sorts.length ? { [sc.sortName]: sc.sortType === 'select' ? { select: { name: sorts[0] } } : { multi_select: sorts.map(x => ({ name: x })) } } : {}) };
        const page = await d.call(() => d.notion.pages.create({ parent: { database_id: sc.dbId }, properties }));
        return { id: H.hex32(page.id), name, sort: sc.sortType === 'select' ? sorts.slice(0, 1) : sorts, made: true };
    })();
    _made.set(key, { at: t, p });
    p.then(r => { if (!r.made) _made.delete(key); }, () => _made.delete(key));
    return p;
}
// 요청에 담긴 식당 → { id,name,sort,made } 또는 { code }. 선택 안 했으면 null
async function pickRest(d, n, menuSc) {
    if (!n.restId && !n.restName) return null;
    if (!menuSc.rest || !menuSc.rest.dbId) return { code: 'no_rest' };
    let sc; try { sc = await getRestSchema(d, menuSc.rest.dbId); } catch (e) { console.error('[meal] restaurant', e && e.status, e && e.code); return { code: 'no_rest' }; }
    if (n.restName) {
        if (n.sorts.some(x => !sc.options.includes(x))) throw H.bad('bad_sort');   // 노션이 새 선택지를 만들지 않게
        return findOrMakeRest(d, sc, n.restName, n.sorts);
    }
    let page; try { page = await d.call(() => d.notion.pages.retrieve({ page_id: n.restId })); }
    catch (e) { if (e && (e.status === 404 || e.code === 'object_not_found')) return { code: 'no_page' }; throw e; }
    if (!page || page.archived || page.in_trash || H.hex32(page.parent && page.parent.database_id) !== sc.dbId) return { code: 'no_page' };
    return { ...restOf(page, sc), made: false };
}
async function runAdd(d, n) {
    const dbId = menuDbOf(await H.getMap(d));
    if (!dbId) throw H.bad('no_menu_db');
    const sc = await getSchema(d, dbId);
    if (!sc.titleName) throw H.bad('no_menu_db');
    const rest = await pickRest(d, n, sc);
    if (rest && rest.code) return { ok: false, code: rest.code };
    const withRest = rest ? { rest } : {};
    try {
        const same = (await d.call(() => d.notion.databases.query({ database_id: dbId, filter: { property: sc.titleName, title: { equals: n.title } }, page_size: 100 }))).results || [];
        const nameOf = p => H.plain(p.properties && p.properties[sc.titleName] && p.properties[sc.titleName].title, 400);
        const restsOf = p => ((sc.rest && p.properties && p.properties[sc.rest.name] && p.properties[sc.rest.name].relation) || []).map(x => H.hex32(x.id));
        const alive = same.filter(p => !p.archived && !p.in_trash && nameOf(p).toLowerCase() === n.title.toLowerCase());
        const hit = rest ? alive.find(p => restsOf(p).includes(rest.id)) : alive.find(p => !restsOf(p).length) || alive[0];
        if (hit) return { ok: true, existing: true, id: H.hex32(hit.id), name: nameOf(hit).slice(0, MAX_NAME), ...withRest };
        const withCal = n.cal !== undefined && sc.cal, properties = { [sc.titleName]: { title: [{ text: { content: n.title } }] }, ...(withCal ? { [sc.cal.name]: { number: n.cal } } : {}), ...(rest ? { [sc.rest.name]: { relation: [{ id: rest.id }] } } : {}) };
        const page = await d.call(() => d.notion.pages.create({ parent: { database_id: dbId }, properties }));
        return { ok: true, id: H.hex32(page.id), name: n.title.slice(0, MAX_NAME), ...(withCal ? { cal: n.cal } : n.cal !== undefined ? { noCal: true } : {}), ...withRest };
    } catch (e) {
        if (!rest || !rest.made) throw e;
        console.error('[meal] add after restaurant', e && e.status, e && e.code, e && e.message);
        return { ok: true, noMenu: true, rest };
    }
}
const addMenu = (d, n) => H.once(d, 'menu:' + n.key, () => runAdd(d, n));

// POST { kind:'meal-edit', key, pageId(메뉴), title?, restId? | restName?+sorts? | restNone? } — 메뉴 페이지의 제목과 'Restaurant' 관계만 고친다(식당 페이지 자체는 안 고침).
//   → { ok:true, id, name?, rest?:{id,name,sort,made}|null } | { ok:true, noEdit:true, rest } (새 식당은 만들었고 메뉴는 못 고침) | { ok:false, code:'forbidden'|'no_page'|'no_rest' }
//   메뉴 DB 의 페이지를 고치므로 그 메뉴를 넣은 지난 날짜에도 새 이름이 보인다. 같은 key 는 10분간 한 번만(분당 10건, 메뉴 추가와 같은 제한)
function validateEdit(b) {
    if (!b || typeof b !== 'object') throw H.bad('bad_body');
    if (typeof b.key !== 'string' || !/^[A-Za-z0-9_.:-]{8,80}$/.test(b.key)) throw H.bad('bad_key');
    if (!H.isHex32(b.pageId)) throw H.bad('bad_page');
    const out = { key: b.key, pageId: H.hex32(b.pageId) };
    if (b.title !== undefined) {
        if (typeof b.title !== 'string') throw H.bad('bad_title');
        const title = clean(b.title);
        if (!title || title.length > MAX_TITLE) throw H.bad('bad_title');
        out.title = title;
    }
    if (b.restNone !== undefined) {
        if (b.restNone !== true || b.restId !== undefined || b.restName !== undefined || b.sorts !== undefined) throw H.bad('bad_rest');
        out.restNone = true;
    } else restFields(b, out);
    if (out.title === undefined && !out.restNone && !out.restId && !out.restName) throw H.bad('bad_edit');
    return out;
}
async function runEdit(d, n) {
    const dbId = menuDbOf(await H.getMap(d));
    if (!dbId) throw H.bad('no_menu_db');
    let page; try { page = await d.call(() => d.notion.pages.retrieve({ page_id: n.pageId })); }
    catch (e) { if (e && (e.status === 404 || e.code === 'object_not_found')) return { ok: false, code: 'no_page' }; throw e; }
    if (!page || page.archived || page.in_trash) return { ok: false, code: 'no_page' };
    if (H.hex32(page.parent && page.parent.database_id) !== dbId) return { ok: false, code: 'forbidden' };
    const sc = await getSchema(d, dbId);
    if (!sc.titleName) throw H.bad('no_menu_db');
    if ((n.restId || n.restName || n.restNone) && !sc.rest) return { ok: false, code: 'no_rest' };
    const rest = await pickRest(d, n, sc);
    if (rest && rest.code) return { ok: false, code: rest.code };
    const properties = {
        ...(n.title !== undefined ? { [sc.titleName]: { title: [{ text: { content: n.title } }] } } : {}),
        ...(rest ? { [sc.rest.name]: { relation: [{ id: rest.id }] } } : n.restNone ? { [sc.rest.name]: { relation: [] } } : {})
    };
    try { await d.call(() => d.notion.pages.update({ page_id: n.pageId, properties })); }
    catch (e) {
        if (!rest || !rest.made) throw e;
        console.error('[meal] edit after restaurant', e && e.status, e && e.code, e && e.message);
        return { ok: true, noEdit: true, rest };
    }
    return { ok: true, id: n.pageId, ...(n.title !== undefined ? { name: n.title.slice(0, MAX_NAME) } : {}), ...(rest ? { rest } : n.restNone ? { rest: null } : {}) };
}
const editMenu = (d, n) => H.once(d, 'menuedit:' + n.key, () => runEdit(d, n));

module.exports = { readMeal, writeMealLog, writeCal, validateMenu, addMenu, validateEdit, editMenu, _reset: () => _made.clear() };
