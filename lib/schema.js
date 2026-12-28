// lib/schema.js
// 속성 점검: 위젯이 쓰는 속성·라벨·진행 상태가 있는지 보고, 없는 것만 추가한다. (api/schema.js 가 부른다)
//  - 추가만 한다. 삭제·이름 변경·종류 변경은 하지 않는다.
//  - 대상은 환경변수의 DB와, 거기에 관계형으로 연결된 라벨·진행 상태 DB·해빗트랙 항목 DB뿐이다. 화면에서 DB ID·속성 이름을 받지 않는다.
//  - 관계형·수식은 만들지 않고 안내만 한다. 노션은 연결(Connections)이 빠진 DB를 가리키는 관계형을
//    "없는 것처럼" 숨기므로, 없다고 보고 만들면 같은 속성이 두 개가 될 수 있다.
//  - 속성 이름의 원본은 config.js · pomodoro-config.js · progress.js. 여기서 새로 정하지 않는다.
const Config = require('./config');
const Pomo = require('./pomodoro-config');
const Progress = require('./progress');
const { findPropKey, sortKind } = require('./relations');
const { withRetry, readPropText, pageTitle, logError } = require('./common');
const { readEnvId, classifyNotionError, normId } = require('./check/notion');
const Habit = require('./habit/habit');
const FEATURES = require('./habit/features');

const S = Config.SCHEMA, PS = Pomo.SCHEMA;
const TYPE_LABEL = { date: '날짜', rich_text: '텍스트', number: '숫자', checkbox: '체크박스', select: '선택', relation: '관계형' };

// exact: 위젯이 대소문자까지 똑같은 이름으로 읽고 쓰는 속성
const exact = (name, type, more) => ({ name, type, exact: true, ...more });
const loose = (spec, more) => ({ name: spec.name, type: spec.type, ...more });

const MASTER_PROPS = [exact(S.SCHEDULE, 'date', { required: true }), { name: Progress.FINAL_UPDATE_PROP, type: 'date' }];
const masterLinks = (kinds, mode) => [
    exact(S.CONTENTS, 'relation', { required: true, to: 'label', kinds }),
    exact(S.PROGRESS, 'relation', { required: true, to: 'status', mode })
];

const DBS = [
    {
        key: 'personal', title: 'Personal Master', env: 'PERSONAL_MASTER_DB_ID', titleName: S.TITLE,
        props: MASTER_PROPS, links: masterLinks(['career', 'study', 'event'], 'master'), formulas: [S.IPR_CALENDAR]
    },
    {
        key: 'media', title: 'Media Master', env: 'MEDIA_MASTER_DB_ID', titleName: S.TITLE,
        props: MASTER_PROPS, links: masterLinks(['cultural'], 'media'), formulas: [S.IPR_CALENDAR]
    },
    {
        key: 'finance', title: 'Finance Master', env: 'FINANCE_MASTER_DB_ID', titleName: S.TITLE,
        props: [
            exact(S.SCHEDULE, 'date', { required: true }),
            exact(S.FIN_FLOW, 'select', { required: true, options: ['수입', '지출'] }),
            exact(S.FIN_INCOME, 'number', { required: true }),
            exact(S.FIN_EXPENSE, 'number', { required: true })
        ],
        links: [], formulas: [S.FIN_TOTAL_TEXT]
    },
    {
        key: 'daily', title: 'Daily', env: 'DAILY_DB_ID',
        props: [exact(S.SCHEDULE, 'date', { required: true }), exact(S.NOTE, 'rich_text')],
        links: [], formulas: []
    },
    {
        key: 'pomodoro', title: 'Pomodoro', env: 'POMODORO_DB_ID',
        props: [
            loose(PS.SCHEDULE, { required: true }), loose(PS.CHECK, { required: true }),
            loose(PS.PAUSE_TIME, { required: true }), loose(PS.PAUSED_AT, { required: true }),
            loose(PS.SORT), loose(PS.NOTE)
        ],
        links: [loose(PS.BACKUP), loose(PS.ACTION)], formulas: []
    }
];

