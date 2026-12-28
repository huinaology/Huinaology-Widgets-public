// lib/relations.js
// 관계형 대상 DB(Contents Label / Progress) 읽기. 캘린더 목록(api/calendar.js)·진행 상태 저장(api/progress.js)·속성 점검(lib/schema.js)이 같이 쓴다.
const Config = require('./config');
const { withRetry, readPropText, pageTitle } = require('./common');

// ------------------------------------------------------------
// 관계형 대상 제목 캐시
// 같은 서버 인스턴스가 재사용되는 동안(최대 10분) 다시 조회하지 않는다
// ------------------------------------------------------------
const RELATION_TTL = 10 * 60 * 1000;
const relationCache = {};

// 속성 이름을 대소문자 무시로 찾는다 (예: Sort / sort)
function findPropKey(props, name) {
    const want = name.toLowerCase();
    return Object.keys(props || {}).find(k => k.toLowerCase() === want);
}

// 관계형 대상 DB 전체를 읽어 { 페이지ID: { title, sort } } 로 만든다.
// 같은 대상 DB(예: Personal·Media 가 함께 쓰는 Contents 라벨 DB)는 한 번만 읽도록 진행 중인 요청도 공유한다.
// 실패한 결과는 캐시하지 않는다(다음 요청에서 다시 시도).
function loadTargetMap(notion, targetId) {
    const hit = relationCache[targetId];
    if (hit && (hit.pending || Date.now() - hit.at < RELATION_TTL)) return hit.promise;

    const promise = (async () => {
        const map = {};
        let cursor = undefined, hasMore = true, guard = 0;
        while (hasMore && guard++ < 5) {
            const r = await withRetry(() => notion.databases.query({ database_id: targetId, start_cursor: cursor, page_size: 100 }));
            r.results.forEach(p => {
                const sortKey = findPropKey(p.properties, Config.SCHEMA.CONTENTS_SORT);
                map[p.id] = {
                    title: pageTitle(p.properties),
                    sort: sortKey ? readPropText(p.properties[sortKey]).trim() : ''
                };
            });
            hasMore = r.has_more; cursor = r.next_cursor;
        }
        return map;
    })();
    const entry = { pending: true, promise };
    relationCache[targetId] = entry;
    promise.then(() => { entry.pending = false; entry.at = Date.now(); })
           .catch(() => { if (relationCache[targetId] === entry) delete relationCache[targetId]; });
    return promise;
}

// Contents Label 의 Sort(선택속성) 값 → 종류. 라벨 페이지 제목은 보지 않으므로 사용자가 라벨 이름을 바꿔도 그대로 동작한다.
const R = Config.SORT_RULES;
function sortKind(sort) {
    const s = String(sort || '').trim().toLowerCase();
    if (s === R.CAREER) return 'career';
    if (s === R.STUDY) return 'study';
    if (s.includes(R.CULTURAL)) return 'cultural';
    if (s === R.EVENT) return 'event';
    return 'plain';
}

module.exports = { findPropKey, loadTargetMap, sortKind };
