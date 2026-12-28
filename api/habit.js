// api/habit.js
// 해빗트랙(habit.html) 서버: 한 해의 기록 읽기(GET ?mode=habit&year=YYYY)와 체크·라벨 관리(POST kind:'habit-…'),
// 식단 읽기(GET ?mode=meal&year=YYYY)와 끼니 체크·새 메뉴·칼로리·메뉴 이름/식당 고치기(POST kind:'meal-…', lib/habit/meal.js).
// 받은 값 검사와 노션 처리는 lib/habit/habit.js. 화면에는 오류 '종류'만 보내고 자세한 내용은 로그에만 남긴다.
const { Client } = require('@notionhq/client');
const Config = require('../lib/config');
const { checkKey, logError } = require('../lib/common');
const Habit = require('../lib/habit/habit');
const Meal = require('../lib/habit/meal');
const FEATURES = require('../lib/habit/features');

const YEAR_MIN = 2000, YEAR_MAX = 2099;
const DB_ID_RE = /^([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

const isDateStr = s => {
    if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const [y, m, d] = s.split('-').map(Number), dt = new Date(Date.UTC(y, m - 1, d));
    return y >= YEAR_MIN && y <= YEAR_MAX && dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};

let notion = null;
const getNotion = () => notion || (notion = new Client({ auth: Config.ENV.NOTION_TOKEN, timeoutMs: 20000 }));

// 429(요청 제한)만 한 번 짧게 기다렸다 다시 한다. 그 밖의 실패는 다시 하지 않는다(새 라벨이 두 개 생기지 않게).
async function notionCall(fn) {
    try { return await fn(); }
    catch (e) {
        if (!(e && (e.status === 429 || e.code === 'rate_limited'))) throw e;
        const h = e.headers, after = Number(h && (typeof h.get === 'function' ? h.get('retry-after') : h['retry-after']));
        await new Promise(r => setTimeout(r, Math.min(2000, after > 0 ? after * 1000 : 1000)));
        return await fn();
    }
}

const deps = () => ({ notion: getNotion(), call: notionCall, now: () => new Date() });

const WRITES = {
    'habit-log': (d, b) => {
        if (!isDateStr(b.date)) throw Habit.bad('bad_date');
        return Habit.writeLog(d, b);
    },
    'habit-label': Habit.writeLabel,
    'habit-add': (d, b) => Habit.addItem(d, Habit.validateAdd(b)),
    'habit-status': Habit.writeStatus,
    'habit-delete': Habit.deleteLabel,
    'habit-order': Habit.writeOrder,
    'meal-log': (d, b) => {
        if (!isDateStr(b.date)) throw Habit.bad('bad_date');
        return Meal.writeMealLog(d, b);
    },
    'meal-add': (d, b) => Meal.addMenu(d, Meal.validateMenu(b)),
    'meal-cal': Meal.writeCal,
    'meal-edit': (d, b) => Meal.editMenu(d, Meal.validateEdit(b))
};
const STATUS_OF = { forbidden: 403, too_many_links: 409, no_page: 404, no_daily: 404 };

module.exports = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!checkKey(req, res, { needNotion: false })) return;
    const fail = (status, code, reason) => res.status(status).json({ ok: false, code, ...(reason ? { reason } : {}) });
    if (req.method !== 'GET' && req.method !== 'POST') return fail(405, 'method_not_allowed');
    if (!Config.ENV.NOTION_TOKEN || !DB_ID_RE.test(Config.ENV.DAILY_DB_ID || '')) return fail(503, 'not_configured');

    try {
        if (req.method === 'GET') {
            const q = req.query || {}, year = Number(q.year);
            if (q.mode === 'meal' && FEATURES.meal) {
                if (!Number.isInteger(year) || year < YEAR_MIN || year > YEAR_MAX) return fail(400, 'bad_request');
                const out = await Meal.readMeal(deps(), year);
                return res.status(200).json({ ok: true, ...out });
            }
            if (q.mode !== 'habit' || !Number.isInteger(year) || year < YEAR_MIN || year > YEAR_MAX) return fail(400, 'bad_request');
            const out = await Habit.readHabit(deps(), year, { fresh: q.fresh === '1' });
            return res.status(200).json({ ok: true, ...out });
        }
        const b = req.body;
        const kind = b && typeof b === 'object' && typeof b.kind === 'string' ? b.kind : '';
        if (!Object.prototype.hasOwnProperty.call(WRITES, kind) || (kind.startsWith('meal-') && !FEATURES.meal)) return fail(400, 'bad_request');
        const r = await WRITES[kind](deps(), b);
        return res.status(r.ok ? 200 : STATUS_OF[r.code] || 404).json(r);
    } catch (e) {
        if (e && e.bad) return fail(400, 'bad_request', e.bad);
        if (e && e.tooMany) return fail(429, 'too_many');
        logError('[habit] api', e);
        const kind = Habit.errKind(e);
        if (kind === 'no_access') return fail(424, 'no_access');
        if (kind === 'rate_limited') return fail(429, 'too_many');
        return fail(502, 'upstream_failed');
    }
};
