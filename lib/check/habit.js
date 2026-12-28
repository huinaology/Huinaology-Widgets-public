// lib/check/habit.js
// [해빗트랙 위젯] 연결 테스트 구역. 읽기 전용.
// 해빗트랙은 DB ID 를 환경변수에 두지 않고 Daily DB 의 관계형 속성에서 찾으므로, 그 관계형이 보이는지와 가리키는 DB 가 열리는지를 본다.
// (노션은 통합이 연결되지 않은 DB 를 가리키는 관계형을 "없는 것처럼" 빼고 줄 수 있다)
// 식단은 features.js 의 meal 이 켜져 있을 때만 점검한다(끼니 관계형·메뉴 DB·식당 DB 와 실제 속성 종류). 기간제 Habit 을 켤 때는 habit.js 의 findGroups 에 그 관계형을 더하면 여기에 함께 나온다.
const { readEnvId } = require('./notion');
const Habit = require('../habit/habit');
const FEATURES = require('../habit/features');

const TYPE_KO = { title: '제목', relation: '관계', number: '숫자', select: '선택', multi_select: '다중 선택', rollup: '롤업', formula: '수식', checkbox: '체크박스', rich_text: '텍스트', files: '파일', status: '상태', date: '날짜' };
const typeKo = p => p ? (TYPE_KO[p.type] || p.type) : '없음';
const propOf = (props, name) => { const k = Object.keys(props || {}).find(x => x === name || ((props[x] && props[x].name) === name)); return k ? props[k] : null; };
const showProps = (props, names) => names.map(n => { const p = propOf(props, n); return p ? n + '(' + typeKo(p) + ')' : null; }).filter(Boolean).join(' · ');

// 식단: Daily 의 끼니 관계형 → 메뉴 DB → 식당 DB. 읽기 전용. 실제 속성 이름·종류를 보여 줘서 이름이 다를 때 바로 알 수 있게 한다.
async function checkMeal(ctx, dailyId, dailyProps) {
    const items = [], at = (key, label, status, message) => items.push({ key, label: '식단 · ' + label, status, message });
    const rels = Object.entries(dailyProps || {}).map(([k, p]) => ({ ...p, name: (p && p.name) || k })).filter(p => p.type === 'relation');
    const used = new Set(Habit.findGroups(dailyProps).map(g => g.propName && (rels.find(r => r.name === g.propName) || {}).id).filter(Boolean));
    const retrieve = async id => { const r = await ctx.notion.retrieveDb(id); if (!r.ok) throw new Error(r.kind || 'fail'); return r.db; };
    let m;
    try { m = await Habit.findMealRels(retrieve, dailyId, rels, used); }
    catch (e) { at('meal-rels', '끼니 연결', 'warn', '끼니 관계형을 확인하지 못했어요. 잠시 뒤 다시 실행해 주세요.'); return items; }
    if (!Object.keys(m.found).length) {
        const names = rels.map(p => p.name).slice(0, 25).join(', ');
        at('meal-rels', '끼니 연결', 'skip', "Daily에서 끼니 관계형(아침·점심·간식·저녁·야식·음료)을 못 찾았어요. 식단을 안 쓰면 그대로 두세요. Daily의 관계형: " + (names || '없음'));
        return items;
    }
    let menuDb = null;
    for (const x of Habit.MEALS) {
        const p = m.found[x.key];
        if (!p) { at('meal-' + x.key, x.label, 'skip', "Daily에서 '" + x.label + "' 끼니 관계형을 못 찾았어요. 쓰지 않으면 그대로 두세요."); continue; }
        const dbId = p.relation && p.relation.database_id;
        if (!dbId) { at('meal-' + x.key, x.label, 'warn', "Daily '" + p.name + "' 관계형이 가리키는 DB를 확인하지 못했어요. 그 DB에 노션 통합을 연결해 주세요."); continue; }
        const t = await ctx.notion.retrieveDb(dbId);
        if (!t.ok) { at('meal-' + x.key, x.label, 'fail', t.msg); continue; }
        menuDb = menuDb || { id: dbId, db: t.db };
        at('meal-' + x.key, x.label, 'ok', "연결됨 (Daily '" + p.name + "' · " + (m.via[x.key] === 'pair' ? '메뉴 DB의 짝 속성으로 찾음' : '이름으로 찾음') + ')');
    }
    if (!menuDb) return items;
    const mp = menuDb.db.properties || {}, cal = propOf(mp, 'Calories'), rest = propOf(mp, 'Restaurant');
    const shown = showProps(mp, ['Restaurant', 'Calories', 'Price', '평점', 'Rate']);
    at('meal-menu', '메뉴 DB', cal && cal.type === 'number' ? 'ok' : 'warn',
        '읽는 속성: ' + (shown || '없음') + (cal && cal.type === 'number' ? '' : " · 'Calories'(숫자)가 없어 칼로리는 저장하지 않아요. 설정의 속성 점검에서 추가할 수 있어요."));
    if (!rest || rest.type !== 'relation' || !rest.relation || !rest.relation.database_id) { at('meal-rest', '식당 DB', 'skip', "메뉴 DB에 'Restaurant' 관계형이 없어 식당 없이 동작해요."); return items; }
    const r = await ctx.notion.retrieveDb(rest.relation.database_id);
    if (!r.ok) { at('meal-rest', '식당 DB', 'warn', r.msg + ' 식당 없이 동작해요.'); return items; }
    const sort = propOf(r.db.properties, 'Sort');
    at('meal-rest', '식당 DB', 'ok', '읽는 속성: ' + (showProps(r.db.properties, ['Sort']) || "Sort 없음 (식당 분류는 쓰지 않아요)") + (sort && sort.type !== 'select' && sort.type !== 'multi_select' ? " · 'Sort'는 선택·다중 선택이어야 해요" : ''));
    return items;
}

