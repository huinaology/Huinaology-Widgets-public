// lib/habit/habit.js 가 쓰는 설정만 뽑아 주는 연결 파일. 값의 원본은 lib/config.js.
const Config = require('../config');

module.exports = {
    ENV: { DAILY_DB_ID: Config.ENV.DAILY_DB_ID },
    SCHEMA: { SCHEDULE: { name: Config.SCHEMA.SCHEDULE } }
};
