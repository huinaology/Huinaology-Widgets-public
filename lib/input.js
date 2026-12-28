// lib/input.js
// 화면에서 받은 값 검사 (노션에 넘기기 전에 거른다)

const PAGE_ID = /^([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const TEXT_MAX = 2000;      // 노션 글 조각 하나의 글자 수 한도
const PARTS_MAX = 100;      // 노션 글 조각 개수 한도

const isPageId = v => typeof v === 'string' && PAGE_ID.test(v);

// 'YYYY-MM-DD' 이면서 실제로 있는 날짜인지
function isYmd(v) {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
    const d = new Date(v + 'T00:00:00Z');
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

// 긴 글을 2,000자 조각으로 나눈다 (이모지처럼 두 칸짜리 글자는 중간에서 자르지 않는다)
function textParts(text) {
    const parts = [];
    for (let i = 0; i < text.length;) {
        let end = Math.min(i + TEXT_MAX, text.length);
        const last = text.charCodeAt(end - 1);
        if (end < text.length && last >= 0xD800 && last <= 0xDBFF) end--;
        parts.push({ text: { content: text.slice(i, end) } });
        i = end;
    }
    return parts;
}

module.exports = { isPageId, isYmd, textParts, TEXT_MAX, PARTS_MAX };