// 해빗트랙 항목 DB 에 위젯이 쓰는 단순 속성. DB 는 Daily 의 관계형에서 찾는다(lib/habit/habit.js findGroups).
const HABIT_PROPS = [exact('Habit', 'checkbox', { required: true }), exact('순서', 'number')];
const HABIT_MORE = { routine: [exact('Monthly Target', 'number')] };

// Daily 의 속성 목록 → 해빗트랙 항목 DB 점검. 관계형이 없는 묶음은 건너뛴다(안 쓰는 것).
async function checkHabitDbs(notion, groups, ops, dailyProps) {
    for (const g of Habit.findGroups(dailyProps)) {
        if (!g.dbId) continue;
        const group = newGroup(`habit-${g.key}`, `해빗트랙 ${g.label}`);
        groups.push(group);
        let db;
        try { db = await withRetry(() => notion.databases.retrieve({ database_id: g.dbId })); }
        catch (e) { group.error = classifyNotionError(e).msg; continue; }
        const props = db.properties || {};
        const specs = [...HABIT_PROPS, ...(HABIT_MORE[g.key] || [])];
        const known = new Set(specs.map(p => p.name.toLowerCase()));
        for (const p of specs) {
            if (p.name === 'Habit' && Habit.habitPropOf(props)) continue;   // 템플릿의 'Check'·'hide/show' 를 표시용으로 쓰는 중
            const r = checkProp(props, p, known);
            if (r.state === 'add') addProp(group, ops, g.dbId, p, r.similar);
            else if (r.state === 'guide') group.guide.push({ name: p.name, message: r.message, optional: false });
        }
    }
}

// 식단: 메뉴 DB(Food List)에 위젯이 저장하는 'Calories'(숫자)만 점검한다. DB 는 Daily 의 끼니 관계형에서 찾는다(lib/habit/habit.js findMealRels).
// Daily 끼니 관계형·메뉴의 'Restaurant' 관계형은 만들지 않는다(연결 테스트가 이름·종류를 보여 준다). 'Price'·평점·식당 'Sort' 는 읽기만 해서 점검하지 않는다.
const MEAL_PROPS = [exact('Calories', 'number')];
async function checkMealDb(notion, groups, ops, dailyProps) {
    const env = readEnvId('DAILY_DB_ID');
    if (env.state !== 'ok') return;
    const rels = Object.entries(dailyProps || {}).map(([k, p]) => ({ ...p, name: (p && p.name) || k })).filter(p => p.type === 'relation');
    const used = new Set(Habit.findGroups(dailyProps).map(g => g.propName && (rels.find(r => r.name === g.propName) || {}).id).filter(Boolean));
    const group = newGroup('meal-menu', '해빗트랙 식단 메뉴 DB');
    let m;
    try { m = await Habit.findMealRels(id => withRetry(() => notion.databases.retrieve({ database_id: id })), env.id, rels, used); }
    catch (e) { return; }
    const first = Object.values(m.found).find(p => p.relation && p.relation.database_id);
    if (!first) return;
    const dbId = Habit.hex32(first.relation.database_id);
    groups.push(group);
    let db;
    try { db = await withRetry(() => notion.databases.retrieve({ database_id: dbId })); }
    catch (e) { group.error = classifyNotionError(e).msg; return; }
    const props = db.properties || {}, known = new Set(MEAL_PROPS.map(p => p.name.toLowerCase()));
    for (const p of MEAL_PROPS) {
        const r = checkProp(props, p, known);
        if (r.state === 'add') addProp(group, ops, dbId, p, r.similar);
        else if (r.state === 'guide') group.guide.push({ name: p.name, message: r.message, optional: false });
    }
}

const capital = s => s.charAt(0).toUpperCase() + s.slice(1);
const kindName = kind => capital(Config.SORT_RULES[kind.toUpperCase()]);

// 수식 속성이 있는지. "계 (통화반환)" 은 api/calendar.js 처럼 일부만 맞아도 인정한다. (같이 고칠 곳)
function hasFormula(props, name) {
    if (name === S.FIN_TOTAL_TEXT) return Object.keys(props).some(k => k.replace(/\s/g, '').includes('통화반환'));
    return !!findPropKey(props, name);
}

