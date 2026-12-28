// lib/progress.js
// 진행 상태(Progress, 관계형) 바꾸기 공용 부품. 상태 이름·순서의 원본은 여기 하나.
//  · master (Personal Master): To Do · IPR · Confirm · 비어 있음.  순서 IPR → Confirm → 비어 있음 → To Do → IPR
//      Confirm 이면 Final Update 에 지금(한국 시간)을 넣고, 그 밖에는 비운다.
//  · media  (Media Master, my-book-widget 독서 기록과 같은 방식): ipr · Finished · Waiting(Wait).  순서 ipr → Finished → Waiting → ipr
//      Finished 이면 Schedule 종료일·Final Update(날짜만)를 오늘로, 벗어나면 Final Update·종료일을 비운다. 비어 있는 일정은 ipr 로 간다.
//  그 밖의 상태(Hold 등)나 2개 이상 연결은 두 방식 모두 보기만 한다. (구매자 데이터를 실수로 덮지 않기 위해)
//  Final Update·Schedule 속성이 DB에 없으면 그 부분은 건너뛴다.
//  ⚠️ 같이 고칠 곳: index.html 의 PROG_NAME_OF_KEY(누른 직후 보여 줄 이름)·DEMO_PROG_NEXT·DEMO_MEDIA_NEXT(샘플 화면 순서)
//  ⚠️ media 이름 후보는 my-book-widget api/_library-util.js 의 LOG_STATUS 와 같은 값(+ 스토어 기본 이름 Wait). 같이 고칠 곳
// 이름을 config.js 에 두지 않는 이유: config.js 를 고쳐 쓰는 사용자의 설정이 업데이트 때 부딪히지 않게.
const Config = require('./config');
const { findPropKey } = require('./relations');

const PROGRESS_PROP = Config.SCHEMA.PROGRESS || 'Progress';
const SCHEDULE_PROP = Config.SCHEMA.SCHEDULE || 'Schedule';
const FINAL_UPDATE_PROP = 'Final Update';

const MODES = {
    master: {
        label: 'Personal',
        names: { todo: ['To Do'], ipr: ['IPR'], confirm: ['Confirm'] },
        show: { todo: 'To Do', ipr: 'IPR', confirm: 'Confirm' },
        cycle: ['ipr', 'confirm', 'none', 'todo']   // none = Progress 가 비어 있음
    },
    media: {
        label: 'Media',
        names: {
            ipr: ['ipr', '감상중', '감상 중', '읽는 중', '보는 중', 'In Progress', 'Reading', 'Watching'],
            finished: ['Finished', '감상 완료', '감상완료', '완독', '완료', 'Completed', 'Done'],
            waiting: ['Waiting', 'Wait', '감상 예정', '감상예정', '예정', 'To Read', 'To Watch']
        },
        show: { ipr: 'ipr', finished: 'Finished', waiting: 'Wait' },
        cycle: ['ipr', 'finished', 'waiting']        // 비어 있음은 순환에 없고, 비어 있으면 ipr 로 간다
    }
};
const ALL_KEYS = ['ipr', 'confirm', 'none', 'todo', 'finished', 'waiting'];
const cycleOf = mode => MODES[mode].cycle;

// 이름 비교: 대소문자·공백·하이픈 무시 ("To-do" = "To Do")
const nameKey = s => String(s || '').toLowerCase().replace(/[\s-]/g, '');
const normId = id => String(id || '').replace(/-/g, '').trim().toLowerCase();
function nextKey(key, mode = 'master') {
    const c = cycleOf(mode);
    if (mode === 'media' && key === 'none') return 'ipr';
    return c[(c.indexOf(key) + 1) % c.length];
}

// Progress DB 목록({ 페이지ID: { title } }) → 상태별 페이지 ID. 모든 자리에 해당하는 페이지가 각각 정확히 1개일 때만 ok.
function findTargets(map, mode = 'master') {
    const ids = {}, missing = [], duplicated = [];
    for (const [key, aliases] of Object.entries(MODES[mode].names)) {
        const want = aliases.map(nameKey);
        const found = Object.keys(map || {}).filter(id => want.includes(nameKey(map[id].title)));
        if (found.length === 1) ids[key] = found[0];
        else (found.length ? duplicated : missing).push(MODES[mode].show[key]);
    }
    return { ok: !missing.length && !duplicated.length, ids, missing, duplicated };
}

