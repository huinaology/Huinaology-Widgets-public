// api/schema.js
// 속성 점검(GET)과, 점검에서 나온 항목 추가(POST { items: [항목 ID] }). 규칙은 lib/schema.js.
const { checkKey, getNotion, notionErrorText, logError } = require('../lib/common');
const { inspect, apply } = require('../lib/schema');

const MAX_ITEMS = 50;

module.exports = async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ error: '허용되지 않는 요청입니다.' });
    if (!checkKey(req, res)) return;
    res.setHeader('Cache-Control', 'no-store');

    try {
        if (req.method === 'GET') {
            const { checkedDbs, groups } = await inspect(getNotion());
            return res.status(200).json({ checkedDbs, groups });
        }
        const items = req.body && req.body.items;
        const valid = Array.isArray(items) && items.length > 0 && items.length <= MAX_ITEMS
            && items.every(i => typeof i === 'string' && i.length <= 120);
        if (!valid) return res.status(400).json({ error: '추가할 항목이 올바르지 않습니다.' });
        return res.status(200).json(await apply(getNotion(), items));
    } catch (e) {
        logError('[schema] 실행 오류', e);
        return res.status(500).json({ error: notionErrorText(e) });
    }
};