// 속성 하나 → { state: 'ok' } | { state: 'guide', message } | { state: 'add', similar }
function checkProp(props, spec, known) {
    const key = Object.prototype.hasOwnProperty.call(props, spec.name) ? spec.name : findPropKey(props, spec.name);
    if (key) {
        if (props[key].type !== spec.type) return { state: 'guide', message: `'${key}' 속성의 종류가 달라요. ${TYPE_LABEL[spec.type]} 속성이어야 해요.` };
        if (spec.exact && key !== spec.name) return { state: 'guide', message: `'${key}' 속성 이름을 대소문자까지 '${spec.name}' 그대로 바꿔 주세요.` };
        return { state: 'ok' };
    }
    // 위젯이 쓰지 않는 같은 종류의 속성: 이름만 바꿔 쓰는 중일 수 있다
    const similar = Object.keys(props).filter(k => props[k].type === spec.type && !known.has(k.toLowerCase()));
    return { state: 'add', similar };
}

async function queryAll(notion, dbId) {
    const pages = [];
    let cursor, hasMore = true, guard = 0;
    while (hasMore && guard++ < 5) {
        const r = await withRetry(() => notion.databases.query({ database_id: dbId, start_cursor: cursor, page_size: 100 }));
        pages.push(...r.results);
        hasMore = r.has_more; cursor = r.next_cursor;
    }
    return { pages, truncated: hasMore };
}

const newGroup = (key, title) => ({ key, title, error: '', note: '', add: [], guide: [] });

function addProp(group, ops, dbId, spec, similar) {
    const id = `prop|${group.key}|${spec.name}`;
    group.add.push({
        id, name: spec.name, kind: TYPE_LABEL[spec.type], required: !!spec.required, checked: !similar.length,
        note: similar.length ? `이미 있는 ${similar.map(n => `'${n}'`).join(', ')} 속성을 대신 쓰는 중이면 추가하지 말고, 그 속성을 '${spec.name}' 이름으로 바꿔 주세요.` : ''
    });
    const options = spec.options ? { options: spec.options.map(name => ({ name })) } : {};
    ops.set(id, { type: 'prop', dbId, name: spec.name, schema: { [spec.type]: options } });
}

function addPage(group, ops, id, name, kind, checked, dbId, properties) {
    group.add.push({ id, name, kind, required: false, checked, note: '' });
    ops.set(id, { type: 'page', dbId, name, properties });
}

// 라벨 DB: Sort 속성과, 종류별 라벨이 하나라도 있는지
async function checkLabelDb(notion, group, ops, dbId, kinds) {
    const db = await withRetry(() => notion.databases.retrieve({ database_id: dbId }));
    const sortKey = findPropKey(db.properties, S.CONTENTS_SORT);
    if (!sortKey) {
        const similar = Object.keys(db.properties).filter(k => db.properties[k].type === 'select');
        const options = ['career', 'study', 'cultural', 'event'].map(kindName);
        addProp(group, ops, dbId, { name: S.CONTENTS_SORT, type: 'select', required: true, options }, similar);
        return;   // 라벨은 Sort 가 생긴 뒤에 다시 점검한다
    }
    const type = db.properties[sortKey].type;
    if (!['select', 'rich_text', 'formula', 'rollup'].includes(type)) {
        group.guide.push({ name: sortKey, message: `'${sortKey}' 속성의 종류가 달라요. 선택 속성이어야 해요.`, optional: false });
        return;
    }
    const titleKey = Object.keys(db.properties).find(k => db.properties[k].type === 'title');
    const { pages, truncated } = await queryAll(notion, dbId);
    if (truncated) return;   // 다 읽지 못하면 "없다"고 단정하지 않는다
    const labels = pages.map(p => ({ title: pageTitle(p.properties).trim(), sort: readPropText(p.properties[sortKey]).trim() }));
    const have = new Set(labels.map(l => sortKind(l.sort)));
    const hasEmptySort = labels.some(l => !l.sort);

    for (const kind of kinds.filter(k => !have.has(k))) {
        const name = kindName(kind);
        if (labels.some(l => l.title.toLowerCase() === name.toLowerCase())) {
            group.guide.push({ name, message: `'${name}' 라벨의 ${sortKey} 칸에 '${name}' 값을 지정해 주세요.`, optional: false });
        } else if (type !== 'select' || !titleKey) {
            group.guide.push({ name, message: `${name} 종류의 라벨이 없어요. 노션에서 만들어 주세요.`, optional: false });
        } else {
            const option = (db.properties[sortKey].select.options || []).find(o => sortKind(o.name) === kind);
            addPage(group, ops, `label|${group.key}|${kind}`, name, '라벨', !hasEmptySort, dbId, {
                [titleKey]: { title: [{ text: { content: name } }] },
                [sortKey]: { select: { name: option ? option.name : name } }
            });
        }
    }
    if (hasEmptySort && group.add.length) group.note = `${sortKey} 값이 빈 라벨이 있어요. 그 라벨을 쓸 거라면 추가하지 말고 값만 지정해 주세요.`;
}