// 일정의 현재 상태 키. 위젯에서 바꿀 수 없는 경우(속성 없음·관계형 아님·2개 이상·그 밖의 상태)는 null.
function currentKey(props, targets) {
    const key = findPropKey(props, PROGRESS_PROP);
    const prop = key ? props[key] : null;
    if (!targets.ok || !prop || !Array.isArray(prop.relation) || prop.has_more || prop.relation.length > 1) return null;
    if (!prop.relation.length) return 'none';
    const id = normId(prop.relation[0].id);
    return Object.keys(targets.ids).find(k => normId(targets.ids[k]) === id) || null;
}

// 한국 시간 "2026-10-24T21:05:09". 노션은 time_zone 을 함께 보낼 때 +09:00 이 붙은 값을 거부하므로 시각만 보낸다.
const kstDateTime = (now = new Date()) => new Date(now.getTime() + Config.TZ_OFFSET_HOURS * 3600000).toISOString().slice(0, 19);
const kstDay = now => kstDateTime(now).slice(0, 10);
function kstOffset() { const h = Config.TZ_OFFSET_HOURS; return (h < 0 ? '-' : '+') + String(Math.abs(h)).padStart(2, '0') + ':00'; }

// Schedule 은 시작일~종료일: 시작일은 그대로 두고 종료일만 오늘(시각이 있는 일정이면 지금)로 바꾼다. (my-book-widget reading-log.js 의 finishSchedule 과 같은 규칙)
function finishSchedule(cur, day, nowIso) {
    if (!cur || !cur.start) return { start: day };
    const start = cur.start;
    let end;
    if (start.includes('T')) end = Date.parse(nowIso) > Date.parse(start) ? nowIso : start;
    else end = day > start ? day : start;   // 아직 시작 전인 일정이면 시작일보다 앞서지 않게
    return end === start ? { start } : { start, end };
}

const dateProp = (props, name) => { const k = findPropKey(props, name); return k && props[k] && props[k].type === 'date' ? k : null; };

// 노션에 보낼 속성 묶음. to = 바꿀 상태 키, current = 지금 상태 키
function changeProps(props, to, current, targets, mode = 'master', now = new Date()) {
    const out = { [findPropKey(props, PROGRESS_PROP)]: { relation: to === 'none' ? [] : [{ id: targets.ids[to] }] } };
    const finalKey = dateProp(props, FINAL_UPDATE_PROP);

    if (mode === 'master') {
        if (finalKey) out[finalKey] = { date: to === 'confirm' ? { start: kstDateTime(now), time_zone: 'Asia/Seoul' } : null };
        return out;
    }

    const day = kstDay(now), wasFinished = current === 'finished';
    if (finalKey) {
        if (to === 'finished') out[finalKey] = { date: { start: day } };            // 시각 없이 날짜만
        else if (wasFinished && props[finalKey].date) out[finalKey] = { date: null };  // 완료에서 벗어나면 완료일도 비움
    }
    const schedKey = dateProp(props, SCHEDULE_PROP);
    if (schedKey) {
        const cur = props[schedKey].date;
        let next;
        if (to === 'finished') next = finishSchedule(cur, day, kstDateTime(now) + kstOffset());
        else if (to === 'ipr') {
            if (!cur || !cur.start || cur.start.slice(0, 10) > day) next = { start: day };   // 일정이 없거나 아직 시작 전이면 오늘부터
            else if (wasFinished && cur.end) next = { start: cur.start };                    // 완료로 정한 종료일은 걷는다
        } else if (wasFinished && cur && cur.end) next = { start: cur.start };
        if (next) out[schedKey] = { date: next };
    }
    return out;
}

module.exports = { PROGRESS_PROP, FINAL_UPDATE_PROP, MODES, ALL_KEYS, cycleOf, nameKey, normId, nextKey, findTargets, currentKey, changeProps };