module.exports = async function checkHabit(ctx) {
    const group = items => ({ id: 'habit', title: '해빗트랙', items });
    const env = readEnvId('DAILY_DB_ID');
    const daily = { key: 'DAILY_DB_ID', label: '습관 연결' };
    if (env.state === 'empty') return group([{ ...daily, status: 'skip', message: '미사용 (DAILY_DB_ID 없음)' }]);
    if (env.state === 'invalid') return group([{ ...daily, status: 'skip', message: 'DAILY_DB_ID 형식을 먼저 바로잡아 주세요.' }]);

    const r = await ctx.notion.retrieveDb(env.id);
    if (!r.ok) return group([{ ...daily, status: 'skip', message: 'Daily DB가 열려야 점검할 수 있어요.' }]);

    const items = [];
    for (const g of Habit.findGroups(r.db.properties)) {
        const base = { key: g.propName || g.expect, label: g.label };
        if (!g.propName) { items.push({ ...base, status: 'skip', message: `Daily에 '${g.expect}' 관계형이 안 보여요. 쓰지 않으면 그대로 두세요.` }); continue; }
        if (!g.dbId) { items.push({ ...base, status: 'warn', message: '연결된 DB를 확인하지 못했어요. 그 DB에 노션 통합을 연결해 주세요.' }); continue; }
        const t = await ctx.notion.retrieveDb(g.dbId);
        if (!t.ok) { items.push({ ...base, status: 'fail', message: t.msg }); continue; }
        items.push(Habit.habitPropOf(t.db.properties)
            ? { ...base, status: 'ok', message: '연결됨' }
            : { ...base, status: 'warn', message: "표시용 체크박스('Habit'·'Check'·'hide/show')가 없어요. 설정의 속성 점검에서 추가할 수 있어요." });
    }
    if (FEATURES.meal) items.push(...await checkMeal(ctx, env.id, r.db.properties));
    return group(items);
};