// 진행 상태 DB: 진행 아이콘 순환에 필요한 상태가 하나씩 있는지 (이름 판정은 lib/progress.js 그대로)
async function checkStatusDb(notion, group, ops, dbId, modes) {
    const db = await withRetry(() => notion.databases.retrieve({ database_id: dbId }));
    const titleKey = Object.keys(db.properties).find(k => db.properties[k].type === 'title');
    const { pages, truncated } = await queryAll(notion, dbId);
    if (truncated || !titleKey) return;
    const map = {};
    pages.forEach(p => { map[p.id] = { title: pageTitle(p.properties).trim() }; });

    const missing = new Map(), duplicated = new Set(), recognized = new Set();
    for (const mode of modes) {
        const t = Progress.findTargets(map, mode);
        t.missing.forEach(n => { if (!missing.has(Progress.nameKey(n))) missing.set(Progress.nameKey(n), n); });
        t.duplicated.forEach(n => duplicated.add(n));
        Object.values(Progress.MODES[mode].names).flat().forEach(n => recognized.add(Progress.nameKey(n)));
    }
    duplicated.forEach(n => group.guide.push({ name: n, message: `'${n}'에 해당하는 상태가 여러 개예요. 하나만 남겨 주세요.`, optional: false }));

    const others = Object.values(map).map(v => v.title).filter(t => t && !recognized.has(Progress.nameKey(t)));
    for (const [key, name] of missing) {
        addPage(group, ops, `status|${group.key}|${key}`, name, '상태', !others.length, dbId, {
            [titleKey]: { title: [{ text: { content: name } }] }
        });
    }
    if (others.length && missing.size) {
        group.note = `다른 이름의 상태(${others.slice(0, 4).join(', ')}${others.length > 4 ? ' 등' : ''})가 있어요. 같은 뜻으로 쓰는 것이 있으면 추가하지 말고 이름을 바꿔 주세요.`;
    }
}

