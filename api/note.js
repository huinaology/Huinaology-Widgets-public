// api/note.js
// 데일리 페이지의 "Note" 속성을 읽고/저장한다.
const Config = require('../lib/config');
const { checkKey, getNotion, notionErrorText, logError } = require('../lib/common');
const { isPageId, textParts, PARTS_MAX } = require('../lib/input');
const { normId } = require('../lib/progress');

const BAD_REQUEST = '요청 값이 올바르지 않습니다.';
const NOT_DAILY = '데일리 페이지의 메모만 읽고 저장할 수 있습니다.';

// 메모를 읽고 쓰는 대상은 Daily DB 안의 페이지뿐이다 (휴지통에 있는 페이지 제외)
function isDailyPage(page) {
    const dbId = Config.ENV.DAILY_DB_ID;
    return !!(dbId && page && !page.archived && !page.in_trash
        && normId(page.parent && page.parent.database_id) === normId(dbId));
}

// rich_text 배열 맨 앞에서부터 type이 'text'가 아닌(수식/멘션 등) 세그먼트가
// 연속으로 나오는 구간을 "보존 구간"으로 떼어낸다. 위젯은 이 구간을 절대 건드리지 않고,
// 그 뒤에 이어지는 일반 텍스트만 불러오고/저장한다. (컬러박스 같은 서식이 텍스트로 뭉개지는 것 방지)
function splitPreserved(richText) {
    let i = 0;
    while (i < richText.length && richText[i].type !== 'text') i++;
    return { preserved: richText.slice(0, i), editable: richText.slice(i) };
}

function plainOf(segments) {
    return segments.map(s => s.plain_text || '').join('');
}

module.exports = async (req, res) => {
    if (!checkKey(req, res)) return;
    const notion = getNotion();
    const NOTE = Config.SCHEMA.NOTE;

    // 1. 메모 읽기 (GET)
    if (req.method === 'GET') {
        const { id } = req.query;
        if (!isPageId(id)) return res.status(400).json({ error: BAD_REQUEST });
        try {
            const page = await notion.pages.retrieve({ page_id: id });
            if (!isDailyPage(page)) return res.status(403).json({ error: NOT_DAILY });
            const richText = page.properties[NOTE]?.rich_text || [];
            const { preserved, editable } = splitPreserved(richText);

            let note = plainOf(editable);
            if (preserved.length > 0) note = note.replace(/^\n/, ''); // 서식 뒤 첫 줄바꿈은 표시상 제거

            return res.status(200).json({
                note,
                hasFormula: preserved.length > 0 // true면: 위젯에 안 보이는 서식(수식/컬러박스 등)이 앞에 있다는 뜻
            });
        } catch (error) {
            logError("note read error:", error);
            return res.status(500).json({ error: notionErrorText(error) });
        }
    }

    // 2. 메모 저장 (POST)
    if (req.method === 'POST') {
        const { id, note } = req.body || {};
        if (!isPageId(id) || (note != null && typeof note !== 'string')) return res.status(400).json({ error: BAD_REQUEST });
        try {
            // 저장 직전에 현재 상태를 다시 조회해서 "보존 구간"(수식/서식)을 파악.
            // 이걸 그대로 앞에 유지한 채, 그 뒤 일반 텍스트만 새 값으로 교체한다.
            const page = await notion.pages.retrieve({ page_id: id });
            if (!isDailyPage(page)) return res.status(403).json({ error: NOT_DAILY });
            const richText = page.properties[NOTE]?.rich_text || [];
            const { preserved } = splitPreserved(richText);

            const bodyText = note || "";
            // 긴 메모는 거절하지 않고 2,000자씩 나눠 담는다
            const newRichText = preserved.length > 0
                ? [...preserved, ...textParts('\n' + bodyText)]
                : textParts(bodyText);
            if (newRichText.length > PARTS_MAX) return res.status(400).json({ error: '메모가 너무 깁니다.' });

            await notion.pages.update({ page_id: id, properties: { [NOTE]: { rich_text: newRichText } } });
            return res.status(200).json({ success: true });
        } catch (error) {
            logError("note save error:", error);
            return res.status(500).json({ error: notionErrorText(error) });
        }
    }

    return res.status(405).end();
};
