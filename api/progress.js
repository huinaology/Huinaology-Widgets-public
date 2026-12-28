// api/progress.js
// 캘린더의 진행 상태 아이콘을 눌렀을 때 노션 일정의 Progress 를 바꾼다. (규칙은 lib/progress.js)
//  POST { id: 일정 페이지 ID, to: 다음 상태 키 (Personal: ipr·confirm·none·todo / Media: ipr·finished·waiting) }
//  - Personal / Media Master 의 일정만 바꾼다. (순환 규칙은 lib/progress.js 의 MODES)
//  - 노션의 지금 값에서 "다음 순서"일 때만 쓴다. 이미 그 값이면 쓰지 않고(Final Update 유지), 그 사이 달라졌으면 거절한다.
const Config = require('../lib/config');
const { checkKey, getNotion, withRetry, notionErrorText, logError } = require('../lib/common');
const { findPropKey, loadTargetMap } = require('../lib/relations');
const P = require('../lib/progress');

const PAGE_ID = /^([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

module.exports = async (req, res) => {
    if (!checkKey(req, res)) return;
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const { id, to } = req.body || {};
    if (typeof id !== 'string' || !PAGE_ID.test(id)) return res.status(400).json({ error: '일정 ID가 올바르지 않습니다.' });
    if (!P.ALL_KEYS.includes(to)) return res.status(400).json({ error: '바꿀 수 없는 진행 상태입니다.' });

    try {
        const notion = getNotion();
        const page = await withRetry(() => notion.pages.retrieve({ page_id: id }));
        const dbId = P.normId(page.parent && page.parent.database_id);
        // Personal Master 는 master 순환, Media Master 는 media 순환 (일정이 속한 DB로 정함)
        const mode = dbId && dbId === P.normId(Config.ENV.PERSONAL_MASTER_DB_ID) ? 'master'
            : dbId && dbId === P.normId(Config.ENV.MEDIA_MASTER_DB_ID) ? 'media' : null;
        if (!mode || page.archived || page.in_trash) {
            return res.status(403).json({ error: '진행 상태를 바꿀 수 있는 일정이 아닙니다.' });
        }
        if (!P.cycleOf(mode).includes(to)) return res.status(400).json({ error: '바꿀 수 없는 진행 상태입니다.' });

        // 상태 이름에 해당하는 페이지는 이 DB의 Progress 관계형이 가리키는 DB에서 제목으로 찾는다
        const db = await withRetry(() => notion.databases.retrieve({ database_id: page.parent.database_id }));
        const relKey = findPropKey(db.properties, P.PROGRESS_PROP);
        const targetId = relKey ? db.properties[relKey]?.relation?.database_id : null;
        if (!targetId) return res.status(409).json({ error: 'Progress 관계형 속성을 찾지 못했어요. 노션 연결(Connections)을 확인해 주세요.' });
        const map = await loadTargetMap(notion, targetId);
        const targets = P.findTargets(map, mode);
        if (!targets.ok) return res.status(409).json({ error: `진행 상태 이름(${Object.values(P.MODES[mode].show).join('·')})이 없거나 여러 개라 바꿀 수 없어요.` });

        const current = P.currentKey(page.properties, targets);
        if (!current) return res.status(409).json({ error: '위젯에서 바꿀 수 없는 진행 상태예요. 노션에서 바꿔 주세요.' });

        const title = to === 'none' ? '' : map[targets.ids[to]].title;
        const done = changed => res.status(200).json({ success: true, progress: title, next: P.nextKey(to, mode), changed });
        if (current === to) return done(false);
        if (P.nextKey(current, mode) !== to) return res.status(409).json({ error: '노션에서 상태가 이미 바뀌어 있어요. 새로 불러온 상태를 확인해 주세요.' });

        const properties = P.changeProps(page.properties, to, current, targets, mode);
        await withRetry(() => notion.pages.update({ page_id: id, properties }));
        return done(true);
    } catch (error) {
        logError('progress save error:', error);
        return res.status(500).json({ error: notionErrorText(error) });
    }
};