// 전체 점검. groups 는 화면용(ID 없음), ops 는 서버에서만 쓰는 실행 목록.
async function inspect(notion) {
    const groups = [], ops = new Map();
    const targets = new Map();   // 'label|<dbId>' → { to, dbId, owners, kinds, modes }
    let checkedDbs = 0, dailyProps = null;

    for (const spec of DBS) {
        const env = readEnvId(spec.env);
        if (env.state === 'empty') continue;   // 안 쓰는 DB
        checkedDbs++;
        const group = newGroup(spec.key, spec.title);
        groups.push(group);
        if (env.state === 'invalid') { group.error = 'DB ID 형식이 올바르지 않아요.'; continue; }

        let db;
        try { db = await withRetry(() => notion.databases.retrieve({ database_id: env.id })); }
        catch (e) { group.error = classifyNotionError(e).msg; continue; }
        const props = db.properties || {};
        if (spec.key === 'daily') dailyProps = props;
        const known = new Set([...spec.props, ...spec.links].map(p => p.name.toLowerCase()).concat(spec.formulas.map(n => n.toLowerCase())));

        if (spec.titleName) {
            const titleKey = Object.keys(props).find(k => props[k].type === 'title');
            if (titleKey && titleKey !== spec.titleName) {
                group.guide.push({ name: spec.titleName, message: `제목 속성 '${titleKey}'의 이름이 '${spec.titleName}'이어야 위젯에서 새로 추가할 수 있어요.`, optional: false });
            }
        }
        for (const p of spec.props) {
            const r = checkProp(props, p, known);
            if (r.state === 'add') addProp(group, ops, env.id, p, r.similar);
            else if (r.state === 'guide') group.guide.push({ name: p.name, message: r.message, optional: false });
        }
        for (const link of spec.links) {
            const r = checkProp(props, link, known);
            if (r.state === 'guide') group.guide.push({ name: link.name, message: r.message, optional: false });
            else if (r.state === 'add') {
                group.guide.push({
                    name: link.name, optional: !link.required,
                    message: `'${link.name}' 관계형 속성이 안 보여요. 연결된 DB의 연결(Connections)을 먼저 확인하고, 정말 없으면 노션에서 만들어 주세요.`
                });
            } else if (link.to) {
                const targetId = props[findPropKey(props, link.name)].relation?.database_id;
                if (!targetId) continue;
                const k = `${link.to}|${normId(targetId)}`;
                const t = targets.get(k) || { to: link.to, dbId: targetId, owners: [], kinds: new Set(), modes: new Set() };
                t.owners.push(spec);
                (link.kinds || []).forEach(x => t.kinds.add(x));
                if (link.mode) t.modes.add(link.mode);
                targets.set(k, t);
            }
        }
        spec.formulas.filter(n => !hasFormula(props, n)).forEach(n => {
            group.guide.push({ name: n, message: `'${n}' 수식 속성이 없어요. 필요하면 노션에서 만들어 주세요.`, optional: true });
        });
    }

    const list = [...targets.values()];
    for (const t of list) {
        const base = t.to === 'label' ? '라벨 DB' : '진행 상태 DB';
        const shared = list.filter(x => x.to === t.to).length === 1;
        const group = newGroup(`${t.to}-${t.owners[0].key}`, shared ? base : `${base} (${t.owners.map(o => o.title).join(', ')})`);
        groups.push(group);
        try {
            if (t.to === 'label') await checkLabelDb(notion, group, ops, t.dbId, [...t.kinds]);
            else await checkStatusDb(notion, group, ops, t.dbId, [...t.modes]);
        } catch (e) {
            group.error = classifyNotionError(e).msg;
        }
    }

    if (dailyProps) await checkHabitDbs(notion, groups, ops, dailyProps);
    if (dailyProps && FEATURES.meal) await checkMealDb(notion, groups, ops, dailyProps);

    return { checkedDbs, groups: groups.filter(g => g.error || g.add.length || g.guide.length), ops };
}

// 고른 항목만 추가한다. 화면이 보낸 값은 "지금 다시 점검해서 나온 항목"을 고르는 데만 쓴다.
async function apply(notion, ids) {
    const { ops } = await inspect(notion);
    const picked = [...new Set(ids)].map(id => ops.get(id)).filter(Boolean);
    const added = [], failed = [];

    const fail = (names, e) => {
        logError('[schema] 추가 실패', e);
        const message = (e && (e.code === 'restricted_resource' || e.status === 403))
            ? '노션 연결에 수정 권한이 없어요. 연결 설정의 콘텐츠 수정·삽입 권한을 확인해 주세요.'
            : classifyNotionError(e).msg;
        names.forEach(name => failed.push({ name, message }));
    };

    // 속성 먼저(같은 DB는 한 번에), 그다음 라벨·상태 페이지
    const byDb = new Map();
    picked.filter(o => o.type === 'prop').forEach(o => byDb.set(o.dbId, [...(byDb.get(o.dbId) || []), o]));
    for (const [dbId, list] of byDb) {
        const names = list.map(o => o.name);
        try {
            const properties = Object.fromEntries(list.map(o => [o.name, o.schema]));
            await withRetry(() => notion.databases.update({ database_id: dbId, properties }));
            added.push(...names);
        } catch (e) { fail(names, e); }
    }
    for (const o of picked.filter(x => x.type === 'page')) {
        try {
            // 페이지 만들기는 다시 시도하지 않는다(응답만 놓친 경우 같은 라벨이 두 개 생길 수 있다)
            await notion.pages.create({ parent: { database_id: o.dbId }, properties: o.properties });
            added.push(o.name);
        } catch (e) { fail([o.name], e); }
    }
    return { added, failed, skipped: new Set(ids).size - picked.length };
}

module.exports = { inspect, apply };
